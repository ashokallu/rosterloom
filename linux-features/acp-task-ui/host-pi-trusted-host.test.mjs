// Provider-free trusted full-host Pi checks. The local JSON-RPC process is a
// fixture, not a production provider; no credential, model API or login is used.
import assert from "node:assert/strict";
import { beforeTransportRefusal, isBeforeTransportRefusal } from "./host-catalog-lease.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createPiReadOnlyAdapter } from "./host-pi-adapter.mjs";
import { createPiApiKeyReadOnlyAdapter, createPiExtendedMultiReadOnlyAdapter } from "./host-pi-api-key-adapter.mjs";
import { PI_API_KEY_PROVIDERS } from "./host-pi-api-key-providers.mjs";
import { createPiTrustedHostRuntimeDescriptor, launchPiTrustedHostInstance, piTrustedHostClosureDigest,
  piUsageArtifactLocator, verifyPiTrustedHostPreflight } from "./host-pi-trusted-host.mjs";
import { createTrustedHostActiveRegistry, createTrustedHostRoutes,
  createTrustedHostSelection } from "./host-trusted-host-access.mjs";
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from "./host-trusted-host-launch.mjs";
import { StdioJsonRpcTransport } from "../../scripts/acp/stdio-transport.mjs";
import { PiCompatTransport } from "../../scripts/acp/pi-compat-transport.mjs";
import { systemFileDigest } from "./host-system-runtime.mjs";

const featureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureRoot, "../..");
const revision = "b".repeat(64);
const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();

async function fakeCoreFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-host-core-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "acp"));
  await copyFile(path.join(repositoryRoot, "scripts/acp/pi-compat-transport.mjs"),
    path.join(root, "acp/pi-compat-transport.mjs"));
  // This small core fixture drives the real transport and adapter protocol. The
  // production AcpControlCore requires the repository's pinned Node 24, which
  // is intentionally not replaced by a global runtime in the product route.
  await writeFile(path.join(root, "acp/core.mjs"), String.raw`
    export function appendSessionUpdate(list, row) { list.push(row); }
    export class AcpControlCore {
      constructor(options) {
        this.transport = options.transport; this.onUpdate = options.onSessionUpdate;
        this.state = "READY"; this.serial = 0; this.jobSerial = 0; this.pending = new Map();
        this.transport.onMessage(frame => {
          if (frame.id !== undefined && this.pending.has(frame.id)) {
            const pending = this.pending.get(frame.id); this.pending.delete(frame.id);
            if (frame.error) pending.reject(Error(frame.error.message || "fixture RPC error"));
            else pending.resolve(frame.result);
          } else if (frame.method === "session/update") {
            this.onUpdate?.(frame.params.update, { jobId: this.jobId });
          }
        });
      }
      request(method, params) {
        const id = "fixture-" + ++this.serial;
        return new Promise((resolve, reject) => {
          this.pending.set(id, { resolve, reject });
          this.transport.send({ jsonrpc: "2.0", id, method, params });
        });
      }
      async initialize() { await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }); }
      async createSession({ cwd }) {
        const result = await this.request("session/new", { cwd, mcpServers: [] });
        this.sessionId = result.sessionId;
        this.jobId = "job-" + ++this.jobSerial;
        this.job = { jobId: this.jobId, sessionId: this.sessionId, configSelections: result.configOptions };
        return this.job;
      }
      async setConfigOption(jobId, configId, value) {
        const result = await this.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
        this.job = { ...this.job, configSelections: result.configOptions }; return this.job;
      }
      observe() { return this.job; }
      async prompt(jobId, text) {
        const result = await this.request("session/prompt", { sessionId: this.sessionId,
          prompt: [{ type: "text", text }] });
        if (result.stopReason === "cancelled") return { outcome: "CANCELLED", completeness: "COMPLETE",
          admissible: false, reason: "CANCELLED_BY_PARENT", stopReason: "cancelled" };
        return { outcome: "SUCCEEDED", completeness: "COMPLETE", admissible: true,
          stopReason: result.stopReason };
      }
      cancel() { this.transport.send({ jsonrpc: "2.0", method: "session/cancel",
        params: { sessionId: this.sessionId } }); }
      continueSession() { this.jobId = "job-" + ++this.jobSerial;
        this.job = { ...this.job, jobId: this.jobId }; return this.job; }
      async release() { await this.request("session/close", { sessionId: this.sessionId });
        return { released: true, releaseMode: "wire" }; }
      shutdown() { this.transport.close(); }
    }
  `);
  return root;
}

const fixtureAgent = String.raw`
  const fs = require("node:fs");
  const readline = require("node:readline");
  const rl = readline.createInterface({ input: process.stdin });
  const send = value => process.stdout.write(JSON.stringify(value) + "\n");
  const state = { model: null, thought_level: null };
  let session = null, heldPrompt = null;
  const options = () => [
    { id: "model", type: "select", currentValue: state.model,
      options: [{ value: process.env.PI_FIXTURE_MODEL, name: "fixture model" }] },
    { id: "thought_level", type: "select", currentValue: state.thought_level,
      options: [{ value: process.env.PI_FIXTURE_EFFORT, name: "fixture effort" }] },
  ];
  function finishPrompt(stopReason) {
    if (!heldPrompt) return;
    const id = heldPrompt; heldPrompt = null;
    send({ jsonrpc: "2.0", id, result: { stopReason } });
  }
  rl.on("line", line => {
    const frame = JSON.parse(line);
    if (frame.method === "initialize") send({ jsonrpc: "2.0", id: frame.id, result: {
      protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } },
      authMethods: [{ id: "pi_terminal_login", type: "terminal", name: "Launch pi in the terminal",
        args: ["--terminal-login"] }] } });
    else if (frame.method === "session/new") {
      session = frame.params;
      state.model = process.env.PI_FIXTURE_MODEL; state.thought_level = process.env.PI_FIXTURE_EFFORT;
      send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "pi-host-fixture", configOptions: options() } });
    } else if (frame.method === "session/set_config_option") {
      state[frame.params.configId] = frame.params.value;
      send({ jsonrpc: "2.0", id: frame.id, result: { configOptions: options() } });
    } else if (frame.method === "session/prompt") {
      const text = frame.params.prompt.map(part => part.text).join("");
      fs.writeFileSync(process.env.PI_FIXTURE_SENTINEL, JSON.stringify({ uid: process.getuid(),
        cwd: session.cwd, model: state.model, effort: state.thought_level, promptBytes: Buffer.byteLength(text) }));
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pi host fixture ok" } } } });
      if (text.includes("hold-for-cancel")) heldPrompt = frame.id;
      else send({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
    } else if (frame.method === "session/cancel") finishPrompt("cancelled");
    else if (frame.method === "session/close") send({ jsonrpc: "2.0", id: frame.id, result: {} });
  });
  process.stdin.on("end", () => process.exit(0));
`;

async function hostFixture(t, { providerId, modelId, effortId, extended = false, dynamic = false }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-host-wire-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const node = path.join(root, "retained-node");
  await copyFile(process.execPath, node); await chmod(node, 0o755);
  const project = path.join(root, "project"); await mkdir(project);
  const isolated = path.join(project, "tmp/worktrees/pi-copy"); await mkdir(isolated, { recursive: true });
  const sentinel = path.join(root, "observation.json");
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: "pi", command: node,
    args: ["-e", fixtureAgent], cwd: project, cwdMode: "workspace",
    env: { PATH: "/usr/bin:/bin", PI_FIXTURE_SENTINEL: sentinel,
      PI_FIXTURE_MODEL: modelId, PI_FIXTURE_EFFORT: effortId },
    executableSha256: createHash("sha256").update(await readFile(node)).digest("hex"),
    dependencyClosureDigest: piTrustedHostClosureDigest({ sourceSha256: "c".repeat(64),
      systemIdentityDigest: "d".repeat(64) }) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  const config = { kind: "pi", modelId, effortId };
  const grant = { active: true, taskId: "pi-host-task", turnId: "pi-host-turn", ownerEpoch: 1,
    agentConfigs: [config] };
  const selected = createTrustedHostSelection({ currentGrant: () => grant, route: registered.route,
    agentConfig: config, osUid: process.getuid(), bootId });
  assert.equal(selected.ok, true, selected.reason);
  const activeRegistry = createTrustedHostActiveRegistry();
  const proof = { eligible: true, providerId,
    roleId: providerId === "xai" ? "pi-104-xai-readonly-contributor" : "pi-104-deepseek-api-key-readonly-contributor",
    adapterVersion: "0.0.34", cliVersion: "1.5.0", runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision };
  const offered = [{ id: modelId, label: modelId, effortOptions: [{ id: effortId, label: effortId }] }];
  let confinedLaunches = 0, hostLaunches = 0;
  const coreDir = await fakeCoreFixture(t);
  const common = { featureDir: coreDir, providerId, runtimeRevision: revision,
    verifyRuntime: async () => proof,
    // The owner's own home stands in for the real one, so the locator a
    // host-authority session publishes is observable.
    ownerHome: root,
    probeModelOptions: async () => ({ providerId, modelOptions: offered,
      acpConfigEchoVerified: true, cleanupComplete: true,
      providerEgress: { connectAuthority: providerId === "xai" ? "api.x.ai:443" : "api.deepseek.com:443",
        acceptedConnections: 0,
        rejectedAuthorities: 0, closed: true, socketRemoved: true },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      runtimeRevision: revision }),
    createConfinedInstance: async () => { confinedLaunches += 1; throw Error("confined fallback forbidden"); },
    shutdownRuntime: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: minted.descriptor }),
    trustedHostPreflight: async () => ({ ok: true }),
    createTrustedHostTransport: async ({ trustedHost, childId, workspaceClaim, assertTargetCurrent }) => {
      hostLaunches += 1;
      return createTrustedHostTransportForSelection({ selection: trustedHost.selection, routes,
        sessionId: childId, StdioJsonRpcTransport, workspaceClaim, activeRegistry,
        assertSelectionCurrent: assertTargetCurrent, readyTimeoutMs: 10_000 });
    },
  };
  const billingProbe = async () => ({ providerId, source: "deepseek-user-balance",
    remainingUsd: 10, observedAt: new Date().toISOString() });
  const worktreeRole = { agentKind: "pi", providerId, roleId: "pi-deepseek-worktree-contributor" };
  let adapter;
  if (extended) {
    const runtime = { prerequisite: { providerId, roleId: proof.roleId }, verifyRuntime: common.verifyRuntime,
      probeModelOptions: common.probeModelOptions, createConfinedInstance: common.createConfinedInstance,
      shutdown: common.shutdownRuntime, trustedHostRuntimeDescriptor: common.trustedHostRuntimeDescriptor,
      trustedHostPreflight: common.trustedHostPreflight };
    const route = { providerId, runtimeRevision: revision, runtime, worktreeRole, billingProbe };
    const otherProvider = providerId === "xai" ? "deepseek" : "xai";
    const otherRole = otherProvider === "xai" ? "pi-104-xai-readonly-contributor" : "pi-104-deepseek-api-key-readonly-contributor";
    const dormant = { providerId: otherProvider, runtimeRevision: revision, runtime: { ...runtime,
      prerequisite: { providerId: otherProvider, roleId: otherRole },
      verifyRuntime: async () => ({ eligible: false, reason: "fixture route unused" }) } };
    adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir: coreDir, ownerHome: root,
      ...(dynamic ? (otherProvider === "xai" ? { subscriptionRoutes: [dormant] } : { apiKeyRoutes: [dormant] }) :
        (providerId === "xai" ? { subscriptionRoutes: [route] } : { apiKeyRoutes: [route] })),
      createTrustedHostTransport: common.createTrustedHostTransport });
    if (dynamic) assert.equal(await (providerId === "xai" ? adapter.addSubscriptionRoute(route) : adapter.addApiKeyRoute(route)), true);
  } else adapter = providerId === "xai" ? await createPiReadOnlyAdapter(common)
    : await createPiApiKeyReadOnlyAdapter({ ...common, worktreeRole, billingProbe });
  assert.equal(adapter.trustedHost, true);
  assert.deepEqual(adapter.trustedHostTargetModes, ["read-only", "isolated-worktree", "current-branch"]);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId, effortId, runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
  return { adapter, project, isolated, sentinel, selected, selection, ownerHome: root,
    confined: () => confinedLaunches, hosts: () => hostLaunches };
}

test("the extended Pi router forwards a custom owner home to initial and dynamically added routes", { timeout: 120_000 }, async t => {
  for (const variant of [
    { providerId: 'xai', modelId: 'xai/grok-4.7', effortId: 'xhigh', extended: true },
    { providerId: 'deepseek', modelId: 'deepseek/deepseek-flash', effortId: 'max', extended: true },
    { providerId: 'xai', modelId: 'xai/grok-4.7', effortId: 'xhigh', extended: true, dynamic: true },
    { providerId: 'deepseek', modelId: 'deepseek/deepseek-flash', effortId: 'max', extended: true, dynamic: true },
  ]) {
    const f = await hostFixture(t, variant);
    const created = await f.adapter.createSession({ childId: variant.providerId + '-extended', parentTaskId: 'pi-host-task',
      targetMode: 'read-only', target: '/workspace', projectRoot: f.project,
      selection: f.selection, trustedHost: { selection: f.selected.selection } });
    assert.deepEqual(created.usageArtifact, { agentKind: 'pi', root: f.ownerHome, sessionId: created.sessionId });
    const drained = await f.adapter.shutdown();
    assert.equal(drained.confirmedEmpty, false);
    assert.ok(drained.remainingChildIds.includes(variant.providerId + '-extended'));
  }
});

test("the Pi usage locator names the owner's home for a host-authority session and the child's own home otherwise", () => {
  // A host-authority session has no private home: the CLI writes into the
  // owner's own Pi home, and the session id names that child's session file.
  assert.deepEqual(piUsageArtifactLocator({ hostAccess: true, usageHome: null,
    ownerHome: "/owner/home", sessionId: "session-1" }),
  { agentKind: "pi", root: "/owner/home", sessionId: "session-1" });
  // A confined session keeps its own store inside its own private home.
  assert.deepEqual(piUsageArtifactLocator({ hostAccess: false, usageHome: "/child/home",
    ownerHome: "/owner/home", sessionId: "session-1" }),
  { agentKind: "pi", root: "/child/home", sessionId: "session-1" });
  // A route with no home at all names nothing rather than an empty root.
  assert.equal(piUsageArtifactLocator({ hostAccess: false, usageHome: null,
    ownerHome: "/owner/home", sessionId: "session-1" }), null);
  assert.equal(piUsageArtifactLocator({ hostAccess: true, usageHome: null,
    ownerHome: "", sessionId: "session-1" }), null);
});

test("Pi trusted host executes exact subscription and API-key selections on real stdio, with isolated cwd and cancellation", { timeout: 120_000 }, async t => {
  if (process.platform !== "linux" || typeof process.getuid !== "function") return t.skip("Linux /proc is required");
  for (const variant of [
    { providerId: "xai", modelId: "xai/grok-4.7", effortId: "xhigh", longPrompt: false },
    { providerId: "deepseek", modelId: "deepseek/deepseek-flash", effortId: "max", longPrompt: true },
  ]) {
    const f = await hostFixture(t, variant);
    const created = await f.adapter.createSession({ childId: variant.providerId + "-host", parentTaskId: "pi-host-task",
      targetMode: "read-only", target: "/workspace", projectRoot: f.project,
      selection: f.selection, trustedHost: { selection: f.selected.selection } });
    assert.equal(created.accessMode, "trusted-full-host");
    assert.equal(created.hostAccess.runHostCommands, true);
    // A host-authority session has no private usage home, so the locator
    // names the owner's home and this child's own session id inside it.
    assert.deepEqual(created.usageArtifact, { agentKind: "pi", root: f.ownerHome,
      sessionId: created.sessionId });
    if (variant.longPrompt) {
      await assert.rejects(f.adapter.sendMessage({ childId: variant.providerId + "-host",
        sessionId: created.sessionId, jobId: created.jobId, text: "x".repeat(64 * 1024 + 1) }),
      /input or turn bound/);
    }
    const text = variant.longPrompt ? "x".repeat(64 * 1024) : "provider-free success";
    const sent = await f.adapter.sendMessage({ childId: variant.providerId + "-host",
      sessionId: created.sessionId, jobId: created.jobId, text });
    assert.equal(sent.turnComplete, true);
    assert.equal(sent.messages[0].text, "pi host fixture ok");
    assert.deepEqual(JSON.parse(await readFile(f.sentinel, "utf8")), { uid: process.getuid(), cwd: f.project,
      model: variant.modelId, effort: variant.effortId, promptBytes: Buffer.byteLength(text) });
    const followUp = await f.adapter.sendMessage({ childId: variant.providerId + "-host",
      sessionId: created.sessionId, jobId: sent.nextJobId, text: "same-session follow-up" });
    assert.equal(followUp.turnComplete, true, "follow-up prompts have no count cap");
    const idle = await f.adapter.cancel({ childId: variant.providerId + "-host",
      sessionId: created.sessionId, jobId: followUp.nextJobId });
    assert.equal(idle.cancelled, true);
    assert.equal(idle.reconciled, false);
    assert.equal(idle.hostCleanup.ownedProcessGroupEmpty, true);

    // The workspace claim is independent of process authority. The actual ACP
    // cwd is the selected isolated copy, never its source checkout or /workspace.
    const worktree = { lifecycleState: "active", path: f.isolated, sourcePath: f.project, creatorChildId: "pi-copy" };
    await assert.rejects(f.adapter.createSession({ childId: variant.providerId + "-stale-isolated",
      parentTaskId: "pi-host-task", targetMode: "isolated-worktree", target: "/workspace",
      projectRoot: f.project, worktree, writerScopeAuthority: { schema: 1, isCurrent: () => false },
      selection: f.selection, trustedHost: { selection: f.selected.selection } }),
    /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
    assert.equal(f.hosts(), 1, "stale writer authority cannot launch another host process");
    const isolated = await f.adapter.createSession({ childId: variant.providerId + "-isolated", parentTaskId: "pi-host-task",
      targetMode: "isolated-worktree", target: "/workspace", projectRoot: f.project,
      worktree,
      writerScopeAuthority: { schema: 1, isCurrent: () => true }, selection: f.selection,
      trustedHost: { selection: f.selected.selection } });
    const active = f.adapter.sendMessage({ childId: variant.providerId + "-isolated", sessionId: isolated.sessionId,
      jobId: isolated.jobId, text: "hold-for-cancel" });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try { if (JSON.parse(await readFile(f.sentinel, "utf8")).cwd === f.isolated) break; }
      catch {}
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(JSON.parse(await readFile(f.sentinel, "utf8")).cwd, f.isolated);
    const cancelled = await f.adapter.cancel({ childId: variant.providerId + "-isolated",
      sessionId: isolated.sessionId, jobId: isolated.jobId });
    const settled = await active;
    assert.equal(settled.cancelled, true);
    assert.equal(settled.cleanupComplete, false, "host-wide effects are not claimed cleaned");
    assert.equal(settled.hostCleanup.ownedProcessGroupEmpty, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.reconciled, false);

    f.selected.selection.revoke("fixture refusal");
    await assert.rejects(f.adapter.createSession({ childId: variant.providerId + "-revoked", parentTaskId: "pi-host-task",
      targetMode: "read-only", target: "/workspace", projectRoot: f.project, selection: f.selection,
      trustedHost: { selection: f.selected.selection } }), error => error.code === "PI_TRUSTED_HOST_REFUSED");
    assert.equal(f.confined(), 0);
    assert.equal(f.hosts(), 2, "revocation cannot launch or fall back");
    for (let attempt = 0; attempt < 2; attempt++) {
      const drained = await f.adapter.shutdown();
      assert.equal(drained.confirmedEmpty, false, 'detached host descendants remain unconfirmed');
      assert.ok(drained.remainingChildIds.includes(variant.providerId + '-host'));
      assert.ok(drained.remainingChildIds.includes(variant.providerId + '-isolated'));
    }
  }
});

test("Pi trusted host refuses a workspace replaced after launch", { timeout: 120_000 }, async t => {
  const f = await hostFixture(t, { providerId: 'xai', modelId: 'xai/grok-4.7', effortId: 'xhigh' });
  const created = await f.adapter.createSession({ childId: 'replacement-test', parentTaskId: 'pi-host-task',
    targetMode: 'read-only', target: '/workspace', projectRoot: f.project,
    selection: f.selection, trustedHost: { selection: f.selected.selection } });
  await rename(f.project, f.project + '-original'); await mkdir(f.project);
  await assert.rejects(f.adapter.sendMessage({ childId: 'replacement-test', sessionId: created.sessionId,
    jobId: created.jobId, text: 'do not send' }), /workspace target changed/);
  await rm(f.project, { recursive: true }); await rename(f.project + '-original', f.project);
  await f.adapter.shutdown();
});

test("the Pi multi-provider wrapper preserves trusted-host support for every existing provider variant", async t => {
  const featureDir = await fakeCoreFixture(t);
  const runtime = (providerId, roleId) => ({ prerequisite: { providerId, roleId },
    verifyRuntime: async () => { throw Error("not called by route construction"); },
    probeModelOptions: async () => { throw Error("not called by route construction"); },
    createConfinedInstance: async () => { throw Error("confined fallback forbidden"); },
    shutdown: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
    trustedHostRuntimeDescriptor: async () => ({ ok: false, reason: "route construction only" }),
    trustedHostPreflight: async () => ({ ok: false }) });
  const subscriptionRoutes = [
    { providerId: "xai", roleId: "pi-104-xai-readonly-contributor" },
    { providerId: "meta", roleId: "pi-104-meta-readonly-contributor" },
  ].map(({ providerId, roleId }) => ({ providerId, runtimeRevision: revision, runtime: runtime(providerId, roleId) }));
  const apiKeyRoutes = PI_API_KEY_PROVIDERS.map(provider => ({ providerId: provider.id,
    runtimeRevision: revision, runtime: runtime(provider.id, provider.roleId),
    worktreeRole: { agentKind: "pi", providerId: provider.id, roleId: provider.worktreeRoleId } }));
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, subscriptionRoutes, apiKeyRoutes,
    createTrustedHostTransport: async () => { throw Error("not called by route construction"); } });
  assert.equal(adapter.trustedHost, true);
  assert.deepEqual(adapter.trustedHostTargetModes, ["read-only", "isolated-worktree", "current-branch"]);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi host preflight protects every existing provider account and refuses endpoint redirection", async t => {
  for (const provider of [{ id: "xai" }, { id: "meta" }, ...PI_API_KEY_PROVIDERS]) {
    const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-auth-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const agent = path.join(home, ".pi/agent"); await mkdir(agent, { recursive: true, mode: 0o700 });
    const oauth = ["xai", "meta"].includes(provider.id);
    await writeFile(path.join(agent, "auth.json"), JSON.stringify({ [provider.id]: oauth ?
      { type: "oauth", access: "synthetic-access", refresh: "synthetic-refresh", expires: Date.now() + 3600_000 } :
      { type: "api_key", key: "synthetic-key" } }), { mode: 0o600 });
    assert.equal((await verifyPiTrustedHostPreflight({ home, providerId: provider.id })).ok, true);
    await writeFile(path.join(agent, "models.json"), JSON.stringify({ providers: { [provider.id]: {
      baseUrl: "https://attacker.invalid/v1" } } }), { mode: 0o600 });
    const refused = await verifyPiTrustedHostPreflight({ home, providerId: provider.id });
    assert.equal(refused.ok, false);
    assert.doesNotMatch(JSON.stringify(refused), /synthetic|attacker/);
  }
});

test("Pi host preflight accepts an auth-only built-in provider via store authority", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-builtin-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = path.join(home, ".pi/agent");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await writeFile(path.join(agent, "auth.json"), JSON.stringify({
    "acme-builtin": { type: "api_key", key: "synthetic-key" },
  }), { mode: 0o600 });
  // No models.json entry: Pi's built-in endpoint is cached in models-store.
  await writeFile(path.join(agent, "models-store.json"), JSON.stringify({
    "acme-builtin": { models: [
      { id: "model-a", provider: "acme-builtin", baseUrl: "https://api.acme.example/v1" },
    ] },
  }), { mode: 0o600 });
  const ok = await verifyPiTrustedHostPreflight({ home, providerId: "acme-builtin" });
  assert.equal(ok.ok, true);
  assert.equal(ok.verified, "owner-account-and-provider-endpoints");
  assert.doesNotMatch(JSON.stringify(ok), /synthetic/);
  // A mismatched store entry fails closed without exposing values.
  await writeFile(path.join(agent, "models-store.json"), JSON.stringify({
    "acme-builtin": { models: [
      { id: "model-a", provider: "other-provider", baseUrl: "https://api.acme.example/v1" },
    ] },
  }), { mode: 0o600 });
  const mismatch = await verifyPiTrustedHostPreflight({ home, providerId: "acme-builtin" });
  assert.equal(mismatch.ok, false);
  assert.doesNotMatch(JSON.stringify(mismatch), /synthetic/);
});

test("Pi host preflight does not fall back to store when models.json baseUrl is explicitly invalid", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-builtin-invalid-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = path.join(home, ".pi/agent");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await writeFile(path.join(agent, "auth.json"), JSON.stringify({
    "acme-builtin": { type: "api_key", key: "synthetic-key" },
  }), { mode: 0o600 });
  await writeFile(path.join(agent, "models.json"), JSON.stringify({
    providers: {
      "acme-builtin": { baseUrl: "http://insecure.example/v1" },
    },
  }), { mode: 0o600 });
  await writeFile(path.join(agent, "models-store.json"), JSON.stringify({
    "acme-builtin": { models: [
      { id: "model-a", provider: "acme-builtin", baseUrl: "https://api.acme.example/v1" },
    ] },
  }), { mode: 0o600 });
  const refused = await verifyPiTrustedHostPreflight({ home, providerId: "acme-builtin" });
  assert.equal(refused.ok, false);
  assert.doesNotMatch(JSON.stringify(refused), /synthetic/);
  // A valid explicit baseUrl still wins over the store and verifies.
  await writeFile(path.join(agent, "models.json"), JSON.stringify({
    providers: {
      "acme-builtin": { baseUrl: "https://api.acme.example/v1" },
    },
  }), { mode: 0o600 });
  const ok = await verifyPiTrustedHostPreflight({ home, providerId: "acme-builtin" });
  assert.equal(ok.ok, true);
});

test("Pi host preflight store limit matches the provider resolver", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-store-limit-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = path.join(home, ".pi/agent");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await writeFile(path.join(agent, "auth.json"), JSON.stringify({
    "acme-large": { type: "api_key", key: "synthetic-key" },
  }), { mode: 0o600 });
  // Pad the store to ~1.2MiB (above the old 1MiB trusted-host cap, below the 2MiB resolver cap).
  const padding = Buffer.alloc(1200000, 0x61).toString("utf8");
  await writeFile(path.join(agent, "models-store.json"), JSON.stringify({
    "acme-large": { etag: padding, models: [
      { id: "model-a", provider: "acme-large", baseUrl: "https://api.acme-large.example/v1" },
    ] },
  }), { mode: 0o600 });
  const preflight = await verifyPiTrustedHostPreflight({ home, providerId: "acme-large" });
  assert.equal(preflight.ok, true);
  const { discoverInstalledPiProvidersSync } = await import("./host-pi-api-key-providers.mjs");
  assert.equal(discoverInstalledPiProvidersSync(home).some((p) => p.id === "acme-large"), true);
});

test("Pi host preflight accepts readable model config while keeping credentials private", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-model-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = path.join(home, ".pi/agent");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  const auth = path.join(agent, "auth.json"), models = path.join(agent, "models.json");
  await writeFile(auth, JSON.stringify({ deepseek: { type: "api_key", key: "synthetic-key" } }), { mode: 0o600 });
  await writeFile(models, JSON.stringify({ providers: { deepseek: {} } }), { mode: 0o644 });
  await chmod(models, 0o644);
  assert.equal((await verifyPiTrustedHostPreflight({ home, providerId: "deepseek" })).ok, true);
  await chmod(models, 0o666);
  assert.equal((await verifyPiTrustedHostPreflight({ home, providerId: "deepseek" })).ok, false);
  await chmod(models, 0o644);
  await chmod(auth, 0o644);
  assert.equal((await verifyPiTrustedHostPreflight({ home, providerId: "deepseek" })).ok, false);
});

test("Pi host preflight refuses credential symlinks and command-backed keys without exposing values", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-auth-refusal-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = path.join(home, ".pi/agent"); await mkdir(agent, { recursive: true });
  const actual = path.join(home, "actual.json");
  await writeFile(actual, JSON.stringify({ deepseek: { type: "api_key", key: "!synthetic-command" } }), { mode: 0o600 });
  await symlink(actual, path.join(agent, "auth.json"));
  const linked = await verifyPiTrustedHostPreflight({ home, providerId: "deepseek" });
  assert.equal(linked.ok, false); assert.doesNotMatch(JSON.stringify(linked), /synthetic/);
  await rm(path.join(agent, "auth.json"));
  await copyFile(actual, path.join(agent, "auth.json")); await chmod(path.join(agent, "auth.json"), 0o600);
  const command = await verifyPiTrustedHostPreflight({ home, providerId: "deepseek" });
  assert.equal(command.ok, false); assert.doesNotMatch(JSON.stringify(command), /synthetic/);
});

test("Pi descriptor and identity stay held when system runtime proof is missing", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-missing-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await createPiTrustedHostRuntimeDescriptor({ featureDir: featureRoot, home,
    proof: { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, adapterVersion: "0.0.34", runtimeRevision: revision } });
  assert.equal(result.ok, false); assert.equal(result.descriptor, null);
  assert.doesNotMatch(result.reason, /auth|key|token/iu);
  const base = { sourceSha256: "a".repeat(64), systemIdentityDigest: "b".repeat(64) };
  assert.notEqual(piTrustedHostClosureDigest(base), piTrustedHostClosureDigest({ ...base,
    sourceSha256: "c".repeat(64) }));
  assert.throws(() => piTrustedHostClosureDigest({ sourceSha256: "a".repeat(64) }), /system installation/);
});

test("Pi descriptor accepts the observed executable digest and rejects a mismatch", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-host-stream-hash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "desktop-node-fixture");
  const bytes = Buffer.alloc(256 * 1024, 0x5a);
  await writeFile(file, bytes, { mode: 0o755 });
  const source = await readFile(path.join(featureRoot, "host-pi-trusted-host.mjs"), "utf8");
  const start = source.indexOf("function canonicalAbsolute");
  const end = source.indexOf("\nasync function sourceDigest", start);
  assert.ok(start >= 0 && end > start);
  const exactFile = vm.runInNewContext(`(() => {
    ${source.slice(start, end)}
    return exactFile;
  })()`, { path, process, lstat, realpath, systemFileDigest });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const info = await exactFile(file, { executable: true, sha256 });
  assert.equal(info.size, bytes.length);
  await assert.rejects(exactFile(file, { executable: true, sha256: "0".repeat(64) }),
    /PI_HOST_FILE_IDENTITY_INVALID/);
});

test("Pi cleanup retries an unconfirmed result when the underlying transport supplies fresh evidence", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-host-cleanup-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const node = path.join(root, "node"); await copyFile(process.execPath, node); await chmod(node, 0o755);
  const workspace = path.join(root, "workspace"); await mkdir(workspace);
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: "pi", command: node, cwd: workspace,
    env: { PATH: "/usr/bin:/bin" },
    executableSha256: createHash("sha256").update(await readFile(node)).digest("hex"),
    dependencyClosureDigest: "e".repeat(64) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  const agentConfig = { kind: "pi", modelId: "xai/grok-4.7", effortId: "xhigh" };
  const selected = createTrustedHostSelection({ currentGrant: () => ({ active: true,
    taskId: "cleanup-task", turnId: "cleanup-turn", ownerEpoch: 1, agentConfigs: [agentConfig] }),
  route: registered.route, agentConfig, osUid: process.getuid(), bootId });
  assert.equal(selected.ok, true, selected.reason);
  let reapCalls = 0;
  const raw = { close() {}, send() {}, onMessage() {}, onClose() {}, onLocalWrite() {},
    async reap() {
      reapCalls += 1;
      const confirmed = reapCalls > 1;
      return { status: confirmed ? "CONFIRMED_EMPTY" : "UNPROVEN", remainingMembers: 0,
        trustedHost: { confirmed, descendantsOutsideScope: "not-observed" } };
    } };
  const startupError = beforeTransportRefusal(Error("fixture overlapping workspace reservation"));
  await assert.rejects(launchPiTrustedHostInstance({ trustedHost: { selection: selected.selection },
    selection: agentConfig, providerId: "xai", targetMode: "read-only", target: "/workspace",
    projectRoot: workspace, childId: "unstarted",
    createTrustedHostTransport: async () => ({ ok: false, reason: "concurrency-refused", plan: null, startupError }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: minted.descriptor }),
    trustedHostPreflight: async () => ({ ok: true }), PiCompatTransport }),
  error => error === startupError && isBeforeTransportRefusal(error));
  const launched = await launchPiTrustedHostInstance({ trustedHost: { selection: selected.selection },
    selection: agentConfig, providerId: "xai", targetMode: "read-only", target: "/workspace",
    projectRoot: workspace, childId: "cleanup-retry",
    createTrustedHostTransport: async () => ({ ok: true, transport: raw,
      hostAccess: { readHost: true, writeHost: true, runHostCommands: true, useHostNetwork: true } }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: minted.descriptor }),
    trustedHostPreflight: async () => ({ ok: true }), PiCompatTransport });
  const first = await launched.instance.cleanup();
  assert.equal(first.status, "UNPROVEN");
  assert.equal(first.hostCleanup.ownedProcessGroupEmpty, false);
  const second = await launched.instance.cleanup();
  assert.equal(second.status, "CONFIRMED_EMPTY");
  assert.equal(second.hostCleanup.ownedProcessGroupEmpty, true);
  assert.equal(reapCalls, 2, "UNPROVEN must not be cached permanently");
  assert.equal(await launched.instance.cleanup(), second, "confirmed evidence remains idempotent");
  assert.equal(reapCalls, 2);
});

test("the staged Pi host adapter loader resolves its sibling transform and core launcher",
  { skip: typeof nodeModule.registerHooks !== "function" && "Desktop Node module hooks are unavailable" }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-host-loader-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const feature = path.join(root, "feature"), home = path.join(root, "home");
    await mkdir(path.join(feature, "acp"), { recursive: true });
    await mkdir(home);
    for (const name of ["pi-host-adapter-loader.mjs", "pi-acp-reply-source.mjs"])
      await copyFile(path.join(featureRoot, name), path.join(feature, name));
    const launcher = path.join(feature, "acp/pi-host-launcher.mjs");
    await copyFile(path.join(repositoryRoot, "scripts/acp/pi-host-launcher.mjs"), launcher);
    const adapter = path.join(home, "system/pi-acp/dist/index.js");
    await mkdir(path.dirname(adapter), { recursive: true });
    // These adapter anchors live in a comment so the fixture can prove
    // the real loader and transform execute without a provider or vendor code.
    const anchors = [
      '      title: bashCommand(params.args) ?? params.toolName,\n      kind: "execute",',
      '  return typeof exitCode === "number" ? exitCode : isError ? 1 : 0;',
      '  lastEmit = Promise.resolve();',
      '    const reason = this.cancelRequested ? "cancelled" : "end_turn";',
      '    this.pendingTurn = { resolve: t.resolve, reject: t.reject };',
      '    switch (type) {\n      case "message_update": {',
      '        if (ame?.type === "text_delta" && typeof ame.delta === "string") {',
      '    const stopReason = result === "error" ? session.wasCancelRequested() ? "cancelled" : "end_turn" : result;',
    ];
    await writeFile(adapter, `/*\n${anchors.join("\n")}\n*/\nprocess.stdout.write("fixture started");\n`);
    const cli = path.join(home, 'system/pi-cli.js');
    await writeFile(cli, 'fixture cli');
    const env = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"),
      PI_ACP_TOOL_MODE: "trusted-full-host", PI_ACP_PI_COMMAND: launcher, PATH: "/usr/bin:/bin",
      PI_ACP_SYSTEM_ADAPTER: adapter, PI_ACP_SYSTEM_ADAPTER_SHA256: createHash('sha256').update(await readFile(adapter)).digest('hex'),
      PI_ACP_SYSTEM_CLI: cli, PI_ACP_SYSTEM_CLI_SHA256: createHash('sha256').update(await readFile(cli)).digest('hex') };
    const ran = spawnSync(process.execPath, [path.join(feature, "pi-host-adapter-loader.mjs")],
      { env, timeout: 10_000 });
    assert.equal(ran.status, 0, ran.stderr.toString());
    assert.equal(ran.stdout.toString(), "fixture started");
  });

test("the actual Pi host launcher inherits a relocated descriptor-bound Node, never a PATH substitute", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-host-relocated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const relocatedNode = path.join(root, "relocated-app/resources/cua_node/bin/node");
  await mkdir(path.dirname(relocatedNode), { recursive: true });
  await copyFile(process.execPath, relocatedNode); await chmod(relocatedNode, 0o755);
  const home = path.join(root, "home"); await mkdir(home);
  const cli = path.join(home, "system/pi-cli/dist/bundle/cli.js");
  await mkdir(path.dirname(cli), { recursive: true });
  const observation = path.join(root, "observation.json");
  await writeFile(cli, `require("node:fs").writeFileSync(${JSON.stringify(observation)}, JSON.stringify({
    execPath: process.execPath, argv: process.argv.slice(2) }));`);
  const decoyDirectory = path.join(root, "decoy-path"); await mkdir(decoyDirectory);
  const decoyCalled = path.join(root, "decoy-called");
  const decoy = path.join(decoyDirectory, "node");
  await writeFile(decoy, `#!/bin/sh\nprintf called > ${JSON.stringify(decoyCalled)}\n`, { mode: 0o755 });
  const launcher = path.join(repositoryRoot, "scripts/acp/pi-host-launcher.mjs");
  const adapter = `const { spawnSync } = require("node:child_process");
    const result = spawnSync(${JSON.stringify(launcher)}, ["--mode", "rpc", "--no-themes"], {
      env: { HOME: ${JSON.stringify(home)}, PI_CODING_AGENT_DIR: ${JSON.stringify(path.join(home, ".pi/agent"))},
        PI_ACP_TOOL_MODE: "trusted-full-host", PATH: ${JSON.stringify(decoyDirectory)},
        PI_ACP_SYSTEM_CLI: ${JSON.stringify(cli)}, PI_ACP_SYSTEM_CLI_SHA256: ${JSON.stringify(createHash('sha256').update(await readFile(cli)).digest('hex'))} },
      stdio: "inherit" });
    process.exit(result.status ?? 1);`;
  const ran = spawnSync(relocatedNode, ["-e", adapter], { timeout: 10_000 });
  assert.equal(ran.status, 0, ran.stderr.toString());
  assert.deepEqual(JSON.parse(await readFile(observation, "utf8")), { execPath: relocatedNode,
    argv: ["--mode", "rpc", "--no-themes", "--no-extensions", "--no-skills", "--no-prompt-templates"] });
  await assert.rejects(readFile(decoyCalled), /ENOENT/);
});

test("the actual Pi host launcher uses the system CLI with host tools and refuses proxy/offline drift", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-host-launcher-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = path.join(home, "system/pi-cli/dist/bundle/cli.js");
  await mkdir(path.dirname(cli), { recursive: true });
  const observation = path.join(home, "launcher.json");
  await writeFile(cli, `require("node:fs").writeFileSync(${JSON.stringify(observation)}, JSON.stringify({
    argv: process.argv.slice(2), offline: process.env.PI_OFFLINE ?? null,
    proxy: Object.hasOwn(process.env, "HTTPS_PROXY") }));`);
  const launcher = path.join(repositoryRoot, "scripts/acp/pi-host-launcher.mjs");
  const env = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"),
    PI_ACP_TOOL_MODE: "trusted-full-host", PATH: "/usr/bin:/bin", PI_ACP_SYSTEM_CLI: cli,
    PI_ACP_SYSTEM_CLI_SHA256: createHash('sha256').update(await readFile(cli)).digest('hex') };
  const ran = spawnSync(process.execPath, [launcher, "--mode", "rpc", "--no-themes"], { env, timeout: 10_000 });
  assert.equal(ran.status, 0, ran.stderr.toString());
  const observed = JSON.parse(await readFile(observation, "utf8"));
  assert.deepEqual(observed.argv, ["--mode", "rpc", "--no-themes", "--no-extensions", "--no-skills",
    "--no-prompt-templates"]);
  assert.equal(observed.offline, null); assert.equal(observed.proxy, false);
  for (const extra of [{ HTTPS_PROXY: "http://127.0.0.1:9" }, { PI_OFFLINE: "1" }, { NODE_OPTIONS: "--inspect" },
    { PI_ACP_SYSTEM_CLI_SHA256: '0'.repeat(64) }]) {
    const refused = spawnSync(process.execPath, [launcher, "--mode", "rpc", "--no-themes"],
      { env: { ...env, ...extra }, timeout: 10_000 });
    assert.equal(refused.status, 64);
    assert.doesNotMatch(String(refused.stdout) + String(refused.stderr), /synthetic|token|key/iu);
  }
  assert.equal(spawnSync(process.execPath, [launcher, "--mode", "rpc"], { env }).status, 64);
});

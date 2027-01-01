// Provider-free checks for MiMo's trusted full-host path: the pinned host
// configuration and environment, the parent-side loopback gateway, the
// explicit adapter/launcher separation, workspace rechecks, and one real stdio
// launch through the shared trusted-host launcher. No provider, credential or
// installed MiMo CLI is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { beforeTransportRefusal, isBeforeTransportRefusal } from "./host-catalog-lease.mjs";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { StdioJsonRpcTransport } from "../../scripts/acp/stdio-transport.mjs";
import {
  MIMO_API_BASE, MIMO_CLI_SHA256, MIMO_CLI_VERSION, MIMO_TRUSTED_HOST_ROUTE_ID,
  MIMO_TRUSTED_HOST_TARGET_MODES,
} from "./host-mimo-contract.mjs";
import { MIMO_MODELS } from './host-mimo-test-fixture.mjs';
import { assertMimoNativeSelection } from "./host-mimo-native.mjs";
import { startMimoBroker, startMimoHostGateway } from "./host-mimo-broker.mjs";
import {
  createMimoRuntime, mimoTrustedHostClosureDigest, mimoTrustedHostConfig, mimoTrustedHostEnv,
} from "./host-mimo-runtime.mjs";
import { createMimoAdapter } from "./host-mimo-adapter.mjs";
import { createTrustedHostActiveRegistry, createTrustedHostRoutes, createTrustedHostSelection } from "./host-trusted-host-access.mjs";
import {
  createTrustedHostTransportForSelection, hostRetainedRuntimeDigest, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute,
} from "./host-trusted-host-launch.mjs";
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");
const revision = "a".repeat(64);
const token = "c3".repeat(32);
const hostAccess = Object.freeze({ readHost: true, writeHost: true, runHostCommands: true, useHostNetwork: true });
const opaqueSelection = Object.freeze({ snapshot() { return {}; } });

async function exactDirectory(prefix, { git = false } = {}) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  if (git) await mkdir(path.join(directory, ".git"));
  return directory;
}

test("the MiMo host configuration names only the parent gateway capability and a private XDG root", () => {
  const baseURL = "http://127.0.0.1:41234/v1";
  const models = MIMO_MODELS.map(id => ({ id, label: id, variants: { high: { reasoningEffort: 'high' } } }));
  const config = mimoTrustedHostConfig({ token, baseURL, models });
  assert.deepEqual(Object.keys(config).sort(),
    ["autoupdate", "enabled_providers", "model", "permission", "plugin", "provider"]);
  assert.deepEqual(config.enabled_providers, ["xiaomi"]);
  assert.deepEqual(config.plugin, []);
  assert.equal(config.autoupdate, false);
  assert.deepEqual(config.provider.xiaomi.options, { apiKey: token, baseURL });
  assert.notEqual(config.provider.xiaomi.options.baseURL, MIMO_API_BASE, "the CLI never contacts the provider itself");
  assert.deepEqual(config.permission, { "*": "allow" });
  assert.deepEqual(Object.keys(config.provider.xiaomi.models).sort(),
    MIMO_MODELS.map((id) => id.split("/")[1]).sort());
  for (const bad of [{ token: "short", baseURL }, { token, baseURL: "http://localhost:41234/v1" },
    { token, baseURL: MIMO_API_BASE }, { token, baseURL, maxOutputTokens: 0 }])
    assert.throws(() => mimoTrustedHostConfig(bad), /CONFIG_INVALID/);

  const env = mimoTrustedHostEnv({ home: "/home/desktop-user", root: "/home/desktop-user/.cache/codex-desktop-dev/mimo-host-x" });
  assert.equal(Object.isFrozen(env), true);
  assert.equal(env.HOME, "/home/desktop-user");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.XDG_CONFIG_HOME, "/home/desktop-user/.cache/codex-desktop-dev/mimo-host-x/.config");
  assert.equal(env.XDG_DATA_HOME, "/home/desktop-user/.cache/codex-desktop-dev/mimo-host-x/.local/share",
    "the owner's MiMo sign-in under ~/.local/share/mimocode is never loaded");
  assert.equal(env.MIMOCODE_DISABLE_GIT, "true");
  for (const value of Object.values(env)) assert.doesNotMatch(value, new RegExp(token));
  for (const key of Object.keys(env)) assert.doesNotMatch(key, /KEY|TOKEN|SECRET|PROXY|AUTH/i);
  assert.throws(() => mimoTrustedHostEnv({ home: "relative", root: "/x" }), /ENV_INVALID/);

  const digest = mimoTrustedHostClosureDigest({ configSha256: "d".repeat(64) });
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.notEqual(mimoTrustedHostClosureDigest({ configSha256: "e".repeat(64) }), digest,
    "the exact configuration bytes are part of the closure");
  assert.throws(() => mimoTrustedHostClosureDigest({}), /configuration digest/);
});

test("MiMo admits a current-branch selection echo only for a trusted-host session", () => {
  const wire = MIMO_MODELS[0] + "/high";
  const job = { configSelections: [{ id: "model", currentValue: wire }, { id: "mode", currentValue: "build" }] };
  assert.throws(() => assertMimoNativeSelection(job, wire, "current-branch"), /ECHO_CHANGED/,
    "the confined current-branch echo is unchanged");
  assert.doesNotThrow(() => assertMimoNativeSelection(job, wire, "current-branch", { trustedHost: true }));
  assert.doesNotThrow(() => assertMimoNativeSelection(job, wire, "isolated-worktree"));
  assert.throws(() => assertMimoNativeSelection(job, wire, "trusted-full-host", { trustedHost: true }), /ECHO_CHANGED/);
  assert.throws(() => assertMimoNativeSelection({ configSelections: [{ id: "model", currentValue: wire },
    { id: "mode", currentValue: "plan" }] }, wire, "current-branch", { trustedHost: true }), /ECHO_CHANGED/);
});

test("the MiMo host gateway forwards only an exact loopback capability to the attached session broker", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mimo-gateway-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "b");
  const upstream = [];
  const broker = await startMimoBroker({ socketPath, key: "synthetic-provider-key", modelId: MIMO_MODELS[0],
    reserve: () => true,
    request(url, options, callback) {
      const request = new EventEmitter();
      request.end = (bytes) => {
        upstream.push({ url, authorization: options.headers.authorization, body: JSON.parse(bytes) });
        queueMicrotask(() => {
          const response = new PassThrough();
          response.statusCode = 200;
          callback(response);
          response.end("data: [DONE]\n\n");
        });
      };
      return request;
    } });
  t.after(() => broker.close());
  await assert.rejects(startMimoHostGateway({ token: "short" }), /GATEWAY_OPTIONS_INVALID/);
  const gateway = await startMimoHostGateway({ token });
  t.after(() => gateway.close());
  assert.equal(gateway.host, "127.0.0.1");
  assert.equal(gateway.baseURL, `http://127.0.0.1:${gateway.port}/v1`);
  const body = JSON.stringify({ model: MIMO_MODELS[0].split("/")[1], stream: true, reasoning_effort: "high", messages: [] });
  const post = (headers = {}, { method = "POST", url = "/v1/chat/completions" } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: gateway.port, path: url, method,
      headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.once("end", () => resolve({ status: res.statusCode, text }));
    });
    req.once("error", reject);
    req.end(method === "POST" ? body : undefined);
  });
  const bearer = { authorization: "Bearer " + token };

  assert.equal((await post(bearer)).status, 403, "no attached session broker means no forwarding");
  const detach = gateway.attach({ socketPath });
  assert.throws(() => gateway.attach({ socketPath }), /GATEWAY_BUSY/);
  for (const [label, headers, options] of [
    ["no capability", {}, {}],
    ["another capability", { authorization: "Bearer " + "d4".repeat(32) }, {}],
    ["the provider key shape", { authorization: "Bearer synthetic-provider-key" }, {}],
    ["a browser origin", { ...bearer, origin: "https://example.invalid" }, {}],
    ["a rebinding host name", { ...bearer, host: `localhost:${gateway.port}` }, {}],
    ["another path", bearer, { url: "/v1/models" }],
    ["another method", bearer, { method: "GET" }],
  ]) assert.equal((await post(headers, options)).status, 403, label);
  assert.equal(upstream.length, 0);

  for (const headers of [bearer, { "api-key": token }]) {
    const response = await post(headers);
    assert.equal(response.status, 200);
    assert.match(response.text, /\[DONE\]/);
    assert.doesNotMatch(response.text, /synthetic-provider-key/);
  }
  assert.equal(upstream.length, 2);
  for (const row of upstream) {
    assert.equal(row.url, MIMO_API_BASE + "/chat/completions");
    assert.equal(row.authorization, "Bearer synthetic-provider-key", "only the parent broker adds the key");
  }
  assert.equal(gateway.snapshot().forwarded, 2);

  detach();
  assert.equal((await post(bearer)).status, 403, "a detached session broker receives nothing");
  assert.equal(upstream.length, 2);
  assert.deepEqual(await gateway.close(), { closed: true, activePeers: 0 });
  assert.equal(gateway.snapshot().closed, true);
  assert.throws(() => gateway.attach({ socketPath }), /GATEWAY_CLOSED/);
});

test("a missing system MiMo runtime mints no host descriptor and opens no gateway", async (t) => {
  const home = await exactDirectory("mimo-host-home-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createMimoRuntime({ featureDir, coreDir, home, env: { PATH: '/usr/bin:/bin' } });
  const result = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(result.ok, false);
  assert.equal(result.descriptor, null);
  assert.match(result.reason, /not found/);
  assert.equal(existsSync(path.join(home, ".cache/codex-desktop-dev")), false, "no private root before a verified binary");
  await assert.rejects(runtime.prepareTrustedHostSession({ modelId: MIMO_MODELS[0] }), /ROUTE_UNAVAILABLE/);
  const done = await runtime.shutdown();
  assert.equal(done.confirmedEmpty, true);
  assert.equal(done.trustedHost, undefined);
  assert.equal((await runtime.trustedHostRuntimeDescriptor()).reason, "MIMO_RUNTIME_HELD");
});

test("a MiMo-minted descriptor registers the generic host route and is held when its executable differs", async (t) => {
  const root = await exactDirectory("mimo-host-route-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = path.join(root, "mimo");
  await copyFile(process.execPath, binary);
  await chmod(binary, 0o755);
  const env = mimoTrustedHostEnv({ home: root, root: path.join(root, "private") });
  const dependencyClosureDigest = mimoTrustedHostClosureDigest({ configSha256: "d".repeat(64) });
  const pinned = mintTrustedHostRuntimeDescriptor({ agentKind: "mimo", command: binary,
    args: ["acp", "--pure", "--cwd", path.join(root, "private")], cwd: path.join(root, "private"), env,
    executableSha256: MIMO_CLI_SHA256, dependencyClosureDigest });
  assert.equal(pinned.ok, true, pinned.reason);
  assert.equal(pinned.descriptor.runtimeDigest, hostRetainedRuntimeDigest(pinned.descriptor));
  const routes = createTrustedHostRoutes();
  const held = await registerTrustedHostRuntimeRoute({ routes, descriptor: pinned.descriptor });
  assert.equal(held.ok, false);
  assert.equal(held.state, "held");
  assert.equal(held.reason, "command-digest-mismatch", "a binary other than the pinned MiMo build never becomes ready");
  assert.equal(routes.get(MIMO_TRUSTED_HOST_ROUTE_ID).launchReady, false);
});

// An in-memory MiMo ACP peer, with the runtime seams the adapter consumes.
function hostFixture({ permissionPrompt = false } = {}) {
  const state = { prompts: 0, newSessions: [], prepared: [], closes: [], confined: 0,
    permissionOutcome: null, hostLaunches: [] };
  function peer() {
    const pair = createInMemoryTransportPair();
    const offered = state.models ?? MIMO_MODELS;
    let model = offered[0] + "/high", mode = "build", active = null;
    const config = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
        options: offered.map((id) => ({ value: id + "/high", name: id })) },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
        options: ["build", "plan"].map((value) => ({ value, name: value })) },
    ];
    const reply = (frame, result) => pair.agent.send({ jsonrpc: "2.0", id: frame.id, result });
    const finish = () => {
      pair.agent.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mimo-host",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "host reply" } } } });
      reply(active, { stopReason: "end_turn" });
      active = null;
    };
    pair.agent.onMessage((frame) => {
      if (frame.method === "initialize")
        reply(frame, { protocolVersion: 1, authMethods: [], agentCapabilities: { sessionCapabilities: { close: {} } } });
      if (frame.method === "session/new") {
        state.newSessions.push(structuredClone(frame.params));
        reply(frame, { sessionId: "mimo-host", configOptions: config() });
      }
      if (frame.method === "session/set_config_option") {
        if (frame.params.configId === "model") model = frame.params.value;
        else mode = frame.params.value;
        reply(frame, { configOptions: config() });
      }
      if (frame.method === "session/prompt") {
        state.prompts++;
        active = frame;
        if (permissionPrompt) pair.agent.send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission",
          params: { sessionId: "mimo-host", toolCall: { toolCallId: "bash-1", status: "pending", title: "bash",
            kind: "execute", rawInput: {} }, options: [{ optionId: "once", kind: "allow_once", name: "Allow once" },
            { optionId: "always", kind: "allow_always", name: "Always" },
            { optionId: "reject", kind: "reject_once", name: "Reject" }] } });
        else finish();
      }
      if (frame.id === "perm-1" && frame.result) {
        state.permissionOutcome = frame.result.outcome;
        finish();
      }
      if (frame.method === "session/cancel" && active) { reply(active, { stopReason: "cancelled" }); active = null; }
      if (frame.method === "session/close") reply(frame, {});
    });
    return pair.client;
  }
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, cliVersion: MIMO_CLI_VERSION, runtimeRevision: revision }),
    createConfinedTransport: async (options) => {
      if (!options.discovery) state.confined++;
      const transport = peer();
      transport.reap = async () => { transport.close(); return { status: "CONFIRMED_EMPTY", runRootRemoved: true }; };
      return { transport, confined: true, runtimeRevision: (await runtime.verifyRuntime()).runtimeRevision,
        beginPrompt() {}, endPrompt() {}, stopNewBrokerRequests() {},
        revokeBrokerRequests() {} };
    },
    prepareTrustedHostSession: async (options) => {
      state.prepared.push(options);
      return { usageHome: "/synthetic-private-root", brokerSnapshot: () => ({ requests: 0 }),
        beginPrompt() {}, endPrompt() {}, stopNewBrokerRequests() {}, revokeBrokerRequests() {},
        close: async (closeOptions) => { state.closes.push(closeOptions);
          return { brokerClosed: true, providerEgress: { closed: true }, completeHostScope: false }; } };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const hostTransport = () => {
    const transport = peer();
    transport.reap = async () => { transport.close(); return { status: "CONFIRMED_EMPTY",
      trustedHost: { scope: "owned-process-group", completeHostScope: false } }; };
    return transport;
  };
  return { runtime, state, peer, hostTransport };
}

async function readyAdapter(fixture, createTrustedHostTransport) {
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: fixture.runtime,
    ...(createTrustedHostTransport === undefined ? {} : { createTrustedHostTransport }) });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  return { adapter, selection: { modelId: MIMO_MODELS[0], effortId: "high",
    runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } };
}

test("MiMo advertises host targets only with a host launcher and a broker-capable runtime", async () => {
  const plain = hostFixture();
  const withoutLauncher = await createMimoAdapter({ featureDir, coreDir, runtime: plain.runtime });
  assert.equal(withoutLauncher.trustedHost, false);
  assert.deepEqual(withoutLauncher.trustedHostTargetModes, []);
  await withoutLauncher.shutdown();

  const legacy = hostFixture();
  delete legacy.runtime.prepareTrustedHostSession;
  const withoutBroker = await createMimoAdapter({ featureDir, coreDir, runtime: legacy.runtime,
    createTrustedHostTransport: async () => { throw Error("unreachable"); } });
  assert.equal(withoutBroker.trustedHost, false);
  assert.deepEqual(withoutBroker.trustedHostTargetModes, []);
  await withoutBroker.shutdown();

  const capable = hostFixture();
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: capable.runtime,
    createTrustedHostTransport: async () => { throw Error("unreachable"); } });
  assert.equal(adapter.trustedHost, true);
  assert.deepEqual(adapter.trustedHostTargetModes, [...MIMO_TRUSTED_HOST_TARGET_MODES]);
  await adapter.shutdown();
  await assert.rejects(createMimoAdapter({ featureDir, coreDir, runtime: capable.runtime,
    createTrustedHostTransport: "launcher" }), /host-owned function/);
});

test("a MiMo host selection never falls back to the confined launcher", async (t) => {
  const project = await exactDirectory("mimo-host-project-");
  t.after(() => rm(project, { recursive: true, force: true }));
  const plain = hostFixture();
  const { adapter: noLauncher, selection } = await readyAdapter(plain);
  await assert.rejects(noLauncher.createSession({ childId: "plain", targetMode: "read-only", target: "/workspace",
    projectRoot: project, selection, trustedHost: { selection: opaqueSelection } }), /TRUSTED_HOST_UNAVAILABLE/);
  assert.equal(plain.state.confined, 0);
  assert.equal((await noLauncher.shutdown()).confirmedEmpty, true);

  const f = hostFixture();
  const results = [];
  const reaped = [];
  const { adapter } = await readyAdapter(f, async (params) => { f.state.hostLaunches.push(params); return results.shift(); });
  const base = { targetMode: "read-only", target: "/workspace", projectRoot: project, selection,
    trustedHost: { selection: opaqueSelection } };
  await assert.rejects(adapter.createSession({ ...base, childId: "empty", trustedHost: {} }), /TRUSTED_HOST_UNAVAILABLE/);

  results.push({ ok: false, reason: "selection-expired", detail: null, plan: null });
  await assert.rejects(adapter.createSession({ ...base, childId: "refused" }), (error) =>
    error.code === "MIMO_TRUSTED_HOST_LAUNCH_REFUSED" && error.launchReason === "selection-expired");
  assert.deepEqual(f.state.closes.at(-1), { ownedGroupEmpty: true }, "nothing spawned, so the route stays admissible");

  const startupError = beforeTransportRefusal(Error("fixture overlapping workspace reservation"));
  results.push({ ok: false, reason: "concurrency-refused", plan: null, startupError });
  await assert.rejects(adapter.createSession({ ...base, childId: "unstarted" }),
    (error) => error === startupError && isBeforeTransportRefusal(error));
  assert.deepEqual(f.state.closes.at(-1), { ownedGroupEmpty: true });

  const confinedShaped = createInMemoryTransportPair().client;
  confinedShaped.reap = async () => { reaped.push("confined-shaped"); return { status: "CONFIRMED_EMPTY" }; };
  results.push({ confined: true, transport: confinedShaped });
  await assert.rejects(adapter.createSession({ ...base, childId: "confined-shaped" }), /did not confirm trusted host access/);
  assert.deepEqual(reaped, ["confined-shaped"]);

  results.push({ ok: false, reason: "transport-start-failed", transport: null,
    cleanup: { executionPossible: true, wireCleanup: { status: "UNPROVEN" } } });
  await assert.rejects(adapter.createSession({ ...base, childId: "unproven" }), /transport-start-failed/);
  assert.deepEqual(f.state.closes.at(-1), { ownedGroupEmpty: false }, "a possibly running process holds the route");

  assert.equal(f.state.hostLaunches.length, 4);
  assert.equal(f.state.confined, 0, "no host refusal reached the confined launcher");
  assert.equal(f.state.prompts, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("MiMo host sessions start in the exact workspace for each admitted target", async (t) => {
  const project = await exactDirectory("mimo-host-project-");
  const clone = await exactDirectory("mimo-host-clone-", { git: true });
  t.after(() => Promise.all([project, clone].map((directory) => rm(directory, { recursive: true, force: true }))));
  const f = hostFixture({ permissionPrompt: true });
  const { adapter, selection } = await readyAdapter(f, async (params) => {
    f.state.hostLaunches.push(params);
    return { ok: true, transport: f.hostTransport(), hostAccess };
  });
  const trustedHost = { selection: opaqueSelection };
  const diagnostics = { operation: 'synthetic-grant' };
  const worktree = { lifecycleState: "active", path: clone };
  const proof = { checkoutPath: project, headCommit: "a".repeat(40) };
  const cases = [
    ["read-only", { targetMode: "read-only", target: "/workspace", projectRoot: project }, project],
    ["isolated-worktree", { targetMode: "isolated-worktree", target: clone, worktree, projectRoot: project,
      writerScopeAuthority: { schema: 1, isCurrent: () => true } }, clone],
    ["current-branch", { targetMode: "current-branch", target: project, projectRoot: project,
      checkoutWriterProof: proof, verifyCurrentCheckout: async () => proof }, project],
  ];
  for (const [index, [label, target, cwd]] of cases.entries()) {
    const childId = `host-${label}`;
    const created = await adapter.createSession({ childId, parentTaskId: "task", selection, trustedHost, diagnostics, ...target });
    const launch = f.state.hostLaunches[index];
    assert.equal(launch.trustedHost, trustedHost, label);
    assert.equal(launch.modelId, MIMO_MODELS[0], label);
    assert.equal(launch.effortId, "high", label);
    assert.equal(launch.projectRoot, target.projectRoot, `${label} forwards the project for owner MCP configuration`);
    assert.equal(launch.diagnostics, diagnostics, `${label} forwards selected host diagnostics`);
    assert.deepEqual(launch.workspaceClaim, { targetMode: label, root: cwd }, label);
    assert.doesNotThrow(() => launch.assertTargetCurrent(), label);
    assert.deepEqual(f.state.prepared[index], { childId, modelId: MIMO_MODELS[0], effortId: 'high' }, label);
    assert.equal(f.state.newSessions.at(-1).cwd, cwd, `${label} session cwd is the exact workspace`);
    assert.equal(created.accessMode, "trusted-full-host", label);
    assert.deepEqual(created.hostAccess, hostAccess, label);
    const sent = await adapter.sendMessage({ childId, sessionId: created.sessionId, jobId: created.jobId,
      text: "inspect the host", verifyCurrentCheckout: target.verifyCurrentCheckout });
    assert.equal(sent.turnComplete, true, label);
    assert.equal(sent.messages[0].text, "host reply", label);
    assert.deepEqual(sent.usageArtifact, { agentKind: "mimo", root: "/synthetic-private-root", sessionId: "mimo-host" }, label);
    assert.deepEqual(f.state.permissionOutcome, { outcome: "selected", optionId: "once" }, `${label} answers once`);
    const cancelled = await adapter.cancel({ childId, sessionId: created.sessionId, jobId: sent.nextJobId });
    assert.equal(cancelled.reconciled, true, label);
    assert.deepEqual(cancelled.hostScope, { scope: "owned-process-group", completeHostScope: false,
      descendantsOutsideScope: "not-observed" }, label);
    assert.deepEqual(f.state.closes.at(-1), { ownedGroupEmpty: true }, label);
  }
  assert.equal(f.state.confined, 0);
  await assert.rejects(adapter.createSession({ childId: "no-project", selection, trustedHost,
    targetMode: "read-only", target: "/workspace", projectRoot: null }), /WORKSPACE_REQUIRED/);
  await assert.rejects(adapter.createSession({ childId: "released-clone", selection, trustedHost,
    targetMode: "isolated-worktree", target: clone, worktree: { ...worktree, lifecycleState: "released" },
    writerScopeAuthority: { schema: 1, isCurrent: () => true } }), /EXACT_READ_SELECTION_REQUIRED/);
  await assert.rejects(adapter.createSession({ childId: "missing-dir", selection, trustedHost,
    targetMode: "isolated-worktree", target: path.join(clone, "absent"),
    worktree: { ...worktree, path: path.join(clone, "absent") },
    writerScopeAuthority: { schema: 1, isCurrent: () => true } }), /workspace target changed/);
  await assert.rejects(adapter.createSession({ childId: "shared-git", selection, trustedHost,
    targetMode: "isolated-worktree", target: project, worktree: { ...worktree, path: project },
    writerScopeAuthority: { schema: 1, isCurrent: () => true } }), /INDEPENDENT_GIT_REQUIRED/);
  assert.equal(f.state.hostLaunches.length, cases.length, "an invalid host directory reaches no launcher");
  assert.equal(f.state.prepared.length, cases.length, "nor attaches a provider broker");
  const done = await adapter.shutdown();
  assert.equal(done.confirmedEmpty, true);
  assert.equal(done.trustedHostScopeConfirmed, false, "owned-group cleanup is not whole-host cleanup");
});

test("MiMo host sessions recheck workspace authority before launch and before every prompt", async (t) => {
  const project = await exactDirectory("mimo-host-project-");
  const clone = await exactDirectory("mimo-host-clone-", { git: true });
  t.after(() => Promise.all([project, clone].map((directory) => rm(directory, { recursive: true, force: true }))));
  const f = hostFixture();
  const { adapter, selection } = await readyAdapter(f, async (params) => {
    f.state.hostLaunches.push(params);
    return { ok: true, transport: f.hostTransport(), hostAccess };
  });
  const trustedHost = { selection: opaqueSelection };
  const worktree = { lifecycleState: "active", path: clone };
  await assert.rejects(adapter.createSession({ childId: "stale-clone", selection, trustedHost,
    targetMode: "isolated-worktree", target: clone, worktree,
    writerScopeAuthority: { schema: 1, isCurrent: () => false } }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  assert.equal(f.state.prepared.length, 0, "no broker or process before the writer scope is current");

  let current = true;
  const created = await adapter.createSession({ childId: "scope-flip", selection, trustedHost,
    targetMode: "isolated-worktree", target: clone, worktree,
    writerScopeAuthority: { schema: 1, isCurrent: () => current } });
  current = false;
  await assert.rejects(adapter.sendMessage({ childId: "scope-flip", sessionId: created.sessionId,
    jobId: created.jobId, text: "write" }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  assert.equal(f.state.prompts, 0, "a changed writer scope is refused before the prompt");
  current = true;
  await rename(clone, clone + '-original'); await mkdir(clone);
  assert.throws(() => f.state.hostLaunches[0].assertTargetCurrent(), /workspace target changed/);
  await rm(clone, { recursive: true }); await rename(clone + '-original', clone);

  const proof = { checkoutPath: project, headCommit: "a".repeat(40) };
  const sessionsBefore = f.state.newSessions.length;
  let checks = 0;
  await assert.rejects(adapter.createSession({ childId: "stale-checkout", selection, trustedHost,
    targetMode: "current-branch", target: project, projectRoot: project, checkoutWriterProof: proof,
    verifyCurrentCheckout: async () => ++checks === 1 ? proof : { ...proof, headCommit: "b".repeat(40) } }),
  /CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED/);
  assert.equal(f.state.hostLaunches.length, 2);
  assert.equal(f.state.newSessions.length, sessionsBefore, "a changed checkout is refused before ACP session creation");
  assert.equal(f.state.prompts, 0);
  await adapter.shutdown();
});

test("an ordinary MiMo session keeps its confined launcher with a host launcher injected", async () => {
  const f = hostFixture();
  const { adapter, selection } = await readyAdapter(f, async () => { throw Error("host launch reached"); });
  const created = await adapter.createSession({ childId: "ordinary", targetMode: "read-only", target: "/workspace", selection });
  assert.equal(created.accessMode, undefined);
  assert.equal(f.state.confined, 1);
  assert.equal(f.state.prepared.length, 0);
  assert.equal(f.state.newSessions.at(-1).cwd, "/workspace");
  const sent = await adapter.sendMessage({ childId: "ordinary", ...created, text: "read" });
  assert.equal(sent.turnComplete, true);
  const cancelled = await adapter.cancel({ childId: "ordinary", sessionId: created.sessionId, jobId: sent.nextJobId });
  assert.equal(cancelled.reconciled, true);
  assert.equal(cancelled.hostScope, undefined);
  const done = await adapter.shutdown();
  assert.equal(done.confirmedEmpty, true);
  assert.equal(done.trustedHostScopeConfirmed, undefined);
});

test("a selected MiMo host session runs the retained runtime as the desktop user over real stdio", async (t) => {
  if (process.platform !== "linux" || typeof process.getuid !== "function") {
    t.skip("the trusted-host launcher observes Linux /proc identities");
    return;
  }
  const root = await exactDirectory("mimo-trusted-host-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const clone = path.join(root, "clone");
  await mkdir(path.join(clone, ".git"), { recursive: true });
  const privateRoot = path.join(root, "private");
  await mkdir(privateRoot);
  // Launcher-level fixture only: a user-owned copy of the test runner's Node
  // stands in for the retained executable. The production descriptor is
  // pinned to the Desktop-owned MiMo build by the route test above.
  const node = path.join(root, "retained-node");
  await copyFile(process.execPath, node);
  await chmod(node, 0o755);
  const sentinel = path.join(root, "host-sentinel.json");
  const wire = MIMO_MODELS[0] + "/high";
  const script = String.raw`
    const fs = require("node:fs");
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
    const state = { model: ${JSON.stringify(wire)}, mode: "build" };
    let newSession = null;
    const options = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: state.model,
        options: ${JSON.stringify(MIMO_MODELS.map((id) => ({ value: id + "/high", name: id })))} },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode,
        options: [{ value: "build", name: "build" }, { value: "plan", name: "plan" }] },
    ];
    rl.on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.method === "initialize") send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1,
        authMethods: [], agentCapabilities: { sessionCapabilities: { close: {} } } } });
      else if (frame.method === "session/new") {
        newSession = frame.params;
        send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "mimo-real-host", configOptions: options() } });
      } else if (frame.method === "session/set_config_option") {
        state[frame.params.configId] = frame.params.value;
        send({ jsonrpc: "2.0", id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === "session/prompt") {
        fs.writeFileSync(process.env.MIMO_HOST_SENTINEL, JSON.stringify({ uid: process.getuid(),
          sessionCwd: newSession.cwd, processCwd: process.cwd(), env: process.env }));
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mimo-real-host",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mimo host ok" } } } });
        send({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      } else if (frame.method === "session/close") send({ jsonrpc: "2.0", id: frame.id, result: {} });
    });
    process.stdin.on("end", () => process.exit(0));
  `;
  const env = { ...mimoTrustedHostEnv({ home: root, root: privateRoot }), MIMO_HOST_SENTINEL: sentinel };
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: "mimo", command: node, args: ["-e", script],
    cwd: privateRoot, env, executableSha256: createHash("sha256").update(await readFile(node)).digest("hex"),
    dependencyClosureDigest: mimoTrustedHostClosureDigest({ configSha256: "d".repeat(64) }) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  assert.equal(registered.route.routeId, MIMO_TRUSTED_HOST_ROUTE_ID);
  const agentConfig = { kind: "mimo", modelId: MIMO_MODELS[0], effortId: "high" };
  const grant = { active: true, taskId: "mimo-task", turnId: "mimo-turn", ownerEpoch: 1, agentConfigs: [agentConfig] };
  const selected = createTrustedHostSelection({ currentGrant: () => grant, route: routes.get(MIMO_TRUSTED_HOST_ROUTE_ID),
    agentConfig, osUid: process.getuid(), bootId: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() });
  assert.equal(selected.ok, true, selected.reason);

  const f = hostFixture();
  const activeRegistry = createTrustedHostActiveRegistry();
  let hostLaunches = 0;
  const { adapter, selection } = await readyAdapter(f, async ({ trustedHost, childId, workspaceClaim, assertTargetCurrent }) => {
    hostLaunches++;
    return createTrustedHostTransportForSelection({ selection: trustedHost?.selection, routes, sessionId: childId,
      StdioJsonRpcTransport, workspaceClaim, activeRegistry, assertSelectionCurrent: assertTargetCurrent,
      readyTimeoutMs: 10_000 });
  });
  t.after(() => adapter.shutdown());
  const trustedHost = Object.freeze({ selection: selected.selection });
  const worktree = { lifecycleState: "active", path: clone };
  const created = await adapter.createSession({ childId: "mimo-real-host-child", parentTaskId: "mimo-task",
    targetMode: "isolated-worktree", target: clone, worktree, selection, trustedHost,
    writerScopeAuthority: { schema: 1, isCurrent: () => true } });
  assert.equal(created.accessMode, "trusted-full-host");
  assert.equal(created.hostAccess.runHostCommands, true);
  const sent = await adapter.sendMessage({ childId: "mimo-real-host-child", sessionId: created.sessionId,
    jobId: created.jobId, text: "return provider-free host evidence" });
  assert.equal(sent.turnComplete, true);
  assert.equal(sent.messages[0].text, "mimo host ok");
  const observed = JSON.parse(await readFile(sentinel, "utf8"));
  assert.equal(observed.uid, process.getuid());
  assert.equal(observed.sessionCwd, clone, "the ACP session starts in the exact clone");
  assert.equal(observed.processCwd, privateRoot);
  assert.equal(observed.env.XDG_DATA_HOME, path.join(privateRoot, ".local/share"));
  assert.equal(observed.env.HOME, root);
  for (const key of Object.keys(observed.env)) assert.doesNotMatch(key, /KEY|TOKEN|SECRET|PROXY|AUTH/i);
  const cancelled = await adapter.cancel({ childId: "mimo-real-host-child", sessionId: created.sessionId,
    jobId: sent.nextJobId });
  assert.equal(cancelled.reconciled, true, "the owned process group was observed empty");
  assert.equal(cancelled.hostScope.completeHostScope, false);
  assert.deepEqual(f.state.closes.at(-1), { ownedGroupEmpty: true });

  selected.selection.revoke("fixture revocation");
  await assert.rejects(adapter.createSession({ childId: "mimo-after-revoke", parentTaskId: "mimo-task",
    targetMode: "isolated-worktree", target: clone, worktree, selection, trustedHost,
    writerScopeAuthority: { schema: 1, isCurrent: () => true } }), (error) =>
    error.code === "ACP_TRUSTED_HOST_SELECTION_RETIRED" &&
    ["selection-not-ready", "grant-revoked"].includes(error.launchReason));
  assert.equal(hostLaunches, 2);
  assert.equal(f.state.confined, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("MiMo rebuilds idle hostState on fresh descriptor refresh after upgrade without breaking active sessions", async (t) => {
  // Short names keep the broker socket below the Unix path limit.
  const root = await exactDirectory("mu-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  const home = path.join(root, "home");
  await mkdir(binDir, { mode: 0o755 });
  await mkdir(path.join(home, ".local/share/mimocode"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(home, ".local/share/mimocode/auth.json"), JSON.stringify({
    xiaomi: { type: "api", metadata: { base_url: MIMO_API_BASE }, key: "synthetic-provider-key" },
  }), { mode: 0o600 });
  const binary = path.join(binDir, "mimo");
  const catalogLine = `${MIMO_MODELS[0]}\n${JSON.stringify({ providerID: "xiaomi", id: MIMO_MODELS[0].split("/")[1],
    name: "MiMo", variants: { high: { reasoningEffort: "high" } } })}\n`;
  const scriptFor = (version, tag) => `#!/bin/sh\n# ${tag}\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nprintf %s '${catalogLine.replaceAll("'", "'\\''")}'\n`;
  await writeFile(binary, scriptFor("0.1.16", "v1"), { mode: 0o700 });
  const runtime = createMimoRuntime({ featureDir, coreDir, home, env: { PATH: `${binDir}:/usr/bin:/bin` } });
  t.after(() => runtime.shutdown().catch(() => {}));
  const first = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  if (!first.ok && /not found|sandbox/i.test(first.reason ?? "")) {
    t.skip(`MiMo sandbox prerequisites unavailable: ${first.reason}`);
    return;
  }
  assert.equal(first.ok, true, first.reason);
  const firstRuntime = await runtime.verifyRuntime();
  assert.equal(firstRuntime.eligible, true, firstRuntime.reason);

  // Replace the CLI executable on disk inside the 30s cache window.
  assert.equal((await runtime.verifyRuntime()).runtimeDigest, firstRuntime.runtimeDigest,
    "non-fresh verifyRuntime reuses cached metadata while binary on disk matches");
  await writeFile(binary, scriptFor("0.1.17", "v2"), { mode: 0o700 });
  assert.equal((await runtime.verifyRuntime()).reason, "MIMO_EXECUTABLE_IDENTITY_CHANGED",
    "non-fresh verifyRuntime fails closed against cached sha256 when binary changes on disk");
  assert.equal((await runtime.verifyRuntime({ fresh: true })).runtimeRevision !== firstRuntime.runtimeRevision, true,
    "fresh verifyRuntime observes the upgraded binary immediately");
  assert.equal((await runtime.trustedHostRuntimeDescriptor({ fresh: false })).reason, "MIMO_EXECUTABLE_IDENTITY_CHANGED",
    "non-fresh descriptor does not silently rebuild pinned hostState");
  const rebuilt = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(rebuilt.ok, true, rebuilt.reason);
  assert.notEqual(rebuilt.descriptor.runtimeDigest, first.descriptor.runtimeDigest);
  assert.equal(existsSync(first.descriptor.cwd), false, "prior idle host root is cleaned up on rebuild");

  // While an active session holds hostState, fresh refresh refuses teardown.
  const activeSession = await runtime.prepareTrustedHostSession({ modelId: MIMO_MODELS[0], effortId: "high" });
  await writeFile(binary, scriptFor("0.1.18", "v3"), { mode: 0o700 });
  const blocked = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "MIMO_EXECUTABLE_IDENTITY_CHANGED");
  assert.equal(existsSync(activeSession.usageHome), true, "active host root stays intact until release");
  await activeSession.close({ ownedGroupEmpty: true });
  const afterClose = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(afterClose.ok, true, afterClose.reason);
  assert.notEqual(afterClose.descriptor.runtimeDigest, rebuilt.descriptor.runtimeDigest);
});

test("a MiMo session is not prompted after its installed runtime changes", async (t) => {
  for (const host of [false, true]) {
    const f = hostFixture(), project = await exactDirectory("mimo-host-project-");
    t.after(() => rm(project, { recursive: true, force: true }));
    const { adapter, selection } = await readyAdapter(f, async () => ({ ok: true, transport: f.hostTransport(), hostAccess }));
    const created = await adapter.createSession({ childId: "drift", selection, targetMode: "read-only", target: "/workspace",
      ...(host ? { projectRoot: project, trustedHost: { selection: opaqueSelection } } : {}) });
    const verify = f.runtime.verifyRuntime;
    await assertRuntimeChangeStopsSession(adapter, { childId: "drift", ...created }, { prompts: () => f.state.prompts,
      change: (runtimeRevision) => { f.runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision }); } });
    await adapter.shutdown();
  }
});

test("a MiMo host session waits for a running refresh and starts only on the launch it verified", async (t) => {
  const root = await exactDirectory("mr-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin"), home = path.join(root, "home"), binary = path.join(binDir, "mimo");
  await mkdir(binDir, { mode: 0o755 });
  await mkdir(path.join(home, ".local/share/mimocode"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(home, ".local/share/mimocode/auth.json"), JSON.stringify({
    xiaomi: { type: "api", metadata: { base_url: MIMO_API_BASE }, key: "synthetic-provider-key" },
  }), { mode: 0o600 });
  const catalogLine = `${MIMO_MODELS[0]}\n${JSON.stringify({ providerID: "xiaomi", id: MIMO_MODELS[0].split("/")[1],
    name: "MiMo", variants: { high: { reasoningEffort: "high" } } })}\n`;
  const install = (version) => writeFile(binary,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nprintf %s '${catalogLine}'\n`, { mode: 0o700 });
  await install("0.1.16");
  const runtime = createMimoRuntime({ featureDir, coreDir, home, env: { PATH: `${binDir}:/usr/bin:/bin` } });
  // Whatever fails below, no open session may keep this process alive.
  const opened = new Set();
  t.after(() => Promise.all([...opened].map((session) => session.close({ ownedGroupEmpty: true }).catch(() => {})))
    .then(() => runtime.shutdown()).catch(() => {}));
  const first = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  if (!first.ok && /not found|sandbox/i.test(first.reason ?? "")) return t.skip("MiMo sandbox prerequisites unavailable");
  assert.equal(first.ok, true, first.reason);
  const prepare = async () => {
    const session = await runtime.prepareTrustedHostSession({ modelId: MIMO_MODELS[0], effortId: "high" });
    opened.add(session);
    return session;
  };

  // Unchanged installation: the session starts once the refresh has verified it.
  const unchanged = runtime.trustedHostRuntimeDescriptor({ fresh: true });
  const session = await prepare();
  assert.equal((await unchanged).descriptor.runtimeDigest === first.descriptor.runtimeDigest, true);
  assert.equal(session.usageHome === first.descriptor.cwd, true);
  await session.close({ ownedGroupEmpty: true });

  // Two waiting sessions still cannot share the single host route.
  const shared = runtime.trustedHostRuntimeDescriptor({ fresh: true });
  const results = await Promise.allSettled([prepare(), prepare()]);
  await shared;
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  assert.match(results.find((result) => result.status === "rejected").reason.message, /MIMO_TRUSTED_HOST_BUSY/);
  await results.find((result) => result.status === "fulfilled").value.close({ ownedGroupEmpty: true });

  // The wait is bounded, and giving up leaves the route usable.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = runtime.trustedHostRuntimeDescriptor({ fresh: true });
  const bounded = assert.rejects(prepare(), /MIMO_TRUSTED_HOST_BUSY/);
  t.mock.timers.tick(10_000);
  await bounded;
  t.mock.timers.reset();
  assert.equal((await slow).ok, true);

  // An upgrade found by the refresh is a different launch and is never used.
  await install("0.1.17");
  const upgraded = runtime.trustedHostRuntimeDescriptor({ fresh: true });
  await assert.rejects(prepare(), /MIMO_TRUSTED_HOST_CLOSURE_CHANGED/);
  const rebuilt = await upgraded;
  assert.equal(rebuilt.ok, true, rebuilt.reason);
  assert.equal(rebuilt.descriptor.runtimeDigest === first.descriptor.runtimeDigest, false);
  await (await prepare()).close({ ownedGroupEmpty: true });

  // A refresh that fails leaves nothing to start.
  await rm(binary);
  const failed = runtime.trustedHostRuntimeDescriptor({ fresh: true });
  await assert.rejects(prepare());
  assert.equal((await failed).ok, false);
});

test("a MiMo refresh never publishes models from an older runtime or over a newer refresh", async (t) => {
  const f = hostFixture();
  let current = revision, onDiscovery = null;
  f.runtime.verifyRuntime = async () => ({ eligible: true, cliVersion: MIMO_CLI_VERSION, runtimeRevision: current });
  const launch = f.runtime.createConfinedTransport;
  f.runtime.createConfinedTransport = async (options) => {
    const launched = await launch(options);
    if (options.discovery) await onDiscovery?.();
    return launched;
  };
  const { adapter } = await readyAdapter(f);
  t.after(() => adapter.shutdown());
  onDiscovery = async () => { onDiscovery = null; current = "2".repeat(64); await adapter.readinessCheck({ fresh: true }); };
  assert.equal((await adapter.discoverModelOptions()).refreshed, false);
  assert.equal((await adapter.readinessCheck()).eligible, false);

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  onDiscovery = () => { onDiscovery = null; return held; };
  const older = adapter.discoverModelOptions();
  while (onDiscovery !== null) await new Promise(setImmediate);
  f.state.models = MIMO_MODELS.slice(1);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  release();
  await older;
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map((model) => model.id), MIMO_MODELS.slice(1));
});

test("MiMo publishes models only under the runtime its discovery launched", async (t) => {
  const f = hostFixture();
  const updated = "2".repeat(64);
  let current = revision, launchedBy = null;
  f.runtime.verifyRuntime = async () => ({ eligible: true, cliVersion: MIMO_CLI_VERSION, runtimeRevision: current });
  const launch = f.runtime.createConfinedTransport;
  f.runtime.createConfinedTransport = async (options) => (launchedBy ?? launch)(options);
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  t.after(() => adapter.shutdown());

  // The update lands after the adapter's check and only the launcher sees it.
  f.state.models = MIMO_MODELS.slice(1);
  launchedBy = (options) => { current = updated; return launch(options); };
  assert.equal((await adapter.discoverModelOptions()).refreshed, false);
  current = revision;
  const older = await adapter.readinessCheck();
  assert.equal(older.runtimeRevision, revision);
  assert.equal(older.eligible, false, "the older runtime never shows the newer runtime's models");

  // A launch that cannot say what it ran proves nothing about its models.
  launchedBy = async (options) => { const { runtimeRevision, ...launched } = await launch(options); return launched; };
  assert.equal((await adapter.discoverModelOptions()).refreshed, false);

  launchedBy = null;
  current = updated;
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const newer = await adapter.readinessCheck();
  assert.equal(newer.runtimeRevision, updated);
  assert.deepEqual(newer.modelOptions.map((model) => model.id), MIMO_MODELS.slice(1));
});

test("MiMo drops a starting session only when a refresh withdraws its model or runtime", async () => {
  for (const [change, opens] of [
    [(f) => { f.state.models = MIMO_MODELS.slice(0, -1); }, true],
    [(f) => { f.state.models = MIMO_MODELS.slice(1); }, false],
    [(f) => { f.current = "2".repeat(64); }, false],
  ]) {
    const f = hostFixture();
    f.current = revision;
    f.runtime.verifyRuntime = async () => ({ eligible: true, cliVersion: MIMO_CLI_VERSION, runtimeRevision: f.current });
    const launch = f.runtime.createConfinedTransport;
    let racing = false;
    f.runtime.createConfinedTransport = async (options) => {
      const launched = await launch(options);
      if (racing && !options.discovery) {
        change(f);
        assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      }
      return launched;
    };
    const { adapter, selection } = await readyAdapter(f);
    try {
      racing = true;
      const opening = adapter.createSession({ childId: "racing", targetMode: "read-only", target: "/workspace", selection });
      if (opens) assert.equal(typeof (await opening).sessionId, "string");
      else await assert.rejects(opening, /MIMO_EXACT_READ_SELECTION_REQUIRED/);
      assert.equal(f.state.prompts, 0);
    } finally { await adapter.shutdown(); }
  }
});

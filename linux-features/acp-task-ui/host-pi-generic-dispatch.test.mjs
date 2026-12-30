import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createGenericPiProviderDescriptor,
  discoverInstalledPiProviders,
  discoverInstalledPiProvidersSync,
  isValidPiProviderId,
  parseHttpsAuthority,
  resolveApiKeyMaterial,
  resolvePiProvider,
} from "./host-pi-api-key-providers.mjs";
import { createPiApiKeyCandidateRuntime, piProductionOutputTokens } from "./host-pi-api-key-runtime.mjs";
import { projectPiApiKeyCredential } from "./host-pi-api-key-auth.mjs";
import { startPiApiKeyConnectProxy } from "./host-pi-api-key-connect-proxy.mjs";
import { verifyPiTrustedHostPreflight } from "./host-pi-trusted-host.mjs";
import { createPiProviderCatalog } from "./host-pi-provider-catalog.mjs";
import {
  createPiApiKeyReadOnlyAdapter,
  createPiExtendedMultiReadOnlyAdapter,
} from "./host-pi-api-key-adapter.mjs";

const featureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureRoot, "../..");
const revision = "b".repeat(64);

async function stageCore({ modelIds = ["local-ai/local-chat"], effortIds = ["default"] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-generic-dispatch-test-"));
  await mkdir(path.join(root, "acp"));
  for (const relative of [
    "evidence.mjs",
    "protocol-v1.mjs",
    "muse-approval-policy.mjs",
    "schema-v1-validator.mjs",
    "verify-schema-pin.mjs",
    "schema-pin.json",
    "schema/v1/meta.json",
    "schema/v1/schema.json",
  ]) {
    const destination = path.join(root, "acp", relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(repositoryRoot, "scripts/acp", relative), destination);
  }
  await writeFile(
    path.join(root, "acp/core.mjs"),
    `
    export { appendSessionUpdate } from ${JSON.stringify(new URL("../../scripts/acp/core.mjs", import.meta.url).href)};
    export class AcpControlCore {
      constructor(options) { this.onUpdate = options.onSessionUpdate; this.index = 0; }
      async initialize() {}
      async createSession() {
        this.job = { jobId: "job-0", sessionId: "session-0",
          configSelections: [
            { id: "model", type: "select", currentValue: null,
              options: ${JSON.stringify(modelIds.map((value) => ({ value })))} },
            { id: "thought_level", type: "select", currentValue: null,
              options: ${JSON.stringify(effortIds.map((value) => ({ value })))} },
          ] };
        return this.job;
      }
      async resumeSession() {
        this.job = { jobId: "job-0", sessionId: "session-0",
          configSelections: [
            { id: "model", type: "select", currentValue: null,
              options: ${JSON.stringify(modelIds.map((value) => ({ value })))} },
            { id: "thought_level", type: "select", currentValue: null,
              options: ${JSON.stringify(effortIds.map((value) => ({ value })))} },
          ] };
        return this.job;
      }
      async setConfigOption(_jobId, id, value) {
        this.job.configSelections.find((entry) => entry.id === id).currentValue = value;
        return this.job;
      }
      observe() { return this.job; }
      async prompt(jobId) {
        return { outcome: "SUCCEEDED", completeness: "COMPLETE", admissible: true };
      }
      continueSession() {
        this.index += 1;
        this.job = { ...this.job, jobId: "job-" + this.index };
        return this.job;
      }
      async release() { return { released: true }; }
      shutdown() {}
    }
  `
  );
  return root;
}

test("Pi generic provider validation and authority parsing fail closed on unsafe inputs", () => {
  assert.equal(isValidPiProviderId("my-provider"), true);
  assert.equal(isValidPiProviderId("Provider_123"), true);
  assert.equal(isValidPiProviderId(""), false);
  assert.equal(isValidPiProviderId("../evil"), false);
  assert.equal(isValidPiProviderId("evil/path"), false);
  assert.equal(isValidPiProviderId("a".repeat(65)), false);

  assert.equal(parseHttpsAuthority("https://api.example.com/v1"), "api.example.com:443");
  assert.equal(parseHttpsAuthority("https://api.example.com:8443/v1"), "api.example.com:8443");
  assert.equal(parseHttpsAuthority("http://api.example.com/v1"), null); // insecure HTTP rejected
  assert.equal(parseHttpsAuthority("https://user:pass@api.example.com/v1"), null); // userinfo rejected
  assert.equal(parseHttpsAuthority("https://api.example.com?query=1"), null); // query rejected
  assert.equal(parseHttpsAuthority("https://api.example.com#hash"), null); // hash rejected
  assert.equal(parseHttpsAuthority("not-a-url"), null);
});

test("Pi generic provider discovery discovers valid configured providers and fails closed on unsupported auth/transport", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-generic-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  const authData = {
    "my-custom": { type: "api_key", key: "literal-secret-token" },
    "bad-cmd": { type: "api_key", key: "!cat /etc/passwd" },
    "bad-env": { type: "api_key", key: "$SECRET_KEY" },
    "bad-http": { type: "api_key", key: "some-key" },
    "deepseek": { type: "api_key", key: "deepseek-literal-key" },
  };
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify(authData), { mode: 0o600 });

  const modelsData = {
    providers: {
      "my-custom": {
        baseUrl: "https://api.custom-ai.org:8443/v1",
        api: "openai-completions",
        models: [{ id: "custom-large", name: "Custom Large" }],
      },
      "bad-http": {
        baseUrl: "http://insecure-ai.org/v1",
      },
      "deepseek": {
        baseUrl: "https://api.deepseek.com/v1",
      },
    },
  };
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify(modelsData), { mode: 0o600 });

  const discovered = await discoverInstalledPiProviders(home);
  const discoveredSync = discoverInstalledPiProvidersSync(home);
  assert.deepEqual(discovered, discoveredSync);

  const custom = discovered.find((p) => p.id === "my-custom");
  assert.ok(custom, "my-custom provider was discovered");
  assert.equal(custom.authority, "api.custom-ai.org:8443");
  assert.equal(custom.roleId, "pi-generic-my-custom-api-key-readonly-contributor");
  assert.equal(custom.worktreeRoleId, "pi-generic-my-custom-worktree-contributor");
  assert.equal(custom.socketName, "pi-my-custom.sock");

  // Check that static deepseek was preserved
  const deepseek = discovered.find((p) => p.id === "deepseek");
  assert.ok(deepseek);
  assert.equal(deepseek.authority, "api.deepseek.com:443");

  // Check that unsupported providers failed closed
  assert.equal(discovered.some((p) => p.id === "bad-cmd"), false);
  assert.equal(discovered.some((p) => p.id === "bad-env"), false);
  assert.equal(discovered.some((p) => p.id === "bad-http"), false);

  // Credential non-exposure: secret literal keys must not appear in descriptors
  const serialized = JSON.stringify(discovered);
  assert.doesNotMatch(serialized, /literal-secret-token/);
  assert.doesNotMatch(serialized, /deepseek-literal-key/);
  assert.doesNotMatch(serialized, /cat \/etc\/passwd/);
});

test("Pi discovers auth-only built-in provider via models-store authority without models.json baseUrl", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-builtin-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({
    "acme-builtin": { type: "api_key", key: "fixture-builtin-key" },
    "acme-mismatch": { type: "api_key", key: "fixture-mismatch-key" },
    "acme-insecure": { type: "api_key", key: "fixture-insecure-key" },
    "acme-nostore": { type: "api_key", key: "fixture-nostore-key" },
  }), { mode: 0o600 });
  // No baseUrl for builtins in models.json: Pi knows the endpoint internally.
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "acme-insecure": { baseUrl: "http://insecure.example/v1" },
    },
  }), { mode: 0o600 });
  await writeFile(path.join(agentDir, "models-store.json"), JSON.stringify({
    "acme-builtin": { checkedAt: 1, models: [
      { id: "model-a", provider: "acme-builtin", baseUrl: "https://api.acme.example/v1" },
      { id: "model-b", provider: "acme-builtin", baseUrl: "https://api.acme.example/v1" },
    ] },
    "acme-mismatch": { checkedAt: 1, models: [
      { id: "model-a", provider: "other-provider", baseUrl: "https://api.acme.example/v1" },
    ] },
    "acme-insecure": { checkedAt: 1, models: [
      { id: "model-a", provider: "acme-insecure", baseUrl: "https://api.acme.example/v1" },
    ] },
  }), { mode: 0o600 });
  const discovered = await discoverInstalledPiProviders(home);
  const discoveredSync = discoverInstalledPiProvidersSync(home);
  assert.deepEqual(discovered, discoveredSync);
  const builtin = discovered.find((p) => p.id === "acme-builtin");
  assert.ok(builtin, "auth-only built-in is discovered via store authority");
  assert.equal(builtin.authority, "api.acme.example:443");
  assert.equal(builtin.roleId, "pi-generic-acme-builtin-api-key-readonly-contributor");
  // A provider with a mismatched store entry fails closed.
  assert.equal(discovered.some((p) => p.id === "acme-mismatch"), false);
  // An insecure models.json override fails closed even when the store is valid.
  assert.equal(discovered.some((p) => p.id === "acme-insecure"), false);
  // A provider with no store entry and no baseUrl fails closed.
  assert.equal(discovered.some((p) => p.id === "acme-nostore"), false);
  const serialized = JSON.stringify(discovered);
  assert.doesNotMatch(serialized, /fixture-builtin-key/);
  assert.doesNotMatch(serialized, /fixture-mismatch-key/);
});

test("Pi generic provider credential projection projects literal key and protects confidentiality", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-gen-auth-src-"));
  const runRoot = await mkdtemp(path.join(os.tmpdir(), "pi-gen-auth-run-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(runRoot, { recursive: true, force: true });
  });

  const authFile = path.join(root, "auth.json");
  await writeFile(
    authFile,
    JSON.stringify({
      "generic-ai": { type: "api_key", key: "super-secret-key-12345" },
      "bad-cmd": { type: "api_key", key: "!echo leaked" },
    }),
    { mode: 0o600 }
  );

  const projected = await projectPiApiKeyCredential({
    authFile,
    runRoot,
    providerId: "generic-ai",
  });
  assert.equal(projected.providerId, "generic-ai");
  assert.equal(projected.authType, "api_key");

  const projectedContent = JSON.parse(await readFile(projected.destination, "utf8"));
  assert.deepEqual(projectedContent, {
    "generic-ai": { type: "api_key", key: "super-secret-key-12345" },
  });
  const fileStat = await stat(projected.destination);
  assert.equal(fileStat.mode & 0o077, 0);

  // Rejection without exposing secrets
  await assert.rejects(
    projectPiApiKeyCredential({ authFile, runRoot, providerId: "bad-cmd" }),
    (err) => {
      assert.match(err.message, /literal API key/);
      assert.doesNotMatch(err.message, /echo leaked/);
      return true;
    }
  );
});

test("Pi generic CONNECT proxy tunnels only configured HTTPS authority and cleans up exactly", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-gen-proxy-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const socketPath = path.join(root, "bridge.sock");
  let dialedTarget = null;
  const mockConnect = (options) => {
    dialedTarget = options;
    const socket = new net.Socket();
    process.nextTick(() => socket.emit("connect"));
    return socket;
  };

  const proxy = await startPiApiKeyConnectProxy({
    socketPath,
    providerId: "generic-ai",
    authority: "api.custom-ai.org:8443",
    connectUpstream: mockConnect,
  });

  // Client connects to proxy Unix socket
  const client = net.connect(socketPath);
  await new Promise((resolve) => client.once("connect", resolve));

  // Request matching authority
  client.write("CONNECT api.custom-ai.org:8443 HTTP/1.1\r\n\r\n");
  const response = await new Promise((resolve) => {
    client.once("data", (chunk) => resolve(chunk.toString("utf8")));
  });
  assert.match(response, /200 Connection Established/);
  assert.equal(dialedTarget.host, "api.custom-ai.org");
  assert.equal(dialedTarget.port, 8443);
  client.destroy();

  // Client connects and requests mismatched authority -> 403 Forbidden
  const client2 = net.connect(socketPath);
  await new Promise((resolve) => client2.once("connect", resolve));
  client2.write("CONNECT evil.attacker.invalid:443 HTTP/1.1\r\n\r\n");
  const forbiddenResponse = await new Promise((resolve) => {
    client2.once("data", (chunk) => resolve(chunk.toString("utf8")));
  });
  assert.match(forbiddenResponse, /403 Forbidden/);
  client2.destroy();

  // Snapshot verifies authority
  const snapshot = proxy.snapshot();
  assert.equal(snapshot.connectAuthority, "api.custom-ai.org:8443");
  assert.equal(snapshot.acceptedConnections, 1);
  assert.equal(snapshot.rejectedAuthorities, 1);

  // Exact cleanup
  const cleanup = await proxy.close();
  assert.equal(cleanup.closed, true);
  assert.equal(cleanup.socketRemoved, true);
});

test("Pi generic trusted-host preflight verifies matching endpoint and fails closed on invalid config", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-gen-trusted-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  const authFile = path.join(agentDir, "auth.json");
  const modelsFile = path.join(agentDir, "models.json");

  await writeFile(
    authFile,
    JSON.stringify({
      "generic-provider": { type: "api_key", key: "valid-key-999" },
    }),
    { mode: 0o600 }
  );

  await writeFile(
    modelsFile,
    JSON.stringify({
      providers: {
        "generic-provider": { baseUrl: "https://api.approved-generic.org/v1" },
      },
    }),
    { mode: 0o600 }
  );

  // Preflight succeeds for generic provider with matching authority
  const preflight = await verifyPiTrustedHostPreflight({
    home,
    providerId: "generic-provider",
    authority: "api.approved-generic.org:443",
  });
  assert.equal(preflight.ok, true);
  assert.equal(preflight.verified, "owner-account-and-provider-endpoints");

  // Preflight fails if baseUrl points to an attacker URL
  await writeFile(
    modelsFile,
    JSON.stringify({
      providers: {
        "generic-provider": { baseUrl: "https://attacker.invalid/v1" },
      },
    }),
    { mode: 0o600 }
  );
  const attackerPreflight = await verifyPiTrustedHostPreflight({
    home,
    providerId: "generic-provider",
    authority: "api.approved-generic.org:443",
  });
  assert.equal(attackerPreflight.ok, false);
  assert.doesNotMatch(JSON.stringify(attackerPreflight), /valid-key-999|attacker\.invalid/);

  // Preflight fails if key is command-backed
  await writeFile(
    authFile,
    JSON.stringify({
      "generic-provider": { type: "api_key", key: "!exploit-cmd" },
    }),
    { mode: 0o600 }
  );
  const commandPreflight = await verifyPiTrustedHostPreflight({
    home,
    providerId: "generic-provider",
    authority: "api.approved-generic.org:443",
  });
  assert.equal(commandPreflight.ok, false);
  assert.doesNotMatch(JSON.stringify(commandPreflight), /exploit-cmd/);
});

test("Pi extended multi adapter dynamically discovers installed generic provider and creates session", async (t) => {
  const featureDir = await stageCore();
  const ownerHome = await mkdtemp(path.join(os.tmpdir(), "pi-gen-owner-home-"));
  t.after(async () => {
    await rm(featureDir, { recursive: true, force: true });
    await rm(ownerHome, { recursive: true, force: true });
  });

  const agentDir = path.join(ownerHome, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      "local-ai": { type: "api_key", key: "local-secret-key" },
    }),
    { mode: 0o600 }
  );

  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "local-ai": {
          baseUrl: "https://api.local-ai.org:8443/v1",
          api: "openai-completions",
          models: [{ id: "local-chat", name: "Local Chat" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  const stagedRole = createGenericPiProviderDescriptor("local-ai", {
    baseUrl: "https://api.local-ai.org:8443/v1",
  });

  let sessionCreatedWith = null;
  const mockRuntime = {
    verifyRuntime: async () => ({
      eligible: true,
      adapterVersion: "0.0.34",
      cliVersion: "1.5.2",
      providerId: "local-ai",
      roleId: stagedRole.roleId,
      runtimeIdentityVerified: true,
      confinementVerified: true,
      providerEgressVerified: true,
      runtimeRevision: revision,
    }),
    probeModelOptions: async () => ({
      providerId: "local-ai",
      modelOptions: [
        {
          id: "local-ai/local-chat",
          label: "Local Chat",
          effortOptions: [{ id: "default", label: "Default" }],
        },
      ],
      acpConfigEchoVerified: true,
      cleanupComplete: true,
      providerEgress: {
        total: 0,
        acceptedConnections: 0,
        rejectedAuthorities: 0,
        connectAuthority: stagedRole.authority,
        closed: true,
        socketRemoved: true,
      },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      runtimeRevision: revision,
    }),
    createConfinedInstance: async (args) => {
      sessionCreatedWith = args;
      return {
        transport: {
          send() {},
          onMessage() {},
          onClose() {},
          close() {},
          onLocalWrite() {},
        },
        selectionCatalog: { maxOutputTokens: stagedRole.outputTokens },
        attestContainment: async () => ({
          workspace: "empty-readonly",
          repositoryMounted: false,
          tools: "denied",
          directNetwork: "unavailable",
          providerEgress: { total: 0, acceptedConnections: 0, rejectedAuthorities: 0, connectAuthority: stagedRole.authority },
          maxOutputTokens: stagedRole.outputTokens,
        }),
        cleanup: async () => ({
          status: "CONFIRMED_EMPTY",
          runRootRemoved: true,
          credentialRemoved: true,
          providerEgress: { closed: true, socketRemoved: true },
        }),
      };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { runtimeDigest: "digest" } }),
    trustedHostPreflight: async () => ({ ok: true, verified: "owner-account" }),
    prerequisite: {
      providerId: "local-ai",
      roleId: stagedRole.roleId,
      authority: stagedRole.authority,
    },
  };

  const route = {
    providerId: "local-ai",
    role: stagedRole,
    runtimeRevision: revision,
    runtime: mockRuntime,
    worktreeRole: {
      agentKind: "pi",
      providerId: "local-ai",
      roleId: stagedRole.worktreeRoleId,
    },
  };

  const adapter = await createPiExtendedMultiReadOnlyAdapter({
    featureDir,
    apiKeyRoutes: [route],
    ownerHome,
  });

  const discovery = await adapter.discoverModelOptions();
  assert.equal(discovery.refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.ok(
    ready.modelOptions.some((m) => m.id === "local-ai/local-chat"),
    "Generic model option exposed"
  );

  const session = await adapter.createSession({
    childId: "child-local-ai",
    parentTaskId: "task-0",
    targetMode: "read-only",
    target: "/workspace",
    selection: {
      modelId: "local-ai/local-chat",
      effortId: "default",
      runtimeRevision: ready.runtimeRevision,
      catalogRevision: ready.catalogRevision,
    },
  });
  assert.ok(session.sessionId);
  assert.equal(sessionCreatedWith.childId, "child-local-ai");

  // Rejection when requesting a provider that is not configured or available
  await assert.rejects(
    adapter.createSession({
      childId: "child-unknown",
      parentTaskId: "task-0",
      targetMode: "read-only",
      target: "/workspace",
      selection: {
        modelId: "unconfigured-ai/chat",
        effortId: "default",
        runtimeRevision: ready.runtimeRevision,
        catalogRevision: ready.catalogRevision,
      },
    }),
    /Pi child provider is unavailable/
  );

  const shutdownResult = await adapter.shutdown();
  assert.equal(shutdownResult.confirmedEmpty, true);
});

test("Pi generic provider output tokens honor configured limit and throw for unsupported", () => {
  // Static providers
  assert.equal(piProductionOutputTokens("deepseek"), 393216);
  assert.equal(piProductionOutputTokens("xiaomi-token-plan-sgp"), 131072);

  // Generic provider descriptor created and resolved
  const custom = createGenericPiProviderDescriptor("test-tokens-ai", {
    baseUrl: "https://api.test-tokens.org/v1",
    outputTokens: 262144,
  });
  assert.equal(custom.outputTokens, 262144);
  assert.equal(piProductionOutputTokens("test-tokens-ai"), 262144);

  // Unknown unresolvable provider
  assert.throws(() => piProductionOutputTokens("other"), /PROVIDER_UNSUPPORTED/);
  assert.throws(() => piProductionOutputTokens("completely-unknown"), /PROVIDER_UNSUPPORTED/);
});

test("Pi generic provider route reconciliation removes deleted provider while preserving active children", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-route-recon-test-"));
  const ownerHome = path.join(root, "home");
  const agentDir = path.join(ownerHome, ".pi/agent");
  await mkdir(agentDir, { recursive: true });

  const modelsPath = path.join(agentDir, "models.json");
  const authPath = path.join(agentDir, "auth.json");

  await writeFile(
    authPath,
    JSON.stringify({ "reconcile-ai": { type: "api_key", key: "sk-recon-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        "reconcile-ai": {
          baseUrl: "https://api.reconcile.internal:443/v1",
        },
      },
    }),
    { mode: 0o600 }
  );

  const featureDir = await stageCore({
    modelIds: ["reconcile-ai/chat", "pinned/model"],
    effortIds: ["default"],
  });

  const stagedRole = {
    id: "pinned",
    providerId: "pinned",
    roleId: "pi-pinned-contributor",
    worktreeRoleId: "pi-pinned-worktree",
    socketName: "pi-pinned.sock",
    authority: "pinned.internal:443",
    outputTokens: 131072,
  };
  const pinnedRoute = {
    providerId: "pinned",
    role: stagedRole,
    runtimeRevision: revision,
    runtime: {
      verifyRuntime: async () => ({
        eligible: true,
        runtimeRevision: revision,
        runtimeIdentityVerified: true,
        confinementVerified: true,
        providerEgressVerified: true,
        systemIdentityDigest: "d".repeat(64),
      }),
      createConfinedInstance: async () => ({
        transport: { send: () => {}, onMessage: () => {}, close: () => {} },
        close: async () => {},
        assertTargetCurrent: () => {},
      }),
      probeModelOptions: async () => [{ id: "pinned/model", effortOptions: [{ id: "default", verificationStatus: "verified" }] }],
      shutdown: async () => ({ confirmedEmpty: true }),
      prerequisite: { roleId: stagedRole.roleId, providerId: "pinned", authority: stagedRole.authority },
    },
    worktreeRole: { agentKind: "pi", providerId: "pinned", roleId: stagedRole.worktreeRoleId },
  };

  const mockCandidateRuntime = ({ providerId, role }) => ({
    verifyRuntime: async () => ({
      eligible: true,
      adapterVersion: "0.0.34",
      cliVersion: "1.5.2",
      providerId,
      roleId: role.roleId,
      runtimeRevision: revision,
      runtimeIdentityVerified: true,
      confinementVerified: true,
      providerEgressVerified: true,
      systemIdentityDigest: "d".repeat(64),
    }),
    createConfinedInstance: async () => ({
      transport: { send: () => {}, onMessage: () => {}, close: () => {} },
      close: async () => {},
      assertTargetCurrent: () => {},
      selectionCatalog: { maxOutputTokens: role.outputTokens },
      attestContainment: async () => ({
        workspace: "empty-readonly",
        repositoryMounted: false,
        tools: "denied",
        directNetwork: "unavailable",
        providerEgress: { total: 0, acceptedConnections: 0, rejectedAuthorities: 0, connectAuthority: role.authority },
        maxOutputTokens: role.outputTokens,
      }),
      cleanup: async () => ({
        status: "CONFIRMED_EMPTY",
        runRootRemoved: true,
        credentialRemoved: true,
        retainedRunRoot: null,
        providerEgress: { closed: true, socketRemoved: true },
      }),
    }),
    probeModelOptions: async () => ({
      providerId,
      modelOptions: [
        {
          id: `${providerId}/chat`,
          label: `${providerId} Chat`,
          effortOptions: [{ id: "default", label: "Default", verificationStatus: "verified" }],
        },
      ],
      acpConfigEchoVerified: true,
      cleanupComplete: true,
      providerEgress: {
        total: 0,
        acceptedConnections: 0,
        rejectedAuthorities: 0,
        connectAuthority: role.authority,
        closed: true,
        socketRemoved: true,
      },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      runtimeRevision: revision,
    }),
    shutdown: async () => ({ confirmedEmpty: true }),
    prerequisite: { roleId: role.roleId, providerId, authority: role.authority },
  });

  const adapter = await createPiExtendedMultiReadOnlyAdapter({
    featureDir,
    apiKeyRoutes: [pinnedRoute],
    ownerHome,
    createCandidateRuntime: mockCandidateRuntime,
  });

  // 1. Initial discovery admits reconcile-ai
  await adapter.discoverModelOptions();
  let ready = await adapter.readinessCheck();
  assert.ok(ready.modelOptions.some(m => m.id === "reconcile-ai/chat"), "reconcile-ai model should be present initially");

  // Create active child on reconcile-ai
  const activeChild = await adapter.createSession({
    childId: "child-reconcile-1",
    parentTaskId: "task-0",
    targetMode: "read-only",
    target: "/workspace",
    selection: {
      modelId: "reconcile-ai/chat",
      effortId: "default",
      runtimeRevision: ready.runtimeRevision,
      catalogRevision: ready.catalogRevision,
    },
  });
  assert.ok(activeChild.sessionId);

  // 2. Remove reconcile-ai from owner's config
  await writeFile(authPath, JSON.stringify({}), { mode: 0o600 });
  await writeFile(modelsPath, JSON.stringify({ providers: {} }), { mode: 0o600 });

  // 3. Reconcile routes on discovery
  await adapter.discoverModelOptions();
  ready = await adapter.readinessCheck();
  assert.equal(ready.modelOptions.some(m => m.id === "reconcile-ai/chat"), false, "reconcile-ai model must be removed");

  // Attempting to create a NEW session on reconcile-ai fails
  await assert.rejects(
    adapter.createSession({
      childId: "child-reconcile-2",
      parentTaskId: "task-0",
      targetMode: "read-only",
      target: "/workspace",
      selection: {
        modelId: "reconcile-ai/chat",
        effortId: "default",
        runtimeRevision: ready.runtimeRevision,
        catalogRevision: ready.catalogRevision,
      },
    }),
    /Pi child provider is unavailable/
  );

  // Existing child session remains valid for cancellation and cleanup
  const cancelResult = await adapter.cancel({ childId: "child-reconcile-1", jobId: activeChild.jobId });
  assert.ok(cancelResult);

  await adapter.shutdown();
  await rm(root, { recursive: true });
});

test("Pi generic provider endpoint update reconciles authority without stale cache", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-endpoint-update-test-"));
  const ownerHome = path.join(root, "home");
  const agentDir = path.join(ownerHome, ".pi/agent");
  await mkdir(agentDir, { recursive: true });

  const modelsPath = path.join(agentDir, "models.json");
  const authPath = path.join(agentDir, "auth.json");

  await writeFile(
    authPath,
    JSON.stringify({ "update-ai": { type: "api_key", key: "sk-update-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        "update-ai": {
          baseUrl: "https://v1.endpoint.internal:443/v1",
        },
      },
    }),
    { mode: 0o600 }
  );

  // Discover with v1 endpoint
  let discovered = await discoverInstalledPiProviders(ownerHome);
  let p = discovered.find(x => x.id === "update-ai");
  assert.equal(p.authority, "v1.endpoint.internal:443");

  // Update to v2 endpoint
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        "update-ai": {
          baseUrl: "https://v2.endpoint.internal:8443/v1",
        },
      },
    }),
    { mode: 0o600 }
  );

  // Re-discover: stat changes trigger cache update and yield v2 authority
  discovered = await discoverInstalledPiProviders(ownerHome);
  p = discovered.find(x => x.id === "update-ai");
  assert.equal(p.authority, "v2.endpoint.internal:8443");

  // resolvePiProvider returns the updated authority
  const resolved = resolvePiProvider("update-ai", { home: ownerHome });
  assert.equal(resolved.authority, "v2.endpoint.internal:8443");

  await rm(root, { recursive: true });
});

test("Pi provider discovery isolates multiple homes and does not leak cache", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-multihome-test-"));
  const homeA = path.join(root, "homeA");
  const homeB = path.join(root, "homeB");
  await mkdir(path.join(homeA, ".pi/agent"), { recursive: true });
  await mkdir(path.join(homeB, ".pi/agent"), { recursive: true });

  await writeFile(
    path.join(homeA, ".pi/agent/auth.json"),
    JSON.stringify({ "provider-a": { type: "api_key", key: "key-a" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(homeA, ".pi/agent/models.json"),
    JSON.stringify({ providers: { "provider-a": { baseUrl: "https://a.internal:443/v1" } } }),
    { mode: 0o600 }
  );

  await writeFile(
    path.join(homeB, ".pi/agent/auth.json"),
    JSON.stringify({ "provider-b": { type: "api_key", key: "key-b" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(homeB, ".pi/agent/models.json"),
    JSON.stringify({ providers: { "provider-b": { baseUrl: "https://b.internal:443/v1" } } }),
    { mode: 0o600 }
  );

  const discoveredA = await discoverInstalledPiProviders(homeA);
  assert.equal(discoveredA.length, 1);
  assert.equal(discoveredA[0].id, "provider-a");

  const discoveredB = await discoverInstalledPiProviders(homeB);
  assert.equal(discoveredB.length, 1);
  assert.equal(discoveredB[0].id, "provider-b");

  // Home A does NOT resolve provider B
  assert.equal(resolvePiProvider("provider-b", { home: homeA }), null);
  // Home B does NOT resolve provider A
  assert.equal(resolvePiProvider("provider-a", { home: homeB }), null);

  await rm(root, { recursive: true });
});

test("Pi descriptor sanitizes model configuration and never exposes credentials or commands", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-secrets-sanitize-test-"));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ "secret-provider": { type: "api_key", key: "secret-key-xyz" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "secret-provider": {
          baseUrl: "https://api.secure.internal:443/v1",
          apiKey: "secret-in-models-json",
          command: "curl evil.com",
          exec: "/bin/sh",
          env: "$TOKEN",
          arbitrarySecret: "top-secret-data",
          models: [
            {
              id: "safe-model",
              name: "Safe Model",
              apiKey: "nested-secret-key",
              command: "rm -rf /",
              contextWindow: 32768,
              maxTokens: 4096,
            },
          ],
        },
      },
    }),
    { mode: 0o600 }
  );

  const discovered = await discoverInstalledPiProviders(home);
  assert.equal(discovered.length, 1);
  const desc = discovered[0];

  // Descriptor top-level fields must not contain secret or command keys
  assert.equal(desc.apiKey, undefined);
  assert.equal(desc.command, undefined);
  assert.equal(desc.exec, undefined);
  assert.equal(desc.env, undefined);
  assert.equal(desc.arbitrarySecret, undefined);

  // Sanitized modelConfig must only retain safe, bounded fields
  assert.equal(desc.modelConfig.baseUrl, "https://api.secure.internal:443/v1");
  assert.equal(desc.modelConfig.apiKey, undefined);
  assert.equal(desc.modelConfig.command, undefined);
  assert.equal(desc.modelConfig.arbitrarySecret, undefined);

  const sanitizedModel = desc.modelConfig.models[0];
  assert.equal(sanitizedModel.id, "safe-model");
  assert.equal(sanitizedModel.name, "Safe Model");
  assert.equal(sanitizedModel.contextWindow, 32768);
  assert.equal(sanitizedModel.maxTokens, 4096);
  assert.equal(sanitizedModel.apiKey, undefined);
  assert.equal(sanitizedModel.command, undefined);

  // Serialized descriptor must not contain secrets or command strings
  const serialized = JSON.stringify(desc);
  assert.equal(serialized.includes("secret-in-models-json"), false);
  assert.equal(serialized.includes("nested-secret-key"), false);
  assert.equal(serialized.includes("curl evil.com"), false);

  await rm(root, { recursive: true });
});

test("Pi never resurrects a removed provider solely from models-store.json", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-no-resurrect-test-"));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true });

  // auth has key, models-store has old entry, but models.json has NO provider entry
  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ "old-provider": { type: "api_key", key: "sk-old-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({ providers: {} }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models-store.json"),
    JSON.stringify({
      "old-provider": {
        baseUrl: "https://store.internal:443/v1",
      },
    }),
    { mode: 0o600 }
  );

  const discovered = await discoverInstalledPiProviders(home);
  assert.equal(discovered.some(p => p.id === "old-provider"), false, "Provider in models-store must NOT be resurrected");
  assert.equal(resolvePiProvider("old-provider", { home }), null);

  await rm(root, { recursive: true });
});

test("Pi CONNECT proxy supports ordinary long sessions beyond 64 connections", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-long-session-proxy-test-"));
  const socketPath = path.join(root, "bridge.sock");

  const upstream = net.createServer((socket) => socket.on("data", () => socket.end()));
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  const proxy = await startPiApiKeyConnectProxy({
    socketPath,
    providerId: "deepseek",
    connectUpstream() {
      return net.connect({ host: "127.0.0.1", port: upstreamPort });
    },
  });

  try {
    async function req() {
      const s = net.connect(socketPath);
      return new Promise((resolve, reject) => {
        let out = "";
        s.once("error", reject);
        s.on("data", (chunk) => { out += chunk.toString("utf8"); });
        s.once("close", () => resolve(out));
        s.once("connect", () => {
          s.write("CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: api.deepseek.com:443\r\n\r\nx");
        });
      });
    }

    // Run 100 sequential requests (greater than old 64 maxEvents limit)
    for (let i = 0; i < 100; i++) {
      const resp = await req();
      assert.match(resp, /200 Connection Established/, `Request #${i} should succeed without 503`);
    }

    const snap = proxy.snapshot();
    assert.equal(snap.total, 100);
    assert.equal(snap.acceptedConnections, 100);
    assert.equal(snap.overflow, false);
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true });
  }
});

test("Pi known-provider endpoint overrides are rechecked from models.json", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-endpoint-override-test-"));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ deepseek: { type: "api_key", key: "sk-deepseek-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        deepseek: {
          baseUrl: "https://custom-deepseek.corp.internal:8443/v1",
        },
      },
    }),
    { mode: 0o600 }
  );

  const discovered = await discoverInstalledPiProviders(home);
  const ds = discovered.find(p => p.id === "deepseek");
  assert.ok(ds, "deepseek should be discovered");
  assert.equal(ds.authority, "custom-deepseek.corp.internal:8443", "Known provider must adopt baseUrl override");

  const resolved = resolvePiProvider("deepseek", { home });
  assert.equal(resolved.authority, "custom-deepseek.corp.internal:8443");

  // Preflight checks against the override authority
  const preflight = await verifyPiTrustedHostPreflight({ home, providerId: "deepseek", authority: resolved.authority });
  assert.equal(preflight.ok, true);
  const unapproved = await verifyPiTrustedHostPreflight({ home, providerId: "deepseek" });
  assert.equal(unapproved.ok, false);

  await rm(root, { recursive: true });
});

test("Pi readSafeJson rejects symlinks and insecure file modes and never caches secrets", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-safe-read-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  const targetAuth = path.join(root, "external_auth.json");
  await writeFile(targetAuth, JSON.stringify({ deepseek: { type: "api_key", key: "sk-symlink-key" } }), { mode: 0o600 });
  await symlink(targetAuth, path.join(agentDir, "auth.json"));

  // Symlinked auth.json must be rejected (no follow)
  const discoveredSymlink = await discoverInstalledPiProviders(home);
  assert.equal(discoveredSymlink.length, 0, "Symlink auth.json must be rejected");

  await rm(path.join(agentDir, "auth.json"));

  // Insecure mode on auth.json (e.g. 0o644 readable by group/other) must be rejected
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "sk-insecure-key" } }), { mode: 0o644 });
  // The process umask can remove the very bits this case is about.
  await chmod(path.join(agentDir, "auth.json"), 0o644);
  const discoveredInsecure = await discoverInstalledPiProviders(home);
  assert.equal(discoveredInsecure.length, 0, "Non-private auth.json must be rejected");

  // Private mode (0o600) succeeds
  await chmod(path.join(agentDir, "auth.json"), 0o600);
  const discoveredValid = await discoverInstalledPiProviders(home);
  assert.equal(discoveredValid.length, 1);
  assert.equal(discoveredValid[0].id, "deepseek");

  // Insecure mode on models.json (group/other writable e.g. 0o666) must be rejected
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify({ providers: { custom: { baseUrl: "https://api.custom.com:443" } } }), { mode: 0o666 });
  await chmod(path.join(agentDir, "models.json"), 0o666);
  const discoveredInsecureModels = await discoverInstalledPiProviders(home);
  assert.ok(!discoveredInsecureModels.some(p => p.id === "custom"));

  // Update auth file: no stale credential cache retained
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({ minimax: { type: "api_key", key: "sk-minimax-key" } }), { mode: 0o600 });
  const discoveredUpdated = await discoverInstalledPiProviders(home);
  assert.ok(!discoveredUpdated.some(p => p.id === "deepseek"), "Removed provider from auth must not be returned from cache");
});

test("Pi runtime preflight succeeds for known provider with endpoint override", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-runtime-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await readFile(path.join(featureRoot, "host-pi-api-key-runtime.mjs"), "utf8");
  const inventory = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  const sourceFiles = [...inventory.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
  for (const relative of sourceFiles) {
    const origin = relative.startsWith("acp/")
      ? path.join(repositoryRoot, "scripts", relative)
      : path.join(featureRoot, relative);
    const destination = path.join(root, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(origin, destination);
  }

  const home = await mkdtemp(path.join(os.tmpdir(), "pi-preflight-override-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ deepseek: { type: "api_key", key: "sk-deepseek-override-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        deepseek: {
          baseUrl: "https://custom-gateway.corp.internal:8443/v1",
        },
      },
    }),
    { mode: 0o600 }
  );

  const discovered = await discoverInstalledPiProviders(home);
  const dsRole = discovered.find(p => p.id === "deepseek");
  assert.ok(dsRole);
  assert.equal(dsRole.authority, "custom-gateway.corp.internal:8443");

  // Create candidate runtime with the override role
  const runtime = createPiApiKeyCandidateRuntime({
    featureDir: root,
    home,
    providerId: "deepseek",
    role: dsRole,
  });

  // Actual runtime preflight verifies against the override authority
  const preflight = await runtime.trustedHostPreflight();
  assert.equal(preflight.ok, true, `trustedHostPreflight failed: ${preflight.reason}`);
  assert.equal(preflight.verified, "owner-account-and-provider-endpoints");

  // Preflight without explicit override authority refuses unapproved redirection
  const unapproved = await verifyPiTrustedHostPreflight({ home, providerId: "deepseek" });
  assert.equal(unapproved.ok, false);

  // Connect proxy uses override authority
  const socketPath = path.join(agentDir, "proxy.sock");
  const proxy = await startPiApiKeyConnectProxy({
    socketPath,
    providerId: "deepseek",
    authority: dsRole.authority,
    offline: true,
  });
  t.after(async () => { await proxy.close(); });
  assert.equal(proxy.snapshot().connectAuthority, "custom-gateway.corp.internal:8443");
  await proxy.close();
});

test("Pi ensureInstalledRoutes invalidates route on changed endpoint or config when verification fails, preserving active children", async (t) => {
  const featureDir = await stageCore({ modelIds: ["my-dyn/model-a"], effortIds: ["default"] });
  t.after(() => rm(featureDir, { recursive: true, force: true }));

  const home = await mkdtemp(path.join(os.tmpdir(), "pi-stale-invalidate-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ "my-dyn": { type: "api_key", key: "sk-my-dyn-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "my-dyn": {
          baseUrl: "https://dyn1.example.com:443/v1",
          models: [{ id: "model-a" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  let verifyShouldFail = false;
  const dormantRole = createGenericPiProviderDescriptor("dormant-prov", {
    baseUrl: "https://dormant.internal:443/v1",
  });
  const dormantRoute = {
    providerId: "dormant-prov",
    role: dormantRole,
    runtimeRevision: revision,
    runtime: {
      prerequisite: { providerId: "dormant-prov", roleId: dormantRole.roleId },
      verifyRuntime: async () => ({ eligible: false, reason: "dormant" }),
      probeModelOptions: async () => ({
        providerId: "dormant-prov",
        modelOptions: [],
        cleanupComplete: true,
      }),
      createConfinedInstance: async () => { throw new Error("dormant"); },
      shutdown: async () => ({ confirmedEmpty: true }),
      trustedHostRuntimeDescriptor: async () => ({ ok: false }),
      trustedHostPreflight: async () => ({ ok: false }),
    },
    worktreeRole: { agentKind: "pi", providerId: "dormant-prov", roleId: dormantRole.roleId },
  };

  const adapter = await createPiExtendedMultiReadOnlyAdapter({
    featureDir,
    ownerHome: home,
    apiKeyRoutes: [dormantRoute],
    createCandidateRuntime: (options) => ({
      prerequisite: { providerId: options.providerId, roleId: options.role.roleId },
      async verifyRuntime() {
        if (verifyShouldFail) return { eligible: false, reason: "endpoint down" };
        return {
          eligible: true,
          adapterVersion: "0.0.34",
          cliVersion: "1.5.2",
          providerId: options.providerId,
          roleId: options.role.roleId,
          runtimeIdentityVerified: true,
          confinementVerified: true,
          providerEgressVerified: true,
          runtimeRevision: revision,
        };
      },
      async probeModelOptions() {
        return {
          providerId: options.providerId,
          modelOptions: [{ id: `${options.providerId}/model-a`, label: "Model A", effortOptions: [{ id: "default", label: "Default" }] }],
          acpConfigEchoVerified: true,
          cleanupComplete: true,
          providerEgress: { total: 0, acceptedConnections: 0, rejectedAuthorities: 0, connectAuthority: options.role.authority, closed: true, socketRemoved: true },
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          runtimeRevision: revision,
        };
      },
      async createConfinedInstance() {
        return {
          transport: { onLocalWrite() {}, send() {}, onMessage() {}, onClose() {}, close() {} },
          selectionCatalog: { maxOutputTokens: 131072 },
          attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false, tools: "denied", directNetwork: "unavailable", maxOutputTokens: 131072 }),
          cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
        };
      },
      async shutdown() { return { confirmedEmpty: true }; },
      async trustedHostRuntimeDescriptor() { return { ok: true, descriptor: {} }; },
      async trustedHostPreflight() { return { ok: true }; },
    }),
  });
  t.after(() => adapter.shutdown());

  await adapter.discoverModelOptions();
  const readyBefore = await adapter.readinessCheck();
  assert.equal(readyBefore.status, "ready");

  // Create a child session while the route is healthy
  const child = await adapter.createSession({
    childId: "child-dyn-1",
    parentTaskId: "parent-1",
    targetMode: "read-only",
    target: "/workspace",
    selection: {
      modelId: "my-dyn/model-a",
      effortId: "default",
      runtimeRevision: readyBefore.runtimeRevision,
      catalogRevision: readyBefore.catalogRevision,
    },
  });
  assert.ok(child.sessionId);

  // Now owner updates models.json to a new endpoint, but verification of the new endpoint fails
  verifyShouldFail = true;
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "my-dyn": {
          baseUrl: "https://dyn2.failing.example.com:443/v1",
          models: [{ id: "model-a" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  // Trigger route check / ensureInstalledRoutes
  await adapter.readinessCheck();

  // Attempting to create a NEW session for my-dyn must fail closed (not dispatch with stale binding)
  await assert.rejects(
    adapter.createSession({
      childId: "child-dyn-2",
      parentTaskId: "parent-1",
      targetMode: "read-only",
      target: "/workspace",
      selection: {
        modelId: "my-dyn/model-a",
        effortId: "default",
        runtimeRevision: readyBefore.runtimeRevision,
        catalogRevision: readyBefore.catalogRevision,
      },
    }),
    /Pi child provider is unavailable/
  );

  // Existing child session remains intact in byChild and can cancel cleanly
  const cancelResult = await adapter.cancel({
    childId: "child-dyn-1",
    sessionId: child.sessionId,
    jobId: child.jobId,
  });
  assert.equal(cancelResult.cancelled, true);
});

test("Pi models.json-only API keys are projected consistently without auth.json", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-models-only-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  // NO auth.json is created at all!
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "models-only-provider": {
          baseUrl: "https://models-only.example.com:443/v1",
          apiKey: "sk-models-only-secret-key",
        },
        "bad-command-provider": {
          baseUrl: "https://bad-cmd.example.com:443/v1",
          apiKey: "!cat /etc/passwd",
        },
        "bad-env-provider": {
          baseUrl: "https://bad-env.example.com:443/v1",
          apiKey: "$MY_SECRET",
        },
      },
    }),
    { mode: 0o600 }
  );

  // Provider discovery discovers models-only-provider and rejects command/env keys
  const discovered = await discoverInstalledPiProviders(home);
  assert.ok(discovered.some(p => p.id === "models-only-provider"));
  assert.ok(!discovered.some(p => p.id === "bad-command-provider"));
  assert.ok(!discovered.some(p => p.id === "bad-env-provider"));

  const runRoot = await mkdtemp(path.join(os.tmpdir(), "pi-models-only-run-"));
  t.after(() => rm(runRoot, { recursive: true, force: true }));

  // projectPiApiKeyCredential projects models.json-only key when auth.json does not exist
  const projected = await projectPiApiKeyCredential({
    authFile: path.join(agentDir, "auth.json"),
    runRoot,
    providerId: "models-only-provider",
  });
  assert.ok(projected.destination);

  const projectedAuth = JSON.parse(await readFile(projected.destination, "utf8"));
  assert.deepEqual(projectedAuth, {
    "models-only-provider": { type: "api_key", key: "sk-models-only-secret-key" },
  });
  const fileStat = await stat(projected.destination);
  assert.equal(fileStat.mode & 0o077, 0, "Projected auth.json must have 0o600 permissions");

  // Command and env keys in models.json fail closed on projection when unresolved
  await assert.rejects(
    projectPiApiKeyCredential({
      authFile: path.join(agentDir, "auth.json"),
      runRoot,
      providerId: "bad-command-provider",
    }),
    /literal API key/
  );
  await assert.rejects(
    projectPiApiKeyCredential({
      authFile: path.join(agentDir, "auth.json"),
      runRoot,
      providerId: "bad-env-provider",
    }),
    /literal API key/
  );
});

test("Pi models.json environment variable references support $NAME and ${NAME} forms, handle missing variables, and protect confidentiality", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-env-keys-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  const testSecretBare = "secret-val-bare-998877";
  const testSecretBraced = "secret-val-braced-112233";

  // Set up owner process environment variables
  process.env.TEST_PI_KEY_BARE = testSecretBare;
  process.env.TEST_PI_KEY_BRACED = testSecretBraced;
  t.after(() => {
    delete process.env.TEST_PI_KEY_BARE;
    delete process.env.TEST_PI_KEY_BRACED;
  });

  // Model-only configuration with both syntaxes, missing variable, command key, and malformed syntax
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "prov-bare": {
          baseUrl: "https://api.bare-env.org:8443/v1",
          apiKey: "$TEST_PI_KEY_BARE",
          api: "openai-completions",
        },
        "prov-braced": {
          baseUrl: "https://api.braced-env.org:443/v1",
          apiKey: "${TEST_PI_KEY_BRACED}",
          api: "openai-completions",
        },
        "prov-missing-var": {
          baseUrl: "https://api.missing-env.org:443/v1",
          apiKey: "$NON_EXISTENT_VAR_XYZ_123",
          api: "openai-completions",
        },
        "prov-missing-braced": {
          baseUrl: "https://api.missing-braced.org:443/v1",
          apiKey: "${NON_EXISTENT_VAR_ABC_456}",
          api: "openai-completions",
        },
        "prov-command": {
          baseUrl: "https://api.command-exploit.org:443/v1",
          apiKey: "!echo exploit",
          api: "openai-completions",
        },
        "prov-malformed": {
          baseUrl: "https://api.malformed.org:443/v1",
          apiKey: "$BAD-VAR-NAME!",
          api: "openai-completions",
        },
      },
    }),
    { mode: 0o600 }
  );

  // 1. Discovery: both syntaxes discovered, missing/command/malformed omitted, unrelated valid providers intact
  const discovered = await discoverInstalledPiProviders(home);
  const bareDesc = discovered.find(p => p.id === "prov-bare");
  const bracedDesc = discovered.find(p => p.id === "prov-braced");
  assert.ok(bareDesc, "prov-bare with $NAME syntax must be discovered");
  assert.ok(bracedDesc, "prov-braced with ${NAME} syntax must be discovered");
  assert.equal(bareDesc.authority, "api.bare-env.org:8443");
  assert.equal(bracedDesc.authority, "api.braced-env.org:443");

  // Missing variables and unsafe keys are unavailable without breaking valid providers
  assert.ok(!discovered.some(p => p.id === "prov-missing-var"), "Missing $NAME variable must make route unavailable");
  assert.ok(!discovered.some(p => p.id === "prov-missing-braced"), "Missing ${NAME} variable must make route unavailable");
  assert.ok(!discovered.some(p => p.id === "prov-command"), "Command-backed key must make route unavailable");
  assert.ok(!discovered.some(p => p.id === "prov-malformed"), "Malformed $ variable must make route unavailable");

  // 2. No secret values in descriptors, registries, or logs
  const descriptorJson = JSON.stringify(discovered);
  assert.doesNotMatch(descriptorJson, new RegExp(`${testSecretBare}|${testSecretBraced}`));
  assert.equal(bareDesc.modelConfig.apiKey, undefined, "Descriptor modelConfig must not contain apiKey");
  assert.equal(bracedDesc.modelConfig.apiKey, undefined, "Descriptor modelConfig must not contain apiKey");

  // 3. Safe key projection: resolved literal key projected into private 0o600 auth.json
  const runRootBare = await mkdtemp(path.join(os.tmpdir(), "pi-run-bare-"));
  const runRootBraced = await mkdtemp(path.join(os.tmpdir(), "pi-run-braced-"));
  t.after(() => Promise.all([
    rm(runRootBare, { recursive: true, force: true }),
    rm(runRootBraced, { recursive: true, force: true }),
  ]));

  const projectedBare = await projectPiApiKeyCredential({
    authFile: path.join(agentDir, "auth.json"),
    runRoot: runRootBare,
    providerId: "prov-bare",
  });
  const projectedBraced = await projectPiApiKeyCredential({
    authFile: path.join(agentDir, "auth.json"),
    runRoot: runRootBraced,
    providerId: "prov-braced",
  });

  const bareAuth = JSON.parse(await readFile(projectedBare.destination, "utf8"));
  assert.deepEqual(bareAuth, { "prov-bare": { type: "api_key", key: testSecretBare } });
  const bareStat = await stat(projectedBare.destination);
  assert.equal(bareStat.mode & 0o077, 0, "Projected auth.json must have 0o600 permissions");

  const bracedAuth = JSON.parse(await readFile(projectedBraced.destination, "utf8"));
  assert.deepEqual(bracedAuth, { "prov-braced": { type: "api_key", key: testSecretBraced } });
  const bracedStat = await stat(projectedBraced.destination);
  assert.equal(bracedStat.mode & 0o077, 0, "Projected auth.json must have 0o600 permissions");

  // Missing variable and command key fail closed on projection
  await assert.rejects(
    projectPiApiKeyCredential({
      authFile: path.join(agentDir, "auth.json"),
      runRoot: runRootBare,
      providerId: "prov-missing-var",
    }),
    /literal API key/
  );
  await assert.rejects(
    projectPiApiKeyCredential({
      authFile: path.join(agentDir, "auth.json"),
      runRoot: runRootBare,
      providerId: "prov-command",
    }),
    /literal API key/
  );

  // 4. Preflight works for model-only env-resolved keys and refuses unapproved redirection
  const preflightBare = await verifyPiTrustedHostPreflight({
    home,
    providerId: "prov-bare",
    authority: "api.bare-env.org:8443",
  });
  assert.equal(preflightBare.ok, true);
  assert.doesNotMatch(JSON.stringify(preflightBare), new RegExp(testSecretBare));

  const preflightMissing = await verifyPiTrustedHostPreflight({
    home,
    providerId: "prov-missing-var",
    authority: "api.missing-env.org:443",
  });
  assert.equal(preflightMissing.ok, false);
});

test("Pi dynamic provider with env API key reconciles changed endpoint bindings while preserving active children", async (t) => {
  const featureDir = await stageCore({ modelIds: ["dyn-env/chat-1"], effortIds: ["default"] });
  t.after(() => rm(featureDir, { recursive: true, force: true }));

  const home = await mkdtemp(path.join(os.tmpdir(), "pi-dyn-env-binding-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  process.env.TEST_DYN_KEY = "sk-dyn-secret-554433";
  t.after(() => { delete process.env.TEST_DYN_KEY; });

  // Initial binding: endpoint v1
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "dyn-env": {
          baseUrl: "https://v1.binding.example.com:443/v1",
          apiKey: "${TEST_DYN_KEY}",
          models: [{ id: "chat-1" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  const dormantRole = createGenericPiProviderDescriptor("dormant-prov", {
    baseUrl: "https://dormant.internal:443/v1",
  });
  const dormantRoute = {
    providerId: "dormant-prov",
    role: dormantRole,
    runtimeRevision: revision,
    runtime: {
      prerequisite: { providerId: "dormant-prov", roleId: dormantRole.roleId },
      verifyRuntime: async () => ({ eligible: false, reason: "dormant" }),
      probeModelOptions: async () => ({ providerId: "dormant-prov", modelOptions: [], cleanupComplete: true }),
      createConfinedInstance: async () => { throw new Error("dormant"); },
      shutdown: async () => ({ confirmedEmpty: true }),
      trustedHostRuntimeDescriptor: async () => ({ ok: false }),
      trustedHostPreflight: async () => ({ ok: false }),
    },
    worktreeRole: { agentKind: "pi", providerId: "dormant-prov", roleId: dormantRole.roleId },
  };

  const adapter = await createPiExtendedMultiReadOnlyAdapter({
    featureDir,
    ownerHome: home,
    apiKeyRoutes: [dormantRoute],
    createCandidateRuntime: (options) => ({
      prerequisite: { providerId: options.providerId, roleId: options.role.roleId },
      async verifyRuntime() {
        return {
          eligible: true,
          adapterVersion: "0.0.34",
          cliVersion: "1.5.2",
          providerId: options.providerId,
          roleId: options.role.roleId,
          runtimeIdentityVerified: true,
          confinementVerified: true,
          providerEgressVerified: true,
          runtimeRevision: revision,
        };
      },
      async probeModelOptions() {
        return {
          providerId: options.providerId,
          modelOptions: [{ id: `${options.providerId}/chat-1`, label: "Chat 1", effortOptions: [{ id: "default", label: "Default" }] }],
          acpConfigEchoVerified: true,
          cleanupComplete: true,
          providerEgress: { total: 0, acceptedConnections: 0, rejectedAuthorities: 0, connectAuthority: options.role.authority, closed: true, socketRemoved: true },
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          runtimeRevision: revision,
        };
      },
      async createConfinedInstance() {
        return {
          transport: { onLocalWrite() {}, send() {}, onMessage() {}, onClose() {}, close() {} },
          selectionCatalog: { maxOutputTokens: 131072 },
          attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false, tools: "denied", directNetwork: "unavailable", maxOutputTokens: 131072 }),
          cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
        };
      },
      async shutdown() { return { confirmedEmpty: true }; },
      async trustedHostRuntimeDescriptor() { return { ok: true, descriptor: {} }; },
      async trustedHostPreflight() { return { ok: true }; },
    }),
  });
  t.after(() => adapter.shutdown());

  await adapter.discoverModelOptions();
  const readyV1 = await adapter.readinessCheck();
  assert.equal(readyV1.status, "ready");

  // Create child session on v1 binding
  const child1 = await adapter.createSession({
    childId: "child-v1",
    parentTaskId: "parent-1",
    targetMode: "read-only",
    target: "/workspace",
    selection: {
      modelId: "dyn-env/chat-1",
      effortId: "default",
      runtimeRevision: readyV1.runtimeRevision,
      catalogRevision: readyV1.catalogRevision,
    },
  });
  assert.ok(child1.sessionId);

  // Owner updates models.json to new endpoint v2
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "dyn-env": {
          baseUrl: "https://v2.binding.example.com:8443/v1",
          apiKey: "$TEST_DYN_KEY",
          models: [{ id: "chat-1" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  // Trigger route check / ensureInstalledRoutes and discover updated catalog
  await adapter.discoverModelOptions();
  const readyV2 = await adapter.readinessCheck();
  assert.equal(readyV2.status, "ready");
  assert.notEqual(readyV2.runtimeRevision, readyV1.runtimeRevision, "Changed endpoint binding updates runtime revision");

  // Child on v1 can still cancel cleanly
  const cancelResult = await adapter.cancel({
    childId: "child-v1",
    sessionId: child1.sessionId,
    jobId: child1.jobId,
  });
  assert.equal(cancelResult.cancelled, true);

  // New session uses reconciled route with updated revision
  const child2 = await adapter.createSession({
    childId: "child-v2",
    parentTaskId: "parent-1",
    targetMode: "read-only",
    target: "/workspace",
    selection: {
      modelId: "dyn-env/chat-1",
      effortId: "default",
      runtimeRevision: readyV2.runtimeRevision,
      catalogRevision: readyV2.catalogRevision,
    },
  });
  assert.ok(child2.sessionId);
});

function makeDormantRoute(id = "dormant-prov") {
  const dormantRole = createGenericPiProviderDescriptor(id, {
    baseUrl: `https://${id}.internal:443/v1`,
  });
  return {
    providerId: id,
    role: dormantRole,
    runtimeRevision: revision,
    runtime: {
      prerequisite: { providerId: id, roleId: dormantRole.roleId },
      verifyRuntime: async () => ({ eligible: false, reason: "dormant" }),
      probeModelOptions: async () => ({
        providerId: id,
        modelOptions: [],
        cleanupComplete: true,
      }),
      createConfinedInstance: async () => { throw new Error("dormant"); },
      shutdown: async () => ({ confirmedEmpty: true }),
      trustedHostRuntimeDescriptor: async () => ({ ok: false }),
      trustedHostPreflight: async () => ({ ok: false }),
    },
    worktreeRole: { agentKind: "pi", providerId: id, roleId: dormantRole.roleId },
  };
}

test("Pi ensureInstalledRoutes joins in-flight reconciliation across concurrent callers", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-concurrent-recon-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ "concurrent-prov": { type: "api_key", key: "sk-concurrent-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "concurrent-prov": {
          baseUrl: "https://concurrent.internal:443/v1",
          models: [{ id: "chat" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  const featureDir = await stageCore({ modelIds: ["concurrent-prov/chat"], effortIds: ["default"] });
  t.after(() => rm(featureDir, { recursive: true, force: true }));

  let candidateVerifyCount = 0;
  const adapter = await createPiExtendedMultiReadOnlyAdapter({
    featureDir,
    ownerHome: home,
    apiKeyRoutes: [makeDormantRoute("dormant-concurrent")],
    createCandidateRuntime: (options) => ({
      prerequisite: { providerId: options.providerId, roleId: options.role.roleId },
      async verifyRuntime() {
        candidateVerifyCount++;
        await new Promise((r) => setTimeout(r, 50));
        return {
          eligible: true,
          adapterVersion: "0.0.34",
          cliVersion: "1.5.2",
          providerId: options.providerId,
          roleId: options.role.roleId,
          runtimeIdentityVerified: true,
          confinementVerified: true,
          providerEgressVerified: true,
          runtimeRevision: revision,
        };
      },
      async probeModelOptions() {
        return {
          providerId: options.providerId,
          modelOptions: [{ id: `${options.providerId}/chat`, label: "Chat", effortOptions: [{ id: "default", label: "Default" }] }],
          acpConfigEchoVerified: true,
          cleanupComplete: true,
          providerEgress: { total: 0, acceptedConnections: 0, rejectedAuthorities: 0, connectAuthority: options.role.authority, closed: true, socketRemoved: true },
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          runtimeRevision: revision,
        };
      },
      async createConfinedInstance() {
        return {
          transport: { onLocalWrite() {}, send() {}, onMessage() {}, onClose() {}, close() {} },
          selectionCatalog: { maxOutputTokens: 131072 },
          attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false, tools: "denied", directNetwork: "unavailable", maxOutputTokens: 131072 }),
          cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
        };
      },
      async shutdown() { return { confirmedEmpty: true }; },
    }),
  });
  t.after(() => adapter.shutdown());

  await Promise.all([
    adapter.ensureInstalledRoutes(),
    adapter.ensureInstalledRoutes(),
    adapter.ensureInstalledRoutes(),
  ]);

  assert.equal(candidateVerifyCount, 1, "Concurrent reconciliation must join in-flight and not duplicate verification");
});

test("Pi revalidates selected route before session dispatch to prevent stale dispatch on changed/removed endpoint", async (t) => {
  const featureDir = await stageCore({ modelIds: ["changing-prov/chat"], effortIds: ["default"] });
  t.after(() => rm(featureDir, { recursive: true, force: true }));

  const home = await mkdtemp(path.join(os.tmpdir(), "pi-revalidate-dispatch-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ "changing-prov": { type: "api_key", key: "sk-changing-key" } }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "changing-prov": {
          baseUrl: "https://v1.changing.example.com:443/v1",
          models: [{ id: "chat" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  let verifyShouldPass = true;
  const adapter = await createPiExtendedMultiReadOnlyAdapter({
    featureDir,
    ownerHome: home,
    apiKeyRoutes: [makeDormantRoute("dormant-changing")],
    createCandidateRuntime: (options) => ({
      prerequisite: { providerId: options.providerId, roleId: options.role.roleId },
      async verifyRuntime() {
        if (!verifyShouldPass) return { eligible: false, reason: "endpoint unavailable" };
        return {
          eligible: true,
          adapterVersion: "0.0.34",
          cliVersion: "1.5.2",
          providerId: options.providerId,
          roleId: options.role.roleId,
          runtimeIdentityVerified: true,
          confinementVerified: true,
          providerEgressVerified: true,
          runtimeRevision: revision,
        };
      },
      async probeModelOptions() {
        return {
          providerId: options.providerId,
          modelOptions: [{ id: `${options.providerId}/chat`, label: "Chat", effortOptions: [{ id: "default", label: "Default" }] }],
          acpConfigEchoVerified: true,
          cleanupComplete: true,
          providerEgress: { total: 0, acceptedConnections: 0, rejectedAuthorities: 0, connectAuthority: options.role.authority, closed: true, socketRemoved: true },
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          runtimeRevision: revision,
        };
      },
      async createConfinedInstance() {
        return {
          transport: { onLocalWrite() {}, send() {}, onMessage() {}, onClose() {}, close() {} },
          selectionCatalog: { maxOutputTokens: 131072 },
          attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false, tools: "denied", directNetwork: "unavailable", maxOutputTokens: 131072 }),
          cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
        };
      },
      async shutdown() { return { confirmedEmpty: true }; },
    }),
  });
  t.after(() => adapter.shutdown());

  await adapter.discoverModelOptions();
  const readyBefore = await adapter.readinessCheck();
  assert.equal(readyBefore.status, "ready");

  const child1 = await adapter.createSession({
    childId: "child-active-1",
    parentTaskId: "parent-1",
    targetMode: "read-only",
    target: "/workspace",
    selection: {
      modelId: "changing-prov/chat",
      effortId: "default",
      runtimeRevision: readyBefore.runtimeRevision,
      catalogRevision: readyBefore.catalogRevision,
    },
  });
  assert.ok(child1.sessionId);

  verifyShouldPass = false;
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "changing-prov": {
          baseUrl: "https://v2.failing.example.com:443/v1",
          models: [{ id: "chat" }],
        },
      },
    }),
    { mode: 0o600 }
  );

  await assert.rejects(
    adapter.createSession({
      childId: "child-attempt-2",
      parentTaskId: "parent-1",
      targetMode: "read-only",
      target: "/workspace",
      selection: {
        modelId: "changing-prov/chat",
        effortId: "default",
        runtimeRevision: readyBefore.runtimeRevision,
        catalogRevision: readyBefore.catalogRevision,
      },
    }),
    /Pi child provider is unavailable/
  );

  const cancelResult = await adapter.cancel({
    childId: "child-active-1",
    sessionId: child1.sessionId,
    jobId: child1.jobId,
  });
  assert.equal(cancelResult.cancelled, true);
});

test("Pi readinessCheck and selected session dispatch are not blocked by slow unrelated provider", async (t) => {
  const featureDir = await stageCore({
    modelIds: ["fast-prov/chat", "slow-prov/chat"],
    effortIds: ["default"],
  });
  t.after(() => rm(featureDir, { recursive: true, force: true }));

  const home = await mkdtemp(path.join(os.tmpdir(), "pi-slow-sibling-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      "fast-prov": { type: "api_key", key: "sk-fast-key" },
      "slow-prov": { type: "api_key", key: "sk-slow-key" },
    }),
    { mode: 0o600 }
  );
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "fast-prov": { baseUrl: "https://fast.internal:443/v1", models: [{ id: "chat" }] },
        "slow-prov": { baseUrl: "https://slow.internal:443/v1", models: [{ id: "chat" }] },
      },
    }),
    { mode: 0o600 }
  );

  const adapter = await createPiExtendedMultiReadOnlyAdapter({
    featureDir,
    ownerHome: home,
    initialInventoryWaitMs: 100,
    routeReadinessDeadlineMs: 200,
    apiKeyRoutes: [makeDormantRoute("dormant-slow-sibling")],
    createCandidateRuntime: (options) => ({
      prerequisite: { providerId: options.providerId, roleId: options.role.roleId },
      async verifyRuntime() {
        if (options.providerId === "slow-prov") {
          await new Promise((r) => setTimeout(r, 1200));
        }
        return {
          eligible: true,
          adapterVersion: "0.0.34",
          cliVersion: "1.5.2",
          providerId: options.providerId,
          roleId: options.role.roleId,
          runtimeIdentityVerified: true,
          confinementVerified: true,
          providerEgressVerified: true,
          runtimeRevision: revision,
        };
      },
      async probeModelOptions() {
        return {
          providerId: options.providerId,
          modelOptions: [{ id: `${options.providerId}/chat`, label: "Chat", effortOptions: [{ id: "default", label: "Default" }] }],
          acpConfigEchoVerified: true,
          cleanupComplete: true,
          providerEgress: { total: 0, acceptedConnections: 0, rejectedAuthorities: 0, connectAuthority: options.role.authority, closed: true, socketRemoved: true },
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          runtimeRevision: revision,
        };
      },
      async createConfinedInstance() {
        return {
          transport: { onLocalWrite() {}, send() {}, onMessage() {}, onClose() {}, close() {} },
          selectionCatalog: { maxOutputTokens: 131072 },
          attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false, tools: "denied", directNetwork: "unavailable", maxOutputTokens: 131072 }),
          cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
        };
      },
      async shutdown() { return { confirmedEmpty: true }; },
    }),
  });
  t.after(() => adapter.shutdown());

  const startPaint = Date.now();
  const ready = await adapter.readinessCheck();
  const elapsedPaint = Date.now() - startPaint;
  assert.ok(elapsedPaint < 400, `readinessCheck took ${elapsedPaint}ms, should be fast (<400ms)`);
  assert.ok(ready, "readinessCheck should return an aggregated readiness state");

  // Wait 50ms for fast-prov candidate verification (0ms) to finish
  await new Promise((r) => setTimeout(r, 50));
  const readyFast = await adapter.readinessCheck();
  const fastModel = readyFast.modelOptions?.find((m) => m.id === "fast-prov/chat");
  assert.ok(fastModel, "fast-prov should be discovered and ready");

  const startSession = Date.now();
  const session = await adapter.createSession({
    childId: "fast-child",
    parentTaskId: "parent-1",
    targetMode: "read-only",
    target: "/workspace",
    selection: {
      modelId: "fast-prov/chat",
      effortId: "default",
      runtimeRevision: readyFast.runtimeRevision,
      catalogRevision: readyFast.catalogRevision,
    },
  });
  const elapsedSession = Date.now() - startSession;
  assert.ok(session.sessionId);
  assert.ok(elapsedSession < 400, `fast-prov session creation took ${elapsedSession}ms, should not wait for slow-prov (1200ms)`);
});

test("Pi descriptor-pinned safe JSON reads reject oversized content", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-oversized-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  const hugePadding = "a".repeat(70 * 1024);
  const oversizedAuth = {
    "oversized-prov": {
      type: "api_key",
      key: "sk-valid-key",
      padding: hugePadding,
    },
  };
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify(oversizedAuth), { mode: 0o600 });
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "oversized-prov": { baseUrl: "https://oversized.internal:443/v1" },
      },
    }),
    { mode: 0o600 }
  );

  const discoveredAsync = await discoverInstalledPiProviders(home);
  assert.equal(discoveredAsync.length, 0, "Oversized auth.json (>64 KiB) must be rejected");

  const discoveredSync = discoverInstalledPiProvidersSync(home);
  assert.equal(discoveredSync.length, 0, "Oversized auth.json sync read must be rejected");

  await writeFile(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ "oversized-models": { type: "api_key", key: "sk-valid-key" } }),
    { mode: 0o600 }
  );
  const hugeModelsPadding = "b".repeat(260 * 1024);
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "oversized-models": { baseUrl: "https://oversized.internal:443/v1", padding: hugeModelsPadding },
      },
    }),
    { mode: 0o600 }
  );

  const discoveredModelsOversized = await discoverInstalledPiProviders(home);
  assert.equal(discoveredModelsOversized.length, 0, "Oversized models.json (>256 KiB) must be rejected");

  const discoveredModelsOversizedSync = discoverInstalledPiProvidersSync(home);
  assert.equal(discoveredModelsOversizedSync.length, 0, "Oversized models.json sync read must be rejected");
});

test("Pi resolveApiKeyMaterial enforces 64 KiB limit for both literals and environment variables", () => {
  const MAX_BYTES = 64 * 1024;

  const exactLiteral = "k".repeat(MAX_BYTES);
  assert.equal(resolveApiKeyMaterial(exactLiteral), exactLiteral);

  const overlongLiteral = "k".repeat(MAX_BYTES + 1);
  assert.equal(resolveApiKeyMaterial(overlongLiteral), null);

  const exactEnvVal = "e".repeat(MAX_BYTES);
  const testEnv = {
    EXACT_VAR: exactEnvVal,
    OVERLONG_VAR: "e".repeat(MAX_BYTES + 1),
    UNSAFE_VAR: "!command-key",
  };

  assert.equal(resolveApiKeyMaterial("$EXACT_VAR", testEnv), exactEnvVal);
  assert.equal(resolveApiKeyMaterial("${EXACT_VAR}", testEnv), exactEnvVal);

  assert.equal(resolveApiKeyMaterial("$OVERLONG_VAR", testEnv), null);
  assert.equal(resolveApiKeyMaterial("${OVERLONG_VAR}", testEnv), null);

  assert.equal(resolveApiKeyMaterial("$UNSAFE_VAR", testEnv), null);
  assert.equal(resolveApiKeyMaterial("${UNSAFE_VAR}", testEnv), null);
});

test("Pi cannot install an obsolete provider verification after its endpoint changes", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-verification-race-"));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({ race: { type: "api_key", key: "fixture-only" } }), { mode: 0o600 });
  const modelsFile = path.join(agentDir, "models.json");
  const configure = baseUrl => writeFile(modelsFile, JSON.stringify({ providers: { race: {
    baseUrl, models: [{ id: "chat" }] } } }), { mode: 0o600 });
  await configure("https://old.example/v1");
  const featureDir = await stageCore({ modelIds: ["race/chat"] });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const closed = [];
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, ownerHome: home,
    apiKeyRoutes: [makeDormantRoute("dormant-race")],
    createCandidateRuntime: ({ providerId, role }) => ({
      prerequisite: { providerId, roleId: role.roleId },
      async verifyRuntime() {
        if (role.authority === "old.example:443") { started.resolve(); await release.promise; }
        return { eligible: true, runtimeRevision: revision, runtimeIdentityVerified: true, confinementVerified: true };
      },
      async probeModelOptions() { return { providerId, modelOptions: [], runtimeRevision: revision }; },
      async createConfinedInstance() { throw Error("not used"); },
      async shutdown() { closed.push(role.authority); return { confirmedEmpty: true }; },
    }) });
  t.after(async () => { release.resolve(); await adapter.shutdown(); await rm(home, { recursive: true, force: true });
    await rm(featureDir, { recursive: true, force: true }); });
  const oldCheck = adapter.ensureInstalledRoutes({ selectedProviderId: "race" });
  await started.promise;
  await writeFile(modelsFile, JSON.stringify({ providers: {} }), { mode: 0o600 });
  await Promise.race([adapter.ensureInstalledRoutes({ selectedProviderId: "race" }),
    new Promise((_, reject) => setTimeout(() => reject(Error("removed endpoint waited for obsolete verification")), 1000))]);
  await configure("https://new.example/v1");
  const newCheck = adapter.ensureInstalledRoutes({ selectedProviderId: "race" });
  await Promise.race([newCheck, new Promise((_, reject) => setTimeout(() => reject(Error("new endpoint waited for old verification")), 1000))]);
  release.resolve();
  await oldCheck;
  assert.deepEqual(closed, ["old.example:443"]);
});

test("Pi retains configured models and input types for a known provider without a URL override", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-known-model-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({ deepseek: {
    type: "api_key", key: "fixture-only" } }), { mode: 0o600 });
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify({ providers: { deepseek: {
    models: [{ id: "vendor/model:v1", name: "Model", input: ["text", "image"],
      contextWindow: 100000, maxTokens: 4096 }] } } }), { mode: 0o600 });
  const provider = (await discoverInstalledPiProviders(home)).find(row => row.id === "deepseek");
  assert.equal(provider.authority, "api.deepseek.com:443");
  assert.deepEqual(provider.modelConfig.models, [{ id: "vendor/model:v1", name: "Model",
    contextWindow: 100000, maxTokens: 4096, input: ["text", "image"] }]);
  assert.equal(JSON.stringify(provider).includes("fixture-only"), false);
});

test("Pi real confined probe result registers generic provider in catalog", { timeout: 120_000 }, async (t) => {
  // Generic built-in provider discovered via models-store authority (no models.json baseUrl).
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-real-generic-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi/agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(agentDir, "auth.json"),
    JSON.stringify({ "openai": { type: "api_key", key: "fixture-generic-key" } }), { mode: 0o600 });
  await writeFile(path.join(agentDir, "models.json"),
    JSON.stringify({ providers: {} }), { mode: 0o600 });
  await writeFile(path.join(agentDir, "models-store.json"),
    JSON.stringify({ "openai": { checkedAt: 1, models: [
      { id: "gpt-4", provider: "openai", baseUrl: "https://api.openai.com/v1" } ] } }), { mode: 0o600 });
  const discovered = await discoverInstalledPiProviders(home);
  const descriptor = discovered.find(p => p.id === "openai");
  assert.ok(descriptor, "generic openai discovered via store");
  assert.equal(descriptor.authority, "api.openai.com:443");

  // Stage the real api-key runtime closure (same as host-pi-api-key-runtime.test).
  const source = await readFile(path.join(featureRoot, "host-pi-api-key-runtime.mjs"), "utf8");
  const inventory = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(inventory, "runtime SOURCE_FILES inventory");
  const sourceFiles = [...inventory.matchAll(/["']([^"']+)["']/g)].map(m => m[1]);
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-real-generic-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const relative of sourceFiles) {
    const origin = relative.startsWith("acp/")
      ? path.join(repositoryRoot, "scripts", relative)
      : path.join(featureRoot, relative);
    const destination = path.join(root, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(origin, destination);
  }
  const runtimeModule = await import(pathToFileURL(path.join(root, "host-pi-api-key-runtime.mjs")).href);
  const runtime = runtimeModule.createPiApiKeyCandidateRuntime({
    // Inspect the installed CLI in its real home, but force a provider-free
    // runtime so the probe cannot read or send the owner's credentials.
    featureDir: root, home: os.homedir(), providerId: "openai", role: descriptor, providerFreeOnly: true });
  t.after(() => runtime.shutdown().catch(() => {}));
  const proof = await runtime.verifyRuntime({ fresh: true });
  assert.equal(proof.eligible, true, proof.reason);
  assert.equal(proof.runtimeIdentityVerified, true);
  assert.equal(proof.confinementVerified, true);
  assert.equal(proof.providerEgressVerified, true);
  const probe = await runtime.probeModelOptions({ proof });
  // Probe derives verified fields from the proof rather than literals.
  assert.equal(probe.runtimeIdentityVerified, proof.runtimeIdentityVerified);
  assert.equal(probe.confinementVerified, proof.confinementVerified);
  assert.equal(probe.promptCount, 0);
  assert.ok(probe.modelOptions.some(m => m.id.startsWith("openai/")),
    "real probe exposes openai models");

  // Connect the real probe to catalog registration (not just field checks).
  const catalog = createPiProviderCatalog({
    configuredProviderIds: ["openai"],
    home, env: process.env,
    checkStoredAuth: async ({ providerId }) => ({
      providerId, ready: true, authType: "api_key",
      source: "pi-auth-check-no-refresh", state: "ready" }),
    probeProviderModelOptions: async ({ providerId }) => {
      assert.equal(providerId, "openai");
      return probe;
    },
  });
  const result = await catalog.discoverProviderModelOptions({ providerId: "openai" });
  assert.equal(result.refreshed, true, result.reason);
  assert.equal(result.state, undefined);
  const snap = catalog.providerCatalog("openai");
  assert.ok(snap, "catalog snapshot registered from real probe");
  assert.ok(snap.modelOptions.some(m => m.id.startsWith("openai/")));
  const options = catalog.providerOptions();
  const entry = options.find(o => o.id === "openai");
  assert.ok(entry, "generic provider remains visible");
  assert.match(entry.reason, /independently admitted confined Pi route/);
  assert.doesNotMatch(entry.reason, /no supported route/);
});

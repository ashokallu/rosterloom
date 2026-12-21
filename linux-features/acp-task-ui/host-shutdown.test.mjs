import assert from "node:assert/strict";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

function host() {
  return createAcpChildTaskHost({ rootDir: "/unused-test-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
}

function adapter(shutdown) {
  return { kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "test", roleId: "test-readonly", evidence: "test" },
    role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: false }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    ...(shutdown ? { shutdown } : {}),
  };
}

test("registered ACP adapters must own exact shutdown", () => {
  assert.throws(() => host().registerAgentAdapter(adapter()), /must implement shutdown/);
});

test("shutdown retries unconfirmed cleanup, seals provider routes, and is idempotent", async () => {
  const service = host();
  let calls = 0;
  service.registerAgentAdapter(adapter(async () => ({ confirmedEmpty: ++calls >= 2 })));
  const result = await service.shutdown({ deadlineMs: 1_500 });
  assert.equal(result.confirmedEmpty, true);
  assert.equal(calls, 2);
  assert.match((await service.eligibleAgents()).error, /draining/);
  assert.match((await service.refreshAgentModels({ kind: "test-agent" })).error, /draining/);
  assert.equal((await service.shutdown()).confirmedEmpty, true);
  assert.equal(calls, 2);
});

test("shutdown refuses completion when adapter cleanup remains unconfirmed", async () => {
  const service = host();
  let calls = 0;
  service.registerAgentAdapter(adapter(async () => { calls += 1; return { confirmedEmpty: false }; }));
  const result = await service.shutdown({ deadlineMs: 1_500 });
  assert.equal(result.confirmedEmpty, false);
  assert.deepEqual(result.unconfirmedAdapters, ["test-agent"]);
  assert.equal(calls, 2);
});

test("shutdown waits for an in-flight admission probe before draining adapters", async () => {
  const service = host();
  let releaseProbe;
  let probeStarted;
  const started = new Promise((resolve) => { probeStarted = resolve; });
  const probe = new Promise((resolve) => { releaseProbe = resolve; });
  let shutdownCalled = false;
  const candidate = adapter(async () => {
    shutdownCalled = true;
    return { confirmedEmpty: true };
  });
  candidate.readinessCheck = async () => {
    probeStarted();
    await probe;
    return { eligible: false };
  };
  service.registerAgentAdapter(candidate);
  const inventory = service.eligibleAgents();
  await started;
  const drain = service.shutdown({ deadlineMs: 1_500 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownCalled, false);
  releaseProbe();
  await inventory;
  assert.equal((await drain).confirmedEmpty, true);
  assert.equal(shutdownCalled, true);
});

test("Quit reconciles a cancelled trusted launch only with its exact drained scope", async t => {
  const fs = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { createServer } = await import("node:net");
  const { tmpdir } = await import("node:os");
  const { createTrustedHostScopeManager, trustedHostBindingDigest } = await import("./host-trusted-host-scopes.mjs");
  const rootDir = await fs.mkdtemp(tmpdir() + "/drain-");
  const server = createServer();
  t.after(async () => { server.close(); await fs.rm(rootDir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => server.once("error", reject).listen(rootDir + "/bus", resolve));
  const scopes = await createTrustedHostScopeManager({ rootDir, env: { XDG_RUNTIME_DIR: rootDir },
    systemctl: "/usr/bin/true", systemdRun: "/usr/bin/true" });
  assert.ok(scopes);
  const childId = "retired";
  const binding = { sessionId: "session", connectionId: "connection" };
  const uid = process.getuid(), unit = "codex-acp-" + "a".repeat(32) + ".scope";
  const dir = rootDir + "/trusted-host-scopes/" + createHash("sha256").update(childId).digest("hex");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const scope = { schema: 1, childId, unit, uid, ownerPid: 1, ownerStartTicks: 1,
    state: "drained", bootId: "0".repeat(32), invocationId: "a".repeat(32),
    cgroupMountId: 1, cgroupMountIdentity: "1:1", cgroupIdentity: "1:2",
    controlGroup: "/user-" + uid + ".slice/user@" + uid + ".service/" + unit,
    bindingDigest: trustedHostBindingDigest(binding) };
  await fs.writeFile(dir + "/scope.json", JSON.stringify(scope), { mode: 0o600 });
  for (const field of ["unconfirmedChildIds", "unreconciledChildIds"]) {
    let empty = false, status = "running", ids = [childId], current = binding;
    const descriptor = adapter(async () => ({ confirmedEmpty: false,
      ownedProcessesConfirmedEmpty: empty, [field]: ids }));
    const service = createAcpChildTaskHost({ rootDir, trustedHostScopes: scopes,
      trustedHostOwnedGroupsEmpty: () => true, storeFactory: () => ({
        ...Object.fromEntries(["create","appendMessage","setBinding","setStatus","setProgress","list"].map(k => [k, async () => {}])),
        read: async ({ childId: id }) => ({ child: { childId: id, agentKind: descriptor.kind,
          status, accessMode: "trusted-full-host", binding: current } }),
      }) });
    service.registerAgentAdapter(descriptor);
    const canQuit = async () => {
      const result = await service.shutdown();
      return result.confirmedEmpty || result.confirmedDrainedWithHostHolds;
    };
    assert.equal(await canQuit(), false);
    empty = true;
    assert.equal(await canQuit(), false);
    status = "cancelled";
    current = { ...binding, connectionId: "different" };
    assert.equal(await canQuit(), false);
    current = binding;
    ids = [childId, "unknown"];
    assert.equal(await canQuit(), false);
    ids = [childId];
    assert.equal(await canQuit(), true);
    assert.equal(await canQuit(), true);
  }
});

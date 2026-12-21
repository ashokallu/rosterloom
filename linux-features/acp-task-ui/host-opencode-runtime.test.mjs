import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";

import { createOpenCode2012RouteRuntime } from "./host-opencode-runtime.mjs";

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test('OpenCode runtime rejects a caller-supplied current-checkout verifier', async () => {
  const root = path.resolve('linux-features/acp-task-ui');
  const runtime = createOpenCode2012RouteRuntime({ featureDir: root, rootDir: root,
    modelId: 'deepseek/deepseek-v4-flash' });
  const target = path.join(root, 'fixture-checkout');
  await assert.rejects(runtime.createConfinedWriter({ childId: 'fixture-child', target, projectRoot: target,
    modelId: 'deepseek/deepseek-v4-flash', effortId: 'low', targetMode: 'current-branch',
    checkoutWriterProof: { checkoutPath: target }, verifyCurrentCheckout: async () => ({ checkoutPath: target }) }),
  /HOST_AUTHORIZATION_UNPROVEN/);
});



function stageRuntimeSource(featureRoot) {
  const source = readFileSync(path.join(featureRoot, "host-opencode-runtime.mjs"), "utf8");
  const body = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(body, "staged source inventory must be present");
  const files = [...body.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
  const stage = mkdtempSync(path.join(os.tmpdir(), "codex-desktop-opencode-stage-"));
  for (const relative of files) {
    const original = relative.startsWith("acp/")
      ? path.resolve("scripts", relative) : path.join(featureRoot, relative);
    const destination = path.join(stage, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(original, destination);
  }
  // The shared core also imports dependencies outside the route's protected
  // source list. Stage the same dependencies as the extended-adapter fixture.
  cpSync(path.resolve("scripts/acp/schema"), path.join(stage, "acp/schema"), { recursive: true });
  for (const entry of ["muse-approval-policy.mjs", "claude-usage-limit-policy.mjs"])
    copyFileSync(path.resolve("scripts/acp", entry), path.join(stage, "acp", entry));
  return stage;
}

test("OpenCode reuses an eligible proof within its window and fresh:true bypasses it", { timeout: 180_000 }, async (t) => {
  const stage = stageRuntimeSource(path.resolve("linux-features/acp-task-ui"));
  const priorStateRoot = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(stage, 'state');
  try {
    const runtime = createOpenCode2012RouteRuntime({ featureDir: stage,
      modelId: "deepseek/deepseek-v4-flash" });
    const first = await runtime.verifyRuntime();
    if (!first.eligible) {
      t.skip("live OpenCode prerequisites unavailable: " + first.reason);
      return;
    }
    const second = await runtime.verifyRuntime();
    assert.equal(first, second, "sequential checks within the window must share one proof");
    const fresh = await runtime.verifyRuntime({ fresh: true });
    assert.equal(fresh.eligible, true, fresh.reason);
    assert.notEqual(second, fresh, "fresh:true must bypass the cached proof");
    const third = await runtime.verifyRuntime();
    assert.equal(fresh, third, "the fresh proof refreshes the window");
    writeFileSync(path.join(stage, "host-opencode-runtime.mjs"), "\n", { flag: "a" });
    await assert.rejects(runtime.probeModelOptions(), /OpenCode runtime changed before model discovery/);
  } finally {
    if (priorStateRoot === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = priorStateRoot;
    rmSync(stage, { recursive: true, force: true });
  }
});

test("OpenCode dynamic installed route dispatches through its source-bound dynamic launcher", { timeout: 180_000 }, async (t) => {
  const stage = stageRuntimeSource(path.resolve("linux-features/acp-task-ui"));
  const priorStateRoot = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(stage, 'state');
  try {
    writeFileSync(path.join(stage, "acp/opencode-adapter.mjs"), `
export function readOpenCodePrivateAuthFile() { return { auth: {} }; }
export function buildOpenCodeConfig() { return { providers: {} }; }
export async function drainFailedOpenCodeStartups() { return { confirmedEmpty: true, pendingStartups: 0 }; }
export async function startOpenCode2012OpenRouterModelCandidateForDiscovery() { throw new Error("unexpected OpenRouter start"); }
export async function startOpenCode2012DirectKey() { throw new Error("unexpected static start"); }
export async function startOpenCode2012XaiOauth() { throw new Error("unexpected OAuth start"); }
export async function startOpenCode2012DynamicDirectKey(options) {
  globalThis.__opencodeDynamicRoute = { provider: options.provider, authority: options.authority,
    baseURL: options.baseURL, model: options.model, credential: options.credential };
  return { version: "2.2.7", transport: { close() {} },
    attestContainment: async () => ({ workspace: "synthetic-empty-repository-readonly",
      repositoryMounted: false, directNetwork: "unavailable", tools: "denied", permissions: "denied",
      bootstrapNetwork: "disabled", providerEgress: { connectAuthority: options.authority,
        acceptedConnections: 0, rejectedAuthorities: 0, rejectedNonConnect: 0, overflow: false } }),
    cleanup: async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false,
      runRootRemoved: true, providerEgress: { closed: true, socketRemoved: true, acceptedConnections: 0 } }) };
}
`);
    const runtime = createOpenCode2012RouteRuntime({ featureDir: stage, modelId: "custom/model",
      route: { provider: "custom", authority: "api.example.com:443",
        baseURL: "https://api.example.com/v1", credential: "direct-key", dynamic: true } });
    const proof = await runtime.verifyRuntime({ fresh: true });
    if (!proof.eligible) {
      t.skip("live OpenCode prerequisites unavailable: " + proof.reason);
      return;
    }
    assert.deepEqual(globalThis.__opencodeDynamicRoute, { provider: "custom",
      authority: "api.example.com:443", baseURL: "https://api.example.com/v1",
      model: "custom/model", credential: "direct-key" });
    assert.equal((await runtime.drainRetainedInstances()).confirmedEmpty, true);
  } finally {
    delete globalThis.__opencodeDynamicRoute;
    if (priorStateRoot === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = priorStateRoot;
    rmSync(stage, { recursive: true, force: true });
  }
});

import { openCodeSessionHomePath, openCodeSessionHomesRoot, prepareOpenCodeSessionHome,
  prepareOpenCodeSessionHomeAt } from "./host-opencode-runtime.mjs";
import { mkdtemp } from "node:fs/promises";
import { lstat } from "node:fs/promises";
import { rm } from "node:fs/promises";
import { buildOpenCodeSandboxArgs } from "../../scripts/acp/opencode-adapter.mjs";

test("OpenCode durable home is per-child under acp-child-tasks and validates childId", () => {
  const home = "/owner-home";
  assert.equal(
    openCodeSessionHomesRoot(home),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes"),
  );
  assert.equal(
    openCodeSessionHomePath(home, "ct_abc123"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123"),
  );
  for (const bad of ["../escape", "a/b", "", "/absolute", "a\\b", ".", "..", "a".repeat(200), 42, null, undefined]) {
    assert.throws(() => openCodeSessionHomePath(home, bad), /OPENCODE_SESSION_HOME_INVALID/);
  }
});

test("OpenCode sandbox args bind the durable data/state homes and keep config/cache ephemeral", () => {
  const runRoot = "/run/ephemeral";
  const sessionHome = "/state/session-homes/ct_child";
  const legacy = buildOpenCodeSandboxArgs({ binary: "/bin/opencode", runRoot });
  assert.ok(legacy.some((v, i) => v === "--bind" && legacy[i + 1] === path.join(runRoot, "data") && legacy[i + 2] === "/data"));
  assert.ok(legacy.some((v, i) => v === "--bind" && legacy[i + 1] === path.join(runRoot, "state") && legacy[i + 2] === "/state"));
  const durable = buildOpenCodeSandboxArgs({ binary: "/bin/opencode", runRoot, sessionHome });
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === path.join(sessionHome, "data") && durable[i + 2] === "/data"));
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === path.join(sessionHome, "state") && durable[i + 2] === "/state"));
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === path.join(runRoot, "config") && durable[i + 2] === "/config"));
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === path.join(runRoot, "cache") && durable[i + 2] === "/cache"));
  assert.equal(durable.some((v, i) => v === "--bind" && durable[i + 1] === path.join(runRoot, "data") && durable[i + 2] === "/data"), false);
});

test("OpenCode durable home keeps data/state across prepare re-entry", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "opencode-home-"));
  try {
    const childId = "ct_durable01";
    const sessionHome = await prepareOpenCodeSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, ".local/state/codex-desktop/acp-child-tasks/session-homes", childId));
    for (const dir of [openCodeSessionHomesRoot(home), sessionHome,
      path.join(sessionHome, "data", "opencode"), path.join(sessionHome, "state")]) {
      assert.equal((await lstat(dir)).mode & 0o777, 0o700, dir);
    }
    const marker = path.join(sessionHome, "data", "opencode", "session.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(marker, '{"sessionId":"durable-session-bytes"}', { mode: 0o600 });
    const relaunched = await prepareOpenCodeSessionHome(home, childId);
    assert.equal(relaunched, sessionHome);
    assert.equal(await import("node:fs/promises").then(m => m.readFile(marker, "utf8")), '{"sessionId":"durable-session-bytes"}');
    const viaAt = await prepareOpenCodeSessionHomeAt(home, sessionHome);
    assert.equal(viaAt, sessionHome);
    await assert.rejects(prepareOpenCodeSessionHomeAt(home, "/etc/escape"), /OPENCODE_SESSION_HOME_INVALID/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

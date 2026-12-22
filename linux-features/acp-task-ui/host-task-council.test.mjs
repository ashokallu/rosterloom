import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";

const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require("./host-renderer-bridge.js");
const { ROUTES } = require("./host-main-bridge.js");

const ROLES = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];

// Quorum and width belong to role-policy.jsonc; the policy revision follows it.
function rolePolicyText(workhorseWidth) {
  return JSON.stringify({
    version: 1,
    roles: Object.fromEntries(ROLES.map((role) => {
      const width = role === "workhorse" ? workhorseWidth : 4;
      return [role, { quorum: 1, width, "parallel-agents": width }];
    })),
  });
}

function configText(workhorseQuorum = 0, workhorseSeats = []) {
  return JSON.stringify({
    version: 2,
    roles: Object.fromEntries(ROLES.map((role) => [role, {
      quorum: role === "workhorse" ? workhorseQuorum : 0,
      width: 1,
      seats: role === "workhorse" ? workhorseSeats : [],
    }])),
  });
}

async function fixture(t, { workhorseQuorum = 0 } = {}) {
  const root = await mkdtemp(join(tmpdir(), "task-council-"));
  execFileSync("git", ["init", "-q", root]);
  await mkdir(join(root, ".codex-council"));
  const configFile = join(root, ".codex-council/config.jsonc");
  await writeFile(configFile, configText(workhorseQuorum));
  const hosts = [];
  async function host() {
    const value = createAcpChildTaskHost({
      rootDir: join(root, "children"),
      storeFactory: createChildTaskStore,
    });
    hosts.push(value);
    return value;
  }
  t.after(async () => {
    for (const value of hosts) await value.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { root, configFile, host };
}

function preferences(council) {
  return {
    version: 1,
    revision: council.turnPolicy.revision,
    rankWorkhorses: false,
    mainRoles: ["workhorse"],
    autoApprovePlans: false,
    parallelAgents: Object.fromEntries(ROLES.map((role) => [role, role === "workhorse" ? 1 : 0])),
  };
}

function rendererBridge(host) {
  const calls = [];
  const post = async (route, payload) => {
    calls.push({ route, params: structuredClone(payload.params) });
    if (route === ROUTES.prepareGrant) return host.prepareGrant(payload.params);
    if (route === ROUTES.grantCommit) return host.grantCommit(payload.params);
    if (route === ROUTES.readTaskCouncil) return host.readTaskCouncil(payload.params);
    if (route === ROUTES.revokeTaskCouncil) return host.revokeTaskCouncil(payload.params);
    throw new Error(`unexpected fixture route: ${route}`);
  };
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: "fake.js", requestExportName: "post" })
    .replace('import("./fake.js")', "Promise.resolve({post:post})");
  const context = { post };
  vm.runInNewContext(source, context);
  return { bridge: context.__codexLinuxAcpTaskUiBridge, calls };
}

async function commitTaskSelection(host, projectRoot, taskId, turnSettings, scope = "task") {
  const selection = {
    conversationId: taskId,
    projectRoot,
    agentKinds: [],
    agentConfigs: [],
    councilPreferences: turnSettings,
    councilSelectionScope: scope,
  };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  return host.grantCommit({
    ...selection,
    threadId: taskId,
    turnId: `turn-${taskId}`,
    intentId: prepared.json.intentId,
  });
}

test("task A keeps its council across restart while task B remains disabled until explicit revocation", async (t) => {
  const f = await fixture(t);
  const council = await loadProjectCouncilDefaults({ projectRoot: f.root });
  const turnSettings = preferences(council);

  const first = await f.host();
  const committed = await commitTaskSelection(first, f.root, "task-a", turnSettings);
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.councilSelectionScope, "task");
  assert.equal(committed.json.taskCouncil?.saved, true, committed.json.taskCouncil?.reason);
  assert.match(committed.json.taskCouncil.revision, /^[0-9a-f-]{36}$/);
  const storedFiles = await readdir(join(f.root, "children/task-councils"));
  assert.equal(storedFiles.length, 1);
  const storedMode = await stat(join(f.root, "children/task-councils", storedFiles[0]));
  assert.equal(storedMode.mode & 0o077, 0);
  assert.equal(storedMode.uid, process.getuid());
  const turnOnly = await commitTaskSelection(first, f.root, "task-b", turnSettings, "turn");
  assert.equal(turnOnly.ok, true, turnOnly.error);
  assert.equal(turnOnly.json.taskCouncil, undefined);
  assert.equal((await first.readTaskCouncil({ conversationId: "task-b" })).json.state, "none");
  assert.equal((await first.shutdown()).confirmedEmpty, true);

  const second = await f.host();
  const restored = await second.readTaskCouncil({ conversationId: "task-a" });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(restored.json.state, "saved");
  assert.equal(restored.json.dispatchAuthorized, false);
  assert.equal(restored.json.revalidationRequired, true);
  assert.equal((await second.readTaskCouncil({ conversationId: "task-b" })).json.state, "none");
  const laterTurn = await second.codexGrant({
    conversationId: "task-a",
    sourceThreadId: "task-a",
    sourceTurnId: "later-turn",
    sourceHostId: "local",
    sourceCallId: "later-call",
  });
  assert.equal(laterTurn.ok, false);
  assert.equal(laterTurn.code, "council_not_recorded");

  // An obsolete quorum key left in config.jsonc changes no role, so the council stays saved.
  await writeFile(f.configFile, configText(1));
  assert.equal((await second.readTaskCouncil({ conversationId: "task-a" })).json.state, "saved");

  await writeFile(join(f.root, ".codex-council/role-policy.jsonc"), rolePolicyText(3));
  const stale = await second.readTaskCouncil({ conversationId: "task-a" });
  assert.equal(stale.json.state, "stale");
  assert.match(stale.json.reason, /configuration changed/u);
  assert.equal(stale.json.dispatchAuthorized, false);
  const revoked = second.revokeTaskCouncil({
    conversationId: "task-a",
    expectedRevision: stale.json.revision,
  });
  assert.equal(revoked.ok, true, revoked.error);
  assert.equal((await second.readTaskCouncil({ conversationId: "task-a" })).json.state, "revoked");
  assert.equal((await second.readTaskCouncil({ conversationId: "task-b" })).json.state, "none");
  assert.equal((await second.shutdown()).confirmedEmpty, true);
  const third = await f.host();
  assert.equal((await third.readTaskCouncil({ conversationId: "task-a" })).json.state, "revoked");
  assert.equal((await third.readTaskCouncil({ conversationId: "task-b" })).json.state, "none");
});

test("a task-scoped council cannot commit after its project configuration changes", async (t) => {
  const f = await fixture(t);
  const council = await loadProjectCouncilDefaults({ projectRoot: f.root });
  const turnSettings = preferences(council);
  const host = await f.host();
  const invalidScope = await host.prepareGrant({
    conversationId: "task-race",
    projectRoot: f.root,
    agentKinds: [],
    agentConfigs: [],
    councilPreferences: turnSettings,
    councilSelectionScope: "global",
  });
  assert.equal(invalidScope.ok, false);
  assert.match(invalidScope.error, /Invalid council selection scope/u);
  const selection = {
    conversationId: "task-race",
    projectRoot: f.root,
    agentKinds: [],
    agentConfigs: [],
    councilPreferences: turnSettings,
    councilSelectionScope: "task",
  };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  await writeFile(f.configFile, configText(0, [{ agent: "codex-acp", model: "model-a", "reasoning-effort": "high" }]));
  const committed = await host.grantCommit({
    ...selection,
    threadId: "task-race",
    turnId: "turn-race",
    intentId: prepared.json.intentId,
  });
  assert.equal(committed.ok, false);
  assert.match(committed.error, /configuration changed before this task selection was committed/u);
  assert.equal((await host.readTaskCouncil({ conversationId: "task-race" })).json.state, "none");
});

test("the renderer bridge carries task scope and confirms explicit task-council revocation", async (t) => {
  const f = await fixture(t);
  const council = await loadProjectCouncilDefaults({ projectRoot: f.root });
  const host = await f.host();
  const { bridge, calls } = rendererBridge(host);
  const selection = {
    conversationId: "task-bridge",
    projectRoot: f.root,
    agentKinds: [],
    agentConfigs: [],
    councilPreferences: preferences(council),
    councilSelectionScope: "task",
  };
  const prepared = await bridge.prepareGrant(selection);
  assert.equal(prepared.prepared, true, prepared.error);
  assert.equal(prepared.councilSelectionScope, "task");
  assert.equal(calls.find((entry) => entry.route === ROUTES.prepareGrant).params.councilSelectionScope, "task");
  const committed = await bridge.grantCommit({
    ...selection,
    threadId: "task-bridge",
    turnId: "turn-bridge",
    intentId: prepared.intentId,
  });
  assert.equal(committed.committed, true, committed.error);
  assert.equal(committed.taskCouncil?.saved, true, committed.taskCouncil?.reason);
  assert.equal(calls.find((entry) => entry.route === ROUTES.grantCommit).params.councilSelectionScope, "task");
  const saved = await bridge.readTaskCouncil({ conversationId: "task-bridge" });
  assert.equal(saved.state, "saved");
  assert.equal(saved.dispatchAuthorized, false);
  const revoked = await bridge.revokeTaskCouncil({
    conversationId: "task-bridge",
    expectedRevision: saved.revision,
  });
  assert.equal(revoked.revoked, true, revoked.error);
  assert.equal((await bridge.readTaskCouncil({ conversationId: "task-bridge" })).state, "revoked");
});

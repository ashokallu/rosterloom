import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createChildTaskStore } from "./child-task-store.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import {
  buildStoredCouncilFacts,
  createStoredCouncilActivityView,
  createStoredCouncilFactsAdapter,
} from "./host-council-view.mjs";
import { evaluateHostBoundary } from "./host-council-admission.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";
import { createProductionCouncilRoutes } from "./host-council-production-routes.mjs";
import {
  FEATURE_DIR_ENV,
  ROUTE_GLOBAL,
  RUNTIME_MODULE,
  hostLoaderSource,
} from "./host-main-bridge.js";

const conversationId = "synthetic-reporting-chat";
const now = Date.parse("2026-01-01T12:00:00Z");
const privateText = "synthetic-private-council-detail";
const roles = ["architect", "critic"];

function child(index, { role = roles[index % 2], activityState = "idle", ...overrides } = {}) {
  return {
    childId: `${privateText}-${index}`,
    parentTaskId: conversationId,
    status: "running",
    activityState,
    activityObservedAt: new Date(now).toISOString(),
    modelId: "claude-opus",
    currentPurpose: privateText,
    council: { assignments: [{ role, current: true, state: activityState, reason: privateText }] },
    ...overrides,
  };
}

async function project(facts) {
  const projector = createStoredCouncilActivityView({ readStoredFacts: () => facts });
  const result = await projector.readStoredView({ conversationId, viewerContext: { principalDigest: "testviewer" } });
  assert.equal(result.ok, true);
  return result.json;
}

test("Only the busy Council seat is current in a twelve-session roster", async () => {
  const children = Array.from({ length: 12 }, (_, index) =>
    child(index, { activityState: index === 0 ? "working" : "idle" }));
  const view = await project(buildStoredCouncilFacts({ children, now, conversationId }));
  const current = view.assignments.roles.filter(row => !row.recorded);
  const recorded = view.assignments.roles.filter(row => row.recorded);
  assert.deepEqual(current.map(row => [row.role, row.ownerType]), [["architect", "external"]]);
  assert.equal(recorded.length, 12);
  assert.deepEqual(recorded.map(row => row.role), children.map((_, index) => roles[index % 2]));
  assert.equal(recorded.filter(row => row.role === "architect").length, 6);
  assert.equal(recorded.filter(row => row.role === "critic").length, 6);
  assert.equal(recorded.filter(row => row.displayState === "waiting-follow-up").length, 11);
  assert.equal(view.progress.active, 1);
  assert.equal(view.availability.presence, "unavailable");
  assert.equal(view.availability.enabledCount, null);
  assert.equal(view.duties.presence, "unavailable");
  assert.equal(view.operationalUsage.presence, "unavailable");
  assert.equal(JSON.stringify(view).includes(privateText), false);

  children[0] = child(0);
  const idle = await project(buildStoredCouncilFacts({ children, now, conversationId }));
  assert.equal(idle.progress.active, 0);
  assert.equal(idle.assignments.roles.filter(row => row.recorded).length, 12);
  assert.equal(idle.assignments.roles.every(row => row.displayState === "waiting-follow-up"), true);
});

test("Saved, ended, stale and unrelated work cannot become current Council assignments", async () => {
  const children = [
    child(0, { activityState: "working", status: "completed" }),
    child(1, { activityState: "working", savedFallback: true }),
    child(2, { activityState: "working", activityObservedAt: new Date(now - 120_000).toISOString() }),
    child(3, { activityState: "working", council: { assignments: [{ role: "critic", current: true, state: "recorded" }] } }),
    child(4, { activityState: "working", council: { assignments: [] } }),
    child(5, { status: "uncertain", council: { assignments: [] } }),
    child(6, { activityState: "working", activityObservedAt: new Date(now + 1000).toISOString() }),
  ];
  const view = await project(buildStoredCouncilFacts({ children, now, conversationId }));
  assert.equal(view.assignments.roles.every(row => row.recorded), true);
  assert.equal(view.progress.active, 2);
  assert.equal(view.progress.settled, 1);
  assert.equal(view.progress.uncertain, 1);
  assert.equal(view.holds.list.length, 1);
  assert.equal(view.assignments.roles.filter(row => row.displayState === "stale").length, 2);

  const stored = await project(buildStoredCouncilFacts({
    children: [child(7, { activityState: "working" })], now, conversationId, storedOnly: true,
  }));
  assert.equal(stored.progress.active, 0);
  assert.equal(stored.assignments.roles.length, 1);
  assert.equal(stored.assignments.roles[0].displayState, "saved");
  assert.equal(stored.assignments.roles[0].live, false);
});

test("Only explicit reporting can establish zero available roles or calls", async () => {
  const missing = await project(buildStoredCouncilFacts({ acpEnabled: true }));
  assert.equal(missing.availability.enabledCount, null);
  assert.equal(missing.assignments.presence, "unavailable");
  assert.equal(missing.progress.presence, "unavailable");
  assert.equal(missing.operationalUsage.callsActual, undefined);

  const explicit = await project({
    ...buildStoredCouncilFacts({ children: [], councilWorkflow: { enabledRoles: [] }, acpEnabled: true }),
    operationalUsage: { callsActual: 0, callsUncertain: -1 },
  });
  assert.equal(explicit.availability.presence, "none");
  assert.equal(explicit.availability.enabledCount, 0);
  assert.equal(explicit.assignments.presence, "none");
  assert.equal(explicit.assignments.roles.length, 0);
  assert.equal(explicit.duties.presence, "unavailable");
  assert.equal(explicit.operationalUsage.callsActual, 0);
  assert.equal(explicit.operationalUsage.callsReserved, null);
  assert.equal(explicit.operationalUsage.callsUncertain, null);
});

test("Recorded workflow role labels and counts survive ACP being off", async () => {
  const readFacts = createStoredCouncilFactsAdapter({
    readCouncilWorkflow: async () => ({ enabledRoles: ["Workhorse", "Critic"] }),
    getAcpEnabled: () => false,
  });
  const view = await project(await readFacts({ conversationId, taskId: conversationId }));
  assert.equal(view.availability.acpEnabled, false);
  assert.equal(view.availability.enabledCount, 2);
  assert.deepEqual(view.availability.roles, ["Workhorse", "Critic"]);
  assert.equal(view.duties.presence, "unavailable");
});

const require = createRequire(import.meta.url);
const featureDir = fileURLToPath(new URL(".", import.meta.url));
const localSender = {
  appServerConnectionRegistry: {
    getMaybeConnection: () => ({
      hostId: "local",
      isLocalAppServerConnection: () => true,
      captureRequestLifetime() {},
      registerInternalNotificationHandler() {},
    }),
  },
};

function createBridge({ host = null, acpEnabled = host !== null,
  stored = { ok: true, json: { children: [], storedOnly: true } } } = {}) {
  const runtime = `export const createStoredAcpActivityReader = () => ({ list: () => (${JSON.stringify(stored)}) });`;
  const fixtureRequire = name => {
    if (name === "electron") return { app: { on() {}, quit() {} } };
    if (name === "node:fs") return { existsSync: path => basename(path) === RUNTIME_MODULE };
    if (name === "node:url") return { pathToFileURL: path => basename(path) === RUNTIME_MODULE
      ? new URL(`data:text/javascript,${encodeURIComponent(runtime)}`) : pathToFileURL(path) };
    return require(name);
  };
  const globals = { __codexLinuxAcpWorkspaceTrustStoreV1: {} };
  // Give the generated bridge a preloaded router without starting ACP.
  const source = hostLoaderSource()
    .replace("activeHostRouter=null", "activeHostRouter=fixtureRouter")
    .replace("acpStartupEnabled=false", `acpStartupEnabled=${acpEnabled}`)
    .replace("acpDefaultEnabled=false", `acpDefaultEnabled=${acpEnabled}`);
  const install = new Function("require", "process", "globalThis", "fixtureRouter", source);
  install(fixtureRequire, { env: { [FEATURE_DIR_ENV]: featureDir } }, globals, host && { host });
  const route = globals[ROUTE_GLOBAL];
  return (params = { conversationId }, owner = localSender) =>
    route("readCouncilActivityView", params, owner, { id: 1 });
}

test("Host bridge reports exact active grant roles and discards foreign and historical selection", async () => {
  const calls = [];
  let grantActive = true;
  const view = createBridge({ host: {
    list(params, options) {
      calls.push({ params, options });
      if (params.grantOnly !== true) return { ok: true, json: { children: [
        child(0, { activityState: "working", activityObservedAt: new Date().toISOString() }),
        child(1, { parentTaskId: "foreign-chat" }),
      ] } };
      const roles = { activeRoles: ["architect", "planner"], mainRoles: ["planner"], roster: privateText };
      return { ok: true, json: { threadId: conversationId, state: grantActive ? "active" : "none",
        roles, lastAgentGrant: { roles, workspace: privateText } } };
    },
  } });

  assert.equal((await view({ conversationId, viewerContext: {} })).ok, false);
  assert.equal((await view({ conversationId }, {})).ok, false);
  assert.equal(calls.length, 0);
  const active = await view();
  assert.equal(active.ok, true);
  assert.deepEqual(active.json.availability.roles, ["architect", "planner"]);
  assert.equal(active.json.availability.eligibilityState, "observational");
  assert.equal(active.json.duties.presence, "unavailable");
  assert.equal(active.json.assignments.roles.filter(row => row.ownerType === "main_explicit").length, 1);
  assert.equal(active.json.assignments.roles.filter(row => row.recorded).length, 1);
  assert.equal(active.json.progress.active, 1);
  assert.equal(JSON.stringify(active).includes(privateText), false);
  assert.equal(calls.length, 2);
  assert.equal(calls.every(({ params, options }) => params.conversationId === conversationId &&
    options.deferRecovery === true && options.reconcileFirstLoad === false), true);

  grantActive = false;
  const historical = await view();
  assert.equal(historical.json.availability.enabledCount, null);
  assert.equal(historical.json.assignments.roles.some(row => row.ownerType === "main_explicit"), false);
});

test("Cold host bridge keeps saved Council history without reporting it as live", async () => {
  const view = createBridge({ stored: { ok: true, json: { storedOnly: true, children: [
    child(0, { activityState: "working", activityObservedAt: new Date().toISOString() }),
  ] } } });
  const result = await view();
  assert.equal(result.ok, true);
  assert.equal(result.json.assignments.roles.length, 1);
  assert.equal(result.json.assignments.roles[0].recorded, true);
  assert.equal(result.json.assignments.roles[0].displayState, "saved");
  assert.equal(result.json.availability.enabledCount, null);
  assert.equal(result.json.operationalUsage.presence, "unavailable");
});

test("An ACP-off bridge does not report a retained grant as active", async () => {
  let grantReads = 0;
  const view = createBridge({ acpEnabled: false, host: {
    list(params) {
      if (params.grantOnly) grantReads++;
      return { ok: true, json: {
        children: [],
        threadId: conversationId,
        state: "active",
        roles: { activeRoles: ["architect"], mainRoles: ["planner"] },
      } };
    },
  } });
  const result = await view();
  assert.equal(result.ok, true);
  assert.equal(result.json.availability.presence, "unavailable");
  assert.equal(result.json.assignments.roles.length, 0);
  assert.equal(grantReads, 0);
});

test("The bridge projects real Council duties and keeps request samples distinct from Council calls", async () => {
  const dutyEvaluation = evaluateHostBoundary({ boundary: "B07", trusted: {} });
  const host = {
    list(params) {
      if (params.grantOnly === true) return { ok: false };
      return { ok: true, json: { children: [child(0, {
        usageSpeed: { meanTokensPerSecond: 12, requestCount: 5 },
      })] } };
    },
    readCouncilReporting(target) {
      assert.equal(target, conversationId);
      return { dutyEvaluation, operationalUsage: {
        callsActual: 0, callsUncertain: 1, spendActual: 4, spendSource: "estimated",
      } };
    },
  };
  const view = createBridge({ host });
  const result = await view();
  assert.equal(result.ok, true);
  assert.equal(result.json.duties.presence, "none");
  assert.equal(result.json.duties.obligations.length > 0, true);
  assert.equal(result.json.duties.obligations.every(duty => duty.scope === "B07"), true);
  assert.equal(result.json.assignments.roles[0].telemetry.requestCount, 5);
  assert.equal(result.json.operationalUsage.callsActual, 0);
  assert.equal(result.json.operationalUsage.callsReserved, null);
  assert.equal(result.json.operationalUsage.callsUncertain, 1);
  assert.equal(result.json.operationalUsage.spendActual, null);
});

test("Production accounting reaches the bridge only for the exact task", async t => {
  const rootDir = await mkdtemp(join(tmpdir(), "council-reporting-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const ledgerId = `${privateText}-ledger`;
  const checkpoint = {
    parts: [{
      records: [{
        id: conversationId,
        attempts: [{ id: `${privateText}-attempt`, state: "settled", ledgers: [ledgerId], cost: { call: "actual" } }],
      }],
      ledgers: [{ id: ledgerId, unit: "calls", actual: 1, reserved: 0, uncertain: 0 }],
    }],
    usage: [],
  };
  const councilRoutes = createProductionCouncilRoutes({
    activation: isolatedActivation({ mode: "observe" }),
    lookup: () => null,
    history: { read: () => checkpoint, save() {} },
  });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes });
  const readView = createBridge({ host });

  assert.equal(await host.readCouncilReporting(` ${conversationId}`), null);
  const result = await readView();
  assert.equal(result.ok, true);
  assert.equal(result.json.operationalUsage.callsActual, 1);
  assert.equal(result.json.operationalUsage.callsReserved, 0);
  assert.equal(result.json.operationalUsage.callsUncertain, 0);
  assert.equal(result.json.duties.presence, "unavailable");
  assert.equal(JSON.stringify(result).includes(privateText), false);

  for (const scope of [{ conversationId, taskId: "other-task" }, { conversationId: "other-chat" }]) {
    const unrelated = await readView(scope);
    assert.equal(unrelated.ok, true);
    assert.equal(unrelated.json.operationalUsage.presence, "unavailable");
  }
});

test("The service drops a duty report when its turn changes during the read", async t => {
  const rootDir = await mkdtemp(join(tmpdir(), "council-reporting-turn-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const report = Promise.withResolvers();
  const host = createAcpChildTaskHost({
    rootDir,
    storeFactory: createChildTaskStore,
    councilRoutes: { connect() {}, readCouncilReporting: () => report.promise },
  });
  const selection = { conversationId, agentKinds: [], agentConfigs: [] };
  async function commitTurn(turnId) {
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    const committed = await host.grantCommit({
      ...selection, threadId: conversationId, turnId, intentId: prepared.json.intentId,
    });
    assert.equal(committed.ok, true);
  }
  await commitTurn("reporting-first-turn");
  const pending = host.readCouncilReporting(conversationId);
  await commitTurn("reporting-next-turn");
  report.resolve({
    dutyEvaluation: evaluateHostBoundary({ boundary: "B07", trusted: {} }),
    operationalUsage: { callsActual: 1 },
  });
  const result = await pending;
  assert.equal(result.dutyEvaluation, null);
  assert.equal(result.operationalUsage.callsActual, 1);
});

"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  applyAcpHostMainBridgePatch,
  readAcpTurnHistory,
  rebindAcpCheckout,
  REBIND_CHECKOUT_GLOBAL,
  ROUTES,
} = require("./host-main-bridge.js");
const { adaptConnection } = require("./connection-shape.js");
const { applyAgentWorkspaceMainBridgePatch } = require("../agent-workspace/patch.js");

const source = [
  'exports.ids=[45],exports.modules={35575(e,t,r){"use strict";r.d(t,{V:()=>ViewMessageHandler});',
  "class ViewMessageHandler{hostId;windowManager;chunkedMessageSender;globalState;",
  "constructor(e,t,r){this.globalState=e,this.chunkedMessageSender=r}",
  'async handleMessage(e,t){switch(t.type){case"log-message":break;case"other":break}}}',
  "}};\n//# sourceMappingURL=early-bootstrap-45.js.map",
].join("");

test("the host message route dispatches ACP requests and refuses unrelated routes", async () => {
  const patched = applyAcpHostMainBridgePatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyAcpHostMainBridgePatch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  const sandbox = {
    exports: {}, process: { env: {} }, Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    },
  };
  vm.runInNewContext(patched + ';this.Handler=(()=>{let t={};exports.modules[35575]({},t,{d:(e,g)=>Object.entries(g).forEach(([k,f])=>Object.defineProperty(e,k,{get:f}))});return t.V})();', sandbox);
  const calls = [], replies = [];
  sandbox.__codexLinuxAcpHostRouteV1 = async (action, params) => { calls.push([action, params]); return { ok: true, json: { received: params } }; };
  const host = new sandbox.Handler({}, {}, { sendInlineMessageForView: (_view, message) => replies.push(message) });
  const connection = { hostId: 'local', connection: {}, isLocalAppServerConnection: () => true,
    async listThreadTurns() { return { data: [{ id: 'turn', status: 'completed', items: [] }], nextCursor: null }; } };
  host.appServerConnectionRegistry = { getMaybeConnection: () => connection };
  const view = { id: 7 };
  const request = (requestId, url, body) => host.handleMessage(view, { type: "codex-linux-host-request", requestId, url, body });
  await request("1", `vscode://codex/${ROUTES.list}`, '{"taskId":"task"}');
  await request("2", `vscode://codex/${ROUTES.list}`, "{");
  await request("3", "vscode://codex/other", "{}");
  await request("4", `vscode://codex/${ROUTES.turnHistory}`, '{"conversationId":"task"}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "list");
  assert.equal(calls[0][1].taskId, "task");
  assert.equal(replies[0].type, "codex-linux-host-response");
  assert.deepEqual(JSON.parse(replies[0].bodyJsonString), { ok: true, json: { received: { taskId: "task" } } });
  assert.equal(replies[1].responseType, "error");
  assert.equal(replies[2].status, 404);
  assert.deepEqual(JSON.parse(replies[3].bodyJsonString), { ok: true, json: { turns: [{ turnId: 'turn', status: 'completed' }], nextCursor: null } });
});

test("current host fetch route refuses ambiguous ownership", () => {
  const ambiguous = source + source;
  assert.equal(applyAcpHostMainBridgePatch(ambiguous), ambiguous);
});

test("the ACP-off host loads only the stored activity reader", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-off-host-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  const effortFile = path.join(feature, "saved-effort");
  await fs.writeFile(effortFile, "low");
  await fs.writeFile(path.join(feature, "host-runtime.mjs"), `
    import { readFile } from "node:fs/promises";
    export async function createStoredAcpActivityReader() {
      let currentEffortId;
      return {
        list: async params => {
          if (currentEffortId === undefined || params.freshStored === true)
            currentEffortId = await readFile(new URL("saved-effort", import.meta.url), "utf8");
          return { ok: true, json: { children: [{ parentTaskId: params.conversationId, currentEffortId }], storedOnly: true } };
        },
        read: async params => ({ ok: true, json: { child: { childId: params.childId }, storedOnly: true } }),
      };
    }
    export async function createAcpChildTaskRouter() { throw Error("router must not start"); }
  `);
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    } };
  sandbox.require.cache = {};
  const script = new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  script.runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const result = await route("list", { conversationId: "task" });
  assert.equal(result.ok, true);
  assert.equal(result.json.storedOnly, true);
  assert.equal(result.json.children[0].parentTaskId, "task");
  assert.equal(result.json.children[0].currentEffortId, "low");
  await fs.writeFile(effortFile, "high");
  const storedScope = { conversationId: "task", storedFallback: true };
  const fresh = await route("list", { ...storedScope, freshStored: true });
  assert.equal(fresh.json.storedOnly, true);
  assert.equal(fresh.json.children[0].currentEffortId, "high");
  const cached = await route("list", storedScope);
  assert.equal(cached.json.children[0].currentEffortId, "high", "Activity callers reuse the refreshed reader");
  assert.equal((await route("list", { conversationId: "task", freshStored: true })).json.children[0].currentEffortId, "high");
  assert.equal((await route("list", { ...storedScope, freshStored: true, grantOnly: true })).ok, false);
  assert.equal((await route("read", { conversationId: "task", childId: "child" })).json.storedOnly, true);
  assert.equal((await route("list", { conversationId: "task", grantOnly: true })).ok, false);
  assert.equal((await route("send", { conversationId: "task" })).ok, false);
});

test("project branch metadata answers while ACP is off and never starts the router", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-off-branch-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-council-defaults.mjs"),
    'export async function projectCouncilPresence(p){return {present:false,gitCheckout:true,projectBranch:"topic/"+p.projectRoot.split("/").pop(),branchState:"branch"}}');
  await fs.writeFile(path.join(feature, "host-runtime.mjs"),
    'export async function createStoredAcpActivityReader(){return {}};\nexport async function createAcpChildTaskRouter(){throw Error("router must not start")};');
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    } };
  sandbox.require.cache = {};
  const script = new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  script.runInNewContext(sandbox);
  const result = await sandbox.__codexLinuxAcpHostRouteV1("projectCouncilPresence", { projectRoot: "/work/proj" });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.projectBranch, "topic/proj");
  assert.equal(result.json.branchState, "branch");
  assert.equal((await sandbox.__codexLinuxAcpHostRouteV1("send", { conversationId: "task" })).ok, false,
    "the ACP-off gate still refuses agent work");
});

test("both ACP bridges preserve exact-turn interruption while ACP is off", async t => {
  const { rendererBridgeSource } = require("./host-renderer-bridge.js");
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-off-control-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"), `
    export function createStoredAcpActivityReader() {
      return { read: ({ childId, conversationId }) => ({ ok: true, json: {
        storedOnly: true, child: { childId, parentTaskId: conversationId, messages: [] },
      } }) };
    }
    let turn = "running-turn";
    export function createAcpChildTaskRouter() {
      return { async route(action, params) {
        if (action === "eligibleAgents") return { ok: true, json: { agents: [] } };
        if (params.conversationId !== "parent" || params.childId !== "child")
          return { ok: false, error: "unavailable" };
        if (action === "read" && params.interruptControlOnly === true && turn) {
          return { ok: true, json: { childId: params.childId, conversationId: params.conversationId,
            messageId: turn, interrupt: true, interrupting: false, steer: true } };
        }
        if (action === "interruptTurn" && turn && params.messageId === turn) {
          turn = null;
          return { ok: true, json: { childId: params.childId, interrupted: true, sessionRetained: true } };
        }
        return { ok: false, error: "unavailable" };
      } };
    }
  `);
  const main = { exports: {}, process: { env: {
    CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature, CODEX_LINUX_ACP_CHILD_TASK_ROOT: feature,
  } }, Buffer, require(name) {
    if (name === "electron") return { app: { on() {}, quit() {} } };
    if (name === "node:module") return {};
    return require(name);
  } };
  main.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(main);
  const route = main.__codexLinuxAcpHostRouteV1;
  const scope = { conversationId: "parent", childId: "child" };
  const cold = await route("read", scope);
  assert.equal(cold.json.storedOnly, true);
  assert.equal(cold.json.liveInterruptControl, undefined);
  assert.match((await route("interruptTurn", { ...scope, messageId: "running-turn" })).error, /ACP is off/);

  await route("setAcpStartupEnabled", { enabled: true });
  assert.equal((await route("eligibleAgents", {})).ok, true);
  const renderer = {
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0, clearTimeout() {},
    setInterval: () => ({ unref() {} }), clearInterval() {},
    Event: class { constructor(type) { this.type = type; } },
    __fixtureRequire: () => ({ createHostRequest: (endpoint, { params }) =>
      route(Object.keys(ROUTES).find(key => ROUTES[key] === endpoint), params) }),
  };
  renderer.__fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(rendererBridgeSource({
    requestAsset: "request.js", requestExportName: "createHostRequest", requestModuleId: "fixture",
    requestChunkId: 0, requireName: "__fixtureRequire", initialEnabledForTests: true,
  }), renderer);
  const bridge = renderer.__codexLinuxAcpTaskUiBridge;
  await bridge.setAcpEnabled({ enabled: false, conversationId: scope.conversationId });
  const chatOff = await bridge.read(scope);
  assert.equal(chatOff.storedOnly, true);
  assert.equal(chatOff.liveInterruptControl.messageId, "running-turn");
  assert.equal(chatOff.liveInterruptControl.steer, undefined);
  assert.equal((await bridge.read({ ...scope, conversationId: "other" })).liveInterruptControl, undefined);
  assert.match((await route("send", scope)).error, /ACP is off/);

  await bridge.setAcpEnabled({ enabled: false });
  assert.equal(bridge.acpEnabled, false);
  const globalOff = await bridge.read(scope);
  assert.equal(globalOff.liveInterruptControl.interrupt, true);
  assert.equal(typeof (await bridge.interruptTurn({ ...scope, messageId: "stale-turn" })).error, "string");
  const result = await bridge.interruptTurn({ ...scope, messageId: globalOff.liveInterruptControl.messageId });
  assert.equal(result.interrupted, true);
  assert.equal(result.sessionRetained, true);
  assert.equal((await bridge.read(scope)).liveInterruptControl, undefined);
  assert.match((await route("send", scope)).error, /ACP is off/);
});

test("native usage checks require the exact current grant before invoking the host", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-usage-host-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"),
    'export async function createAcpChildTaskRouter(){return {route:async(action)=>({ok:true,json:{action,committed:action==="grantCommit"}}),shutdown:async()=>({confirmedEmpty:true})}}');
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) { if (name === "electron") return { app: { on() {}, quit() {} } }; if (name === "node:module") return {}; return require(name); } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  await route("setAcpStartupEnabled", { enabled: true });
  await route("eligibleAgents", {});
  const current = { conversationId: "thread", sourceThreadId: "thread", sourceTurnId: "turn",
    sourceHostId: "local", agentKind: "claude-code" };
  assert.equal((await route("codexProviderUsage", current)).ok, false);
  await route("grantCommit", { threadId: "thread", turnId: "turn", agentConfigs: [{}] });
  assert.equal((await route("codexProviderUsage", { ...current, sourceTurnId: "older-turn" })).ok, false);
  assert.equal((await route("codexProviderUsage", current)).json.action, "codexProviderUsage");
});

test("turning ACP off refuses Autopilot native control and re-enabling while off", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-autopilot-host-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"),
    'export async function createAcpChildTaskRouter(){return {route:async(action)=>({ok:true,json:{action}}),dispatchNative:async(origin)=>({ok:true,json:{tool:origin.tool}}),shutdown:async()=>({confirmedEmpty:true})}}');
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) { if (name === "electron") return { app: { on() {}, quit() {} } }; if (name === "node:module") return {}; return require(name); } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  await route('setAcpStartupEnabled', { enabled: true });
  await route('eligibleAgents', {});
  await route('setAcpStartupEnabled', { enabled: false });
  assert.equal((await route('setAutopilotMode', { enabled: false })).json.action, 'setAutopilotMode');
  assert.equal((await route('setAutopilotMode', { enabled: true })).ok, false);
  const origin = { tool: 'acp_autopilot', assertCurrent() {} };
  await assert.rejects(sandbox.__codexLinuxAcpCoreDispatchV1(origin, {}, {}), /ACP is off/);
  await assert.rejects(sandbox.__codexLinuxAcpCoreDispatchV1({ ...origin, tool: 'acp_send_child_task' }, {}, {}), /ACP is off/);
  await route('setAcpStartupEnabled', { enabled: true });
  assert.equal((await sandbox.__codexLinuxAcpCoreDispatchV1(origin, {}, {})).json.tool, 'acp_autopilot');
});

test("Desktop quit accepts a durable host hold but still rejects an unfinished drain", async t => {
  for (const [shutdownResult, expectedQuits] of [
    [{ confirmedEmpty: false, confirmedDrainedWithHostHolds: true }, 1],
    [{ confirmedEmpty: false, confirmedDrainedWithHostHolds: false }, 0],
  ]) {
    const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-quit-host-"));
    t.after(() => fs.rm(feature, { recursive: true, force: true }));
    await fs.writeFile(path.join(feature, "host-runtime.mjs"),
      `export async function createAcpChildTaskRouter(){return {route:async()=>({ok:true}), shutdown:async()=>(${JSON.stringify(shutdownResult)})}}`);
    let beforeQuit, quits = 0, prevented = 0;
    const app = { on(name, handler) { if (name === "before-quit") beforeQuit = handler; }, quit() { quits++; } };
    const sandbox = { setTimeout, clearTimeout, exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
      console: { error() {}, warn() {} },
      require(name) { if (name === "electron") return { app }; if (name === "node:module") return {}; return require(name); } };
    sandbox.require.cache = {};
    const script = new vm.Script(applyAcpHostMainBridgePatch(source),
      { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
    script.runInNewContext(sandbox);
    await sandbox.__codexLinuxAcpHostRouteV1("setAcpStartupEnabled", { enabled: true });
    await sandbox.__codexLinuxAcpHostRouteV1("eligibleAgents", {});
    beforeQuit({ preventDefault() { prevented++; } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(prevented, 1);
    assert.equal(quits, expectedQuits);
  }
});

test('turn history reads only bounded metadata from the current local app-server', async () => {
  const transport = {}, calls = [];
  const connection = { hostId: 'local', connection: transport, disposed: false,
    isLocalAppServerConnection: () => true,
    async listThreadTurns(threadId, options) {
      calls.push({ threadId, options });
      return { data: [{ id: 'newer', status: 'inProgress', items: [{ text: 'must not leave the host' }] },
        { id: 'older', status: 'completed', items: [] }], nextCursor: 'next-page' };
    } };
  const owner = { appServerConnectionRegistry: { getMaybeConnection: () => connection } };
  const result = await readAcpTurnHistory(owner, { conversationId: 'chat', cursor: null });
  assert.deepEqual(calls, [{ threadId: 'chat', options: { cursor: null, itemsView: 'notLoaded', limit: 50 } }]);
  assert.deepEqual(result, { ok: true, json: { turns: [{ turnId: 'newer', status: 'inProgress' },
    { turnId: 'older', status: 'completed' }], nextCursor: 'next-page' } });
  assert.equal(JSON.stringify(result).includes('must not leave the host'), false);
  assert.equal((await readAcpTurnHistory(owner, { conversationId: 'chat', cursor: 'next-page' })).ok, false,
    'an unchanged cursor cannot cause an endless history loop');
  assert.equal((await readAcpTurnHistory(owner, { conversationId: '../invalid' })).ok, false);
  connection.hostId = 'remote';
  assert.equal((await readAcpTurnHistory(owner, { conversationId: 'chat' })).ok, false);
});

test('turn history refuses a page from a retired app-server connection', async () => {
  const connection = { hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    async listThreadTurns() { this.connection = {}; return { data: [], nextCursor: null }; } };
  const owner = { appServerConnectionRegistry: { getMaybeConnection: () => connection } };
  assert.equal((await readAcpTurnHistory(owner, { conversationId: 'chat' })).ok, false);
});

// The Desktop registry hands out the public app-server client facade, which
// does not carry the raw connection's identity surface. The turn-history route
// must still read through it instead of refusing the host.
test('turn history reads through the public app-server client facade', async () => {
  const { adaptConnection } = require('./connection-shape.js');
  const calls = [];
  const facade = { hostId: 'local', hostConfig: { id: 'local', display_name: 'Local', kind: 'local' },
    isLocal: true, getConnectionState: () => 'connected',
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async listThreadTurns(threadId, options) {
      calls.push({ threadId, options });
      return { data: [{ id: 'turn', status: 'completed' }], nextCursor: null };
    } };
  const owner = { appServerConnectionRegistry: { getMaybeConnection: () => facade } };
  const prior = globalThis.__codexLinuxAcpConnectionShapeV1;
  globalThis.__codexLinuxAcpConnectionShapeV1 = { adaptConnection };
  try {
    const result = await readAcpTurnHistory(owner, { conversationId: 'chat', cursor: null });
    assert.deepEqual(calls, [{ threadId: 'chat', options: { cursor: null, itemsView: 'notLoaded', limit: 50 } }]);
    assert.deepEqual(result, { ok: true, json: { turns: [{ turnId: 'turn', status: 'completed' }], nextCursor: null } });
    // A host that is not the local one is still refused.
    const foreign = { ...facade, hostId: 'ssh-1', isLocal: false,
      hostConfig: { id: 'ssh-1', display_name: 'SSH', kind: 'ssh' } };
    const foreignOwner = { appServerConnectionRegistry: { getMaybeConnection: () => foreign } };
    assert.equal((await readAcpTurnHistory(foreignOwner, { conversationId: 'chat' })).ok, false);
  } finally {
    if (prior === undefined) delete globalThis.__codexLinuxAcpConnectionShapeV1;
    else globalThis.__codexLinuxAcpConnectionShapeV1 = prior;
  }
});

test("the ACP host bridge composes in either order with a main-bundle patch that cannot apply", () => {
  // The agent-workspace main bridge still targets the removed fetch message
  // route, so it must leave the signed handler untouched. The ACP bridge is
  // installed exactly once whichever patch runs first.
  const warnings = [];
  const previous = console.warn;
  console.warn = message => warnings.push(String(message));
  try {
    for (const [first, second] of [
      [applyAcpHostMainBridgePatch, applyAgentWorkspaceMainBridgePatch],
      [applyAgentWorkspaceMainBridgePatch, applyAcpHostMainBridgePatch],
    ]) {
      const patched = second(first(source));
      assert.match(patched, /case"codex-linux-host-request":/);
      assert.equal(patched.split("async function codexLinuxHostBridge(").length, 2);
      assert.equal(second(first(patched)), patched);
      assert.doesNotThrow(() => new vm.Script(patched));
    }
  } finally {
    console.warn = previous;
  }
  assert.ok(warnings.some(message => /agent workspace main bridge patch/.test(message)));
});

test("host main bridge defaults council layout to classic and persists durable writes with ACP off", async (t) => {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acp-layout-state-"));
  const missingFeature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-layout-missing-"));
  t.after(() => Promise.all([
    fs.rm(stateRoot, { recursive: true, force: true }),
    fs.rm(missingFeature, { recursive: true, force: true }),
  ]));
  const bootSandbox = () => {
    const sandbox = {
      exports: {},
      process: { env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: stateRoot, CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: missingFeature } },
      Buffer,
      require(name) {
        if (name === "electron") return { app: { on() {}, quit() {} } };
        if (name === "node:module") return {};
        return require(name);
      },
    };
    sandbox.require.cache = {};
    new vm.Script(applyAcpHostMainBridgePatch(source),
      { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
    return sandbox.__codexLinuxAcpHostRouteV1;
  };
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const route1 = bootSandbox();
  assert.deepEqual(plain(await route1("readAcpCouncilLayout", {})), { ok: true, json: { layout: "classic", source: "default" } });
  const bad = await route1("writeAcpCouncilLayout", { layout: "bogus" });
  assert.equal(bad.ok, false);
  const layoutPath = path.join(stateRoot, "acp-council-layout.json");
  await fs.mkdir(layoutPath);
  const memoryOnly = await route1("writeAcpCouncilLayout", { layout: "ledger" });
  assert.deepEqual(plain(memoryOnly), { ok: true, json: { layout: "ledger", source: "memory", persisted: false } });
  assert.deepEqual(plain(await route1("readAcpCouncilLayout", {})), { ok: true, json: { layout: "ledger", source: "memory" } });
  await fs.rmdir(layoutPath);
  const wrote = await route1("writeAcpCouncilLayout", { layout: "ledger" });
  assert.deepEqual(plain(wrote), { ok: true, json: { layout: "ledger", source: "file", persisted: true } });
  const savedOnDisk = JSON.parse(await fs.readFile(path.join(stateRoot, "acp-council-layout.json"), "utf8"));
  assert.deepEqual(savedOnDisk, { version: 1, layout: "ledger" });
  const route2 = bootSandbox();
  assert.deepEqual(plain(await route2("readAcpCouncilLayout", {})), { ok: true, json: { layout: "ledger", source: "file" } });
  const backToClassic = await route2("writeAcpCouncilLayout", { layout: "classic" });
  assert.deepEqual(plain(backToClassic), { ok: true, json: { layout: "classic", source: "file", persisted: true } });
  const route3 = bootSandbox();
  assert.deepEqual(plain(await route3("readAcpCouncilLayout", {})), { ok: true, json: { layout: "classic", source: "file" } });
});

test("host chooseFolder opens the native directory picker and returns only validated folders", async (t) => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-choose-folder-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"),
    'export async function createAcpChildTaskRouter(){return {async route(action, params){' +
    'if(action==="validateFolder"){globalThis.__chooseFolderFixtureValidations.push(params);' +
    'return params.path==="/picked-workspace"||params.path==="/picked-report"' +
    '?{ok:true,json:{valid:true}}:{ok:false,error:"Choose an existing, readable workspace directory using its absolute path."};}' +
    'return{ok:false,error:"unexpected fixture action"};}};}');
  // The ACP-off picker applies the owning folder rules from their own modules.
  for (const name of ["host-assigned-folder.mjs", "host-output-folder.mjs", "host-project-folder.mjs"])
    await fs.symlink(path.join(__dirname, name), path.join(feature, name));
  const boot = (electron) => {
    const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
      require(name) {
        if (name === "electron") return electron;
        if (name === "node:module") return {};
        return require(name);
      } };
    sandbox.require.cache = {};
    new vm.Script(applyAcpHostMainBridgePatch(source),
      { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
    return sandbox.__codexLinuxAcpHostRouteV1;
  };
  const visibleWindow = { isDestroyed: () => false, isVisible: () => true };
  const dialogCalls = [];
  let pickerResult = { canceled: false, filePaths: ["/picked-workspace"] };
  const electron = { app: { on() {}, quit() {} },
    dialog: { showOpenDialog: async (...args) => { dialogCalls.push(args); return pickerResult; } },
    BrowserWindow: { getFocusedWindow: () => visibleWindow } };
  assert.equal(typeof ROUTES.chooseFolder, "string");
  // Validated pick: native openDirectory dialog parented to the focused
  // Desktop window, starting at defaultPath, then owning validation.
  // With ACP off, the picker validates on the filesystem only and never loads
  // the runtime, which would start auth maintenance and startup work.
  const offRoute = boot(electron);
  globalThis.__chooseFolderFixtureValidations = [];
  pickerResult = { canceled: false, filePaths: [feature] };
  const offPick = await offRoute("chooseFolder", { conversationId: "task", kind: "workspace" });
  assert.deepEqual(JSON.parse(JSON.stringify(offPick)),
    { ok: true, json: { canceled: false, path: feature, kind: "workspace", valid: true } });
  pickerResult = { canceled: false, filePaths: [path.join(feature, "host-runtime.mjs")] };
  assert.equal((await offRoute("chooseFolder", { conversationId: "task", kind: "workspace" })).ok, false, "a file is not a folder");
  pickerResult = { canceled: false, filePaths: ["/picked-workspace"] };
  assert.equal(globalThis.__chooseFolderFixtureValidations.length, 0, "ACP off never reaches the runtime router");
  dialogCalls.length = 0;
  const route = boot(electron);
  await route("setAcpStartupEnabled", { enabled: true });
  const picked = await route("chooseFolder", { conversationId: "task", kind: "workspace",
    workspace: { path: "/old-workspace", access: "read-only" }, projectRoot: "/project", defaultPath: "/start" });
  assert.deepEqual(JSON.parse(JSON.stringify(picked)),
    { ok: true, json: { canceled: false, path: "/picked-workspace", kind: "workspace", valid: true } });
  assert.equal(dialogCalls.length, 1);
  assert.equal(dialogCalls[0][0], visibleWindow);
  // The dialog options are built inside the patched VM, so compare across the
  // context boundary through JSON like the layout checks above.
  assert.deepEqual(JSON.parse(JSON.stringify(dialogCalls[0][1].properties)), ["openDirectory"]);
  assert.equal(dialogCalls[0][1].defaultPath, "/start");
  assert.equal(globalThis.__chooseFolderFixtureValidations.length, 1);
  assert.equal(globalThis.__chooseFolderFixtureValidations[0].kind, "workspace");
  assert.equal(globalThis.__chooseFolderFixtureValidations[0].path, "/picked-workspace");
  // Report pick shares the same single-call contract.
  pickerResult = { canceled: false, filePaths: ["/picked-report"] };
  const report = await route("chooseFolder", { kind: "report" });
  assert.equal(report.json.path, "/picked-report");
  assert.equal(globalThis.__chooseFolderFixtureValidations.at(-1).kind, "report");
  // Explicit cancellation returns without a selection and without validation.
  pickerResult = { canceled: true, filePaths: [] };
  const cancelled = await route("chooseFolder", { kind: "workspace" });
  assert.deepEqual(JSON.parse(JSON.stringify(cancelled)), { ok: true, json: { canceled: true, path: null } });
  assert.equal(globalThis.__chooseFolderFixtureValidations.length, 2);
  // A pick the owning validation refuses is never returned.
  pickerResult = { canceled: false, filePaths: ["/other-place"] };
  const refused = await route("chooseFolder", { kind: "workspace" });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /readable workspace directory/);
  assert.equal(refused.json, undefined);
  // Malformed requests and a missing dialog fail closed without opening anything.
  pickerResult = { canceled: false, filePaths: ["/picked-workspace"] };
  const beforeInvalid = dialogCalls.length;
  assert.equal((await route("chooseFolder", { kind: "other" })).ok, false);
  assert.equal((await route("chooseFolder", { workspace: "/old" })).ok, false);
  assert.equal(dialogCalls.length, beforeInvalid);
  const noDialog = boot({ app: { on() {}, quit() {} } });
  assert.equal((await noDialog("chooseFolder", { kind: "workspace" })).ok, false);
  delete globalThis.__chooseFolderFixtureValidations;
});

test("host bridge passes a folder approval generation request through to the native origin check", async (t) => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-generation-bridge-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"),
    'export async function createAcpChildTaskRouter(o){globalThis.__generationFixtureOptions=o;' +
    'return {async route(){return{ok:true,json:{valid:true}};}};}');
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  await route("setAcpStartupEnabled", { enabled: true });
  await route("validateFolder", { kind: "workspace", path: "/x" });
  const options = globalThis.__generationFixtureOptions;
  assert.equal(typeof options?.checkPlanFolderApproval, "function", "the runtime router was loaded with the approval hook");
  const generation = "sha256:" + "d".repeat(64);
  const seen = [];
  sandbox.__codexLinuxAcpCheckPlanFolderApprovalV1 = (params, folder) => {
    seen.push(folder.wantGeneration === true);
    return folder.wantGeneration === true ? generation : true;
  };
  const origin = { sourceThreadId: "task", sourceTurnId: "turn" };
  assert.equal(options.checkPlanFolderApproval(origin, { relativePath: "a", wantGeneration: true }), generation);
  assert.equal(options.checkPlanFolderApproval(origin, { relativePath: "a" }), true);
  sandbox.__codexLinuxAcpCheckPlanFolderApprovalV1 = () => "not-a-digest";
  assert.equal(options.checkPlanFolderApproval(origin, { wantGeneration: true }), false, "a malformed generation is refused");
  assert.deepEqual(seen, [true, false]);
  delete globalThis.__generationFixtureOptions;
});

test("a project subfolder pick is refused on selection when it holds Git metadata or aliases, with ACP off", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-project-pick-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const clean = path.join(root, "clean"), nested = path.join(root, "nested"), alias = path.join(root, "alias");
  await fs.mkdir(clean); await fs.mkdir(path.join(nested, ".git"), { recursive: true }); await fs.symlink(clean, alias);
  let picked = clean;
  const electron = { app: { on() {}, quit() {} },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [picked] }) },
    BrowserWindow: { getFocusedWindow: () => null } };
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: __dirname } }, Buffer,
    require(name) { return name === "electron" ? electron : name === "node:module" ? {} : require(name); } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const pick = () => route("chooseFolder", { conversationId: "task", kind: "workspace", projectRoot: root, projectFolder: true });
  assert.equal((await pick()).ok, true);
  picked = nested;
  assert.match((await pick()).error, /Git metadata/);
  picked = alias;
  assert.equal((await pick()).ok, false, "a symlink alias is not a project folder");
  picked = root;
  assert.equal((await pick()).ok, false, "the project root itself is not a subfolder");
  const dotted = path.join(root, "..cache");
  await fs.mkdir(dotted);
  picked = dotted;
  assert.equal((await pick()).ok, true, "a first-level folder whose name starts with two dots is inside the project");
  picked = path.dirname(root);
  assert.equal((await pick()).ok, false, "a parent of the project is not inside it");
  await fs.mkdir(path.join(root, "vendor", "subrepo", "src"), { recursive: true });
  await fs.writeFile(path.join(root, "vendor", "subrepo", ".git"), "gitdir: elsewhere\n");
  picked = path.join(root, "vendor", "subrepo", "src");
  assert.match((await pick()).error, /nested Git repository/);
});

test("an ACP-off pick applies the owning access and ambient-root rules before accepting a folder", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-off-rules-"));
  t.after(async () => { await fs.chmod(path.join(root, "locked"), 0o700).catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
  const locked = path.join(root, "locked"), open = path.join(root, "open");
  await fs.mkdir(locked); await fs.mkdir(open);
  let picked = open;
  const electron = { app: { on() {}, quit() {} },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [picked] }) },
    BrowserWindow: { getFocusedWindow: () => null } };
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: __dirname } }, Buffer,
    require(name) { return name === "electron" ? electron : name === "node:module" ? {} : require(name); } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const pick = (params) => route("chooseFolder", { conversationId: "task", ...params });
  assert.equal((await pick({ kind: "workspace" })).ok, true);
  assert.equal((await pick({ kind: "report" })).ok, true);
  if (process.getuid?.() !== 0) {
    picked = locked;
    await fs.chmod(locked, 0o500);
    assert.equal((await pick({ kind: "report" })).ok, false, "a report folder the user cannot write is refused");
    await fs.chmod(locked, 0o300);
    assert.equal((await pick({ kind: "workspace" })).ok, false, "a workspace the user cannot read is refused");
    await fs.chmod(locked, 0o700);
  }
  // A project whose root is an ambient filesystem root never scopes a folder.
  const ambient = path.join(os.homedir(), ".cache");
  if (await fs.stat(ambient).then((info) => info.isDirectory(), () => false)) {
    picked = ambient;
    assert.equal((await pick({ kind: "workspace", projectRoot: os.homedir(), projectFolder: true })).ok, false,
      "the home directory is not a project root");
  }
});

test("project favourite writes require a confirmed native folder and match a saved chat checkout", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-favourite-route-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  const project = path.join(feature, "project");
  const other = path.join(feature, "other");
  await Promise.all([fs.mkdir(project), fs.mkdir(other)]);
  await fs.writeFile(path.join(feature, "host-council-defaults.mjs"),
    'import { writeFile } from "node:fs/promises"; export async function projectCouncilFavourite({projectRoot}){ await writeFile(projectRoot + "/write-observed", ""); return {saved:true}; }');
  await fs.writeFile(path.join(feature, "host-runtime.mjs"),
    'export async function createStoredAcpActivityReader(){return {}};\nexport async function createAcpChildTaskRouter(){throw Error("router must not start")};');
  let picked = other;
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} },
        dialog: { showOpenDialog: async () => ({ filePaths: [picked] }) } };
      if (name === "node:module") return {};
      return require(name);
    } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true,
    readThread: async id => ({ thread: { id, cwd: project } }) };
  const owner = { appServerConnectionRegistry: { getMaybeConnection: () => connection } };
  const preset = { version: 1 };
  const wrong = await route("projectCouncilFavourite", { projectRoot: other, conversationId: "local-chat", preset }, owner);
  assert.equal(wrong.ok, false);
  const unconfirmed = await route("projectCouncilFavourite", { projectRoot: project, conversationId: "local-chat", preset }, owner);
  assert.equal(unconfirmed.ok, false);
  picked = project;
  const matched = await route("projectCouncilFavourite", { projectRoot: project, conversationId: "local-chat", preset }, owner);
  assert.equal(matched.ok, true);
  await fs.unlink(path.join(project, "write-observed"));
  picked = other;
  const refused = await route("projectCouncilFavourite", { projectRoot: project, preset }, owner);
  assert.equal(refused.ok, false);
  await assert.rejects(fs.stat(path.join(project, "write-observed")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(other, "write-observed")), { code: "ENOENT" });
  picked = project;
  assert.equal((await route("projectCouncilFavourite", { projectRoot: project, preset }, owner)).ok, true);
  assert.equal((await fs.stat(path.join(project, "write-observed"))).isFile(), true);
});

test("project favourite load accepts a direct local thread reply and rejects mismatches", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-favourite-direct-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  const project = path.join(feature, "project");
  const other = path.join(feature, "other");
  await Promise.all([fs.mkdir(project), fs.mkdir(other)]);
  await fs.writeFile(path.join(feature, "host-council-defaults.mjs"),
    'import { writeFile } from "node:fs/promises"; export async function projectCouncilFavourite({projectRoot}){ await writeFile(projectRoot + "/write-observed", ""); return {saved:true}; }');
  await fs.writeFile(path.join(feature, "host-runtime.mjs"),
    'export async function createStoredAcpActivityReader(){return {}};\nexport async function createAcpChildTaskRouter(){throw Error("router must not start")};');
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} },
        dialog: { showOpenDialog: async () => ({ filePaths: [project] }) } };
      if (name === "node:module") return {};
      return require(name);
    } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  let directThread = { id: "local-chat", cwd: project };
  const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true,
    readThread: async () => directThread };
  const owner = { appServerConnectionRegistry: { getMaybeConnection: () => connection } };
  const mismatchedCheckout = await route("projectCouncilFavourite", { projectRoot: other, conversationId: "local-chat" }, owner);
  assert.equal(mismatchedCheckout.ok, false);
  directThread = { id: "another-chat", cwd: project };
  const mismatchedChat = await route("projectCouncilFavourite", { projectRoot: project, conversationId: "local-chat" }, owner);
  assert.equal(mismatchedChat.ok, false);
  await assert.rejects(fs.stat(path.join(project, "write-observed")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(other, "write-observed")), { code: "ENOENT" });
  directThread = { id: "local-chat", cwd: project };
  const matched = await route("projectCouncilFavourite", { projectRoot: project, conversationId: "local-chat" }, owner);
  assert.equal(matched.ok, true);
  assert.equal((await fs.stat(path.join(project, "write-observed"))).isFile(), true);
});

async function makeRebindFixture(t, { status = "idle", materializeRollout = true } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acp-rebind-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const oldCheckout = path.join(root, "repo-old");
  const newCheckout = path.join(root, "repo-new");
  await fs.mkdir(oldCheckout, { recursive: true });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: oldCheckout });
  await fs.rename(oldCheckout, newCheckout);

  const threadId = "019a0000-0000-7000-8000-000000000001";
  const rolloutPath = path.join(root, `rollout-${threadId}.jsonl`);
  if (materializeRollout) {
    await fs.writeFile(
      rolloutPath,
      JSON.stringify({
        type: "session_meta",
        payload: { id: threadId, cwd: oldCheckout },
      }) + "\n",
      "utf8",
    );
  }
  return { root, oldCheckout, newCheckout, threadId, rolloutPath };
}

function makeFakeLocalFacade({
  threadId,
  oldCheckout,
  cwd = oldCheckout,
  rolloutPath,
  status = "idle",
  ephemeral = false,
  parentThreadId = null,
  attachedToThreadId = null,
  isLocal = true,
  hostId = "local",
  persistRollout = true,
  emitNotification = true,
  updateLiveCwd = true,
  settleDelayMs = 15,
  resumeStatus = "idle",
  resumeCwd = null,
  onSettingsUpdate = null,
} = {}) {
  const handlers = new Set();
  const requests = [];
  const resumes = [];
  let state = {
    id: threadId,
    cwd,
    path: rolloutPath,
    ephemeral,
    parentThreadId,
    attachedToThreadId,
    status: { type: status },
  };
  let connectionState = "connected";
  let generation = 1;
  const emit = (event) => {
    for (const handler of [...handlers]) handler(event);
  };
  const facade = {
    hostId,
    hostConfig: { kind: isLocal ? "local" : "ssh" },
    isLocal,
    getConnectionState: () => connectionState,
    captureRequestLifetime: () => {
      const captured = generation;
      return () => {
        if (connectionState !== "connected" || generation !== captured) {
          const err = new Error("App-server request source retired");
          err.name = "AbortError";
          throw err;
        }
      };
    },
    registerInternalNotificationHandler: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    readThread: async (id, options) => {
      assert.equal(options?.includeTurns, false);
      if (id !== state.id) return { thread: null };
      return { thread: { ...state, status: { ...state.status } } };
    },
    resumeThread: async (id, options) => {
      resumes.push({ id, options });
      if (id !== state.id) throw new Error("thread not found");
      state = {
        ...state,
        cwd: resumeCwd ?? state.cwd,
        status: { type: resumeStatus },
      };
      return { thread: { ...state, status: { ...state.status } }, cwd: state.cwd };
    },
    sendAppServerRequest: async (method, params) => {
      requests.push({ method, params });
      if (method === "thread/settings/update") {
        if (typeof onSettingsUpdate === "function") {
          await onSettingsUpdate({ params, emit, getState: () => state, setState: next => { state = next; } });
        }
        // Mirror Codex 0.171.0: immediate RPC reply is `{}` while `thread/read`
        // can still return the old cwd until `thread/settings/updated` settles.
        const settle = async () => {
          if (updateLiveCwd) state = { ...state, cwd: params.cwd };
          if (persistRollout && rolloutPath) {
            await fs.appendFile(
              rolloutPath,
              JSON.stringify({
                type: "event_msg",
                payload: {
                  type: "thread_settings_applied",
                  thread_id: params.threadId,
                  thread_settings: { cwd: params.cwd },
                },
              }) + "\n",
              "utf8",
            );
          }
          if (emitNotification) {
            emit({
              method: "thread/settings/updated",
              params: { threadId: params.threadId, threadSettings: { cwd: params.cwd } },
            });
          }
        };
        setTimeout(() => { settle().catch(() => {}); }, settleDelayMs);
        return {};
      }
      throw new Error(`unexpected app-server method: ${method}`);
    },
  };
  return {
    facade,
    owner: {
      hostId,
      appServerConnectionRegistry: { getMaybeConnection: id => (id === "local" ? facade : null) },
    },
    requests,
    resumes,
    emit,
    handlers,
    disconnect: () => { connectionState = "disconnected"; generation++; },
    setState: (patch) => { state = { ...state, ...patch }; },
    getState: () => state,
  };
}

test("rebindAcpCheckout uses dedicated thread/settings/update without unsubscribe, handles async settle, and loads notLoaded cleanly", async (t) => {
  const prevShape = globalThis.__codexLinuxAcpConnectionShapeV1;
  globalThis.__codexLinuxAcpConnectionShapeV1 = { adaptConnection };
  t.after(() => { globalThis.__codexLinuxAcpConnectionShapeV1 = prevShape; });

  // 1. Loaded idle thread whose old directory was renamed away: direct thread/settings/update,
  //    no unsubscribe, no resume, immediate `{}` reply followed by async notification + readback.
  const idleFix = await makeRebindFixture(t, { status: "idle" });
  const idleHarness = makeFakeLocalFacade({ ...idleFix, settleDelayMs: 20 });
  const idleResult = await rebindAcpCheckout(idleHarness.owner, {
    threadId: idleFix.threadId,
    previousProjectRoot: idleFix.oldCheckout,
    projectRoot: idleFix.newCheckout,
  });
  assert.deepEqual(idleResult, { ok: true, json: { projectRoot: idleFix.newCheckout } });
  assert.equal(idleHarness.resumes.length, 0, "loaded idle thread does not call resumeThread");
  assert.deepEqual(idleHarness.requests, [
    { method: "thread/settings/update", params: { threadId: idleFix.threadId, cwd: idleFix.newCheckout } },
  ]);
  assert.equal(idleHarness.handlers.size, 0, "notification handler is cleaned up");

  // 2. Unloaded (notLoaded) thread: resumes same id without cwd override or prompt,
  //    revalidates exact old root/idle, then sends dedicated thread/settings/update.
  const coldFix = await makeRebindFixture(t, { status: "notLoaded" });
  const coldHarness = makeFakeLocalFacade({ ...coldFix, status: "notLoaded", settleDelayMs: 10 });
  const coldResult = await rebindAcpCheckout(coldHarness.owner, {
    threadId: coldFix.threadId,
    previousProjectRoot: coldFix.oldCheckout,
    projectRoot: coldFix.newCheckout,
  });
  assert.deepEqual(coldResult, { ok: true, json: { projectRoot: coldFix.newCheckout } });
  assert.equal(coldHarness.resumes.length, 1);
  assert.equal(coldHarness.resumes[0].id, coldFix.threadId);
  assert.equal(coldHarness.resumes[0].options, undefined, "notLoaded resume never sends a cwd override or prompt");
  assert.deepEqual(coldHarness.requests, [
    { method: "thread/settings/update", params: { threadId: coldFix.threadId, cwd: coldFix.newCheckout } },
  ]);

  // 3. notLoaded thread whose binding changed or became active while loading fails closed before update.
  const driftFix = await makeRebindFixture(t, { status: "notLoaded" });
  const driftHarness = makeFakeLocalFacade({
    ...driftFix,
    status: "notLoaded",
    resumeCwd: path.join(driftFix.root, "unexpected-cwd"),
  });
  assert.equal((await rebindAcpCheckout(driftHarness.owner, {
    threadId: driftFix.threadId,
    previousProjectRoot: driftFix.oldCheckout,
    projectRoot: driftFix.newCheckout,
  })).ok, false);
  assert.equal(driftHarness.requests.length, 0, "stale cwd after resume stops before settings update");

  const activeOnResumeHarness = makeFakeLocalFacade({
    ...driftFix,
    status: "notLoaded",
    resumeStatus: "active",
  });
  assert.equal((await rebindAcpCheckout(activeOnResumeHarness.owner, {
    threadId: driftFix.threadId,
    previousProjectRoot: driftFix.oldCheckout,
    projectRoot: driftFix.newCheckout,
  })).ok, false);
  assert.equal(activeOnResumeHarness.requests.length, 0, "active thread after resume stops before settings update");

  // 4. Patched main bundle routes ROUTES.rebindCheckout directly even when ACP is off
  //    and a saved ACP snapshot exists while the native thread is genuinely idle.
  const patched = applyAcpHostMainBridgePatch(source);
  const sandbox = {
    exports: {},
    process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: __dirname } },
    Buffer,
    console: { error() {}, warn() {} },
    setTimeout,
    clearTimeout,
    setImmediate,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    },
  };
  sandbox.require.cache = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(patched, sandbox);
  const vmFix = await makeRebindFixture(t, { status: "idle" });
  const vmHarness = makeFakeLocalFacade({ ...vmFix, settleDelayMs: 10 });
  const reply = await sandbox[REBIND_CHECKOUT_GLOBAL]("rebindCheckout", {
    threadId: vmFix.threadId,
    previousProjectRoot: vmFix.oldCheckout,
    projectRoot: vmFix.newCheckout,
  }, vmHarness.owner);
  assert.deepEqual(JSON.parse(JSON.stringify(reply)), { ok: true, json: { projectRoot: vmFix.newCheckout } });
  assert.deepEqual(
    JSON.parse(JSON.stringify(sandbox.__codexLinuxHostRoutesV1[ROUTES.rebindCheckout])),
    { global: REBIND_CHECKOUT_GLOBAL, action: "rebindCheckout" },
  );
  assert.equal(
    applyAcpHostMainBridgePatch(source + `;globalThis.${REBIND_CHECKOUT_GLOBAL}=()=>{};`),
    source + `;globalThis.${REBIND_CHECKOUT_GLOBAL}=()=>{};`,
    "partial bridge marker with REBIND_CHECKOUT_GLOBAL fails closed",
  );
});

test("rebindAcpCheckout rejects invalid, symlink, ambient, stale, remote, non-persisted, and running targets without mutating", async (t) => {
  const prevShape = globalThis.__codexLinuxAcpConnectionShapeV1;
  globalThis.__codexLinuxAcpConnectionShapeV1 = { adaptConnection };
  t.after(() => { globalThis.__codexLinuxAcpConnectionShapeV1 = prevShape; });

  const fix = await makeRebindFixture(t, { status: "idle" });
  const nonGit = path.join(fix.root, "not-a-repo");
  await fs.mkdir(nonGit, { recursive: true });
  const subDir = path.join(fix.newCheckout, "nested");
  await fs.mkdir(subDir, { recursive: true });
  const symlinkRepo = path.join(fix.root, "repo-link");
  await fs.symlink(fix.newCheckout, symlinkRepo);
  const symlinkParent = path.join(fix.root, "parent-link");
  await fs.symlink(fix.root, symlinkParent);
  const underSymlinkParent = path.join(symlinkParent, "repo-new");
  const symlinkGitRepo = path.join(fix.root, "symlink-dotgit");
  await fs.mkdir(symlinkGitRepo, { recursive: true });
  await fs.symlink(path.join(fix.newCheckout, ".git"), path.join(symlinkGitRepo, ".git"));

  const harness = makeFakeLocalFacade(fix);
  const invalidCases = [
    null,
    { threadId: "../bad", previousProjectRoot: fix.oldCheckout, projectRoot: fix.newCheckout },
    { threadId: fix.threadId, previousProjectRoot: "relative/old", projectRoot: fix.newCheckout },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: "relative/new" },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: `${fix.newCheckout}/` },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: fix.oldCheckout },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: "/tmp" },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: os.homedir() },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: path.join(fix.root, "missing") },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: nonGit },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: subDir },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: symlinkRepo },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: underSymlinkParent },
    { threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: symlinkGitRepo },
    { threadId: fix.threadId, hostId: "remote-1", previousProjectRoot: fix.oldCheckout, projectRoot: fix.newCheckout },
  ];
  for (const input of invalidCases) {
    const res = await rebindAcpCheckout(harness.owner, input);
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, "string");
  }
  assert.equal(harness.requests.length, 0, "invalid inputs never reach settings update");
  assert.equal(harness.resumes.length, 0, "invalid inputs never resume");

  // Remote owner and non-local facade
  const remoteHarness = makeFakeLocalFacade({ ...fix, isLocal: false, hostId: "ssh-1" });
  assert.equal((await rebindAcpCheckout(remoteHarness.owner, {
    threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: fix.newCheckout,
  })).ok, false);
  assert.equal((await rebindAcpCheckout({ ...harness.owner, hostId: "ssh-1" }, {
    threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: fix.newCheckout,
  })).ok, false);
  assert.equal(remoteHarness.requests.length, 0);

  // Stale previousProjectRoot binding
  assert.equal((await rebindAcpCheckout(harness.owner, {
    threadId: fix.threadId, previousProjectRoot: path.join(fix.root, "different-old"), projectRoot: fix.newCheckout,
  })).ok, false);
  assert.equal(harness.requests.length, 0);

  // Running thread
  const runningHarness = makeFakeLocalFacade({ ...fix, status: "active" });
  const runningRes = await rebindAcpCheckout(runningHarness.owner, {
    threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: fix.newCheckout,
  });
  assert.equal(runningRes.ok, false);
  assert.match(runningRes.error, /running/i);
  assert.equal(runningHarness.requests.length, 0);
  assert.equal(runningHarness.resumes.length, 0);

  // Ephemeral, subagent, and unmaterialized draft threads
  const ephemeralHarness = makeFakeLocalFacade({ ...fix, ephemeral: true });
  assert.equal((await rebindAcpCheckout(ephemeralHarness.owner, {
    threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: fix.newCheckout,
  })).ok, false);
  assert.equal(ephemeralHarness.requests.length, 0);
  const subagentHarness = makeFakeLocalFacade({ ...fix, parentThreadId: "parent-1" });
  assert.equal((await rebindAcpCheckout(subagentHarness.owner, {
    threadId: fix.threadId, previousProjectRoot: fix.oldCheckout, projectRoot: fix.newCheckout,
  })).ok, false);
  assert.equal(subagentHarness.requests.length, 0);
  const unmatFix = await makeRebindFixture(t, { materializeRollout: false });
  const unmatHarness = makeFakeLocalFacade(unmatFix);
  assert.equal((await rebindAcpCheckout(unmatHarness.owner, {
    threadId: unmatFix.threadId, previousProjectRoot: unmatFix.oldCheckout, projectRoot: unmatFix.newCheckout,
  })).ok, false);
  assert.equal(unmatHarness.requests.length, 0);
});

test("rebindAcpCheckout fails closed on idle race, non-persistent override, missing notification, disconnect, and preserves old-authority boundaries", async (t) => {
  const prevShape = globalThis.__codexLinuxAcpConnectionShapeV1;
  globalThis.__codexLinuxAcpConnectionShapeV1 = { adaptConnection };
  t.after(() => { globalThis.__codexLinuxAcpConnectionShapeV1 = prevShape; });

  // 1. Idle race: turn/started fires while thread/settings/update is settling.
  const raceFix = await makeRebindFixture(t, { status: "idle" });
  const raceHarness = makeFakeLocalFacade({
    ...raceFix,
    settleDelayMs: 25,
    onSettingsUpdate: ({ emit, params }) => {
      emit({ method: "turn/started", params: { threadId: params.threadId, turn: { id: "turn-1" } } });
    },
  });
  const raceRes = await rebindAcpCheckout(raceHarness.owner, {
    threadId: raceFix.threadId, previousProjectRoot: raceFix.oldCheckout, projectRoot: raceFix.newCheckout,
  });
  assert.equal(raceRes.ok, false);
  assert.match(raceRes.error, /active/i);
  assert.equal(raceHarness.handlers.size, 0);

  // 2. Non-persistent override: notification + thread/read report new cwd, but rollout lacks thread_settings_applied.
  const nonPersistFix = await makeRebindFixture(t, { status: "idle" });
  const nonPersistHarness = makeFakeLocalFacade({ ...nonPersistFix, persistRollout: false, settleDelayMs: 5 });
  const nonPersistRes = await rebindAcpCheckout(
    nonPersistHarness.owner,
    { threadId: nonPersistFix.threadId, previousProjectRoot: nonPersistFix.oldCheckout, projectRoot: nonPersistFix.newCheckout },
    { maxReadbackAttempts: 2, readbackDelayMs: 5 },
  );
  assert.equal(nonPersistRes.ok, false);
  assert.match(nonPersistRes.error, /persisted/i);

  // 3. Missing / timed-out thread/settings/updated notification fails closed.
  const silentFix = await makeRebindFixture(t, { status: "idle" });
  const silentHarness = makeFakeLocalFacade({ ...silentFix, emitNotification: false, settleDelayMs: 5 });
  const silentRes = await rebindAcpCheckout(
    silentHarness.owner,
    { threadId: silentFix.threadId, previousProjectRoot: silentFix.oldCheckout, projectRoot: silentFix.newCheckout },
    { notificationTimeoutMs: 25 },
  );
  assert.equal(silentRes.ok, false);
  assert.match(silentRes.error, /confirm/i);

  // 4. Connection disconnects mid-rebind.
  const dropFix = await makeRebindFixture(t, { status: "idle" });
  const dropHarness = makeFakeLocalFacade({
    ...dropFix,
    onSettingsUpdate: () => { dropHarness.disconnect(); },
  });
  const dropRes = await rebindAcpCheckout(dropHarness.owner, {
    threadId: dropFix.threadId, previousProjectRoot: dropFix.oldCheckout, projectRoot: dropFix.newCheckout,
  });
  assert.equal(dropRes.ok, false);
  assert.match(dropRes.error, /connection/i);

  // 5. Concurrent rebind on the same threadId is rejected; actionable retry succeeds after lock release.
  const lockFix = await makeRebindFixture(t, { status: "idle" });
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const lockHarness = makeFakeLocalFacade({
    ...lockFix,
    settleDelayMs: 5,
    onSettingsUpdate: async () => { await gate; },
  });
  const firstPromise = rebindAcpCheckout(lockHarness.owner, {
    threadId: lockFix.threadId, previousProjectRoot: lockFix.oldCheckout, projectRoot: lockFix.newCheckout,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const secondRes = await rebindAcpCheckout(lockHarness.owner, {
    threadId: lockFix.threadId, previousProjectRoot: lockFix.oldCheckout, projectRoot: lockFix.newCheckout,
  });
  assert.equal(secondRes.ok, false);
  assert.match(secondRes.error, /already in progress/i);
  releaseFirst();
  assert.equal((await firstPromise).ok, true);

  // 6. Existing ACP root/policy validation continues to bind the new canonical root
  //    and reject the old missing directory and symlink aliases.
  const { validateProjectRoot } = await import("./host-project-context.mjs");
  const alias = path.join(lockFix.root, "alias-new");
  await fs.symlink(lockFix.newCheckout, alias);
  assert.equal(await validateProjectRoot(lockFix.newCheckout), lockFix.newCheckout);
  await assert.rejects(() => validateProjectRoot(lockFix.oldCheckout));
  await assert.rejects(() => validateProjectRoot(alias));
});

test("historical ACP Activity recovery requires local Desktop confirmation for abandonment", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-cleanup-confirmation-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"), `
    export async function createAcpChildTaskRouter() {
      return { route(action, params) { return { ok: true, json: { action, params } }; } };
    }
  `);
  const window = {}, sender = { isDestroyed: () => false };
  let sourceWindow = window, response = 0, duringConfirmation = () => {};
  const dialogs = [];
  const electron = { app: { on() {}, quit() {} }, BrowserWindow: {
    getFocusedWindow: () => ({}), fromWebContents: contents => contents === sender ? sourceWindow : null,
  },
    dialog: { async showMessageBox(parent, options) {
      dialogs.push({ parent, options });
      duringConfirmation();
      return { response };
    } } };
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) {
      if (name === "electron") return electron;
      if (name === "node:module") return {};
      return require(name);
    } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  await route("setAcpStartupEnabled", { enabled: true });
  const request = { conversationId: "cleanup-parent", childId: "cleanup-child", disposition: "abandon",
    expectedHistoryHead: { seq: 5, hash: "a".repeat(64) } };
  assert.equal((await route("reconcileSession", request, { hostId: "remote" })).ok, false);
  assert.equal((await route("reconcileSession", { ...request, conversationId: null })).ok, false);
  assert.equal(dialogs.length, 0);
  assert.equal((await route("reconcileSession", request, undefined, sender)).code, "owner_declined");
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].parent, window);
  assert.match(dialogs[0].options.detail, /cleanup-child/);
  assert.equal(dialogs[0].options.defaultId, dialogs[0].options.cancelId);
  response = 1;
  const submitted = { ...request };
  duringConfirmation = () => {
    submitted.childId = "different-child";
    submitted.expectedHistoryHead.hash = "b".repeat(64);
  };
  submitted.expectedHistoryHead = { ...request.expectedHistoryHead };
  const accepted = await route("reconcileSession", submitted, undefined, sender);
  assert.equal(accepted.json?.action, "reconcileSession");
  assert.deepEqual(JSON.parse(JSON.stringify(accepted.json.params)), request);
  const { expectedHistoryHead: _unused, ...target } = request;
  const recheck = await route("reconcileSession", { ...target, disposition: "recheck" });
  assert.equal(recheck.json?.params.disposition, "recheck");
  assert.equal(dialogs.length, 2);
  duringConfirmation = () => { sourceWindow = {}; };
  assert.equal((await route("reconcileSession", request, undefined, sender)).code, "session_changed");
  assert.equal(dialogs.length, 3);
  sourceWindow = null;
  assert.equal((await route("reconcileSession", request, undefined, sender)).ok, false);
  assert.equal(dialogs.length, 3);

  sourceWindow = window;
  duringConfirmation = () => {};
  const replies = [];
  const owner = { hostId: "local", chunkedMessageSender: {
    sendInlineMessageForView(contents, reply) { replies.push({ contents, reply }); },
  } };
  await sandbox.codexLinuxHostBridge(owner, sender, {
    url: "vscode://codex/" + ROUTES.reconcileSession, requestId: "cleanup-request",
    body: JSON.stringify(request),
  });
  assert.equal(dialogs[3]?.parent, window);
  assert.equal(replies[0]?.contents, sender);
  assert.equal(JSON.parse(replies[0].reply.bodyJsonString).ok, true);
});

// --- Council activity viewer authority ------------------------------------
//
// The viewer proof must recognize the local app-server host in both registry
// shapes. The current Desktop build registers a public client facade that no
// longer carries the raw connection identity surface, so probing the raw
test("the council activity view reuses an already-loaded host router for scoped live usage", async (t) => {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acp-council-live-root-"));
  const staged = await fs.mkdtemp(path.join(os.tmpdir(), "acp-council-live-stage-"));
  t.after(() => Promise.all([
    fs.rm(stateRoot, { recursive: true, force: true }),
    fs.rm(staged, { recursive: true, force: true }),
  ]));
  for (const module of ["host-council-view.mjs", "connection-shape.js", "host-evidence-policy.mjs",
    "host-workspace-trust.mjs", "host-resource-identity.mjs"]) {
    await fs.copyFile(path.join(__dirname, module), path.join(staged, module));
  }
  const fakeRuntime = [
    'import { appendFileSync } from "node:fs";',
    'const log = (entry) => appendFileSync(new URL("calls.jsonl", import.meta.url), JSON.stringify(entry) + "\\n");',
    'export async function createStoredAcpActivityReader() {',
    '  return {',
    '    list: async params => {',
    '      log({ kind: "storedList", conversationId: params.conversationId });',
    '      return { ok: true, json: { children: [{ childId: "ct_stored_fixture", parentTaskId: params.conversationId, status: "completed", modelId: "Stored Model", council: { version: 1, assignments: [{ role: "workhorse", current: true }] } }], storedOnly: true } };',
    '    },',
    '    read: async () => ({ ok: false, error: "unused" }),',
    '  };',
    '}',
    'export async function createAcpChildTaskRouter() {',
    '  log({ kind: "router" });',
    '  return {',
    '    available: true,',
    '    host: {',
    '      list: async (params, options) => {',
    '        log({ kind: "hostList", conversationId: params.conversationId, grantOnly: params.grantOnly === true, deferRecovery: options && options.deferRecovery, reconcileFirstLoad: options && options.reconcileFirstLoad });',
    '        if (params.grantOnly === true) return { ok: true, json: { threadId: "task-one", state: "active", turnId: "turn-one", roles: { activeRoles: ["workhorse"], mainRoles: [] } } };',
    '        const children = params.conversationId === "task-one" ? [{',
    '          childId: "ct_live_fixture", parentTaskId: "task-one", status: "running",',
    '          modelId: "minimax/MiniMax-M3.1-Flash",',
    '          activityState: "working", activityObservedAt: "2026-12-20T15:05:00Z",',
    '          usageTokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, observedAt: "2026-12-20T15:00:00Z" },',
    '          usageSpeed: { meanTokensPerSecond: 50, requestCount: 1, observedAt: "2026-12-20T15:00:00Z" },',
    '          usageLive: { tokens: { inputTokens: 120, outputTokens: 24, cacheReadTokens: 0, observedAt: "2026-12-20T15:05:00Z" }, speed: { meanTokensPerSecond: 68.7, requestCount: 2, observedAt: "2026-12-20T15:05:00Z" }, observedAt: "2026-12-20T15:05:00Z" },',
    '          council: { version: 1, assignments: [{ role: "workhorse", current: true }] },',
    '        }] : params.conversationId === "task-two" ? [{',
    '          childId: "ct_foreign_fixture", parentTaskId: "task-one", status: "running",',
    '          modelId: "Foreign Model", activityState: "working", activityObservedAt: "2026-12-20T15:05:00Z",',
    '          council: { version: 1, assignments: [{ role: "workhorse", current: true }] },',
    '        }] : [];',
    '        return { ok: true, json: { children } };',
    '      },',
    '    },',
    '    route: async (action, params) => {',
    '      log({ kind: "route", action, conversationId: params && params.conversationId });',
    '      return { ok: true, json: { action: action } };',
    '    },',
    '    shutdown: async () => ({ confirmedEmpty: true }),',
    '  };',
    '}',
  ].join("\n");
  await fs.writeFile(path.join(staged, "host-runtime.mjs"), fakeRuntime);
  const sandbox = {
    exports: {},
    process: { env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: stateRoot, CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: staged } },
    Buffer,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    },
  };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const enabled = await route("setAcpStartupEnabled", { conversationId: "task-one", enabled: true });
  assert.equal(enabled.ok, true);
  // Sessions loads the router first; the council read must reuse it instead of
  // constructing another host or starting a provider.
  const listed = await route("list", { conversationId: "task-one" });
  assert.equal(listed.ok, true);
  const sender = { id: 7 };
  const owner = { appServerConnectionRegistry: { getMaybeConnection: () => ({
    hostId: "local", hostConfig: { id: "local", display_name: "Local", kind: "local" },
    isLocal: true, getConnectionState: () => "connected",
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
  }) } };
  const view = await route("readCouncilActivityView", { conversationId: "task-one" }, owner, sender);
  assert.equal(view.ok, true);
  const row = view.json.assignments.roles.find(entry => entry.recorded === true);
  assert.ok(row);
  assert.equal(row.live, true);
  assert.equal(row.telemetry.tokensLive, true);
  assert.equal(row.telemetry.speedLive, true);
  assert.equal(row.telemetry.inputTokens, 120);
  assert.equal(row.telemetry.meanTokensPerSecond, 68.7);
  assert.equal(JSON.stringify(view.json).includes("ct_live_fixture"), false);
  assert.equal(JSON.stringify(view.json).includes("ct_stored_fixture"), false);
  const other = await route("readCouncilActivityView", { conversationId: "task-two" }, owner, sender);
  assert.equal(other.ok, true);
  assert.equal(other.json.assignments.roles.length, 0);
  assert.equal(JSON.stringify(other.json).includes("ct_foreign_fixture"), false);
  assert.equal(JSON.stringify(other.json).includes("Foreign Model"), false);
  const calls = (await fs.readFile(path.join(staged, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.filter(call => call.kind === "router").length, 1);
  assert.equal(calls.some(call => call.kind === "storedList"), false);
  const hostLists = calls.filter(call => call.kind === "hostList");
  // Each view reads its own assignments. Only a chat with ACP on also reads its
  // grant, and no read may start recovery.
  const passive = { kind: "hostList", deferRecovery: true, reconcileFirstLoad: false };
  assert.deepEqual(hostLists, [
    { ...passive, conversationId: "task-one", grantOnly: false },
    { ...passive, conversationId: "task-one", grantOnly: true },
    { ...passive, conversationId: "task-two", grantOnly: false },
  ]);
  assert.deepEqual(view.json.availability.roles, ["workhorse"]);
  // A grant that belongs to another chat is read but never reported.
  assert.equal((await route("setAcpStartupEnabled", { conversationId: "task-two", enabled: true })).ok, true);
  const foreignGrant = await route("readCouncilActivityView", { conversationId: "task-two" }, owner, sender);
  assert.equal(foreignGrant.ok, true);
  const later = (await fs.readFile(path.join(staged, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(later.filter(call => call.kind === "hostList" && call.grantOnly && call.conversationId === "task-two").length, 1);
  assert.equal(later.filter(call => call.kind === "router").length, 1);
  assert.equal((foreignGrant.json.availability.roles ?? []).includes("workhorse"), false);
});

// registry entry denied every live local caller and turned the denied poll
// into a host loop. An unprovable, foreign or disposed host still fails
// closed: no fallback access is granted.

test("the council activity view proves the local app-server host in both registry shapes", async (t) => {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acp-council-viewer-"));
  const staged = await fs.mkdtemp(path.join(os.tmpdir(), "acp-council-stage-"));
  t.after(() => Promise.all([
    fs.rm(stateRoot, { recursive: true, force: true }),
    fs.rm(staged, { recursive: true, force: true }),
  ]));
  // The staged directory carries the real council view, connection shape and
  // policy modules. The runtime is stubbed so the stored read stays hermetic
  // and never touches the real ACP state.
  for (const module of ["host-council-view.mjs", "connection-shape.js", "host-evidence-policy.mjs",
    "host-workspace-trust.mjs", "host-resource-identity.mjs"]) {
    await fs.copyFile(path.join(__dirname, module), path.join(staged, module));
  }
  await fs.writeFile(path.join(staged, "host-runtime.mjs"), `
    export async function createStoredAcpActivityReader() {
      return {
        list: async params => ({ ok: true, json: { children: [], storedOnly: true } }),
        read: async params => ({ ok: true, json: { child: { childId: params.childId }, storedOnly: true } }),
      };
    }
    export async function createAcpChildTaskRouter() { throw Error("router must not start"); }
  `);
  const sandbox = {
    exports: {},
    process: { env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: stateRoot, CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: staged } },
    Buffer,
    // A VM context carries no host timers; the patched host route paces a
    // denied subscription with one, exactly as the Electron main process does.
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    },
  };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const sender = { id: 7 };
  const denied = "The task view is not available for this caller";
  const facade = {
    hostId: "local", hostConfig: { id: "local", display_name: "Local", kind: "local" },
    isLocal: true, getConnectionState: () => "connected",
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
  };
  const raw = {
    hostId: "local", connection: {}, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
  };
  const read = async (connection) => {
    const owner = { appServerConnectionRegistry: { getMaybeConnection: () => connection } };
    return await route("readCouncilActivityView", { conversationId: "task-one" }, owner, sender);
  };

  // The positive path must be a served view, not merely "not denied".
  const throughFacade = await read(facade);
  assert.equal(throughFacade.ok, true, "the public client facade proves the local host");
  assert.equal(throughFacade.json.schema, "CouncilActivityView.v1");
  assert.equal(throughFacade.json.binding.taskId, "task-one");
  assert.match(throughFacade.json.binding.viewerPrincipalDigest, /^[a-z0-9]{16}$/);
  const throughRaw = await read(raw);
  assert.equal(throughRaw.ok, true, "the raw app-server connection still proves the local host");
  assert.match(throughRaw.json.binding.viewerPrincipalDigest, /^[a-z0-9]{16}$/);
  const foreign = await read({ ...facade, hostId: "ssh-1" });
  assert.equal(foreign.error, denied, "a remote host fails closed");
  const disconnected = await read({ ...facade, getConnectionState: () => "disconnected" });
  assert.equal(disconnected.error, denied, "a disconnected local host fails closed");
  const unprovable = await read({ hostId: "local" });
  assert.equal(unprovable.error, denied, "an unprovable connection shape fails closed");
});

test("a denied council subscription is paced so a client that re-arms on a denial cannot hot-loop", async (t) => {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "acp-council-pace-"));
  const staged = await fs.mkdtemp(path.join(os.tmpdir(), "acp-council-pace-stage-"));
  t.after(() => Promise.all([
    fs.rm(stateRoot, { recursive: true, force: true }),
    fs.rm(staged, { recursive: true, force: true }),
  ]));
  for (const module of ["host-council-view.mjs", "connection-shape.js", "host-evidence-policy.mjs",
    "host-workspace-trust.mjs", "host-resource-identity.mjs"]) {
    await fs.copyFile(path.join(__dirname, module), path.join(staged, module));
  }
  await fs.writeFile(path.join(staged, "host-runtime.mjs"), `
    export async function createStoredAcpActivityReader() {
      return { list: async params => ({ ok: true, json: { children: [], storedOnly: true } }) };
    }
    export async function createAcpChildTaskRouter() { throw Error("router must not start"); }
  `);
  const sandbox = {
    exports: {},
    process: { env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: stateRoot, CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: staged } },
    Buffer,
    // A VM context carries no host timers; the patched host route paces a
    // denied subscription with one, exactly as the Electron main process does.
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    },
  };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamously: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const owner = { appServerConnectionRegistry: { getMaybeConnection: () => ({ hostId: "local" }) } };

  const startedAt = Date.now();
  const denied = await route("subscribeCouncilActivityAuthzInvalidation", { conversationId: "task-one" }, owner, { id: 7 });
  const elapsed = Date.now() - startedAt;
  assert.equal(denied.ok, false);
  assert.equal(denied.error, "The task view is not available for this caller");
  assert.ok(elapsed >= 900, `a denied subscription is paced (elapsed ${elapsed} ms)`);
});

test("Quit holds requests until a verified recovery and requires a separate Force Quit confirmation", async t => {
  const bridge = require("./host-main-bridge.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quit-bridge-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, bridge.RUNTIME_MODULE), `
    let generation = 0;
    export function createAcpChildTaskRouter() {
      const instance = ++generation;
      let attempts = 0;
      return {
        route: async () => ({ok:true, instance}),
        shutdown: async () => ++attempts === 3 ? {confirmedEmpty:true} :
          {confirmedEmpty:false, unconfirmedAdapters:["mcode","sensitive-fixture"], pendingChildren:1}
      };
    }`);
  const clicks = [2, 1, 3, 0, 3, 1], boxes = [], exits = [];
  let handler, quits = 0;
  const app = { on(name, fn) { if (name === "before-quit") handler = fn; },
    quit() { quits++; }, exit(code) { exits.push(code); } };
  const dialog = { async showMessageBox(options) {
    boxes.push(options);
    return { response: clicks.shift() };
  }};
  const sandbox = { setTimeout, clearTimeout, process: { env: { [bridge.FEATURE_DIR_ENV]: dir } },
    console: { error() {}, warn() {} },
    require(name) { return name === "electron" ? {app, dialog} : require(name); } };
  sandbox.require.cache = require.cache;
  new vm.Script(bridge.hostLoaderSource(), {
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  }).runInNewContext(sandbox);
  const route = sandbox[bridge.ROUTE_GLOBAL];
  await route("setAcpStartupEnabled", { enabled: true });
  assert.equal((await route("eligibleAgents", {})).instance, 1);
  const quit = async () => {
    handler({ preventDefault() {} });
    handler({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
  };
  await quit();
  assert.equal(boxes.length, 1);
  assert.match(boxes[0].detail, /mcode/);
  assert.doesNotMatch(boxes[0].detail, /sensitive-fixture/);
  assert.match((await route("eligibleAgents", {})).json.unavailable, /paused/);
  await quit();
  assert.equal((await route("eligibleAgents", {})).instance, 2);
  assert.equal(exits.length, 0);
  await quit();
  assert.equal(quits, 0);
  assert.deepEqual(exits, [1]);
  assert.equal(boxes.length, 6);
  assert.equal(boxes[3].cancelId, 0);
  assert.equal(boxes[3].defaultId, 0);
});

test("usage and session checks on a mobile turn follow the host's exact grant projection", async t => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-mobile-usage-host-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  // Only the thread's "mobile" turn holds a grant, and it names one provider.
  await fs.writeFile(path.join(feature, "host-runtime.mjs"), `export async function createAcpChildTaskRouter(){
    return {route:async(action,params)=>{
      if(action!=="codexGrant")return {ok:true,json:{action}};
      if(params.sourceTurnId==="broken")throw new Error("unavailable");
      if(params.sourceThreadId!=="thread"||!["mobile","off"].includes(params.sourceTurnId))return {ok:false,error:"no grant"};
      return {ok:true,json:{acpEnabled:params.sourceTurnId!=="off",agents:[{kind:"claude-code"}]}};
    },shutdown:async()=>({confirmedEmpty:true})}}`);
  const sandbox = { exports: {}, process: { env: { CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature } }, Buffer,
    require(name) { if (name === "electron") return { app: { on() {}, quit() {} } }; if (name === "node:module") return {}; return require(name); } };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(source),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  await route("setAcpStartupEnabled", { enabled: true });
  await route("eligibleAgents", {});
  const mobile = { conversationId: "thread", sourceThreadId: "thread", sourceTurnId: "mobile",
    sourceHostId: "local", sourceCallId: "call", kind: "claude-code" };
  assert.equal((await route("codexProviderUsage", mobile)).json.action, "codexProviderUsage");
  for (const [name, overrides] of [
    ["unselected provider", { kind: "grok-build" }],
    ["missing provider", { kind: undefined }],
    ["stale turn", { sourceTurnId: "older" }],
    ["disabled grant", { sourceTurnId: "off" }],
    ["host failure", { sourceTurnId: "broken" }],
    ["another chat", { conversationId: "other", sourceThreadId: "other" }],
    ["mismatched thread", { sourceThreadId: "other" }],
    ["remote host", { sourceHostId: "remote-1" }],
  ]) assert.equal((await route("codexProviderUsage", { ...mobile, ...overrides })).ok, false, name);
  for (const action of ["codexCheckFailedTurns", "codexList"])
    assert.equal((await route(action, mobile)).json.action, action);
});

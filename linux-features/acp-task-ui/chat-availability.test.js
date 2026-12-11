"use strict";

// Exact-chat ACP availability: the chat panel switch (setAcpStartupEnabled
// with conversationId) must scope off/on to that chat only. Other chats keep
// their grants, Autopilot and dispatch. The legacy app-wide off (no
// conversationId) remains the whole-process kill switch. Both paths are
// exercised against the patched host loader with a recording router fixture;
// grants/councils are retained (retained enforcement) while new dispatch is
// blocked (current enforcement) for the switched-off chat only.

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs/promises");
const fss = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { applyAcpHostMainBridgePatch, ROUTES } = require("./host-main-bridge.js");
const { rendererBridgeSource } = require("./host-renderer-bridge.js");
const { acpTurnPickerFactory } = require("./renderer/turn-picker.js");

function pickerDocument() {
  class Element {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {};
      this.isConnected = true; this._text = ""; this.value = ""; this.style = {};
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(""); }
    setAttribute(name, v) { this.attributes[name] = v; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    append(...children) { children.forEach(c => this.appendChild(c)); }
    replaceChildren(...children) { this._text = ""; this.children = []; this.append(...children); }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this); }
    insertBefore(newNode, ref) { newNode.remove(); newNode.parentNode = this;
      const i = this.children.indexOf(ref); if (i === -1) this.children.push(newNode); else this.children.splice(i, 0, newNode); return newNode; }
    removeChild(child) { const i = this.children.indexOf(child); if (i !== -1) this.children.splice(i, 1); child.parentNode = null; return child; }
    querySelector(tag) { const m = /^\[([a-z0-9-]+)\]$/.exec(tag);
      return findPickerNode(this, n => m ? n.attributes?.[m[1]] !== undefined : n.tagName === tag); }
    querySelectorAll(tag) {
      const m = /^\[([a-z0-9-]+)\]$/.exec(tag);
      if (!m) throw Error("unsupported selector");
      const out = []; const walk = root => { for (const c of root.children || []) {
        if (c.attributes?.[m[1]] !== undefined) out.push(c); walk(c); } };
      walk(this); return out;
    }
    contains(t) { if (!t) return false; if (this === t) return true; return this.children.some(c => c.contains?.(t)); }
    focus() { this.focused = true; }
    fire(name) { this.listeners[name]?.({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {} }); }
    dispatchEvent(e) { const t = typeof e === "string" ? e : e?.type; this.listeners[t]?.({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {} }); }
  }
  const document = { activeElement: null, createElement: tag => new Element(tag),
    createTextNode: v => ({ textContent: v }), dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  return { document, Element };
}
function findPickerNode(root, pred) {
  for (const child of root.children || []) { if (pred(child)) return child;
    const f = findPickerNode(child, pred); if (f) return f; }
  return null;
}
async function settlePicker() { for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise(r => setImmediate(r)); }

function rendererPost(state, seenCalls) {
  const active = new Set();
  state.defaultEnabled ??= state.enabled;
  const effective = id => state.enabled && (state.defaultEnabled ? state.chats.get(id) !== false : active.has(id));
  const snapshot = () => ({
    enabled: state.enabled,
    defaultEnabled: state.defaultEnabled,
    revision: state.revision,
    chats: Object.fromEntries([...state.chats].map(([id, intent]) => [id, {
      chatIntent: intent,
      chatEnabled: effective(id),
    }])),
  });
  return (route, { params }) => {
    seenCalls.push({ route, params });
    if (route === ROUTES.acpStartupStatus) {
      const id = params?.conversationId;
      return Promise.resolve({ ok: true, json: typeof id === "string" ? {
        ...snapshot(), chatEnabled: effective(id), chatIntent: state.chats.get(id) ?? null,
      } : snapshot() });
    }
    if (route === ROUTES.setAcpStartupEnabled) {
      const id = params.conversationId;
      state.revision += 1;
      if (typeof id === "string") {
        state.chats.set(id, params.enabled);
        if (params.enabled) {
          active.add(id);
          state.enabled = true;
        } else active.delete(id);
        return Promise.resolve({ ok: true, json: {
          ...snapshot(), chatEnabled: effective(id), chatIntent: params.enabled, conversationId: id,
        } });
      }
      state.enabled = params.enabled;
      if (!params.draftOnly) state.defaultEnabled = params.enabled;
      if (!params.enabled) active.clear();
      return Promise.resolve({ ok: true, json: snapshot() });
    }
    if (route === ROUTES.eligibleAgents) return Promise.resolve({ ok: true, json: { agents: [], eligibleAgents: [] } });
    throw Error("unexpected host request");
  };
}

function createBridge(post) {
  const context = { post, setTimeout, clearTimeout };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post",
    inventoryTimeoutMs: 1000 }).replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  return context.__codexLinuxAcpTaskUiBridge;
}

test("one chat switch starts ACP without enabling any other chat", async () => {
  const calls = [];
  const state = { enabled: false, revision: 0, chats: new Map([["chat-b", true]]) };
  const api = createBridge(rendererPost(state, calls));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.acpEnabled, false);

  const enabled = await api.setAcpEnabled({ enabled: true, conversationId: "chat-a" });
  assert.equal(enabled.chatEnabled, true);
  assert.equal(api.acpEnabled, true, "the chat can start the shared runtime");
  assert.equal(api.acpAppWideEnabled, false, "startup does not change the app-wide default");
  assert.equal(api.acpEnabledForChat("chat-a"), true);
  assert.equal(api.acpEnabledForChat("chat-b"), false, "a saved choice cannot wake another chat");
  assert.equal(api.acpEnabledForChat("chat-c"), false, "untouched chats stay off");
  assert.ok(calls.filter(call => call.route === ROUTES.setAcpStartupEnabled)
    .every(call => call.params.conversationId === "chat-a"));

  await api.setAcpEnabled({ enabled: true, conversationId: "chat-b" });
  await api.setAcpEnabled({ enabled: false, conversationId: "chat-a" });
  await api.syncAcpEnabled("chat-b");
  assert.equal(api.acpEnabledForChat("chat-a"), false);
  assert.equal(api.acpEnabledForChat("chat-b"), true);
});

test("legacy host responses without persisted never raise a persistence error", async () => {
  const state = { enabled: true, revision: 1, chats: new Map() };
  const api = createBridge(rendererPost(state, []));
  await new Promise(resolve => setImmediate(resolve));
  // Renderer fixture omits `persisted` (legacy host): no error banner may appear.
  await api.setAcpEnabled({ enabled: false, conversationId: "chat-a" });
  assert.equal(api.acpStartupError, null, "omitted persisted must not be treated as failure");
  assert.equal(api.acpChatIntentForChat("chat-a"), false);
});

test("scoped sync signals first known off; global hydration prunes evicted keys", async () => {
  const state = { enabled: true, revision: 1, chats: new Map() };
  const seenEvents = [];
  const context = { post: rendererPost(state, []), setTimeout, clearTimeout,
    document: { dispatchEvent: event => { seenEvents.push(event.type); } },
    Event: class { constructor(type) { this.type = type; } } };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post",
    inventoryTimeoutMs: 1000 }).replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await new Promise(resolve => setImmediate(resolve));
  seenEvents.length = 0; // isolate triggers from boot hydration
  assert.equal(api.acpChatIntentForChat("chat-a"), null, "starts unset");
  // Host records chat-a off (e.g. in another window): scoped sync must
  // signal the first-known-off transition.
  state.chats.set("chat-a", false);
  await api.syncAcpEnabled("chat-a");
  assert.equal(api.acpChatIntentForChat("chat-a"), false);
  assert.ok(seenEvents.includes("codex-acp-inventory-change"), "first known off signals inventory");
  // Global hydration from an empty local cache picks up authoritative chats.
  const state2 = { enabled: true, revision: 7, chats: new Map([["chat-c", false], ["chat-d", true]]) };
  const ctx2 = { post: rendererPost(state2, []), setTimeout, clearTimeout,
    document: { dispatchEvent: () => {} }, Event: class { constructor() {} } };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post",
    inventoryTimeoutMs: 1000 }).replace('import("./fake.js")', "Promise.resolve({post:post})"), ctx2);
  const api2 = ctx2.__codexLinuxAcpTaskUiBridge;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api2.acpChatIntentForChat("chat-c"), false, "global hydration imported explicit off");
  assert.equal(api2.acpChatIntentForChat("chat-d"), true, "global hydration imported armed chat");
  assert.equal(api2.acpEnabledForChat("chat-c"), false);
  assert.equal(api2.acpEnabledForChat("chat-d"), true);
  // Host evicts chat-c globally: the next global sync prunes the local key.
  state2.chats.delete("chat-c");
  await api2.syncAcpEnabled();
  assert.equal(api2.acpChatIntentForChat("chat-c"), null, "evicted key pruned from local cache");
  assert.equal(api2.acpEnabledForChat("chat-c"), true, "unset inherits the ceiling");
  assert.equal(api2.acpChatIntentForChat("chat-d"), true, "retained chats survive prune");
});

test("real drain holds an off-chat follow-up queued with no marker or provider contact, then resumes on re-enable", async () => {
  const { createHash } = require("node:crypto");
  const { pathToFileURL } = require("node:url");
  const base = __dirname;
  const service = await import(pathToFileURL(path.join(base, "host-child-task-service.mjs")).href);
  const storeMod = await import(pathToFileURL(path.join(base, "child-task-store.mjs")).href);
  const rootDir = fss.mkdtempSync(path.join(os.tmpdir(), "acp-avail-drain-"));
  const control = new Map([["chat-x", true]]);
  const host = service.createAcpChildTaskHost({
    rootDir, storeFactory: storeMod.createChildTaskStore,
    readAcpControlState: id => ({ enabled: control.get(id) !== false, generation: 0 }),
  });
  const turns = [];
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test Agent",
    admission: { admittedBy: "t", roleId: "r", evidence: "fixture" },
    readOnlyRole: { admittedBy: "t", roleId: "r", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "d".repeat(64), modelOptions: [{ id: "m", label: "M", effortOptions: [{ id: "high", label: "H" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "s1", connectionId: "c1", jobId: "j1", provider: "test-agent", model: "m" }),
    sendMessage: async request => {
      const turn = { text: request.text };
      turn.gate = new Promise(r => { turn.release = r; });
      turns.push(turn);
      await turn.gate;
      return { messages: [{ messageId: `a-${turns.length}`, actor: "agent", text: "ok" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "j2" };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: "j1", descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const waitFor = async (predicate, message, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { if (await predicate()) return; await new Promise(r => setTimeout(r, 5)); }
    throw new Error(message);
  };
  const cfg = { kind: "test-agent", modelId: "m", effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify([{ id: "m", label: "M", effortOptions: [{ id: "high", label: "H" }] }])).digest("hex"), runtimeRevision: "d".repeat(64) };
  const sel = { conversationId: "chat-x", agentKinds: ["test-agent"], agentConfigs: [cfg] };
  const prepared = await host.prepareGrant(sel);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...sel, threadId: "chat-x", turnId: "t1", intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const source = { conversationId: "chat-x", sourceThreadId: "chat-x", sourceTurnId: "t1",
    sourceHostId: "local", sourceCallId: "c1", agentKind: "test-agent", targetMode: "read-only", actor: "codex" };
  const first = host.codexSend({ ...source, message: "first turn" });
  // Controlled pause: the first turn stays gated inside the adapter.
  await waitFor(() => turns.length === 1, "first turn did not reach the adapter");
  const childId = (await host.list({ conversationId: "chat-x", sessionState: "all" })).json.children[0].childId;
  const queued = await host.codexSend({ ...source, childId, message: "queued follow-up", sourceCallId: "c2" });
  assert.equal(queued.json.queued, true);
  // Interleaving: turn ACP off for this chat, then let the first turn settle.
  control.set("chat-x", false);
  turns[0].release();
  await waitFor(async () => {
    const snap = (await host.read({ conversationId: "chat-x", childId })).json.followUps;
    return snap.items?.some(x => x.messageId === queued.json.messageId && x.state === "queued");
  }, "held follow-up was not observed queued", 8000);
  const snap = (await host.read({ conversationId: "chat-x", childId })).json.followUps;
  const item = snap.items.find(x => x.messageId === queued.json.messageId);
  assert.equal(turns.length, 1, "no provider contact for the off chat");
  assert.equal(snap.queueLength, 1, "the follow-up remains queued (drain settled, not spinning)");
  assert.equal(item.state, "queued");
  assert.equal(item.delivery, "queued");
  assert.equal(item.startedAt ?? null, null, "no dispatching/uncertain marker written");
  // Re-enable: resumeFollowUpQueues re-drains the held item to the provider.
  control.set("chat-x", true);
  host.resumeFollowUpQueues("chat-x");
  await waitFor(() => turns.length === 2, "re-enabled follow-up did not drain", 8000);
  assert.equal(turns[1].text, "queued follow-up");
  turns[1].release();
  await waitFor(async () => {
    const after = (await host.read({ conversationId: "chat-x", childId })).json.followUps;
    return after.recent?.some(x => x.messageId === queued.json.messageId && x.state === "delivered");
  }, "resumed follow-up did not settle delivered", 8000);
  await first;
  await host.shutdown().catch(() => {});
  fss.rmSync(rootDir, { recursive: true, force: true });
});

test("two draft composers each show the withheld toggle with no shared state", async () => {
  // Both pre-thread drafts render the per-chat notice and offer no toggle;
  // neither mount can flip availability for any chat (zero bridge writes).
  const previousDocument = globalThis.document, previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  const { document, Element } = pickerDocument();
  document.addEventListener = () => {};
  globalThis.document = document;
  const calls = [];
  globalThis.__codexLinuxAcpTaskUiBridge = {
    acpEnabled: true,
    acpStartupPending: false,
    acpEnabledForChat: id => (typeof id === "string" ? true : true),
    setAcpEnabled: async payload => { calls.push(payload); return { enabled: true, chatIntent: true, chatEnabled: true }; },
    syncAcpEnabled: async () => ({ enabled: true }),
  };
  try {
    const picker = acpTurnPickerFactory();
    const composerProps = () => ({ jsx: (_, props) => props, taskId: null, projectRoot: "/proj", submitKey: () => {} });
    const draftA = new Element("div"), draftB = new Element("div");
    picker.Entry(composerProps()).ref(draftA);
    picker.Entry(composerProps()).ref(draftB);
    await settlePicker();
    for (const mount of [draftA, draftB]) {
      const notice = findPickerNode(mount, n => n.attributes?.["data-acp-startup-draft"] !== undefined);
      assert.ok(notice, "draft mount shows the withheld-toggle notice");
      const toggle = findPickerNode(mount, n => n.attributes?.["data-acp-startup-switch"] !== undefined);
      assert.equal(toggle, null, "draft mounts offer no availability toggle");
    }
    assert.deepEqual(calls, [], "drafts issue zero availability writes");
    // Contrast: a real chat renders its switch (toggle present).
    const chat = new Element("div");
    picker.Entry({ jsx: (_, props) => props, taskId: "chat-1", projectRoot: "/proj", submitKey: () => {} }).ref(chat);
    await settlePicker();
    assert.ok(findPickerNode(chat, n => n.attributes?.["data-acp-startup-switch"] !== undefined),
      "real chats keep their switch");
    assert.deepEqual(calls, [], "rendering alone issues no availability writes");
  } finally {
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    if (previousBridge === undefined) delete globalThis.__codexLinuxAcpTaskUiBridge;
    else globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
  }
});

test("fresh renderer sync reflects durably persisted per-chat choices", async () => {
  // The host durably loaded chat-a off; a fresh renderer has no local intent
  // yet. Global sync must not clear the choice, and per-chat sync surfaces it.
  const state = { enabled: false, revision: 0, chats: new Map([["chat-a", false], ["chat-b", true]]) };
  const calls = [];
  const api = createBridge(rendererPost(state, calls));
  assert.equal(api.acpEnabledForChat("chat-a"), false, "no local intent yet: fresh bridge follows the ceiling");
  await api.syncAcpEnabled("chat-a");
  assert.equal(api.acpEnabledForChat("chat-a"), false, "persisted off surfaces on sync");
  await api.syncAcpEnabled("chat-b");
  assert.equal(api.acpEnabled, false, "sync never lifts the ceiling itself");
});

const source = [
  'exports.ids=[45],exports.modules={35575(e,t,r){"use strict";r.d(t,{V:()=>ViewMessageHandler});',
  "class ViewMessageHandler{hostId;windowManager;chunkedMessageSender;globalState;",
  "constructor(e,t,r){this.globalState=e,this.chunkedMessageSender=r}",
  'async handleMessage(e,t){switch(t.type){case"log-message":break;case"other":break}}}',
  "}};",
].join("");

// Records Autopilot kills and serves grants/reads; persists grants in a
// synthetic JSON store so restart semantics can be exercised.
function routerSource(storeFile) {
  return `import fs from "node:fs";
function loadStore(){try{return JSON.parse(fs.readFileSync(${JSON.stringify(storeFile)},"utf8"));}catch{return{grants:{},storedChildren:[]};}}
function saveStore(store){fs.writeFileSync(${JSON.stringify(storeFile)},JSON.stringify(store));}
export async function createAcpChildTaskRouter(options){
  globalThis.__chatTestControl=options.readAcpControlState;
  globalThis.__chatTestAutopilotThreadKills??=[];
  globalThis.__chatTestAutopilotGlobalKills??=[];
  globalThis.__chatTestResumeCalls??=[];
  return {
    route: async (action, params) => {
      if (action==="grantCommit") { const store=loadStore(); store.grants[params.threadId+":"+params.turnId]={agents:params.agentConfigs??[]}; saveStore(store); return {ok:true,json:{committed:true}}; }
      if (action==="codexGrant") { const store=loadStore(); const grant=store.grants[params.conversationId+":"+params.sourceTurnId];
        return {ok:true,json:{threadId:params.conversationId,turnId:params.sourceTurnId,agents:(grant?.agents??[]).map(a=>({kind:a.kind?a.kind:a})),councilWorkflow:{version:3}}}; }
      if (action==="list") return {ok:true,json:{children:[{parentTaskId:"chat-a"}],routed:true}};
      if (action==="read") return {ok:true,json:{child:{childId:"child-1"},routed:true}};
      if (action==="setAutopilotMode") return {ok:true,json:{action,conversationId:params.conversationId,enabled:params.enabled}};
      return {ok:true,json:{action,routed:true}};
    },
    dispatchNative: async origin => ({ok:true,json:{tool:origin.tool,threadId:origin.threadId}}),
    setAuthMaintenanceActive: active => { globalThis.__chatTestAuthActive=active; },
    disableAutopilotForAcpOff: generation => { globalThis.__chatTestAutopilotGlobalKills.push(generation); },
    disableAutopilotForThread: (threadId, generation) => { globalThis.__chatTestAutopilotThreadKills.push([threadId, generation]); },
    resumeFollowUpQueues: (...args) => { globalThis.__chatTestResumeCalls.push(args); },
  };
}
export async function createStoredAcpActivityReader(){return{list:async()=>{const store=loadStore();return{ok:true,json:{children:store.storedChildren??[],storedOnly:true}}},read:async p=>({ok:true,json:{child:{childId:p.childId},storedOnly:true}})}};
`;
}

async function host(t, storeFile, seen, sharedStateRoot) {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-avail-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  // Isolated availability root: the durable per-chat file must live in
  // synthetic state (never the developer's real home). The restart test
  // shares one root between both hosts.
  const stateRoot = sharedStateRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-avail-state-"));
  if (!sharedStateRoot) t.after(() => fs.rm(stateRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"), routerSource(storeFile));
  const sandbox = { exports: {}, process: { env: {
    CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature,
    CODEX_LINUX_ACP_CHILD_TASK_ROOT: stateRoot,
    XDG_STATE_HOME: path.join(stateRoot, "xdg"),
  } }, Buffer, JSON,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    } };
  sandbox.require.cache = {};
  const patched = applyAcpHostMainBridgePatch(source);
  assert.notEqual(patched, source);
  new vm.Script(patched, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  // Router fixture globals are written on the main globalThis (module
  // imports run there), shared across VMs in this file: reset per host.
  globalThis.__chatTestAutopilotThreadKills = [];
  globalThis.__chatTestAutopilotGlobalKills = [];
  globalThis.__chatTestResumeCalls = [];
  seen.push(sandbox);
  return sandbox;
}

const grantQuery = (chat, turn = "turn-1") => ({ conversationId: chat, sourceThreadId: chat, sourceTurnId: turn, sourceHostId: "local" });

async function enableAll(route) {
  // Global lift via the legacy app-wide path (first chat opt-in).
  const on = await route("setAcpStartupEnabled", { enabled: true });
  assert.equal(on.ok, true);
}

test("scoped ON opens that chat while other chats and their queued work stay off", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-scope-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const seen = [];
  const sandbox = await host(t, path.join(dir, "store.json"), seen);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const dispatch = sandbox.__codexLinuxAcpCoreDispatchV1;

  const on = await route("setAcpStartupEnabled", { enabled: true, conversationId: "chat-a" });
  assert.equal(on.ok, true);
  assert.equal(on.json.chatEnabled, true);
  assert.equal(on.json.defaultEnabled, false);
  assert.equal((await route("acpStartupStatus", { conversationId: "chat-b" })).json.chatEnabled, false);
  await assert.rejects(dispatch({ tool: "acp_send_child_task", threadId: "chat-b", assertCurrent() {} }, {}, {}), /ACP is off/);
  const sent = await dispatch({ tool: "acp_send_child_task", threadId: "chat-a", assertCurrent() {} }, {}, {});
  assert.equal(sent.json.threadId, "chat-a");
  assert.equal((await route("acpStartupStatus", { conversationId: "chat-b" })).json.chatEnabled, false);
});

test("draft setup warms readiness without enabling a chat or granting a turn", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-draft-setup-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sandbox = await host(t, path.join(dir, "store.json"), []);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const dispatch = sandbox.__codexLinuxAcpCoreDispatchV1;

  const warmed = await route("setAcpStartupEnabled", { enabled: true, draftOnly: true });
  assert.equal(warmed.ok, true);
  assert.equal(warmed.json.enabled, true);
  assert.equal(warmed.json.defaultEnabled, false);
  assert.equal((await route("acpStartupStatus", { conversationId: "existing" })).json.chatEnabled, false);
  await assert.rejects(dispatch({ tool: "acp_send_child_task", threadId: "existing", assertCurrent() {} }, {}, {}), /ACP is off/);
});

test("per-chat and app-wide Autopilot generations do not collide or leak", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-generation-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const seen = [];
  const sandbox = await host(t, path.join(dir, "store.json"), seen);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  await enableAll(route);
  await route("grantCommit", { threadId: "chat-b", turnId: "turn-1", agentConfigs: [] });
  const ctl = () => globalThis.__chatTestControl;
  assert.equal(typeof ctl(), "function");
  const control = threadId => ctl()(threadId);
  const bBefore = control("chat-b").generation;
  await route("setAcpStartupEnabled", { enabled: false, conversationId: "chat-a" });
  assert.equal(control("chat-b").generation, bBefore, "scoped off leaves untoggled chat generation stable");
  assert.notEqual(control("chat-a").generation, bBefore, "chat A advances in its own off-count so thread scopes stay unique");
  await route("setAcpStartupEnabled", { enabled: true, conversationId: "chat-a" });
  assert.equal(control("chat-b").generation, bBefore, "scoped on leaves chat B generation stable");
  const aScopedBefore = control("chat-a").generation;
  await route("setAcpStartupEnabled", { enabled: false });
  await route("setAcpStartupEnabled", { enabled: true });
  assert.notEqual(control("chat-a").generation, aScopedBefore, "app-wide off advances even scoped chats past their prior mode");
  assert.notEqual(control("chat-b").generation, bBefore, "app-wide off advances untoggled chats");
});

test("turning ACP off in chat A leaves chat B fully enabled (grants retained for A)", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-store-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const seen = [];
  const sandbox = await host(t, path.join(dir, "store.json"), seen);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const dispatch = sandbox.__codexLinuxAcpCoreDispatchV1;
  await enableAll(route);
  // Both chats commit selections (five-route council for A).
  for (const chat of ["chat-a", "chat-b"]) {
    const committed = await route("grantCommit", { threadId: chat, turnId: "turn-1",
      agentConfigs: [{ kind: "codex-acp" }, { kind: "claude-code" }, { kind: "agy" }, { kind: "deepseek" }, { kind: "grok-build" }] });
    assert.equal(committed.ok, true, `grant for ${chat}`);
  }
  // Turn ONLY chat A off.
  const off = await route("setAcpStartupEnabled", { enabled: false, conversationId: "chat-a" });
  assert.equal(off.ok, true);
  assert.equal(off.json.chatEnabled, false);
  assert.equal(off.json.enabled, true, "global ceiling stays on");
  // Status is per chat.
  assert.equal((await route("acpStartupStatus", { conversationId: "chat-a" })).json.chatEnabled, false);
  const statusB = await route("acpStartupStatus", { conversationId: "chat-b" });
  assert.equal(statusB.json.chatEnabled, true, "B never toggled stays on (compat default)");
  assert.equal(statusB.json.enabled, true);
  // Grants are retained: A still lists its five routes, flagged off.
  const grantA = await route("codexGrant", grantQuery("chat-a"));
  assert.equal(grantA.ok, true);
  assert.equal(grantA.json.acpEnabled, false, "retained, current-enforcement off");
  assert.deepEqual(JSON.parse(JSON.stringify(grantA.json.agents)), [
    { kind: "codex-acp" }, { kind: "claude-code" }, { kind: "agy" }, { kind: "deepseek" }, { kind: "grok-build" }]);
  // B's grant query is untouched.
  const grantB = await route("codexGrant", grantQuery("chat-b"));
  assert.equal(grantB.ok, true);
  assert.equal(grantB.json.acpEnabled, undefined, "B grant not flagged off");
  // Dispatch: A blocked, B works (exact current-chat origin).
  await assert.rejects(dispatch({ tool: "acp_send_child_task", threadId: "chat-a", assertCurrent() {} }, {}, {}), /ACP is off/);
  const sentB = await dispatch({ tool: "acp_send_child_task", threadId: "chat-b", assertCurrent() {} }, {}, {});
  assert.equal(sentB.json.threadId, "chat-b");
  await assert.rejects(dispatch({ tool: "acp_autopilot", threadId: "chat-a", assertCurrent() {} }, {}, {}), /ACP is off/);
  const autoB = await dispatch({ tool: "acp_autopilot", threadId: "chat-b", assertCurrent() {} }, {}, {});
  assert.equal(autoB.json.threadId, "chat-b");
  // Autopilot kill is scoped: B's mode never reset.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(globalThis.__chatTestAutopilotThreadKills.map(k => k[0]), ["chat-a"]);
  assert.deepEqual(globalThis.__chatTestAutopilotGlobalKills, [], "global Autopilot kill not issued");
  assert.notEqual(globalThis.__chatTestAuthActive, false, "auth maintenance not flipped off by scoped off");
  // Turn A back on; B never observed a toggle.
  const on = await route("setAcpStartupEnabled", { enabled: true, conversationId: "chat-a" });
  assert.equal(on.json.chatEnabled, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(globalThis.__chatTestResumeCalls[0], ["chat-a"], "re-enable resumes that chat's held queues");
  const sentA = await dispatch({ tool: "acp_send_child_task", threadId: "chat-a", assertCurrent() {} }, {}, {});
  assert.equal(sentA.json.threadId, "chat-a");
});

test("restart keeps saved councils while availability reverts to fresh opt-in", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-restart-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const storeFile = path.join(dir, "store.json");
  const availRoot = path.join(dir, "avail");
  const seen = [];
  const first = await host(t, storeFile, seen, availRoot);
  const route = first.__codexLinuxAcpHostRouteV1;
  await enableAll(route);
  await route("grantCommit", { threadId: "chat-a", turnId: "turn-1",
    agentConfigs: [{ kind: "codex-acp" }, { kind: "claude-code" }] });
  await route("setAcpStartupEnabled", { enabled: false, conversationId: "chat-a" });
  assert.equal((await route("acpStartupStatus", { conversationId: "chat-a" })).json.chatEnabled, false);
  // Restart: a fresh host instance over the same synthetic state. The
  // app-wide ceiling is fresh (off), while durably persisted per-chat
  // choices load back with it.
  await fs.writeFile(storeFile, JSON.stringify({ grants: JSON.parse(fss.readFileSync(storeFile, "utf8")).grants ?? {},
    storedChildren: [{ parentTaskId: "chat-a", childId: "child-1" }] }));
  const second = await host(t, storeFile, seen, availRoot);
  const route2 = second.__codexLinuxAcpHostRouteV1;
  assert.equal((await route2("acpStartupStatus", {})).json.enabled, false, "fresh start requires opt-in");
  const restarted = (await route2("acpStartupStatus", { conversationId: "chat-a" })).json;
  assert.equal(restarted.enabled, false, "ceiling starts off");
  assert.equal(restarted.chatIntent, false, "persisted off choice survives restart");
  assert.equal(restarted.chatEnabled, false, "effective stays off under the ceiling");
  const listed = await route2("list", { grantOnly: false });
  assert.deepEqual(listed.json.children, [{ parentTaskId: "chat-a", childId: "child-1" }], "retained children survive restart");
  const grant = await route2("codexGrant", grantQuery("chat-a"));
  assert.equal(grant.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(grant.json.agents)), [], "live grants do not survive restart (fresh opt-in); stored children do");
});

test("legacy app-wide off still kills the whole process (separately owned ceiling)", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-kill-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const seen = [];
  const sandbox = await host(t, path.join(dir, "store.json"), seen);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  const dispatch = sandbox.__codexLinuxAcpCoreDispatchV1;
  await enableAll(route);
  await route("grantCommit", { threadId: "chat-a", turnId: "turn-1", agentConfigs: [{ kind: "codex-acp" }] });
  // App-wide kill switch (no conversationId): both chats die, global Autopilot kill fires.
  const kill = await route("setAcpStartupEnabled", { enabled: false });
  assert.equal(kill.ok, true);
  assert.equal(kill.json.enabled, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(globalThis.__chatTestAutopilotGlobalKills.length >= 1, "global Autopilot kill issued");
  assert.deepEqual(globalThis.__chatTestAutopilotThreadKills, [], "no scoped kill");
  for (const chat of ["chat-a", "chat-b"]) {
    assert.equal((await route("acpStartupStatus", { conversationId: chat })).json.chatEnabled, false, `${chat} ceilinged`);
    await assert.rejects(dispatch({ tool: "acp_send_child_task", threadId: chat, assertCurrent() {} }, {}, {}), /ACP is off/);
  }
});

test("malformed chat scope is rejected without touching either chat", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-guard-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const seen = [];
  const sandbox = await host(t, path.join(dir, "store.json"), seen);
  const route = sandbox.__codexLinuxAcpHostRouteV1;
  await enableAll(route);
  const bad = await route("setAcpStartupEnabled", { enabled: false, conversationId: "chat\nbad" });

  assert.equal(bad.ok, false);
  assert.match(bad.error, /chat scope/);
  assert.equal((await route("acpStartupStatus", { conversationId: "chat-a" })).json.chatEnabled, true);
});

test("New chat resets draft-only ACP even when the Home composer is reused", async () => {
  const previousDocument = globalThis.document, previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  const { document, Element } = pickerDocument();
  document.addEventListener = () => {};
  globalThis.document = document;
  const bridge = {
    acpEnabled: true,
    acpAppWideEnabled: false,
    acpEnabledForChat: () => false,
    setAcpEnabled: async () => ({ enabled: true }),
  };
  globalThis.__codexLinuxAcpTaskUiBridge = bridge;
  try {
    const picker = acpTurnPickerFactory();
    const draft = new Element("div");
    function mount(projectRoot) {
      picker.Entry({ jsx: (_, props) => props, taskId: null, projectRoot, submitKey: () => {} }).ref(draft);
    }
    function setupAction() {
      return findPickerNode(draft, node => node.attributes?.["data-acp-startup-switch"] !== undefined);
    }
    mount("/first-project");
    for (const projectRoot of ["/first-project", "/other-project", null]) {
      await settlePicker();
      assert.equal(setupAction()?.textContent, "Set up ACP for first Send");
      setupAction().fire("click");
      await settlePicker();
      assert.notEqual(setupAction()?.textContent, "Set up ACP for first Send");
      const priorWorkbenchId = picker.getDraftWorkbenchId();

      picker.beginNewChatDraft();
      if (projectRoot !== "/first-project") mount(projectRoot);
      assert.equal(setupAction()?.textContent, "Set up ACP for first Send");
      assert.notEqual(picker.getDraftWorkbenchId(), priorWorkbenchId);
    }

    let finishSetup;
    bridge.setAcpEnabled = () => new Promise(resolve => { finishSetup = resolve; });
    setupAction().fire("click");
    picker.beginNewChatDraft();
    finishSetup({ enabled: true });
    await settlePicker();
    assert.equal(setupAction()?.textContent, "Set up ACP for first Send");
    assert.equal(bridge.acpAppWideEnabled, false);
  } finally {
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    if (previousBridge === undefined) delete globalThis.__codexLinuxAcpTaskUiBridge; else globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
  }
});

test("a fresh Home draft has one setup action, a visible app-wide switch, and no per-chat switch", async () => {
  const previousDocument = globalThis.document, previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  const { document, Element } = pickerDocument();
  document.addEventListener = () => {};
  globalThis.document = document;
  const calls = [];
  const bridge = {
    acpEnabled: false,
    acpStartupPending: false,
    acpEnabledForChat: () => false,
    async setAcpEnabled(payload) {
      calls.push(payload);
      bridge.acpEnabled = true;
      return { enabled: true };
    },
    syncAcpEnabled: async () => ({ enabled: bridge.acpEnabled }),
  };
  globalThis.__codexLinuxAcpTaskUiBridge = bridge;
  try {
    const picker = acpTurnPickerFactory();
    const draft = new Element("div");
    picker.Entry({ jsx: (_, props) => props, taskId: null, projectRoot: "/proj", submitKey: () => {} }).ref(draft);
    await settlePicker();
    const setup = findPickerNode(draft, n => n.attributes?.["data-acp-startup-switch"] !== undefined);
    assert.equal(setup?.textContent, "Set up ACP for first Send");
    // The draft keeps its distinct draftOnly setup action; the App-wide
    // switch is separate and reflects the (off) host ceiling. The draft
    // never gains a per-chat switch: only chats carry conversationId.
    assert.equal(findPickerNode(draft, n => n.attributes?.["data-acp-global-switch"] !== undefined)?.getAttribute("aria-checked"), "false");
    assert.equal(setup.getAttribute("data-acp-global-switch"), null, "setup action is not the App-wide switch");
    setup.fire("click");
    await settlePicker();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].draftOnly, true);
    assert.equal(calls[0].conversationId, undefined);
    assert.match(draft.textContent, /ACP Agents/);

    const chat = new Element("div");
    picker.Entry({ jsx: (_, props) => props, taskId: "chat-b", projectRoot: "/proj", submitKey: () => {} }).ref(chat);
    await settlePicker();
    assert.match(chat.textContent, /ACP off in this chat/);
    // The draft setup above warmed the host ceiling (acpEnabled true)
    // without enabling this chat, so the App-wide switch reads on while
    // the per-chat action stays available.
    assert.equal(findPickerNode(chat, n => n.attributes?.["data-acp-global-switch"] !== undefined)?.getAttribute("aria-checked"), "true",
      "off chats show the App-wide switch alongside the per-chat action");
  } finally {
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    if (previousBridge === undefined) delete globalThis.__codexLinuxAcpTaskUiBridge;
    else globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
  }
});

function globalScopeBridge(initial) {
  const calls = [];
  const enabled = initial.enabled === true;
  const state = { enabled, defaultEnabled: initial.defaultEnabled ?? enabled,
    chats: new Map(initial.chats || []), revision: 0 };
  const active = new Set();
  const effective = id => state.enabled && (state.defaultEnabled ? state.chats.get(id) !== false : active.has(id));
  const bridge = {
    acpStartupPending: false,
    get acpEnabled() { return state.enabled; },
    get acpAppWideEnabled() { return state.defaultEnabled; },
    get acpStartupError() { return null; },
    acpEnabledForChat: id => effective(id),
    acpStartupPendingForChat: () => false,
    setAcpEnabled: payload => {
      calls.push(payload);
      state.revision += 1;
      if (payload.conversationId !== undefined) {
        state.chats.set(payload.conversationId, payload.enabled);
        if (payload.enabled) { active.add(payload.conversationId); state.enabled = true; }
        else active.delete(payload.conversationId);
        return Promise.resolve({ enabled: state.enabled, conversationId: payload.conversationId,
          chatEnabled: effective(payload.conversationId), chatIntent: payload.enabled });
      }
      if (payload.draftOnly) {
        if (payload.enabled) state.enabled = true;
        return Promise.resolve({ enabled: state.enabled });
      }
      state.enabled = payload.enabled;
      state.defaultEnabled = payload.enabled;
      if (!payload.enabled) active.clear();
      return Promise.resolve({ enabled: state.enabled });
    },
    syncAcpEnabled: () => Promise.resolve({ enabled: state.enabled }),
  };
  return { bridge, calls };
}

for (const root of ["/proj", null]) {
  test(`draft (${root === null ? "projectless" : "project"}) shows a visible app-wide switch that reflects host state`, async () => {
    const previousDocument = globalThis.document, previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
    const { document, Element } = pickerDocument();
    document.addEventListener = () => {};
    globalThis.document = document;
    const { bridge, calls } = globalScopeBridge({ enabled: false });
    globalThis.__codexLinuxAcpTaskUiBridge = bridge;
    try {
      const picker = acpTurnPickerFactory();
      const draft = new Element("div");
      picker.Entry({ jsx: (_, props) => props, taskId: null, projectRoot: root, submitKey: () => {} }).ref(draft);
      await settlePicker();
      const setup = findPickerNode(draft, n => n.attributes?.["data-acp-startup-switch"] !== undefined);
      assert.equal(setup?.textContent, "Set up ACP for first Send");
      const global = findPickerNode(draft, n => n.attributes?.["data-acp-global-switch"] !== undefined);
      assert.ok(global, "draft shows the app-wide switch while host state is off");
      assert.equal(global.getAttribute("aria-checked"), "false");
      global.fire("click");
      await settlePicker();
      assert.equal(calls.length, 1);
      assert.deepEqual({ enabled: calls[0].enabled, conversationId: calls[0].conversationId, draftOnly: calls[0].draftOnly },
        { enabled: true, conversationId: undefined, draftOnly: undefined }, "global enable is the unscoped form, not draftOnly");
      assert.equal(findPickerNode(draft, n => n.attributes?.["data-acp-startup-switch"] !== undefined), null,
        "enabled draft still withholds the per-chat switch");
      assert.ok(findPickerNode(draft, n => n.attributes?.["data-acp-startup-draft"] !== undefined), "first-Send note remains");
      const globalOn = findPickerNode(draft, n => n.attributes?.["data-acp-global-switch"] !== undefined);
      assert.equal(globalOn.getAttribute("aria-checked"), "true", "switch reflects host state after enable");
      globalOn.fire("click");
      await settlePicker();
      assert.equal(calls.length, 2);
      assert.deepEqual({ enabled: calls[1].enabled, conversationId: calls[1].conversationId },
        { enabled: false, conversationId: undefined }, "global disable is the unscoped form");
      const off = findPickerNode(draft, n => n.attributes?.["data-acp-global-switch"] !== undefined);
      assert.equal(off.getAttribute("aria-checked"), "false");
      assert.equal(findPickerNode(draft, n => n.attributes?.["data-acp-startup-switch"] !== undefined)?.textContent, "Set up ACP for first Send",
        "off draft returns to the setup action");
    } finally {
      if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
      if (previousBridge === undefined) delete globalThis.__codexLinuxAcpTaskUiBridge;
      else globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
    }
  });
}

test("the composer keeps chat enablement, draft setup, and the app-wide default separate", async () => {
  const previousDocument = globalThis.document;
  const previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  const { document, Element } = pickerDocument();
  const { bridge, calls } = globalScopeBridge({ enabled: false });
  globalThis.document = document;
  globalThis.__codexLinuxAcpTaskUiBridge = bridge;
  try {
    const picker = acpTurnPickerFactory();
    const mount = taskId => {
      const node = new Element("div");
      picker.Entry({ jsx: (_, props) => props, taskId, submitKey: () => {} }).ref(node);
      return node;
    };
    const chat = mount("chat-a");
    const other = mount("chat-b");
    const draft = mount(null);
    const control = (node, name) => findPickerNode(node, n => n.attributes?.[name] !== undefined);
    control(chat, "data-acp-startup-switch").fire("click");
    await settlePicker();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].conversationId, "chat-a");
    assert.equal(control(chat, "data-acp-global-switch").getAttribute("aria-checked"), "false");
    assert.ok(control(other, "data-acp-startup-off"));
    assert.ok(control(draft, "data-acp-startup-off"));

    control(draft, "data-acp-startup-switch").fire("click");
    await settlePicker();
    assert.equal(calls[1].draftOnly, true);
    assert.equal(control(draft, "data-acp-startup-off"), null);
    assert.equal(control(draft, "data-acp-global-switch").getAttribute("aria-checked"), "false");

    control(chat, "data-acp-global-switch").fire("click");
    await settlePicker();
    assert.equal(calls[2].enabled, true, "the explicit app-wide action still turns on the default");
    assert.equal(calls[2].conversationId, undefined);
    assert.equal(control(other, "data-acp-startup-off"), null);
  } finally {
    globalThis.document = previousDocument;
    globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
  }
});

test("bound chat shows the app-wide switch in both host states; per-chat off survives a global cycle", async () => {
  const previousDocument = globalThis.document, previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  const { document, Element } = pickerDocument();
  document.addEventListener = () => {};
  globalThis.document = document;
  const { bridge, calls } = globalScopeBridge({ enabled: false, chats: [["chat-a", true]] });
  globalThis.__codexLinuxAcpTaskUiBridge = bridge;
  try {
    const picker = acpTurnPickerFactory();
    const chat = new Element("div");
    picker.Entry({ jsx: (_, props) => props, taskId: "chat-a", projectRoot: "/proj", submitKey: () => {} }).ref(chat);
    await settlePicker();
    assert.match(chat.textContent, /ACP off in this chat/);
    assert.equal(findPickerNode(chat, n => n.attributes?.["data-acp-global-switch"] !== undefined)?.getAttribute("aria-checked"), "false");
    // Global enable restores the persisted per-chat intent without a per-chat click.
    findPickerNode(chat, n => n.attributes?.["data-acp-global-switch"] !== undefined).fire("click");
    await settlePicker();
    assert.deepEqual({ enabled: calls.at(-1).enabled, conversationId: calls.at(-1).conversationId },
      { enabled: true, conversationId: undefined });
    assert.equal(findPickerNode(chat, n => n.attributes?.["data-acp-global-switch"] !== undefined)?.getAttribute("aria-checked"), "true");
    assert.ok(findPickerNode(chat, n => n.attributes?.["data-acp-startup-switch"] !== undefined), "chat council is back");
    // Explicit per-chat off, then a global cycle, must not resurrect it.
    findPickerNode(chat, n => n.attributes?.["data-acp-startup-switch"] !== undefined).fire("click");
    await settlePicker();
    assert.match(chat.textContent, /ACP off in this chat/);
    findPickerNode(chat, n => n.attributes?.["data-acp-global-switch"] !== undefined).fire("click");
    await settlePicker();
    assert.match(chat.textContent, /ACP off in this chat/);
    findPickerNode(chat, n => n.attributes?.["data-acp-global-switch"] !== undefined).fire("click");
    await settlePicker();
    assert.match(chat.textContent, /ACP off in this chat/, "explicit per-chat off survives a global re-enable");
    assert.equal(findPickerNode(chat, n => n.attributes?.["data-acp-global-switch"] !== undefined)?.getAttribute("aria-checked"), "true");
  } finally {
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    if (previousBridge === undefined) delete globalThis.__codexLinuxAcpTaskUiBridge;
    else globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
  }
});

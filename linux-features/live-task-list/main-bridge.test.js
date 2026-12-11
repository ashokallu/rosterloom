"use strict";

// Main-bridge patch tests. The loader is executed against a staged
// host-desktop.js and a mock app-server owner to prove the bootstrap and
// view fetch route without packaging.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {
  HOST_MARKER, ROUTES, hostLoaderSource, hostRouteRegistrationSource,
  applyTaskListMainBridgePatch, descriptors,
} = require("./main-bridge.js");
const { applyHostBridge, hostBridgeSource } = require("../../scripts/patches/lib/rspack-host-bridge.js");
const { createTaskListStore } = require("./store.js");

test("main bridge descriptor loads as main-bundle after the ACP bridge", () => {
  assert.deepEqual(descriptors.map(d => d.id), ["live-task-list-main-bridge"]);
  assert.equal(descriptors[0].phase, "main-bundle");
  assert.equal(descriptors[0].order, 20763);
  assert.equal(descriptors[0].ciPolicy, "optional");
  assert.equal(typeof descriptors[0].apply, "function");
});

const owner = 'class Handler{chunkedMessageSender;globalState;other=1;async handleMessage(e,t){switch(t.type){case"log-message":break;case"other":break}}}';
test("message-route patch registers routes on the shared host bridge and is idempotent", () => {
  const patched = applyTaskListMainBridgePatch(owner);
  assert.notEqual(patched, owner);
  assert.equal(applyTaskListMainBridgePatch(patched), patched);
  assert.equal(patched.split(HOST_MARKER).length, 2);
  assert.equal(patched.split(hostRouteRegistrationSource()).length, 2);
  assert.equal(patched.split(hostBridgeSource()).length, 2);
  assert.match(patched, /case"codex-linux-host-request":\/\*codexLinuxHostBridgeV1\*\/await codexLinuxHostBridge\(this,e,t\);break;case"log-message":/);
  // The ACP bridge patches the same chunk first; the shared dispatcher stays single.
  const acp = require("../acp-task-ui/host-main-bridge.js");
  const both = applyTaskListMainBridgePatch(acp.applyAcpHostMainBridgePatch(owner));
  assert.equal(both.split("async function codexLinuxHostBridge(").length, 2);
  assert.equal(both.split(hostRouteRegistrationSource()).length, 2);
  assert.equal(both.split(acp.hostRouteRegistrationSource()).length, 2);
  assert.equal(applyTaskListMainBridgePatch(both), both);
  assert.equal(applyHostBridge(both), both);
  for (const drifted of [owner.replace('case"log-message":', 'case"log":'), owner.replace("chunkedMessageSender;", ""), owner + owner]) {
    const previous = console.warn;
    console.warn = () => {};
    try { assert.equal(applyTaskListMainBridgePatch(drifted), drifted); }
    finally { console.warn = previous; }
  }
});

test("task-list marker over an incomplete shared host bridge is reported, not accepted", () => {
  const { hostBridgeCaseSource, findHostBridgeClause } = require("../../scripts/patches/lib/rspack-host-bridge.js");
  const patched = applyTaskListMainBridgePatch(owner);
  const clause = hostBridgeCaseSource(findHostBridgeClause(patched));
  assert.equal(patched.split(clause).length - 1, 1);
  for (const partial of [patched.replace(clause, ""), patched.replace(hostBridgeSource(), "")]) {
    assert.notEqual(partial, patched);
    assert.ok(partial.includes(HOST_MARKER) && partial.includes(hostRouteRegistrationSource()));
    const warnings = [];
    const previous = console.warn;
    console.warn = (message) => warnings.push(String(message));
    try { assert.equal(applyTaskListMainBridgePatch(partial), partial); }
    finally { console.warn = previous; }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Existing task-list host bridge is incomplete/);
  }
});

const signedAsar = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
test("task-list main bridge patches the selected app's main bundle", { skip: !signedAsar && 'set CODEX_TASK_LIST_INSTALLED_ASAR to the signed extracted app.asar' }, t => {
  const fd = fs.openSync(signedAsar, "r"); t.after(() => fs.closeSync(fd));
  const size = fs.fstatSync(fd).size, header = Buffer.alloc(16);
  assert.equal(fs.readSync(fd, header, 0, header.length, 0), header.length);
  const headerBytes = header.readUInt32LE(12), base = 8 + header.readUInt32LE(4);
  assert.ok(headerBytes > 0 && headerBytes <= 16 * 1024 * 1024 && base <= size);
  const raw = Buffer.alloc(headerBytes);
  assert.equal(fs.readSync(fd, raw, 0, raw.length, 16), raw.length);
  const files = JSON.parse(raw).files[".vite"].files.build.files, owners = [];
  for (const [name, entry] of Object.entries(files)) {
    if (!name.endsWith(".js") || !Number.isSafeInteger(entry.size) || typeof entry.offset !== "string") continue;
    const offset = Number(entry.offset);
    assert.ok(Number.isSafeInteger(offset) && offset >= 0 && entry.size >= 0 && entry.size <= 80 * 1024 * 1024 &&
      base + offset + entry.size <= size);
    const buffer = Buffer.alloc(entry.size);
    assert.equal(fs.readSync(fd, buffer, 0, buffer.length, base + offset), buffer.length);
    const text = buffer.toString("utf8");
    if (text.includes('case"log-message":') && text.includes("chunkedMessageSender;")) owners.push(text);
  }
  assert.equal(owners.length, 1, "the selected app has one task-list main-bridge owner");
  const patched = applyTaskListMainBridgePatch(owners[0]);
  assert.ok(owners[0].includes(HOST_MARKER) || patched !== owners[0]);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(applyTaskListMainBridgePatch(patched), patched);
  assert.ok(patched.includes(HOST_MARKER));
  assert.ok(patched.includes(hostBridgeSource()));
  assert.equal(patched.split(hostRouteRegistrationSource()).length, 2);
});

test("the shared host bridge forwards the per-request owner and refuses unrelated routes", async () => {
  const calls = [], replies = [];
  const handler = { chunkedMessageSender: { sendInlineMessageForView: (webContents, message) => replies.push({ webContents, message }) } };
  const context = { globalThis: { __codexLinuxLiveTaskListRouteV1: async (action, params, source) => {
    calls.push({ action, threadId: params.threadId, source });
    return { ok: true, json: { items: [{ text: "Bridge task" }] } };
  } } };
  vm.runInNewContext(`${hostBridgeSource()}\n${hostRouteRegistrationSource()}\nglobalThis.codexLinuxHostBridge=codexLinuxHostBridge;`, context);
  const send = (requestId, url, body) => context.codexLinuxHostBridge(handler, "view",
    { type: "codex-linux-host-request", requestId, url, body });
  await send("request", `vscode://codex/${ROUTES.read}`, JSON.stringify({ threadId: "root" }));
  assert.equal(calls.length, 1); assert.equal(calls[0].source, handler);
  assert.equal(calls[0].action, "read"); assert.equal(calls[0].threadId, "root");
  const reply = replies.at(-1).message;
  assert.equal(reply.type, "codex-linux-host-response"); assert.equal(reply.requestId, "request");
  assert.equal(JSON.parse(reply.bodyJsonString).json.items[0].text, "Bridge task");
  await send("other", "vscode://codex/other", "{}");
  assert.equal(replies.at(-1).message.status, 404);
  await send("http", "https://example.com/", "{}");
  assert.equal(replies.at(-1).message.status, 400);
  await send("broken", `vscode://codex/${ROUTES.status}`, "{oops");
  assert.equal(replies.at(-1).message.status, 400);
  const before = replies.length;
  await context.codexLinuxHostBridge(handler, "view", { type: "codex-linux-host-request", url: `vscode://codex/${ROUTES.status}`, body: "{}" });
  await context.codexLinuxHostBridge(handler, "view", { type: "codex-linux-host-request", requestId: "x".repeat(129), url: `vscode://codex/${ROUTES.status}`, body: "{}" });
  assert.equal(replies.length, before, "a malformed request id is never answered");
  assert.equal(calls.length, 1);
});

test("installed loader serves status and a scope-bound view read through the staged host", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-bridge-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    fs.rmSync(base, { recursive: true, force: true });
  });
  const staged = path.join(base, "staged");
  fs.mkdirSync(staged, { mode: 0o700 });
  fs.copyFileSync(path.join(__dirname, "host-desktop.js"), path.join(staged, "host-desktop.js"));
  fs.copyFileSync(path.join(__dirname, "peer-auth.js"), path.join(staged, "peer-auth.js"));
  fs.copyFileSync(path.join(__dirname, "connection-shape.js"), path.join(staged, "connection-shape.js"));
  fs.copyFileSync(path.join(__dirname, "host.js"), path.join(staged, "host.js"));
  fs.copyFileSync(path.join(__dirname, "ingress.js"), path.join(staged, "ingress.js"));
  fs.copyFileSync(path.join(__dirname, "replay-index.js"), path.join(staged, "replay-index.js"));
  fs.copyFileSync(path.join(__dirname, "coordinator.js"), path.join(staged, "coordinator.js"));
  fs.copyFileSync(path.join(__dirname, "store.js"), path.join(staged, "store.js"));
  fs.copyFileSync(path.join(__dirname, "store-worker.js"), path.join(staged, "store-worker.js"));
  fs.copyFileSync(path.join(__dirname, "host-state-identity.js"), path.join(staged, "host-state-identity.js"));
  const stateRoot = path.join(base, "state");
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  // Seed one row through the store so the snapshot route has data.
  const { ensureStateIdentity } = require("./host-state-identity.js");
  ensurePrivateDir(stateRoot);
  function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  }
  const identityParent = path.join(path.dirname(stateRoot), `.${path.basename(stateRoot)}-identity`);
  ensurePrivateDir(identityParent);
  ensureStateIdentity({ root: stateRoot, expectedParent: identityParent, identityFile: path.join(identityParent, 'identity.json') });
  createTaskListStore(stateRoot).update({ profile: stateRoot, rootTask: "root" }, () => {},
    { expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
      operations: [{ type: "add", text: "Bridge task" }] });
  // The staged host installs and the view route reads through the
  // explicit per-request connection (the bridge's owner handoff).
  const { installTaskListHost } = require("./host-desktop.js");
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async readThread(threadId) { return { id: threadId, sessionId: threadId,
      parentThreadId: null, source: "vscode", threadSource: null }; },
  };
  const installed = installTaskListHost({ root: stateRoot, profile: stateRoot, getConnection: () => connection });
  t.after(() => { installed.uninstall(); delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR; });
  assert.equal(globalThis.__codexLinuxLiveTaskListIngressV1, installed.ingress);
  assert.equal(installed.policyStatus.held, false);
  const view = await installed.readSnapshot({ threadId: "root", connection });
  assert.equal(view.items[0].text, "Bridge task");
  assert.equal(view.complete, true);
  void hostLoaderSource;
});

// The Desktop registry hands out the public app-server client facade, which
// does not carry the raw connection's identity surface. The view route must
// still serve the task list through it instead of refusing the host.
function publicClientFacade({ hostId = "local", kind = "local", state = "connected" } = {}) {
  let generation = 0;
  return {
    hostId,
    hostConfig: { id: hostId, display_name: "Local", kind },
    isLocal: kind === "local",
    getConnectionState: () => state,
    captureRequestLifetime: () => {
      const captured = generation;
      return () => { if (captured !== generation) throw Error("App server request source retired"); };
    },
    registerInternalNotificationHandler: () => () => {},
    async readThread(id) { return { id, sessionId: id, parentThreadId: null, source: "vscode", threadSource: null }; },
  };
}

test("the view route serves the task list through the public app-server client facade", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-facade-"));
  const priorFeatureDir = process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
  const priorState = process.env.XDG_STATE_HOME;
  t.after(() => {
    delete globalThis.__codexLinuxLiveTaskListIngressV1;
    delete globalThis.__codexLinuxLiveTaskListBindPipeV1;
    delete globalThis.__codexLinuxLiveTaskListRouteV1;
    if (priorFeatureDir === undefined) delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
    else process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = priorFeatureDir;
    if (priorState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorState;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const staged = path.join(base, "staged");
  fs.mkdirSync(staged, { mode: 0o700 });
  for (const file of ["host-desktop.js", "peer-auth.js", "connection-shape.js", "host.js", "ingress.js", "replay-index.js",
    "coordinator.js", "store.js", "store-worker.js", "host-state-identity.js"]) {
    fs.copyFileSync(path.join(__dirname, file), path.join(staged, file));
  }
  const xdgState = path.join(base, "xdg-state");
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  process.env.XDG_STATE_HOME = xdgState;
  const stateRoot = path.join(xdgState, "codex-desktop", "live-task-list");
  const profile = path.join(base, "profile");
  const { ensureStateIdentity } = require("./host-state-identity.js");
  fs.mkdirSync(stateRoot, { mode: 0o700, recursive: true });
  const identityParent = path.join(path.dirname(stateRoot), `.${path.basename(stateRoot)}-identity`);
  fs.mkdirSync(identityParent, { mode: 0o700, recursive: true });
  ensureStateIdentity({ root: stateRoot, expectedParent: identityParent,
    identityFile: path.join(identityParent, "identity.json") });
  createTaskListStore(stateRoot).update({ profile, rootTask: "root" }, () => {},
    { expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
      operations: [{ type: "add", text: "Facade task" }] });
  const shimRequire = id => id === "electron" ? { app: { getPath: () => profile } } : require(id);
  new Function("require", "process", hostLoaderSource())(shimRequire, process);
  const route = globalThis.__codexLinuxLiveTaskListRouteV1;
  assert.equal(typeof route, "function");
  const facade = publicClientFacade();
  const owner = { appServerConnectionRegistry: { getMaybeConnection: name => name === "local" ? facade : null } };
  const view = await route("read", { threadId: "root" }, owner);
  assert.equal(view.ok, true, JSON.stringify(view));
  assert.equal(view.json.items[0].text, "Facade task");
  // A host that is not the local one is still refused.
  const foreign = publicClientFacade({ hostId: "ssh-1", kind: "ssh" });
  foreign.isLocal = false;
  const foreignOwner = { appServerConnectionRegistry: { getMaybeConnection: () => foreign } };
  const refused = await route("read", { threadId: "root" }, foreignOwner);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "The local app-server connection is unavailable");
});

test("the shared host bridge serves task-list status through the staged loader", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-bridge-route-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    fs.rmSync(base, { recursive: true, force: true });
    delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
    delete process.env.XDG_STATE_HOME;
  });
  const staged = path.join(base, "staged");
  fs.mkdirSync(staged, { mode: 0o700 });
  for (const file of ["host-desktop.js", "peer-auth.js", "connection-shape.js", "host.js", "ingress.js", "replay-index.js", "coordinator.js",
    "store.js", "store-worker.js", "host-state-identity.js"]) {
    fs.copyFileSync(path.join(__dirname, file), path.join(staged, file));
  }
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  process.env.XDG_STATE_HOME = path.join(base, "xdg-state");
  const realRequire = require;
  const shimRequire = id => id === "electron" ? { app: { getPath: () => path.join(base, "profile") } } : realRequire(id);
  const scope = {};
  const bridge = new Function("require", "process", "globalThis",
    `${hostBridgeSource()}\n${hostRouteRegistrationSource()}\n${hostLoaderSource()}\nreturn codexLinuxHostBridge;`)(shimRequire, process, scope);
  const replies = [];
  const handler = { chunkedMessageSender: { sendInlineMessageForView: (webContents, message) => replies.push(message) } };
  await bridge(handler, "view", { type: "codex-linux-host-request", requestId: "status", url: `vscode://codex/${ROUTES.status}`, body: "{}" });
  assert.equal(replies.at(-1).responseType, "success");
  assert.deepEqual(JSON.parse(replies.at(-1).bodyJsonString),
    { ok: true, json: { installed: true, policyHeld: false, reason: "origin_and_feature_authority" } });
  await bridge(handler, "view", { type: "codex-linux-host-request", requestId: "view", url: `vscode://codex/${ROUTES.read}`, body: JSON.stringify({ threadId: "root" }) });
  const view = JSON.parse(replies.at(-1).bodyJsonString);
  assert.equal(view.ok, false, "a view read without a local connection is refused, not served");
});

test("the staged memory feature is loaded into the authenticated Desktop ingress", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-memory-bridge-"));
  const priorFeatureDir = process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
  const priorState = process.env.XDG_STATE_HOME;
  t.after(() => {
    delete globalThis.__codexLinuxLiveTaskListIngressV1;
    delete globalThis.__codexLinuxLiveTaskListBindPipeV1;
    delete globalThis.__codexLinuxLiveTaskListRouteV1;
    if (priorFeatureDir === undefined) delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
    else process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = priorFeatureDir;
    if (priorState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorState;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const staged = path.join(base, "live-task-list"), memory = path.join(base, "memory-access");
  fs.mkdirSync(staged); fs.mkdirSync(memory);
  for (const file of ["host-desktop.js", "peer-auth.js", "connection-shape.js", "host.js", "ingress.js", "replay-index.js", "coordinator.js",
    "store.js", "store-worker.js", "host-state-identity.js"]) fs.copyFileSync(path.join(__dirname, file), path.join(staged, file));
  fs.writeFileSync(path.join(memory, "memory-reader.js"),
    "exports.createMemoryReader=()=>({call:async(_tool,_args,check)=>{check();return {hits:[{text:'fixture'}]}}});");
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  process.env.XDG_STATE_HOME = path.join(base, "state");
  const shimRequire = id => id === "electron" ? { app: { getPath: () => path.join(base, "profile") } } : require(id);
  new Function("require", "process", hostLoaderSource())(shimRequire, process);
  const ingress = globalThis.__codexLinuxLiveTaskListIngressV1;
  assert.ok(ingress);
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async readThread(id) { return { id, sessionId: id, parentThreadId: null, source: "vscode", threadSource: null }; } };
  ingress.observe(connection, { method: "turn/started", params: { threadId: "root", turn: { id: "turn", status: "inProgress" } } });
  const result = await ingress.handle(connection, { id: 1, method: "item/tool/call", params: {
    namespace: "codex_app", tool: "desktop_memory_search", threadId: "root", turnId: "turn",
    callId: "call", arguments: { query: "fixture" } } });
  assert.equal(result.success, true);
  assert.equal(JSON.parse(result.contentItems[0].text).hits[0].text, "fixture");
});

"use strict";

// End-to-end registration/dispatch verification for the Desktop list.
// Executes the REAL patched main bundle loader (which imports the staged
// host-desktop.js and installs the ingress global) together with the REAL
// patched main decoder (ACP-composed task-list hook), then drives a model
// tool call over the actual local-connection boundary into the store.
// This complements the unit suites: here the bundle loader, decoder hook,
// ingress, and durable store run together exactly as installed.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { applyTaskListMainBridgePatch, HOST_MARKER } = require("./main-bridge.js");
const { applyCoreHookSource } = require("./core-hook.js");
const { applyCoreIngressSource } = require("../acp-task-ui/host-native-origin.js");
const { createTaskListStore } = require("./store.js");

const rootThread = { id: "root", sessionId: "root", parentThreadId: null, source: "vscode", threadSource: null };
const tick = () => new Promise(resolve => setImmediate(resolve));

test("patched bundle plus decoder route a tool call from Connection to store", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-e2e-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    fs.rmSync(base, { recursive: true, force: true });
    delete globalThis.__codexLinuxLiveTaskListIngressV1;
    delete globalThis.__codexLinuxLiveTaskListBindPipeV1;
    delete globalThis.__codexLinuxLiveTaskListRouteV1;
    delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
    delete process.env.XDG_STATE_HOME;
  });
  // Stage the runtime exactly as feature resources do.
  const staged = path.join(base, "staged");
  fs.mkdirSync(staged, { mode: 0o700 });
  for (const file of ["host-desktop.js", "peer-auth.js", "connection-shape.js", "host.js", "ingress.js", "replay-index.js", "coordinator.js",
    "store.js", "store-worker.js", "host-state-identity.js"]) {
    fs.copyFileSync(path.join(__dirname, file), path.join(staged, file));
  }
  const stateRoot = path.join(base, "state");
  void stateRoot;
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  // Isolate the default state root and supply the actual Desktop profile.
  process.env.XDG_STATE_HOME = path.join(base, "xdg-state");
  // Main bundle: the signed window message handler plus the loader.
  const mainSource = 'class Handler{chunkedMessageSender;globalState;async handleMessage(e,t){switch(t.type){case"log-message":break}}}';
  const patchedMain = applyTaskListMainBridgePatch(mainSource);
  assert.notEqual(patchedMain, mainSource);
  assert.ok(patchedMain.includes(HOST_MARKER));
  // Evaluate the patched bundle in this process (require shim for electron).
  const realRequire = require;
  const profile = path.join(base, "desktop-profile");
  const shimRequire = id => id === "electron" ? { app: { getPath: () => profile } } : realRequire(id);
  const evaluate = new Function("require", "process", "module", "exports", patchedMain);
  const fakeModule = { exports: {} };
  evaluate(shimRequire, process, fakeModule, fakeModule.exports);
  assert.equal(typeof globalThis.__codexLinuxLiveTaskListRouteV1, "function");
  assert.equal(typeof globalThis.__codexLinuxLiveTaskListIngressV1, "object",
    "the native ingress is installed before a view route is opened");
  // Decoder: ACP-composed task-list hook over the upstream shape.
  const decoderSource = 'class Connection{request(e){for(let{methods:t,handler:n}of(this.note(e),' +
    'this.requestUserInputAutoResolution.observeServerRequest(e),this.internalServerRequestHandlers)){n(e)}return "upstream"}' +
    'notify(e){this.requestUserInputAutoResolution.observeServerNotification(e)}' +
    'async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}}';
  const patchedDecoder = applyCoreHookSource(applyCoreIngressSource(decoderSource));
  assert.notEqual(patchedDecoder, decoderSource);
  assert.equal(patchedDecoder.includes("codexLinuxLiveTaskList"), true);
  const vm = require("node:vm");
  // The decoder vm has its own global; the installed ingress must be visible
  // to the hook exactly as the loader installs it for the main bundle.
  const context = { exports: {}, require: realRequire, Buffer, console,
    __codexLinuxLiveTaskListIngressV1: globalThis.__codexLinuxLiveTaskListIngressV1 };
  vm.runInNewContext(patchedDecoder + ';exports.Connection=Connection;', context);
  const listeners = new Set();
  const sent = [];
  const connection = new context.exports.Connection();
  Object.assign(connection, { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => { if (connection.disposed) throw Error("disconnected"); },
    registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async readThread(threadId) { assert.equal(threadId, "root"); return { ...rootThread }; },
    note() {}, requestUserInputAutoResolution: { observeServerRequest() {}, observeServerNotification() {} },
    internalServerRequestHandlers: [],
    userVerification: { remove() {} },
    turnCwds: { observeClientResponse(response) { sent.push(response); } },
    handleClientResponse(value, current) {
      if (current() && globalThis.__codexLinuxLiveTaskListIngressV1?.allowResponse(connection, value) !== false) {
        if (typeof this.turnCwds.observeClientResponse === "function") this.turnCwds.observeClientResponse(value);
      }
    },
  });
  const owner = { appServerConnectionRegistry: { getMaybeConnection: name => name === "local" ? connection : null } };
  // A view read is optional; the native ingress was installed at startup.
  const route = globalThis.__codexLinuxLiveTaskListRouteV1;
  const status = await route("status", {}, owner);
  assert.deepEqual(status, { ok: true, json: { installed: true, policyHeld: false, reason: "origin_and_feature_authority" } });
  assert.equal(typeof globalThis.__codexLinuxLiveTaskListIngressV1, "object");
  // Sync the installed ingress into the decoder vm's global (the hook reads
  // it at request time, exactly as in the main bundle).
  context.__codexLinuxLiveTaskListIngressV1 = globalThis.__codexLinuxLiveTaskListIngressV1;
  // View route through the owner handoff serves the (empty) list.
  const view = await route("read", { threadId: "root" }, owner);
  assert.equal(view.ok, true);
  // Model path: turn started through the real notify route, then a tool call.
  connection.notify({ method: "turn/started", params: { threadId: "root",
    turn: { id: "turn-1", status: "inProgress" } } });
  for (const listener of [...listeners]) listener({ method: "turn/started",
    params: { threadId: "root", turn: { id: "turn-1", status: "inProgress" } } });
  const request = { id: 7, method: "item/tool/call", params: { namespace: "codex_app",
    tool: "desktop_task_list_update", threadId: "root", turnId: "turn-1", callId: "call-7",
    arguments: { expectedGeneration: null, expectedRevision: 0, operationId: "e2e-1",
      operations: [{ type: "add", text: "End-to-end task" }] } } };
  const routed = connection.request(request);
  assert.equal(routed.routeKind, "server_request_internal");
  // The real ingress does async scope + worker work; wait by deadline.
  const deadline = Date.now() + 10000;
  while (!sent.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sent.length, 1, "the decoder answered through the ingress");
  assert.equal(sent[0].result.success, true);
  const body = JSON.parse(sent[0].result.contentItems[0].text);
  assert.equal(body.revision, 1);
  // Owner handoff for the view still serves the row the model created.
  const viewAfter = await route("read", { threadId: "root", offset: 0, limit: 10 }, owner);
  assert.equal(viewAfter.ok, true);
  assert.equal(viewAfter.json.items[0].text, "End-to-end task");
  assert.equal(viewAfter.json.complete, true);
  const actualStateRoot = path.join(process.env.XDG_STATE_HOME, "codex-desktop", "live-task-list");
  const store = createTaskListStore(actualStateRoot);
  assert.equal(store.read({ profile, rootTask: "root" }, () => {}).items[0].text, "End-to-end task");
  assert.equal(store.read({ profile: path.join(base, "other-profile"), rootTask: "root" }, () => {}).revision, 0);
});

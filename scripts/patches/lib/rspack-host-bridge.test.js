"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const {
  HOST_BRIDGE_MARKER,
  HOST_REQUEST_TYPE,
  HOST_RESPONSE_TYPE,
  HOST_ROUTES_GLOBAL,
  applyHostBridge,
  findHostBridgeClause,
  hostBridgeSource,
  hostRouteRegistrationSource,
} = require("./rspack-host-bridge.js");

function mainChunkFixture({ fields = "globalState;chunkedMessageSender;", bodyPrefix = "", switchHead = "" } = {}) {
  return `class DesktopWindowHandler{${fields}${bodyPrefix}async handleMessage(webContents,message){switch(message.type){${switchHead}case"log-message":return;}}}`;
}

test("applyHostBridge patches chunkedMessageSender handler, is idempotent, and dispatches registered routes", async () => {
  const source = mainChunkFixture();
  const clause = findHostBridgeClause(source);
  assert.equal(clause?.sender, "chunkedMessageSender");

  const patched = applyHostBridge(source);
  assert.ok(patched && patched !== source);
  assert.ok(patched.includes("owner.chunkedMessageSender.sendInlineMessageForView("));
  assert.equal(applyHostBridge(patched), patched);

  const routeGlobal = "__testHostBridgeRouteV1";
  const program =
    patched +
    hostRouteRegistrationSource({ ping: { global: routeGlobal, action: "ping" } }) +
    "\n;globalThis.__Handler = DesktopWindowHandler;";
  const replies = [];
  const ctx = {
    globalThis: null,
    Object,
    Array,
    JSON,
    Error,
    String,
  };
  ctx.globalThis = ctx;
  ctx[routeGlobal] = async (action, params) => ({ action, echoed: params.value });
  vm.runInNewContext(program, ctx);

  const handler = new ctx.__Handler();
  handler.chunkedMessageSender = {
    sendInlineMessageForView(wc, payload) {
      replies.push({ wc, payload });
    },
  };
  await handler.handleMessage("wc-1", {
    type: HOST_REQUEST_TYPE,
    requestId: "req-1",
    url: "vscode://codex/ping",
    body: JSON.stringify({ value: 42 }),
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].wc, "wc-1");
  assert.equal(replies[0].payload.type, HOST_RESPONSE_TYPE);
  assert.equal(replies[0].payload.status, 200);
  assert.deepEqual(JSON.parse(replies[0].payload.bodyJsonString), { action: "ping", echoed: 42 });
});

test("applyHostBridge supports 26.1215 windowManager sender and dispatches replies through windowManager", async () => {
  const source = mainChunkFixture({ fields: "globalState;windowManager;" });
  const clause = findHostBridgeClause(source);
  assert.equal(clause?.sender, "windowManager");

  const patched = applyHostBridge(source);
  assert.ok(patched && patched !== source);
  assert.ok(patched.includes("owner.windowManager.sendInlineMessageForView("));
  assert.ok(!patched.includes("owner.chunkedMessageSender.sendInlineMessageForView("));
  assert.equal(applyHostBridge(patched), patched);

  const routeGlobal = "__testHostBridgeWmRouteV1";
  const program =
    patched +
    hostRouteRegistrationSource({ status: { global: routeGlobal, action: "status" } }) +
    "\n;globalThis.__Handler = DesktopWindowHandler;";
  const replies = [];
  const ctx = { globalThis: null, Object, Array, JSON, Error, String };
  ctx.globalThis = ctx;
  ctx[routeGlobal] = async () => ({ ok: true });
  vm.runInNewContext(program, ctx);

  const handler = new ctx.__Handler();
  handler.windowManager = {
    sendInlineMessageForView(wc, payload) {
      replies.push({ wc, payload });
    },
  };
  await handler.handleMessage("wc-wm", {
    type: HOST_REQUEST_TYPE,
    requestId: "req-wm",
    url: "vscode://codex/status",
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].wc, "wc-wm");
  assert.equal(replies[0].payload.status, 200);
  assert.deepEqual(JSON.parse(replies[0].payload.bodyJsonString), { ok: true });
});

test("applyHostBridge recognizes inline chunkedMessageSender calls and composes with leading Linux route cases", () => {
  const source = mainChunkFixture({
    fields: "globalState;",
    bodyPrefix: "send(v,m){this.chunkedMessageSender.sendInlineMessageForView(v,m)}",
    switchHead: '/*codex-linux-demo-route*/case"codex-linux-demo":return void 0;break;',
  });
  assert.equal(findHostBridgeClause(source)?.sender, "chunkedMessageSender");
  const patched = applyHostBridge(source);
  assert.ok(patched && patched !== source);
  assert.equal(applyHostBridge(patched), patched);
});

test("applyHostBridge fails closed for missing sender, missing globalState, or partial/mismatched bridge state", () => {
  assert.equal(applyHostBridge(mainChunkFixture({ fields: "globalState;" })), null);
  assert.equal(applyHostBridge(mainChunkFixture({ fields: "windowManager;" })), null);

  const wmPatched = applyHostBridge(mainChunkFixture({ fields: "globalState;windowManager;" }));
  const mismatchedBridge = wmPatched.replace(
    hostBridgeSource("windowManager"),
    hostBridgeSource("chunkedMessageSender"),
  );
  assert.equal(applyHostBridge(mismatchedBridge), null);

  const markerOnly = mainChunkFixture({ fields: "globalState;windowManager;" }).replace(
    'case"log-message":',
    `${HOST_BRIDGE_MARKER}case"log-message":`,
  );
  assert.equal(applyHostBridge(markerOnly), null);

  const staleGlobal = mainChunkFixture({ fields: "globalState;windowManager;" }) + `\n;globalThis.${HOST_ROUTES_GLOBAL}={};`;
  assert.equal(applyHostBridge(staleGlobal), null);
});

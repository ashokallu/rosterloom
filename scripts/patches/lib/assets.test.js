"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { patchAssetFiles, patchUniqueAssetFile } = require("./assets.js");
const { javascriptSourceParses } = require("./javascript-syntax.js");
const {
  transportModule, consumerModule, hostMessageEntry, transportChunk,
} = require("../../../tests/fixtures/rspack-ipc-request.cjs");

const TRANSPORT = "async/897228.23e5da3446.js";
const transportAsset = (...modules) => transportChunk(897228, ...modules);

test("the host request bridge binds the renderer transport module and the signed host-message singleton", () => {
  const { findCodexRequestWebviewAsset, stageCodexRequestWebviewAsset, createWebviewAssetEdits } = require("./assets.js");
  const original = transportAsset(transportModule(), consumerModule());
  const contract = { assetName: TRANSPORT, chunkId: 897228, moduleId: "oOly", exportName: "codexDesktopLinuxRequest", ipcAdapter: true };
  withAssets({ "348410.entry.js": hostMessageEntry(), [TRANSPORT]: original }, ({ root, read }) => {
    const assets = path.join(root, "webview", "assets");
    assert.deepEqual(findCodexRequestWebviewAsset(assets), contract);
    const pending = createWebviewAssetEdits(assets);
    assert.deepEqual(stageCodexRequestWebviewAsset(assets, pending), contract);
    assert.equal(read(TRANSPORT), original, "the bridge is staged, not written, until the descriptor commits");
    assert.equal(pending.commit(), 1);
    assert.equal(read(TRANSPORT).includes("codexDesktopLinuxRequest:()=>codexDesktopLinuxRequest"), true);
    assert.deepEqual(findCodexRequestWebviewAsset(assets), contract);
    const again = createWebviewAssetEdits(assets);
    assert.deepEqual(stageCodexRequestWebviewAsset(assets, again), contract);
    assert.equal(again.commit(), 0, "an installed bridge is verified without a second write");
  });
  const refuse = (files, pattern) => withAssets(files, ({ root }) => {
    assert.throws(() => findCodexRequestWebviewAsset(path.join(root, "webview", "assets")), pattern);
  });
  const entry = { "348410.entry.js": hostMessageEntry() };
  refuse({ ...entry, [TRANSPORT]: original, "async/2.b.js": transportChunk(2, transportModule("q9Z")) },
    /Found multiple Codex request transport assets/);
  refuse({ ...entry, [TRANSPORT]: original.replace("export const __rspack_esm_id=897228;export const __rspack_esm_ids=[897228];", "") },
    /Could not find Codex request API asset/);
  refuse({ "348410.entry.js": "var e,a,c,i={Other(e,a,c){a.x=1}};", [TRANSPORT]: original },
    /Could not prove the Codex host message module definition/);
  refuse({ ...entry, [TRANSPORT]: transportAsset(transportModule(), consumerModule(), consumerModule("OTHER")) },
    /Could not isolate the Codex host message module/);
  refuse({ ...entry, [TRANSPORT]: transportAsset(transportModule().replace("n.d(t,{D:()=>l});", "n.d(t,{D:()=>l});n.d(t,{X:()=>1});"), consumerModule()) },
    /exports are ambiguous/);
  refuse({ ...entry, [TRANSPORT]: transportAsset(transportModule().replace("return n.response}", "return new r.FetchError(1,2,3,4)}"), consumerModule()) },
    /exports are ambiguous/);
  const { patchTransportModule } = require("./rspack-ipc-request.js");
  const damaged = patchTransportModule(original, TRANSPORT, "TL6G").source
    .replace("codexDesktopLinuxRequest:()=>codexDesktopLinuxRequest", "");
  refuse({ ...entry, [TRANSPORT]: damaged }, /Incomplete Codex host request bridge/);
});

function withAssets(files, callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assets-test-"));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(assets, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    return callback({
      root,
      read: (name) => fs.readFileSync(path.join(assets, name), "utf8"),
      warnings,
    });
  } finally {
    console.warn = originalWarn;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const MODULE = "function Pan(){return 1}export{Pan};";
const BREAK = (source) => source.replace("return 1}", "return 1}return 2}");

test("javascriptSourceParses accepts modules and classic scripts only", () => {
  assert.equal(javascriptSourceParses(MODULE), true);
  assert.equal(javascriptSourceParses("with(self){postMessage(1)}"), true);
  assert.equal(javascriptSourceParses(BREAK(MODULE)), false);
  assert.equal(javascriptSourceParses("return 1"), false);
});

test("patchUniqueAssetFile keeps a classic script whose patch moves code to the top level", () => {
  const script = "function f(){return 1}var y=2;";
  withAssets({ "worker.js": script }, ({ root, read, warnings }) => {
    const patch = (source) => source.replace("{return 1}", "{}return 1;");
    const result = patchUniqueAssetFile(root, /\.js$/, () => true, patch, "missing", "ambiguous");
    assert.equal(result.changed, 0);
    assert.equal(read("worker.js"), script);
    assert.equal(warnings.length, 1);
  });
});

test("patchUniqueAssetFile keeps an asset whose patch breaks its syntax", () => {
  withAssets({ "app-a.js": MODULE }, ({ root, read, warnings }) => {
    const result = patchUniqueAssetFile(root, /\.js$/, () => true, BREAK, "missing", "ambiguous");
    assert.deepEqual(result, { matched: 1, changed: 0, assetName: "app-a.js", changedAssets: [] });
    assert.equal(read("app-a.js"), MODULE);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /app-a\.js no longer parses as JavaScript/u);
  });
});

test("patchAssetFiles writes nothing when any patched asset breaks syntax", () => {
  withAssets({ "a.js": MODULE, "b.js": MODULE.replaceAll("Pan", "Bar") }, ({ root, read }) => {
    const patch = (source) => (source.includes("Bar") ? BREAK(source) : `${source}//ok`);
    assert.deepEqual(patchAssetFiles(root, /\.js$/, patch, "missing"), { matched: 2, changed: 0, changedAssets: [] });
    assert.equal(read("a.js"), MODULE);
  });
});

test("asset patches still apply valid edits, non-JS assets, and unparseable originals", () => {
  withAssets({ "a.js": MODULE, "a.css": ".a{}", "fixture.js": "not js {" }, ({ root, read, warnings }) => {
    assert.equal(patchAssetFiles(root, /^a\.js$/, (s) => s.replace("1", "2"), "missing").changed, 1);
    assert.equal(read("a.js"), MODULE.replace("1", "2"));
    assert.equal(patchAssetFiles(root, /\.css$/, (s) => `${s}}`, "missing").changed, 1);
    assert.equal(patchAssetFiles(root, /^fixture\.js$/, (s) => `${s}}`, "missing").changed, 1);
    assert.deepEqual(warnings, []);
  });
});

// Evaluates the injected renderer request function against an in-memory
// host-message bus and deterministic timers.
function loadHostRequest(t) {
  const { findCodexRequestWebviewAsset } = require("./assets.js");
  const { patchTransportModule } = require("./rspack-ipc-request.js");
  const { rspackModules } = require("./rspack-modules.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-host-request-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(path.join(assets, "async"), { recursive: true });
  fs.writeFileSync(path.join(assets, "348410.entry.js"), hostMessageEntry());
  fs.writeFileSync(path.join(assets, TRANSPORT), transportAsset(transportModule(), consumerModule()));
  const contract = findCodexRequestWebviewAsset(assets);
  const patched = patchTransportModule(fs.readFileSync(path.join(assets, TRANSPORT), "utf8"), TRANSPORT, "TL6G").source;
  const module = rspackModules(patched).find(candidate => candidate.id === contract.moduleId);
  const handlers = new Map(), sent = [];
  const messages = {
    subscribe(type, handler) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(handler);
      return () => handlers.get(type).delete(handler);
    },
    dispatchMessage(type, payload) { sent.push({ type, payload }); },
  };
  class FetchError extends Error {
    constructor(message, status, errorCode, responseStatus) {
      super(message); this.status = status; this.errorCode = errorCode; this.responseStatus = responseStatus;
    }
  }
  const modules = { meUz: {}, lkCH: { u: () => ({ promise: new Promise(() => {}), reject() {} }) },
    CkWc: {}, GaA7: { appServices: null }, eShZ: { FetchError }, TL6G: { O1: messages } };
  const requireModule = id => modules[id];
  requireModule.d = (target, getters) => {
    for (const [key, get] of Object.entries(getters ?? {})) Object.defineProperty(target, key, { get });
  };
  // A fake clock: advance() fires every timer that has come due, in order.
  const timers = new Map();
  let nextTimer = 0, now = 0;
  const setTimer = (callback, delay) => { timers.set(++nextTimer, { callback, delay, due: now + delay }); return nextTimer; };
  const clearTimer = id => { timers.delete(id); };
  const advance = ms => {
    now += ms;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].due - b[1].due)) {
      if (timer.due > now || !timers.has(id)) continue;
      timers.delete(id);
      timer.callback();
    }
  };
  const exports = {};
  new Function("e", "t", "n", "crypto", "DOMException", "setTimeout", "clearTimeout", module.body)(
    {}, exports, requireModule, { randomUUID: () => `request-${sent.length + 1}` }, DOMException, setTimer, clearTimer);
  const request = exports[contract.exportName];
  const reply = message => { for (const handler of [...handlers.get("codex-linux-host-response")]) handler(message); };
  const listeners = () => handlers.get("codex-linux-host-response")?.size ?? 0;
  return { request, reply, sent, timers, advance, listeners, FetchError };
}

test("the host request bridge answers only its own reply, rejects errors and aborts cleanly", async (t) => {
  const { request, reply, sent, timers, listeners, FetchError } = loadHostRequest(t);

  const success = request("linux-live-task-list-read", {
    params: { threadId: "t" }, select: body => body.ok, source: "tool", responsePriority: 2,
  });
  assert.deepEqual(sent.at(-1), { type: "codex-linux-host-request", payload: {
    requestId: "request-1", method: "POST", url: "vscode://codex/linux-live-task-list-read",
    body: JSON.stringify({ threadId: "t" }), source: "tool", responsePriority: 2 } });
  reply({ type: "codex-linux-host-response", requestId: "other", responseType: "success", status: 200, bodyJsonString: "{}" });
  reply({ type: "unrelated", requestId: "request-1", responseType: "success", status: 200, bodyJsonString: "{}" });
  reply({ type: "codex-linux-host-response", requestId: "request-1", responseType: "success", status: 200, bodyJsonString: JSON.stringify({ ok: true }) });
  assert.equal(await success, true);
  assert.equal(listeners(), 0);
  assert.equal(timers.size, 0, "a request without replyTimeoutMs schedules no expiry");

  const failure = request("x", { params: {} });
  reply({ type: "codex-linux-host-response", requestId: "request-2", responseType: "error", status: 500, error: "boom", errorCode: "E" });
  await assert.rejects(failure, error => error instanceof FetchError && error.message === "boom" &&
    error.status === 500 && error.errorCode === "E");

  const controller = new AbortController();
  const aborted = request("y", { params: {}, signal: controller.signal, replyTimeoutMs: 1000 });
  assert.equal(timers.size, 1);
  controller.abort(new Error("cancelled"));
  await assert.rejects(aborted, /cancelled/);
  assert.equal(listeners(), 0);
  assert.equal(timers.size, 0, "an abort clears an opted-in expiry timer");
  assert.equal(sent.length, 3, "an aborted request sends no further message");
  await assert.rejects(request("", {}), /Invalid Codex Linux host route/);
});

test("long host requests have no transport deadline and survive past 180 seconds", async (t) => {
  const { request, reply, timers, advance, listeners } = loadHostRequest(t);
  // A settled send, a host-selected observation wait (no waitSeconds) and an
  // explicit long wait: none opts in, so none may expire at this layer.
  const send = request("acp-send", { params: { completion: "settled", message: "fixture" } });
  const observe = request("acp-read", { params: { mode: "observe", untilReady: true } });
  const wait = request("acp-read", { params: { mode: "observe", untilReady: true, waitSeconds: 3600 } });
  let settled = 0;
  for (const pending of [send, observe, wait]) pending.then(() => settled++, () => settled++);
  assert.equal(timers.size, 0);
  advance(180_000);
  advance(600_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, 0, "no long request settles without a reply");
  assert.equal(listeners(), 3);
  for (const requestId of ["request-1", "request-2", "request-3"])
    reply({ type: "codex-linux-host-response", requestId, responseType: "success", status: 200,
      bodyJsonString: JSON.stringify({ ok: true, requestId }) });
  assert.deepEqual((await Promise.all([send, observe, wait])).map(body => body.requestId),
    ["request-1", "request-2", "request-3"]);
  assert.equal(listeners(), 0);
});

test("an opted-in bounded request with a dropped reply expires, cleans up and is never resent", async (t) => {
  const { HOST_REPLY_EXPIRED_CODE, HOST_REPLY_TIMEOUT_MAX_MS } = require("./rspack-ipc-request.js");
  const { request, reply, sent, timers, advance, listeners } = loadHostRequest(t);

  const dropped = request("acp-prepare-grant", { params: { conversationId: "fixture" }, replyTimeoutMs: 300_000 });
  let outcome = null;
  dropped.then(() => { outcome = "resolved"; }, error => { outcome = error; });
  assert.equal(sent.length, 1);
  assert.equal(listeners(), 1);
  advance(180_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, null, "a bounded request is still pending before its own deadline");
  advance(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(outcome instanceof Error);
  assert.equal(outcome.name, "TimeoutError");
  assert.equal(outcome.code, HOST_REPLY_EXPIRED_CODE);
  assert.match(outcome.message, /may still complete on the host/, "expiry never claims non-delivery");
  assert.equal(listeners(), 0, "expiry removes the reply listener");
  assert.equal(timers.size, 0);
  assert.equal(sent.length, 1, "expiry does not resend the request");
  // A reply that arrives after expiry finds no listener and changes nothing.
  assert.doesNotThrow(() => reply({ type: "codex-linux-host-response", requestId: "request-1",
    responseType: "success", status: 200, bodyJsonString: "{}" }));

  // Only a positive safe integer opts in, and the delay is capped.
  for (const replyTimeoutMs of [0, -1, 1.5, "300000", Number.NaN, null]) request("acp-x", { params: {}, replyTimeoutMs });
  assert.equal(timers.size, 0);
  request("acp-x", { params: {}, replyTimeoutMs: Number.MAX_SAFE_INTEGER });
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [HOST_REPLY_TIMEOUT_MAX_MS]);
});

test('an opted-in asset patch updates each matching bundle and is idempotent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-asset-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'webview', 'assets');
  fs.mkdirSync(assets, { recursive: true });
  for (const name of ['one.js', 'two.js']) fs.writeFileSync(path.join(assets, name), 'const selected = "before";');
  fs.writeFileSync(path.join(assets, 'other.js'), 'const unrelated = "before";');
  const match = source => source.includes('selected');
  const apply = source => source.replace('before', 'after');
  const patch = () => patchUniqueAssetFile(root, /\.js$/, match, apply, 'missing', 'ambiguous', null, true);
  const first = patch();
  assert.equal(first.matched, 2);
  assert.equal(first.changed, 2);
  assert.match(fs.readFileSync(path.join(assets, 'one.js'), 'utf8'), /after/);
  assert.match(fs.readFileSync(path.join(assets, 'two.js'), 'utf8'), /after/);
  assert.match(fs.readFileSync(path.join(assets, 'other.js'), 'utf8'), /before/);
  assert.equal(patch().changed, 0);
});

test('a multi-asset patch writes nothing if any matching bundle becomes invalid', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-asset-atomic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'webview', 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const first = 'const selected = "one";';
  const second = 'const selected = "two";';
  fs.writeFileSync(path.join(assets, 'one.js'), first);
  fs.writeFileSync(path.join(assets, 'two.js'), second);
  const result = patchUniqueAssetFile(root, /\.js$/, source => source.includes('selected'),
    source => source.includes('two') ? source + ' const broken = ;' : source.replace('one', 'changed'),
    'missing', 'ambiguous', null, true);
  assert.equal(result.changed, 0);
  assert.equal(fs.readFileSync(path.join(assets, 'one.js'), 'utf8'), first);
  assert.equal(fs.readFileSync(path.join(assets, 'two.js'), 'utf8'), second);
});

test("Neon webview commit rolls back both chunks after a partial write", t => {
  const { createWebviewAssetEdits } = require("./assets.js");
  withAssets({ "first.js": "let one=1;", "second.js": "let two=2;" }, ({ root, read }) => {
    const assets = path.join(root, "webview", "assets");
    const pending = createWebviewAssetEdits(assets);
    pending.stage("first.js", read("first.js"), "let one=10;");
    pending.stage("second.js", read("second.js"), "let two=20;");
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (file, source, ...options) => {
      if (file === path.join(assets, "second.js") && source === "let two=20;") {
        write(file, "partial", ...options);
        throw Error("fixture write failed");
      }
      return write(file, source, ...options);
    });
    assert.throws(() => pending.commit(), /fixture write failed/);
    assert.equal(read("first.js"), "let one=1;");
    assert.equal(read("second.js"), "let two=2;");
  });
});

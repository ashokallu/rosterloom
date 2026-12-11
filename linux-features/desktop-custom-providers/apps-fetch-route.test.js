"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { applyAppsFetchRoutePatch, APPS_CHANNEL_URL } = require("./apps-fetch-route.js");
const { createDesktopAppsControl } = require("./apps-control.js");

const { applyHostBridge, hostRouteRegistrationSource, HOST_REQUEST_TYPE, HOST_RESPONSE_TYPE } =
  require("../../scripts/patches/lib/rspack-host-bridge.js");

// A minimal stand-in for the signed window message handler that owns the bridge.
const bundle = `"use strict";
class Manager{
  globalState;chunkedMessageSender;
  constructor(sender){this.chunkedMessageSender=sender}
  async handleMessage(webContents,message){switch(message.type){case"log-message":break;default:throw Error("unsupported message")}}
}
module.exports = { Manager };
`;

const request = (requestId, body, url = APPS_CHANNEL_URL) =>
  ({ type: HOST_REQUEST_TYPE, requestId, method: "POST", url, body });

// Runs a patched source with a fake main-process runtime whose store is `serve`.
function load(source, serve) {
  const sandbox = {
    module: { exports: {} },
    process: { env: { CODEX_LINUX_APP_DIR: "/app" } },
    require: id => {
      assert.equal(id, "/app/.codex-linux/features/desktop-custom-providers/main-runtime.cjs");
      return { getRuntime: () => ({ appsControl: { serve } }) };
    },
  };
  vm.runInNewContext(source, sandbox);
  const sent = [];
  const manager = new sandbox.module.exports.Manager({
    sendInlineMessageForView: (webContents, message) => sent.push({ webContents, message }),
  });
  return { manager, sent };
}

test("the Apps route is added once, and a second application changes nothing", () => {
  const once = applyAppsFetchRoutePatch(bundle);
  assert.notEqual(once, bundle);
  assert.equal(applyAppsFetchRoutePatch(once), once);
});

test("the registered route answers the sending view from the main store", async () => {
  const served = [];
  const { manager, sent } = load(applyAppsFetchRoutePatch(bundle), body => {
    served.push(body);
    return { status: "kept", record: null };
  });
  await manager.handleMessage("view-1", request("r1", JSON.stringify({ op: "get", task: null })));
  // The body is parsed inside the sandbox, so compare its serialized form.
  assert.equal(JSON.stringify(served), JSON.stringify([{ op: "get", task: null }]));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].webContents, "view-1");
  assert.equal(sent[0].message.type, HOST_RESPONSE_TYPE);
  assert.equal(sent[0].message.responseType, "success");
  assert.equal(sent[0].message.requestId, "r1");
  assert.deepEqual(JSON.parse(sent[0].message.bodyJsonString), { status: "kept", record: null });
});

test("refused, malformed and unregistered requests never reach the store as successes", async () => {
  let calls = 0;
  const { manager, sent } = load(applyAppsFetchRoutePatch(bundle), () => {
    calls += 1;
    throw Error("Invalid Desktop Apps request.");
  });
  await manager.handleMessage("view-1", request("r2", "{}"));
  await manager.handleMessage("view-1", request("r3", "not json"));
  await manager.handleMessage("view-1", request("r4", "{}", `${APPS_CHANNEL_URL}-other`));
  await manager.handleMessage("view-1", request("r5", "{}", "https://example.invalid/codex-linux-desktop-apps"));
  await manager.handleMessage("view-1", request("x".repeat(129), "{}"));
  assert.deepEqual(sent.map(entry => [entry.message.requestId, entry.message.status]),
    [["r2", 500], ["r3", 400], ["r4", 404], ["r5", 400]]);
  assert.equal(calls, 1);
  await assert.rejects(manager.handleMessage("view-1", { type: "other" }), /unsupported message/);
});

test("the route shares a bridge another feature installed", async () => {
  const other = applyHostBridge(bundle) +
    hostRouteRegistrationSource({ "linux-other": { global: "__other", action: "read" } });
  const patched = applyAppsFetchRoutePatch(other);
  assert.notEqual(patched, other);
  assert.equal(patched.split("async function codexLinuxHostBridge(").length, 2);
  const { manager, sent } = load(patched, () => ({ status: "kept", record: null }));
  await manager.handleMessage("view-1", request("r6", "{}"));
  assert.equal(sent[0].message.responseType, "success");
});

test("an unproved handler or a partial patch is left unchanged", () => {
  const patched = applyAppsFetchRoutePatch(bundle);
  for (const source of [
    "module.exports = {};",
    bundle + bundle.replace('"use strict";', ""),
    bundle.replace("globalState;chunkedMessageSender;", "globalState;"),
    patched.replace('if(action!=="serve")', 'if(action!=="put")'),
  ]) {
    assert.equal(applyAppsFetchRoutePatch(source), source);
  }
});

test("the renderer posts to the URL the main route answers", () => {
  assert.ok(createDesktopAppsControl.toString().includes(`"${APPS_CHANNEL_URL}"`));
});

test("the real Apps route stores a renderer choice through main-runtime", async () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "apps-route-"));
  const featureDir = path.join(root, ".codex-linux", "features");
  fs.mkdirSync(featureDir, { recursive: true });
  fs.symlinkSync(path.resolve("linux-features/desktop-custom-providers"), path.join(featureDir, "desktop-custom-providers"));
  const previousApp = process.env.CODEX_LINUX_APP_DIR;
  const previousState = process.env.XDG_STATE_HOME;
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_LINUX_APP_DIR = root;
  process.env.XDG_STATE_HOME = path.join(root, "state");
  process.env.CODEX_HOME = path.join(root, "codex-home");
  fs.mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  const runtimeFile = path.join(root, ".codex-linux/features/desktop-custom-providers/main-runtime.cjs");
  try {
    delete require.cache[require.resolve(runtimeFile)];
    const source = applyAppsFetchRoutePatch(bundle);
    const sandbox = { module: { exports: {} }, exports: {}, process, require, console };
    vm.runInNewContext(source, sandbox, { filename: "apps-production-route.js" });
    const sent = [];
    const manager = new sandbox.module.exports.Manager({ sendInlineMessageForView: (_view, message) => { sent.push(message); } });
    const values = new Map();
    const storage = {
      get length() { return values.size; },
      key: index => [...values.keys()][index] ?? null,
      getItem: key => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => values.set(key, String(value)),
    };
    const renderer = createDesktopAppsControl({ storage, document: null, channel: async body => {
      await manager.handleMessage("view-1", request("bridge-1", JSON.stringify(body)));
      const message = sent.at(-1);
      if (message?.responseType !== "success") throw Error("Apps route failed");
      return JSON.parse(message.bodyJsonString);
    } });
    renderer.save("example-task", false);
    await new Promise(resolve => setImmediate(resolve));
    const main = require(runtimeFile).getRuntime();
    assert.equal(main.appsControl.desired("example-task"), false);
    assert.equal(JSON.parse(storage.getItem("codex-linux-desktop-apps-v1:thread:example-task")).delivered, true);
    assert.equal(sent[0].type, HOST_RESPONSE_TYPE);
    assert.equal(sent[0].requestId, "bridge-1");
  } finally {
    if (previousApp === undefined) delete process.env.CODEX_LINUX_APP_DIR;
    else process.env.CODEX_LINUX_APP_DIR = previousApp;
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { applyMainRoutingPatch } = require("./main-patch.js");
const { createMainRuntime, createPreferenceStorage } = require("./main-runtime.cjs");

test('main preference storage reports unavailable writes', () => {
  const storage = createPreferenceStorage(null);
  assert.equal(storage.getItem('preference'), null);
  assert.throws(() => storage.setItem('preference', 'off'), /storage is unavailable/);
});
const providers = require("./desktop-model-providers.example.json");

// Method shapes follow the main-process manager in the current signed app.
// The extension entry point exercises the same path used by a new chat.
const source = `
class Client {
  constructor(host) { this.hostId = host; this.calls = []; }
  getHostId() { return this.hostId; }
  createRequest(method, params) { return { method, params }; }
  createExtensionRequest(method, params) { return { method, params }; }
  async send(req) {
    this.calls.push(req);
    if (req.method === "config/read") return { config: { ...sharedConfig }, origins: {} };
    if (req.method === "thread/read") return { thread: { modelProvider: "minimax", model: "MiniMax-M3.1-Flash" } };
    return req;
  }
  async sendRequest(e,t,r){return await this.send(this.createRequest(e,t,r?.trace),r,!1,"thread/start"===e||"thread/startAeon"===e||"thread/fork"===e||"turn/start"===e||"turn/steer"===e||"plugin/uninstall"===e)}
  async sendAppServerExtensionRequest(...[e,t,r]){if("thread/start"===e){let n={...t.request,daybreakProgramPropagationEnrolled:t.daybreakProgramPropagationEnrolled};return this.sendRequest(e,n,r)}return await this.send(this.createExtensionRequest(e,t,r?.trace),r,!1,!0)}
}
class Prewarm {
  constructor(host) { this.upstream = []; this.params = {hostId:host,prewarmedThreadManager:{
    getPrewarmedThreadPromise:()=>{this.upstream.push("local");return Promise.resolve({response:"upstream"})},
    prewarmCloudThread:()=>{this.upstream.push("cloud");return Promise.resolve("upstream")}}}; }
  getRequestedThreadHistoryMode() { return "default"; }
  async prewarmConversation(e,t,r){let s=async()=>({...e,personality:await r()}),i="local"===this.params.hostId&&"project"===e.workspaceKind?s:await s(),a=this.getRequestedThreadHistoryMode("default"),o=this.params.prewarmedThreadManager,l=o.getPrewarmedThreadPromise(e.cwd,a);if(null!=l)return(await l)?.response??null;return null}
  prewarmCloudConversation(e,t,r){let s=this.getRequestedThreadHistoryMode("default");return this.params.prewarmedThreadManager.prewarmCloudThread(e.cwd,s,r,t)}
}
function preferences(e) {
  let i=null; function noop(){}; const vF={pd:(...args)=>args};
  return {async writeServiceTier(t,s){let a=i,o=(async()=>(await a?.catch(()=>void 0),noop(),e.sendRequest("config/batchWrite",{edits:[{keyPath:null==s?"service_tier":\`profiles.\${s}.service_tier\`,value:t??"default",mergeStrategy:"upsert"}],filePath:null,expectedVersion:null,reloadUserConfig:!0})))();i=o;try{return await o}finally{i===o&&(i=null,noop())}},writeModel:(t,r,n)=>e.sendRequest("config/batchWrite",(0,vF.pd)(t,r,n))};
}
globalThis.Client=Client;globalThis.Prewarm=Prewarm;globalThis.preferences=preferences;
`;

test("main manager routes selected and default models without writing CLI preferences", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-main-"));
  try {
    const home = path.join(root, "home"), state = path.join(root, "state");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "desktop-model-providers.json"), JSON.stringify(providers));
    const runtime = createMainRuntime({ stateDir: state, codexHome: home });
    const sharedConfig = { model: "gpt-6.1-terra", model_reasoning_effort: "max" };
    const context = {
      sharedConfig, process: { env: { CODEX_LINUX_APP_DIR: "/test-app" } },
      require: file => {
        assert.equal(file, "/test-app/.codex-linux/features/desktop-custom-providers/main-runtime.cjs");
        return { getRuntime: () => runtime };
      },
    };
    const patched = applyMainRoutingPatch(source);
    assert.notEqual(patched, source);
    assert.equal(applyMainRoutingPatch(patched), patched);
    vm.runInNewContext(patched, context);
    const client = new context.Client("local"), prefs = context.preferences(client);

    // With no Desktop preference, inherit the owner's CLI default.
    let result = await client.sendAppServerExtensionRequest("thread/start", {
      request: { model: null, modelProvider: "openai", threadSource: "user", config: {} },
    });
    assert.equal(result.params.model, "gpt-6.1-terra");
    assert.equal(result.params.modelProvider, "openai");
    assert.equal(result.params.config.features.apps, false);

    // A Desktop selection affects its next chat and survives a new runtime,
    // but must never call config/batchWrite or change the shared CLI config.
    await prefs.writeModel("MiniMax-M3.1-Flash", "max", null);
    await prefs.writeServiceTier("default", null);
    assert.equal(client.calls.some(call => call.method === "config/batchWrite"), false);
    assert.equal(sharedConfig.model, "gpt-6.1-terra");
    const persisted = createMainRuntime({ stateDir: state, codexHome: home });
    assert.equal(persisted.mergeConfigPreferences({ config: sharedConfig, origins: {} }, "local").config.model, "MiniMax-M3.1-Flash");
    result = await client.sendAppServerExtensionRequest("thread/start", {
      request: { model: null, modelProvider: "openai", threadSource: "user", config: {} },
    });
    assert.equal(result.params.model, "MiniMax-M3.1-Flash");
    assert.equal(result.params.modelProvider, "minimax");
    assert.equal(result.params.config.model_reasoning_effort, "max");
    assert.ok(result.params.config.model_providers.minimax);

    await prefs.writeModel("gpt-6.1-terra", "max", null);
    result = await client.sendAppServerExtensionRequest("thread/start", {
      request: { model: "gpt-6.1-terra", modelProvider: "openai" },
    });
    assert.equal(result.params.modelProvider, "openai");
    assert.equal((await client.sendRequest("config/read", {})).config.model, "gpt-6.1-terra");
    assert.equal((await client.sendRequest("turn/start", { threadId: "id", model: "MiniMax-M3.1-Flash" })).params.model, "MiniMax-M3.1-Flash");
    for (const [host, expected, upstream] of [["local", null, []], ["remote", "upstream", ["local", "cloud"]]]) {
      const prewarm = new context.Prewarm(host), input = {}, factory = () => {};
      assert.equal(await prewarm.prewarmConversation(input, factory, async () => null), expected);
      assert.equal(await prewarm.prewarmCloudConversation(input, factory, null), expected);
      assert.deepEqual([...prewarm.upstream], upstream);
    }
    const remote = new context.Client("remote");
    await context.preferences(remote).writeModel("remote-model", "high", null);
    assert.equal(remote.calls[0].method, "config/batchWrite");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("main patch refuses an incomplete or ambiguous manager contract", () => {
  const missing = source.replace('"thread/startAeon"', '"different"');
  assert.equal(applyMainRoutingPatch(missing.replace("writeModel:", "writeOther:")), missing.replace("writeModel:", "writeOther:"));
  for (const drifted of [source.replace("prewarmCloudThread(", "otherCloudThread("),
    source.replace('"local"===this.params.hostId&&', '"local"===this.params.host&&')]) {
    // Both prewarm owners must be proved; one alone would leave an unrouted start.
    assert.notEqual(drifted, source);
    assert.equal(applyMainRoutingPatch(drifted), drifted);
  }
  const duplicated = source + source;
  assert.equal(applyMainRoutingPatch(duplicated), duplicated);
});

test("main manager bridges Apps preferences between renderer and main process across restarts and windows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-apps-"));
  try {
    const home = path.join(root, "home"), state = path.join(root, "state");
    fs.mkdirSync(home);
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(home, "desktop-model-providers.json"), JSON.stringify(providers));
    const cliConfig = path.join(home, "config.toml");

    // 1. Production main-process runtime has NO access to renderer localStorage.
    // It operates purely against Desktop's file-backed state directory.
    let currentRuntime = createMainRuntime({ stateDir: state, codexHome: home });

    const context = {
      sharedConfig: { model: "gpt-6.1-terra" },
      process: { env: { CODEX_LINUX_APP_DIR: "/test-app" } },
      require: file => ({ getRuntime: () => currentRuntime }),
    };
    const patched = applyMainRoutingPatch(source);
    vm.runInNewContext(patched, context);

    let client = new context.Client("local");
    let loadedThreads = [];
    let nextCreatedId = "thread-1";
    const origSend = client.send;
    client.send = async function(req) {
      this.calls.push(req);
      if (req.method === "thread/loaded/list") return { data: loadedThreads, nextCursor: null };
      if (req.method === "thread/read") return { thread: { modelProvider: "openai", model: "gpt-6.1-terra" } };
      if (req.method === "thread/start" || req.method === "thread/resume" || req.method === "thread/fork") {
        return { thread: { id: req.method === "thread/resume" ? req.params.threadId : nextCreatedId } };
      }
      return origSend.call(this, req);
    };

    // 2. Production renderer environment with its own localStorage.
    const rendererValues = new Map();
    const rendererLocalStorage = {
      getItem: key => rendererValues.get(key) ?? null,
      setItem: (key, val) => rendererValues.set(key, String(val)),
    };
    const { createDesktopAppsControl } = require("./apps-control.js");
    const { createDesktopProviderRuntime } = require("./runtime.js");
    const rendererApps = createDesktopAppsControl({ storage: rendererLocalStorage });
    const rendererRuntime = createDesktopProviderRuntime({
      appsControl: rendererApps,
      rpc: async () => ({ contents: "{}" }),
    });
    const rendererClient = {
      sendRequest: async method => {
        if (method === "thread/read") return { thread: { modelProvider: "openai", model: "gpt-6.1-terra" } };
        return { data: [], nextCursor: null };
      },
      enqueueRequest: async () => ({ thread: { id: "legacy-task" } }),
    };

    // User chooses Apps-disabled for legacy-task in the renderer UI.
    rendererApps.save("legacy-task", false);
    assert.equal(JSON.parse(rendererLocalStorage.getItem("codex-linux-desktop-apps-v1:thread:legacy-task")).enabled, false);

    // 3. In-band request propagation from renderer to main process:
    // When the renderer routes thread/resume, it embeds the choice into params.config.
    const routedFromRenderer = await rendererRuntime.route(
      "thread/resume",
      { threadId: "legacy-task", config: {} },
      "local",
      rendererClient
    );
    assert.equal(routedFromRenderer.config.features.apps, false);

    // The request travels across the boundary and is received by main-process Client.
    client.calls = [];
    await client.sendRequest("thread/resume", routedFromRenderer);
    let resumeCall = client.calls.find(call => call.method === "thread/resume");
    assert.equal(resumeCall.params.config.features.apps, false);
    // Upon resolution, the main process persists the choice into its file-backed store.
    assert.equal(currentRuntime.appsControl.desired("legacy-task"), false);

    // 4. Subsequent main-only request for legacy-task (without renderer routing):
    // Main process respects the persisted choice from file storage.
    client.calls = [];
    await client.sendRequest("thread/resume", { threadId: "legacy-task", config: {} });
    resumeCall = client.calls.find(call => call.method === "thread/resume");
    assert.equal(resumeCall.params.config.features.apps, false);

    // 5. Main-only new task request defaults to Apps disabled (false), fixing the bypass.
    client.calls = [];
    let startRes = await client.sendAppServerExtensionRequest("thread/start", {
      request: { model: "gpt-6.1-terra", modelProvider: "openai", config: {} },
    });
    assert.equal(startRes.thread.id, "thread-1");
    assert.equal(client.calls[0].params.config.features.apps, false);
    assert.equal(currentRuntime.appsControl.state("thread-1").enabled, false);
    assert.equal(currentRuntime.appsControl.state("thread-1").active, false);

    // 6. Explicit enabled choice on main-process route is respected and persisted.
    nextCreatedId = "thread-2";
    client.calls = [];
    let startExplicit = await client.sendAppServerExtensionRequest("thread/start", {
      request: { model: "gpt-6.1-terra", modelProvider: "openai", config: { features: { apps: true } } },
    });
    assert.equal(startExplicit.thread.id, "thread-2");
    assert.equal(client.calls[0].params.config.features.apps, true);
    assert.equal(currentRuntime.appsControl.state("thread-2").enabled, true);
    assert.equal(currentRuntime.appsControl.state("thread-2").active, true);

    // 7. Resuming unrecorded historical task on main-process route:
    // With deferUnknownTasks enabled on main runtime, an unrecorded task defers to upstream
    // app-server defaults rather than injecting an explicit apps config.
    // Upstream app-server default for an absent features.apps is assumed to be enabled
    // per upstream contract, tracked under Pending Verification until installed acceptance.
    client.calls = [];
    assert.equal(currentRuntime.appsControl.state("unrecorded-task").active, undefined);
    await client.sendRequest("thread/resume", { threadId: "unrecorded-task", config: {} });
    resumeCall = client.calls.find(call => call.method === "thread/resume");
    assert.equal(resumeCall.params.config.features?.apps, undefined);

    // 8. Loaded task does not clobber config overrides.
    loadedThreads = ["loaded-task"];
    client.calls = [];
    await client.sendRequest("thread/resume", { threadId: "loaded-task", config: {} });
    resumeCall = client.calls.find(call => call.method === "thread/resume");
    assert.equal(resumeCall.params.config.features?.apps, undefined);

    // 9. Restart persistence: fresh runtime instance on same stateDir reloads saved choices.
    const restartedRuntime = createMainRuntime({ stateDir: state, codexHome: home });
    assert.equal(restartedRuntime.appsControl.desired("thread-1"), false);
    assert.equal(restartedRuntime.appsControl.desired("thread-2"), true);
    assert.equal(restartedRuntime.appsControl.desired("legacy-task"), false);
    assert.equal(restartedRuntime.appsControl.state("thread-1").active, undefined);
    assert.equal(restartedRuntime.appsControl.state("thread-1").pending, false);

    // 10. Shared Codex CLI config was never created or modified.
    assert.equal(fs.existsSync(cliConfig), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Neon inline model writer preserves remote fallback and repeats", () => {
  const original = 'writeModel:(t,r,n)=>e.sendRequest("config/batchWrite",(0,vF.pd)(t,r,n))';
  const inline = 'writeModel:(t,r,n)=>{let p;return e.sendRequest("config/batchWrite",(p=n?`profiles.${n}.`:"",{' +
    'edits:[{keyPath:`${p}model`,value:t,mergeStrategy:"upsert"},{keyPath:`${p}model_reasoning_effort`,value:r,mergeStrategy:"upsert"}],' +
    'filePath:null,expectedVersion:null,reloadUserConfig:!0}))}';
  const pristine = source.replace(original, () => inline);
  assert.notEqual(pristine, source);
  const patched = applyMainRoutingPatch(pristine);
  assert.notEqual(patched, pristine);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.match(patched, /getHostId\(\)==="local"\)return [^;]+\.saveModelPreferences\(t,r,n\);let p;return e\.sendRequest/);
  assert.equal(applyMainRoutingPatch(patched), patched);
  const drifted = pristine.replace("${p}model_reasoning_effort", "${p}other");
  assert.equal(applyMainRoutingPatch(drifted), drifted);
});

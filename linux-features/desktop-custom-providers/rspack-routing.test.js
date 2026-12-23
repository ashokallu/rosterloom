"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { applyRoutingPatch, applyReasoningPatch, descriptors } = require("./patch.js");
const { applyMainRoutingPatch } = require("./main-patch.js");
const { createDesktopProviderRuntime } = require("./runtime.js");
const { createDesktopAppsControl } = require("./apps-control.js");
const { SESSION_CACHE_PROVIDERS } = require("./session-cache-profiles.js");
const example = require("./desktop-model-providers.example.json");

const source = 'export const __rspack_esm_id=1;export const __webpack_modules__={' +
  'A(e,t,n){var L={};class Client{constructor(host){this.hostId=host;this.transport={}}getHostId(){return this.hostId}' +
  'async sendRequest(e,t,n,r){if(null==this.transport)throw Error("AppServerRequestClient is missing a message dispatcher");let i=n??L;return"config/read"===e&&null==r?this.sendConfigReadRequest(t,i):this.enqueueRequest(e,t,{...i,timeoutMs:3e4},void 0,null,r)}' +
  'async sendAppServerExtensionRequest(...[e,t,n,r]){if(null==this.transport)throw Error("AppServerRequestClient is missing a message dispatcher");if("turn/addUserMessage"!==e){let{request:i,...a}=t;return this.enqueueRequest(e,{...i,...a},n??L,void 0,null,r)}return this.enqueueRequest(e,t,{...n,priority:"critical",source:"turn"},void 0,null,r)}' +
  'async sendConfigReadRequest(){return {config:{},origins:{}}}enqueueRequest(e,t,...rest){return {method:e,params:t,rest}}}n.d(t,{Client:()=>Client})},' +
  'B(e,t,n){var iH=n("prefs");class Prewarm{constructor(host){this.params={hostId:host,prewarmedThreadManager:{getPrewarmedThreadPromise:()=>Promise.resolve({response:"upstream"}),prewarmCloudThread:()=>Promise.resolve("upstream")}}}getRequestedThreadHistoryMode(){return "default"}' +
  'async prewarmConversation(e,t,r){let s=async()=>({...e,personality:await r()}),i="local"===this.params.hostId&&"project"===e.workspaceKind?s:await s(),a=this.getRequestedThreadHistoryMode("default"),o=this.params.prewarmedThreadManager,l=o.getPrewarmedThreadPromise(e.cwd,a);if(null!=l)return(await l)?.response??null;return null}' +
  'prewarmCloudConversation(e,t,r){let s=this.getRequestedThreadHistoryMode("default");return this.params.prewarmedThreadManager.prewarmCloudThread(e.cwd,s,r,t)}}' +
  'function preferences(e){let i=null;function noop(){}return {async writeServiceTier(t,a){let s=i,o=(async()=>(await s?.catch(()=>void 0),noop(),e.sendRequest("config/batchWrite",{edits:[{keyPath:null==a?"service_tier":`profiles.${a}.service_tier`,value:t??"default",mergeStrategy:"upsert"}],filePath:null,expectedVersion:null,reloadUserConfig:!0})))();i=o;try{return await o}finally{i===o&&(i=null,noop())}},writeModel:(t,n,r)=>e.sendRequest("config/batchWrite",iH.pd(t,n,r))}}n.d(t,{Prewarm:()=>Prewarm,preferences:()=>preferences})},' +
  'C(e,t,n){var A=n("apps"),S=n("wrapper");async function home(e){if(A.appServices?.executionPaths!=null)return S.P(A.appServices.executionPaths.readCodexHome(e));throw Error("Execution paths are unavailable")}n.d(t,{home:()=>home})}};';

test("rspack routing preserves local and remote request and preference behavior", async () => {
  const patched = applyRoutingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyRoutingPatch(patched), patched);
  const descriptor = descriptors.find(entry => entry.id === "desktop-provider-routing");
  assert.equal(descriptor.pattern.test("24191.7b05d5cf83.js"), true);
  assert.equal(descriptor.assetMatch(source), true);
  assert.equal(applyRoutingPatch(source.replace("readCodexHome(e)", "readOther(e)")), source.replace("readCodexHome(e)", "readOther(e)"));
  const signatureDrift = source.replace("...[e,t,n,r]", "...[e,t,n]");
  assert.equal(applyRoutingPatch(signatureDrift), signatureDrift);
  const tailDrift = source.replace("this.enqueueRequest(e,{...i,...a},n??L,void 0,null,r)", "this.enqueueRequest(e,{...i,...a},n??L,void 0,null,r())");
  assert.equal(applyRoutingPatch(tailDrift), tailDrift);
  const context = { window: {}, URL, TextDecoder, Uint8Array, atob, localStorage: { getItem: () => null, setItem() {} } };
  vm.runInNewContext(patched.replaceAll("export const", "const") + ';globalThis.modules=__webpack_modules__;', context);
  const calls = [], runtime = context.window.codexLinuxDesktopProviderRuntimeV1;
  runtime.route = async (method, params, host) => { calls.push(["route", method, host]); return { ...params, routed: true }; };
  runtime.mergeConfigPreferences = (value, host) => ({ ...value, mergedFor: host });
  runtime.saveModelPreferences = async (...args) => { calls.push(["model", ...args]); return "model-saved"; };
  runtime.saveServiceTierPreference = async (...args) => { calls.push(["tier", ...args]); return "tier-saved"; };
  const dependencies = { prefs: { pd: (...args) => args }, apps: { appServices: { executionPaths: { readCodexHome: async () => "/home/test" } } }, wrapper: { P: value => value } };
  const requireModule = id => dependencies[id];
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, get]) => Object.defineProperty(target, key, { get }));
  const load = id => { const exports = {}; context.modules[id]({}, exports, requireModule); return exports; };
  const { Client } = load("A"), { Prewarm, preferences } = load("B");
  load("C");
  assert.equal(await context.window.__codexLinuxDesktopReadHomeV1("local"), "/home/test");
  const client = new Client("local");
  assert.equal((await client.sendRequest("config/read", {}, {})).mergedFor, "local");
  assert.equal((await client.sendRequest("other", {}, {})).params.routed, true);
  const start = await client.sendAppServerExtensionRequest("thread/start", { request: { model: "custom" }, daybreakProgramPropagationEnrolled: true }, { priority: "interactive" }, "context");
  assert.equal(start.params.routed, true);
  assert.equal(start.params.model, "custom");
  assert.equal(start.params.daybreakProgramPropagationEnrolled, true);
  assert.equal(start.rest[0].priority, "interactive");
  assert.equal(start.rest[1], undefined);
  assert.equal(start.rest[2], null);
  assert.equal(start.rest[3], "context");
  assert.equal((await client.sendAppServerExtensionRequest("other", { value: 1 })).params.routed, undefined);
  let wrappedCalls = 0;
  const originalEnqueue = client.enqueueRequest.bind(client);
  runtime.route = async (_method, params, _host, target) => {
    target.enqueueRequest = (...args) => { wrappedCalls++; return originalEnqueue(...args); };
    return params;
  };
  await client.sendAppServerExtensionRequest("thread/start", { request: { model: "custom" } });
  assert.equal(wrappedCalls, 1, 'routing can install the enqueue wrapper before dispatch');
  const writes = preferences(client);
  assert.equal(await writes.writeModel("model", "high", null), "model-saved");
  assert.equal(await writes.writeServiceTier("priority", null), "tier-saved");
  for (const [host, expected] of [["local", null], ["remote", "upstream"]]) {
    assert.equal(await new Prewarm(host).prewarmConversation({}, () => {}, async () => null), expected);
    assert.equal(await new Prewarm(host).prewarmCloudConversation({}, () => {}, null), expected);
  }
  assert.ok(calls.some(call => call[0] === "model"));
  const values = new Map(), storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const realRuntime = createDesktopProviderRuntime({ storage, sessionCacheProviders: SESSION_CACHE_PROVIDERS, rpc: async method => method === "codex-home"
    ? { codexHome: "/home/test" } : { contents: JSON.stringify(example) } });
  context.window.codexLinuxDesktopProviderRuntimeV1.route = realRuntime.route;
  const custom = await client.sendAppServerExtensionRequest("thread/start", {
    request: { model: "MiniMax-M3.1-Flash", modelProvider: "openai" },
  });
  assert.equal(custom.params.modelProvider, "minimax");
  assert.ok(custom.params.config.model_providers.minimax);
  await realRuntime.saveModelPreferences("MiniMax-M3.1-Flash", "max");
  const implicit = await client.sendAppServerExtensionRequest("thread/start", {
    request: { model: null, modelProvider: null, threadSource: "user" },
  });
  assert.equal(implicit.params.model, "MiniMax-M3.1-Flash");
  assert.equal(implicit.params.modelProvider, "minimax");
  assert.equal(implicit.params.config.model_reasoning_effort, "max");
  values.clear();
  client.sendConfigReadRequest = async () => ({ config: { model: "MiniMax-M3.1-Flash" }, origins: {} });
  const configuredDefault = await client.sendAppServerExtensionRequest("thread/start", {
    request: { model: null, modelProvider: null, threadSource: "user", config: {} },
  });
  assert.equal(configuredDefault.params.model, "MiniMax-M3.1-Flash");
  assert.equal(configuredDefault.params.modelProvider, "minimax");
  assert.ok(configuredDefault.params.config.model_providers.minimax);
});

test("rspack routing preserves the flattened extension request contract", async () => {
  const patched = applyRoutingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyRoutingPatch(patched), patched);
  const context = { window: {}, URL, TextDecoder, Uint8Array, console };
  vm.runInNewContext(patched.replaceAll("export const", "const") + ';globalThis.modules=__webpack_modules__;', context);
  context.window.codexLinuxDesktopProviderRuntimeV1.route = async (_method, params) => ({ ...params, routed: true });
  const requireModule = () => ({});
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, get]) => Object.defineProperty(target, key, { get }));
  const exports = {};
  context.modules.A({}, exports, requireModule);
  const client = new exports.Client("local");
  assert.deepEqual(JSON.parse(JSON.stringify((await client.sendAppServerExtensionRequest("thread/start", { request: { model: "custom" }, extra: 1 })).params)),
    { model: "custom", extra: 1, routed: true });
  assert.deepEqual(JSON.parse(JSON.stringify((await client.sendAppServerExtensionRequest("thread/list", { request: { limit: 5 }, extra: 2 })).params)),
    { limit: 5, extra: 2 });
  const admitted = await client.sendAppServerExtensionRequest("turn/addUserMessage", { text: "hello" }, { priority: "interactive" }, "context");
  assert.deepEqual(JSON.parse(JSON.stringify(admitted.params)), { text: "hello" });
  assert.equal(admitted.rest[0].priority, "critical");
  assert.equal(admitted.rest[0].source, "turn");
  assert.equal(admitted.rest[1], undefined);
  assert.equal(admitted.rest[2], null);
  assert.equal(admitted.rest[3], "context");
});

test("rspack reasoning uses visible provider content for both projection and visibility", () => {
  const source = 'export const __webpack_modules__={R(e,t,n){var Q=n("formatter");' +
    'function project(item,turn,budget,latest,index){switch(item.type){case"reasoning":{if(budget?.fits(item.summary)===!1)break;' +
    'let active="inProgress"===turn.status&&latest>=0&&index===latest,result=(0,Q.W)(item.summary);return result}}}' +
    'let visible=function(item,{conversationTurn:turn,isAeonThread:aeon,isBackgroundSubagentsEnabled:background}){' +
    'let status=turn.status;switch(item.type){case"reasoning":return(0,Q.W)(item.summary).length>0;default:return false}};' +
    'n.d(t,{project:()=>project,visible:()=>visible})}};';
  const patched = applyReasoningPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyReasoningPatch(patched), patched);
  const context = { window: { codexLinuxDesktopProviderRuntimeV1: { reasoningParts: item => item.content ?? item.summary } } };
  vm.runInNewContext(patched.replaceAll("export const", "const") + ';globalThis.modules=__webpack_modules__;', context);
  const exports = {}, requireModule = () => ({ W: value => value });
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, get]) => Object.defineProperty(target, key, { get }));
  context.modules.R({}, exports, requireModule);
  const item = { type: "reasoning", summary: [], content: ["thinking"] }, turn = { status: "completed" };
  let checked;
  assert.equal(exports.project(item, turn, { fits: value => { checked = value; return true; } }, -1, 0)[0], "thinking");
  assert.equal(checked[0], "thinking");
  assert.equal(exports.visible(item, { conversationTurn: turn }), true);
});

test("rspack reasoning covers the current projection renderer and visibility tail", () => {
  const source = 'export const __webpack_modules__={R(e,t,n){var Q=n("formatter");' +
    'let project=function(ctx,item,pos){let{items:list,options:{projectionBudget:budget},stream:{liveTailIndex:latest}}=ctx;' +
    'switch(item.type){case"reasoning":{let{index:at}=pos;if(budget?.fits(item.summary)===!1)return;let parts=Q.W(item.summary);return parts}}};' +
    'let visible=function(item,{conversationTurn:turn,isBackgroundSubagentsEnabled:background}){var kind;return "reasoning"===(kind=item).type?Q.W(kind.summary).length>0:!1};' +
    'n.d(t,{project:()=>project,visible:()=>visible})}};';
  const patched = applyReasoningPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyReasoningPatch(patched), patched);
  const context = { window: { codexLinuxDesktopProviderRuntimeV1: { reasoningParts: item => item.content ?? item.summary } } };
  vm.runInNewContext(patched.replaceAll("export const", "const") + ';globalThis.modules=__webpack_modules__;', context);
  const exports = {}, requireModule = () => ({ W: value => value });
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, get]) => Object.defineProperty(target, key, { get }));
  context.modules.R({}, exports, requireModule);
  const item = { type: "reasoning", summary: [], content: ["thinking"] }, turn = { status: "completed" };
  const state = { items: [], options: {}, stream: { liveTailIndex: -1 }, turn };
  assert.equal(exports.project(state, item, { index: 0 })[0], "thinking");
  assert.equal(exports.visible(item, { conversationTurn: turn }), true);
});

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;
test("signed provider owners patch once, idempotently, and still parse", { skip: !signedApp }, () => {
  const patched = new Map();
  const check = (name, apply, before) => {
    const after = apply(before);
    assert.notEqual(after, before, name);
    assert.equal(apply(after), after, name);
    patched.set(name, after);
  };
  const assets = path.join(signedApp, "webview", "assets", "async");
  const names = fs.readdirSync(assets);
  const read = name => patched.get(name) ?? fs.readFileSync(path.join(assets, name), "utf8");
  for (const id of ["desktop-provider-routing", "desktop-provider-reasoning", "desktop-provider-picker-default"]) {
    const descriptor = descriptors.find(candidate => candidate.id === id);
    const owners = names.filter(name => descriptor.pattern.test(name) && descriptor.assetMatch(read(name)));
    assert.equal(owners.length, 1, id);
    check(owners[0], descriptor.apply, read(owners[0]));
  }
  const build = path.join(signedApp, ".vite", "build");
  const hosts = fs.readdirSync(build).filter(name => name.endsWith(".js"))
    .map(name => ({ name, source: fs.readFileSync(path.join(build, name), "utf8") }))
    .filter(({ source }) => source.includes("prewarmConversation") && applyMainRoutingPatch(source) !== source);
  assert.equal(hosts.length, 1);
  check(hosts[0].name, applyMainRoutingPatch, hosts[0].source);
  for (const [name, content] of patched) {
    const args = name.startsWith("app-server-host") ? ["--check"] : ["--input-type=module", "--check"];
    const result = spawnSync(process.execPath, args, { input: content, stdio: ["pipe", "ignore", "ignore"] });
    assert.equal(result.status, 0, `${name} must remain parseable`);
  }
});

// The header menu entry the owner reads: its action text and its note.
function menuItem(apps, id) {
  const jsx = (type, props) => ({ type, props });
  const items = apps.menuItems([{ id: "archive-thread" }], { id, hostId: "local", surface: "header", jsx });
  const item = items.find(entry => entry.id === "desktop-apps-toggle");
  return { item, action: item?.messageValues?.action, status: item?.messageValues?.status };
}

test("the patched flattened extension client carries the disabled Apps choice for every creation route", async () => {
  const patched = applyRoutingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyRoutingPatch(patched), patched);

  const values = new Map();
  let failing = false;
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => {
    if (failing) throw Error("denied");
    values.set(key, value);
  } };
  const bridge = {
    sendMessageFromView: async payload => {
      queueMicrotask(() => {
        const reply = { type: "codex-linux-host-response", requestId: payload.requestId, responseType: "success",
          bodyJsonString: "null" };
        context.window.onmessage?.({ data: reply });
      });
      return { ok: true };
    }
  };
  const context = { window: {}, URL, TextDecoder, Uint8Array, atob, console, localStorage: storage, electronBridge: bridge, setTimeout, clearTimeout };
  context.window.addEventListener = (type, handler) => { if (type === "message") context.window.onmessage = handler; };
  context.window.dispatchEvent = event => { context.window.onmessage?.(event); };
  vm.runInNewContext(patched.replaceAll("export const", "const") + ';globalThis.modules=__webpack_modules__;', context);
  const dependencies = { prefs: { pd: (...args) => args },
    apps: { appServices: { executionPaths: { readCodexHome: async () => "/home/test" } } }, wrapper: { P: value => value } };
  const requireModule = id => dependencies[id];
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, get]) => Object.defineProperty(target, key, { get }));
  const load = id => { const exports = {}; context.modules[id]({}, exports, requireModule); return exports; };
  const { Client } = load("A");
  load("C");
  const client = new Client("local");
  const dispatched = [];
  client.enqueueRequest = async (method, params) => {
    dispatched.push([method, params]);
    if (method === "fs/readFile") return { dataBase64: Buffer.from(JSON.stringify(example)).toString("base64") };
    if (method === "thread/loaded/list") return { data: [], nextCursor: null };
    if (typeof method === "string" && method.startsWith("thread/")) return { thread: { id: "task-1" } };
    return { method, params };
  };

  for (const method of ["thread/start", "thread/startAeon"]) {
    await client.sendAppServerExtensionRequest(method, {
      request: { model: "MiniMax-M3.1-Flash", modelProvider: "openai", config: {} },
      daybreakProgramPropagationEnrolled: true,
    });
    const [sent, params] = dispatched.at(-1);
    assert.equal(sent, method, "the request must reach the app server unchanged");
    assert.equal(params.config.features.apps, false, method + " must send the disabled Apps choice");
    assert.equal(params.modelProvider, "minimax", method + " must carry the custom provider");
    assert.ok(params.config.model_providers.minimax, method + " must carry the provider definition");
    const control = context.window.codexLinuxDesktopAppsUIV2;
    assert.equal(control.desired("task-1"), false, method + " must record the running state");
    assert.equal(JSON.parse(storage.getItem("codex-linux-desktop-apps-v1:thread:task-1")).enabled, false,
      method + " must persist the choice for the task");
  }

  // A restarted renderer reads the recorded choice back.
  const restarted = createDesktopAppsControl({ storage });
  const restored = menuItem(restarted, "task-1");
  assert.equal(restored.action, "Enable apps", "the restarted renderer must show the recorded state");
  assert.equal(restored.status, "Not saved yet · reopen to retry");

  // A choice that cannot be saved is reported instead of claimed.
  values.clear();
  failing = true;
  await client.sendAppServerExtensionRequest("thread/startAeon", { request: { model: "gpt-6.1-sol", config: {} } });
  const failed = menuItem(context.window.codexLinuxDesktopAppsUIV2, "task-1");
  assert.equal(failed.status, "Cannot save the Desktop Apps setting.");
  assert.equal(failed.action, "Enable apps", "a failed save never changes the reported state");
});

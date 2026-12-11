"use strict";

const { applyLinuxComputerUsePluginGatePatch } = require("./plugin-gate.js");

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const vm = require("node:vm");

const manifest = require("./feature.json");
const descriptors = require("./patch.js");
const {
  createPatchReport,
  enabledFeatureFailuresFromReport,
} = require("../../scripts/lib/patch-report.js");
const {
  applyMainBundlePatchDescriptors,
} = require("../../scripts/patches/engine.js");
const {
  applyLinuxComputerUseFeaturePatch,
  applyLinuxComputerUseDesktopContextMarkerPatch,
  applyLinuxComputerUseHostPlatformPatch,
  matchesLinuxComputerUseHostPlatformContract,
  codexLinuxInstallDesktopContextMarker,
} = require("../../scripts/patches/impl/computer-use.js");
const {
  applyLinuxComputerUseAvatarCursorBridgePatch,
} = require("./avatar-cursor.js");
const {
  MAIN_HOST_MARKER,
  MAIN_RUNTIME_MARKER,
  PRIVATE_SERVICE_KEY,
  RENDERER_MARKER,
  applyLegacyThreadBootstrapMainPatch,
  applyLegacyThreadBootstrapRendererPatch,
  codexLinuxLegacyThreadBootstrapMainRuntimeV1,
  codexLinuxProjectLegacyReadV2,
  codexLinuxProjectLegacyWaitV2,
  codexLinuxOverlayLiveLegacyTurnV4,
  codexLinuxOverlayLiveLegacyTurnsV5,
  codexLinuxResolveBoundProjectV2,
  codexLinuxResolveLegacyProjectV1,
  codexLinuxSettledLegacyTurnV3,
  legacyRendererContract,
  patchLegacyThreadBootstrapAssets,
  rendererServiceSource,
} = require("./legacy-thread-bootstrap-patch.js");
const {
  MARKER: PARENT_PULL_MARKER,
  OLD_RETURN_REPORT,
  applyParentPullOrchestrationPatch,
} = require("./parent-pull-orchestration.js");
const {
  applySettingsContextBindingPatch,
  applySettingsEntryRoutingPatch,
  codexLinuxSettingsContextState,
  settingsContextContract,
  settingsEntryRoutingContract,
} = require("./settings-context-binding.js");
const { applyLinuxAppshotMainProcessPatch } = require("../appshots/patch.js");
const {
  applyAttentionNotificationSoundPatch,
  applyTaskOutcomeStatusPatch,
} = require("../attention-alerts/patch.js");
const { patchAutomationCreateMapperStatus } = require("../automation-extensions/paused-create.js");
const { applyTrayActivityMainPatch } = require("../tray-usage/patch.js");

function appSummaryContractFixture({ duplicate = false } = {}) {
  const contract = (prefix, host) =>
    `function ${prefix}Queue(e){let t=${host}.appActions;if(t==null)throw Error(\`App actions are unavailable in this host\`);return t.enqueueForThreadInPrimaryWindow(e)}` +
    `function ${prefix}Run(e,{sourceHostId:t,sourceThreadId:n}={}){let r=${host}.appActions;if(r==null)throw Error(\`App actions are unavailable in this host\`);return r.runInPrimaryWindow({action:e,sourceHostId:t,sourceThreadId:n})}`;
  return duplicate ? `${contract("a", "hostA")}${contract("b", "hostB")}` : contract("a", "hostA");
}

function legacyMainFixture() {
  return [
    '"use strict";',
    "class Base{}",
    "let hostView={services:Promise.resolve({appActions:{enqueueForThread(){},run(){}},legacyThreadCoordination:{create(e){return e},read(e){return e},wait(e){return e}}})};",
    "let Loe=class extends Base{windowManager;appViewsByWebContentsId;constructor(e,t){super(),this.windowManager=e,this.appViewsByWebContentsId=t}isPrimaryWindowFocused(){return this.windowManager.getPrimaryWindows().some(e=>e.isFocused())}async enqueueForThreadInPrimaryWindow(e){await(await this.getPrimaryAppView().services).appActions.enqueueForThread(e)}async runInPrimaryWindow(e){return(await this.getPrimaryAppView().services).appActions.run(e)}getPrimaryAppView(){return hostView}};",
    "let je={getWindowContext(){return{appActionHostService:new Loe({getPrimaryWindows(){return[]}},new Map),callDynamicAppTool(){},getMessageHandler(){return{requestDynamicToolsForThreadStart(){}}},setDynamicAppToolsPipePath(){}}}},L={add(){}},Fie=async()=>({pipePath:`pipe`,dispose(){}});",
    "async function start(){let Me=je.getWindowContext();try{let e=await Fie({callTool:(e,t)=>Me.callDynamicAppTool(e,t),listTools:()=>Me.getMessageHandler().requestDynamicToolsForThreadStart(null,!0)});Me.setDynamicAppToolsPipePath(e.pipePath),L.add(()=>{Me.setDynamicAppToolsPipePath(null),e.dispose()});return e}catch{return null}}",
  ].join("");
}

function legacyRendererFixture({ lazy = false, current = false } = {}) {
  const source = [
    "let Q={},n=e=>e,Wf=class{},Qa=()=>({}),Ka=()=>({}),tk=()=>({}),Zp=()=>({}),Jl={LOCAL_PROJECTS:1,THREAD_PROJECT_ASSIGNMENTS:2};",
    "let r_,aIt,i_=n((()=>{r_=`local`,aIt=r_}));",
    "let Qye,$ye=n((()=>{Qye=`client-new-thread:`}));function Hl(e){return e.startsWith(Qye)}",
    "function Lv(e){return e==null?null:{kind:`local`,threadId:e}}function Rv(e){let t=Lv(e);return t?.kind===`local`?t.threadId:null}",
    "let Yy,Qy=n((()=>{Yy=Qa(Q,({get:e})=>{let t=e(Ig)?.pathname;if(t==null)return null;let n=fXt({pathname:t,routeTemplate:t});switch(n.routeKind){case`client-local-thread`:return Fv(n.clientThreadId);case`local-thread`:return Fv(n.conversationId);case`remote-thread`:return Iv(n.taskId);case`chatgpt-thread`:case`home`:case`new-thread-panel`:case`other`:return null}})}));",
    "let jb,Fb,Lb=n((()=>{jb=Qa(Q,({get:e})=>Zp(e,Jl.LOCAL_PROJECTS)??{}),Fb=Qa(Q,({get:e})=>Zp(e,Jl.THREAD_PROJECT_ASSIGNMENTS))}));",
    "let pS={},oon,mS=n((()=>{oon=ro(Q,(e,{get:t})=>{if(e==null)return null;let n=t(pS,e);return n?.pending?.cwd??(n?.project==null?null:n.applied?.cwd)??null})}));",
    "function Ty(e){return e.turns}function Ey(e){let t=Ty(e);return e.turnHistory?.kind===`canonical`?xm(t,e.turns,{policy:m_}):t}function Ny(e){return Ty(e).at(-1)??null}let lk,pk,Nk,Ok,Dk,Rx=n((()=>{lk=tk(({hostId:e})=>e??null),pk=Qk2(Qb,(e,{get:t})=>t(tbB,e)?.cwd??null),Nk=tk(Ny),Ok=tk(e=>Ny(e)?.turnId??null),Dk=tk(Ey)}));",
    "async function Cii({scope:e,config:t,model:n,memoryPreferences:r,permissionProfileId:i,prompt:a,additionalDeveloperInstructions:o,aeonSourceHostId:s,sourceThreadId:c,target:l,thinking:u,threadSource:d,title:f}){if(t!=null&&c!=null)throw Error(`createThread config is not supported for delegated thread creation`);return{threadId:`00dc7289-3600-7000-8000-000000000001`}}var Bii=n((()=>{}));",
    "let fakeConnection={sendFollowUpMessage:async()=>`turn-native-2`};function Dii(){return{trackMessageEvent(){}}}let gh={CODEX_REMOTE_SSH_MESSAGE_RESULT_ATTEMPTED:`attempted`,CODEX_REMOTE_SSH_MESSAGE_RESULT_SUCCEEDED:`succeeded`,CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED:`failed`};function zg(){return fakeConnection}async function jN(){return null}async function Kaa(e,t,n,r){if(r.prompt.trim().length===0)throw Error(`Cannot send an empty follow-up message.`);let i=Dii(e),a=!1,o=null;try{i.trackMessageEvent(t,gh.CODEX_REMOTE_SSH_MESSAGE_RESULT_ATTEMPTED,`steer`,{threadId:n}),a=!0,o=await zg(e,t).sendFollowUpMessage(n,r),i.trackMessageEvent(t,gh.CODEX_REMOTE_SSH_MESSAGE_RESULT_SUCCEEDED,`steer`,{threadId:n,turnId:o})}catch(e){throw a&&i.trackMessageEvent(t,gh.CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED,`steer`,{threadId:n,turnId:o}),e}}var qaa=n((()=>{}));async function Jaa({scope:e,hostId:t,messageMetadata:n,model:r,preferredHostId:i,prompt:a,sourceThreadId:o,threadId:s,thinking:c}){let l=s,u=t??r_,d=l,f=a;if(await Kaa(e,u,d,{messageMetadata:n,prompt:f,model:r,reasoningEffort:c,serviceTier:await jN(e,u,r??null)}),o!=null){let t={phase:`inactive`};if(t.phase===`inactive`)return{threadId:l};let n=null,r=null;if(n==null||r==null)return{threadId:l}}return{threadId:l}}let hostManagersAtom={};function hostManager(e,t){return e.get(hostManagersAtom).find(n=>n.getHostId()===t)}var Zaa=n((()=>{}));",
    "var wYo=n((()=>{}));async function TYo({scope:e,cursor:t,hostId:n,includeTurns:l=!0,includeItems:u=!0,includeOutputs:r,materializeChatGptAttachments:i=!1,maxOutputCharsPerItem:a,threadId:o,turnLimit:s}){return{thread:{id:o,hostId:n},page:{nextCursor:`2:3`},turns:[]}}async function rYo({scope:e,targets:t,timeoutMs:n=12e4,signal:r}){return{timedOut:!1,wake:null,polls:t.map(e=>({cursor:`2:4`,thread:{id:e.threadId,hostId:e.hostId,status:{type:`idle`}},latestAssistantMessage:null}))}}",
    "let y9e,b9e,x9e=n((()=>{y9e=class extends Wf{scope=null;threadActionEnqueuer=null;bindScope(e){return this.scope=e,()=>{this.scope===e&&(this.scope=null)}}bindThreadActionEnqueuer(e){this.threadActionEnqueuer=e}async enqueueForThread(e){}async run(e){let t=this.scope;if(t==null)throw Error(`The target app window is not ready`);return h9e(e.action,{scope:t})}},b9e=new y9e}));",
    "let E9e={},jet={},Jet={},O6o={};let A6o,j6o,M6o=n((()=>{Gf(),x9e(),D9e(),Met(),Yet(),k6o(),A6o=class extends Wf{#e;get services(){return this.#e}constructor(e){super(),this.#e=e}},j6o=new A6o({appActions:b9e,appUpdates:E9e,clientCoordination:jet,downloads:Jet,notificationAudio:aq,windowCloseConfirmation:wq,...O6o})}));",
  ].join("");
  if (current) {
    // Official 26.917 adds an optional additionalContext to the send-message
    // workflow, turns wait-threads into a synchronous delegate to the scope's
    // poller, and resolves a thread's host through a host-manager atom.
    return legacyRendererFixture({ lazy })
      .replace("async function Jaa({scope:e,hostId:t,", "async function Jaa({scope:e,additionalContext:q,hostId:t,")
      .replace(
        "async function rYo({scope:e,targets:t,timeoutMs:n=12e4,signal:r}){",
        "function rYo({scope:e,...t}){return zSi(e).waitForThreads(t)}var rWo=n((()=>{}));" +
          "function zSi(e){return{waitForThreads:codexFixtureWait}}" +
          "async function codexFixtureWait({targets:t,timeoutMs:n=12e4,signal:r}){",
      )
      .replace(
        "lk=tk(({hostId:e})=>e??null),",
        "lk=ro(Q,(e,{get:t})=>{let n=t(hostManagersAtom),r=YT(t,e),i=r==null?null:n.find(e=>e.getHostId()===r);" +
          "if(i!=null)return i;return null}),",
      );
  }
  if (!lazy) return source;
  // Official 26.915 initializes renderer modules lazily: the host service's
  // declaration list is terminated before an initializer function, and a
  // top-level function is followed by the next initializer rather than a
  // `var` list.
  return source
    .replace("let A6o,j6o,M6o=n((()=>{", "let A6o,j6o;function M6o(){return(M6o=n((()=>{")
    .replace("downloads:Jet,notificationAudio:aq,windowCloseConfirmation:wq,...O6o})}));", "downloads:Jet,notificationAudio:aq,windowCloseConfirmation:wq,...O6o})})))()}")
    .replace("var qaa=n((()=>{}));", "function qaa(){return(qaa=n((()=>{})))()}");
}

const SIDEBAR_CONTAINER_SELECTOR = "[data-app-action-sidebar-scroll]";
const ACTIVE_SIDEBAR_ROW_SELECTOR =
  "[data-app-action-sidebar-thread-row][data-app-action-sidebar-thread-active=\"true\"][aria-current=\"page\"]";

function sidebarRow({
  active = true,
  connected = true,
  current = "page",
  hostId = "local",
  key = "local:00dc7289-3600-7000-8000-000000000001",
  kind = "local",
  rowMarker = "",
} = {}) {
  const attributes = new Map([
    ["aria-current", current],
    ["data-app-action-sidebar-thread-active", String(active)],
    ["data-app-action-sidebar-thread-host-id", hostId],
    ["data-app-action-sidebar-thread-id", key],
    ["data-app-action-sidebar-thread-kind", kind],
    ["data-app-action-sidebar-thread-row", rowMarker],
  ]);
  return {
    attributes,
    container: null,
    isConnected: connected,
    nodeType: 1,
    closest(selector) {
      return selector === SIDEBAR_CONTAINER_SELECTOR ? this.container : null;
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    matches(selector) {
      return selector === ACTIVE_SIDEBAR_ROW_SELECTOR &&
        attributes.get("data-app-action-sidebar-thread-row") === "" &&
        attributes.get("data-app-action-sidebar-thread-active") === "true" &&
        attributes.get("aria-current") === "page";
    },
    querySelector() {
      return null;
    },
  };
}

function sidebarContainer(rows = [], { connected = true } = {}) {
  const container = {
    isConnected: connected,
    nodeType: 1,
    closest(selector) {
      return selector === SIDEBAR_CONTAINER_SELECTOR ? container : null;
    },
    matches(selector) {
      return selector === SIDEBAR_CONTAINER_SELECTOR;
    },
    querySelector(selector) {
      return selector === ACTIVE_SIDEBAR_ROW_SELECTOR
        ? rows.find((row) => row.matches(selector)) ?? null
        : null;
    },
    querySelectorAll(selector) {
      return selector === ACTIVE_SIDEBAR_ROW_SELECTOR
        ? rows.filter((row) => row.matches(selector))
        : [];
    },
  };
  for (const row of rows) row.container = container;
  return container;
}

function markerHarness(sessionStore = new Map(), localStore = new Map()) {
  const elements = new Map();
  const listeners = new Map();
  const timers = [];
  const intervals = [];
  let mutationCallback = null;
  let mutationOptions = null;
  let documentFocused = true;
  let sidebarContainers = [];
  const body = {
    appendChild(element) {
      element.parentNode = body;
      elements.set(element.id, element);
    },
  };
  let nowMs = 0;
  const root = {
    Date: { now: () => nowMs },
    TextEncoder,
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    crypto: { randomUUID: () => "11111111-2222-4333-8444-555555555555" },
    document: {
      body,
      documentElement: body,
      hasFocus: () => documentFocused,
      readyState: "complete",
      visibilityState: "visible",
      createElement() {
        return {
          attributes: new Map(),
          childNodes: [],
          id: "",
          parentNode: null,
          style: {},
          textContent: "",
          setAttribute(name, value) {
            this.attributes.set(name, String(value));
          },
        };
      },
      getElementById(id) {
        return elements.get(id) ?? null;
      },
      querySelectorAll(selector) {
        return selector === SIDEBAR_CONTAINER_SELECTOR ? sidebarContainers : [];
      },
    },
    history: {
      state: null,
      pushState(state) {
        this.state = state;
        return "push-result";
      },
      replaceState(state) {
        this.state = state;
        return "replace-result";
      },
    },
    location: {
      href: "https://chatgpt.invalid/work/conversation/source",
      pathname: "/work/conversation/source",
    },
    sessionStorage: {
      getItem(key) {
        return sessionStore.get(key) ?? null;
      },
      setItem(key, value) {
        sessionStore.set(key, String(value));
      },
      removeItem(key) {
        sessionStore.delete(key);
      },
    },
    localStorage: {
      getItem(key) {
        return localStore.get(key) ?? null;
      },
      setItem(key, value) {
        localStore.set(key, String(value));
      },
      removeItem(key) {
        localStore.delete(key);
      },
    },
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer);
      if (index !== -1) timers.splice(index, 1);
    },
    setInterval(callback, delay) {
      const interval = { callback, delay };
      intervals.push(interval);
      return interval;
    },
    clearInterval(interval) {
      const index = intervals.indexOf(interval);
      if (index !== -1) intervals.splice(index, 1);
    },
    addEventListener(name, callback) {
      listeners.set(name, callback);
    },
    MutationObserver: class {
      constructor(callback) {
        mutationCallback = callback;
      }
      disconnect() {
        mutationCallback = null;
      }
      observe(_target, options) {
        mutationOptions = options;
      }
    },
  };
  root.window = root;
  return {
    advance(milliseconds) {
      nowMs += milliseconds;
    },
    elements,
    intervals,
    listeners,
    mutationOptions() {
      return mutationOptions;
    },
    setDocumentFocused(value) {
      documentFocused = value;
    },
    mutate(mutations) {
      mutationCallback?.(mutations);
    },
    root,
    setSidebarContainers(containers) {
      sidebarContainers = containers;
    },
    timers,
  };
}

async function settlePromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function markerPayload(elements) {
  const label = elements.get("codex-linux-desktop-context").attributes.get("aria-label");
  assert.match(label, /^codex-linux-desktop-context:v1:/);
  return JSON.parse(
    Buffer.from(label.slice("codex-linux-desktop-context:v1:".length), "base64url"),
  );
}

test("computer-use-linux is opt-in and owns the current Linux descriptors", () => {
  const pluginManifest = JSON.parse(fs.readFileSync(
    path.resolve(__dirname, "../../plugins/openai-bundled/plugins/computer-use/.codex-plugin/plugin.json"),
    "utf8",
  ));
  const coordinationSkill = fs.readFileSync(
    path.resolve(
      __dirname,
      "../../plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md",
    ),
    "utf8",
  );
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(manifest.resources, [{
    source: "host-service.mjs",
    target: ".codex-linux/features/computer-use-linux/host-service.mjs",
    mode: "0644",
  }]);
  assert.deepEqual(Object.keys(manifest.runtimeHooks), ["electronArgs", "launcher", "afterExit"]);
  assert.equal(pluginManifest.version, "0.4.0-linux-alpha118");
  assert.match(
    coordinationSkill,
    /Legacy is a coordination route, not a task type[\s\S]*use that native plane\s+unconditionally/,
  );
  assert.equal(manifest.runtimeHooks.electronArgs, "electron-args");
  assert.deepEqual(manifest.runtimeHooks.launcher, [
    { source: "host-service-hook.sh", name: "host-service.sh", mode: "0755" },
    { source: "launcher-hook.sh", name: "bundled-codex.sh", mode: "0755" },
  ]);
  assert.equal(
    fs.readFileSync(path.join(__dirname, "electron-args"), "utf8"),
    "--force-renderer-accessibility\n--ozone-platform=x11\n",
  );
  assert.deepEqual(
    descriptors.map(({ id }) => id),
    [
      "unified-runtime",
      "avatar-cursor",
      "ui-feature",
      "plugin-gate",
      "native-applications",
      "settings-context-binding",
      "ui-availability",
      "settings-entry-routing",
      "desktop-context-marker",
      "settings-context-renderer",
      "host-platform",
      "native-settings-visibility",
      "parent-pull-orchestration",
      "native-parent-child-relationships",
      "native-completion-result-readback",
      "native-archive-convergence",
    ],
  );
  assert.equal(descriptors.some(({ enforceWhenEnabled }) => enforceWhenEnabled === false), false,
    "every registered Computer Use patch must reject enabled drift");
  // rspack chunk names carry no meaning; webview owners are found by content.
  for (const id of ["ui-availability", "host-platform", "native-settings-visibility"]) {
    const descriptor = descriptors.find((candidate) => candidate.id === id);
    assert.equal(descriptor.pattern, undefined, id);
    assert.ok(descriptor.assetNeedles.length > 0, id);
  }
  const visibility = descriptors.find(({ id }) => id === "native-settings-visibility");
  assert.equal(visibility.assetMatch, undefined);
  assert.deepEqual(visibility.assetNeedles, ['"built by openai"', '"chatgpt official"']);
  const hostPlatform = descriptors.find(({ id }) => id === "host-platform");
  assert.equal(hostPlatform.assetMatch(hostPlatformFixture()), true);
  assert.equal(hostPlatform.assetMatch("function unrelated(){return true}"), false);
  const parentPull = descriptors.find(({ id }) => id === "parent-pull-orchestration");
  assert.equal(parentPull.pattern.test("app-initial-929a3344d5d0.js"), true);
  assert.equal(parentPull.pattern.test("app-shared-cc1fe93eb683.js"), true);
  assert.equal(parentPull.pattern.test("24191.7b05d5cf83.js"), true);
  assert.equal(parentPull.pattern.test("app-primary-72206882651c.js"), false);
});

test("settings context binds a validated source generation in the main process", async () => {
  const targetContents = { id: 42, isDestroyed: () => false, once() {} };
  const source = { id: 41, isDestroyed: () => false, hostWebContents: targetContents };
  const focusedContents = { id: 43, isDestroyed: () => false, hostWebContents: targetContents,
    executeJavaScript: async () => ({
    runtimeRendererInstance: "00dc7289-3600-7000-8000-000000000006",
    runtimeGeneration: 7,
    schemaVersion: 1,
    state: "ready",
    rendererInstance: "00dc7289-3600-7000-8000-000000000006",
    generation: 7,
    sourceKind: "local-thread",
    sourceThreadId: "00dc7289-3600-7000-8000-000000000001",
  }) };
  const electronModule = { webContents: {
    getAllWebContents: () => [source, targetContents, focusedContents],
    getFocusedWebContents: () => focusedContents,
  } };
  const target = { isFocused: () => true, webContents: targetContents };
  const state = await codexLinuxSettingsContextState(source, target, {
    keep: "value",
    codexLinuxSettingsBinding: { sourceThreadId: "spoof" },
  }, electronModule);
  assert.equal(state.keep, "value");
  assert.equal(state.codexLinuxSettingsBinding.sourceWebContentsId, 41);
  assert.equal(state.codexLinuxSettingsBinding.targetWebContentsId, 42);
  assert.equal(
    state.codexLinuxSettingsBinding.sourceThreadId,
    "00dc7289-3600-7000-8000-000000000001",
  );
  focusedContents.executeJavaScript = async () => ({
    runtimeRendererInstance: "00dc7289-3600-7000-8000-000000000006",
    runtimeGeneration: 8,
    schemaVersion: 1,
    state: "ready",
    rendererInstance: "00dc7289-3600-7000-8000-000000000006",
    generation: 8,
    sourceKind: "local-thread",
    sourceThreadId: "00dc7289-3600-7000-8000-000000000005",
  });
  const conflicting = await codexLinuxSettingsContextState(source, target, {
    codexLinuxSettingsBinding: { sourceThreadId: "spoof" },
  }, electronModule);
  assert.equal(conflicting.codexLinuxSettingsBinding, undefined);
});

test("settings context reissues the same source binding after its TTL", async (t) => {
  const originalNow = Date.now;
  t.after(() => { Date.now = originalNow; });
  let now = 1_000;
  Date.now = () => now;
  const targetContents = { id: 52, isDestroyed: () => false, once() {} };
  const source = { id: 51, isDestroyed: () => false, hostWebContents: targetContents };
  const focusedContents = { id: 53, isDestroyed: () => false, hostWebContents: targetContents,
    executeJavaScript: async () => ({
    runtimeRendererInstance: "00dc7289-3600-7000-8000-000000000006",
    runtimeGeneration: 2,
    schemaVersion: 1,
    state: "ready",
    rendererInstance: "00dc7289-3600-7000-8000-000000000006",
    generation: 2,
    sourceKind: "local-thread",
    sourceThreadId: "00dc7289-3600-7000-8000-000000000001",
  }) };
  const electronModule = { webContents: {
    getAllWebContents: () => [source, targetContents, focusedContents],
    getFocusedWebContents: () => focusedContents,
  } };
  const target = { isFocused: () => true, webContents: targetContents };
  const first = await codexLinuxSettingsContextState(source, target, {}, electronModule);
  now = 17_000;
  const second = await codexLinuxSettingsContextState(source, target, {}, electronModule);
  assert.notEqual(
    second.codexLinuxSettingsBinding.bindingId,
    first.codexLinuxSettingsBinding.bindingId,
  );
  assert.equal(second.codexLinuxSettingsBinding.issuedAtMs, 17_000);
  const harness = markerHarness();
  harness.advance(17_000);
  harness.root.location.pathname = "/settings/appearance";
  harness.root.history.state = {
    codexLinuxSettingsBinding: second.codexLinuxSettingsBinding,
  };
  codexLinuxInstallDesktopContextMarker(async () => ({
    window: { route: { kind: "other" }, thread: null },
  }), harness.root);
  await settlePromises();
  assert.equal(
    markerPayload(harness.elements).visible_thread_id,
    "00dc7289-3600-7000-8000-000000000001",
  );
});

// The signed `showSettings` app-service method, after `openInNewWindow`.
const SHOW_SETTINGS_SERVICE_FIXTURE = '"use strict";function make(l,d,v,u,ok,x){return{openInNewWindow:async e=>{ok(e.path)&&await u(e.path,x.BrowserWindow.fromWebContents(l)??void 0)},showSettings:async e=>{let t=await d();t&&(t.isMinimized()&&t.restore(),t.show(),t.focus(),v(t,`/settings/${e.section}`,e.state))}}}';

test("settings main patch strips renderer authority and is idempotent", async () => {
  const source = SHOW_SETTINGS_SERVICE_FIXTURE;
  assert.equal(settingsContextContract(source), "current");
  const patched = applySettingsContextBindingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(settingsContextContract(patched), "patched");
  assert.match(patched, /codexLinuxSettingsContextState\(l,t,e\.state\)/);
  assert.match(patched, /delete clean\.codexLinuxSettingsBinding/);
  assert.equal(applySettingsContextBindingPatch(patched), patched);
  for (const [name, changed] of Object.entries({
    duplicate: source + source,
    otherSender: source.replace("fromWebContents(l)??void 0", "getFocusedWindow()??void 0"),
    otherState: source.replace(",e.state))}", ",e.other))}"),
    mixed: source + patched,
  })) {
    assert.equal(settingsContextContract(changed), "drifted", name);
    assert.equal(applySettingsContextBindingPatch(changed), changed, name);
  }

  const navigations = [];
  const steps = [];
  const window = {
    isMinimized: () => true,
    restore: () => steps.push("restore"),
    show: () => steps.push("show"),
    focus: () => steps.push("focus"),
    webContents: { id: 2 },
  };
  const context = vm.createContext({ console, require: () => ({}) });
  vm.runInContext(`${patched};globalThis.make=make;`, context);
  const service = (target) => context.make({ id: 1 }, async () => target,
    (target_, route, state) => navigations.push({ route, state }), async () => {}, () => true, {});
  await service(null).showSettings({ section: "computer-use", state: {} });
  assert.equal(navigations.length, 0);
  await service(window).showSettings({
    section: "computer-use",
    state: { kept: true, codexLinuxSettingsBinding: { forged: true } },
  });
  assert.deepEqual(steps, ["restore", "show", "focus"]);
  assert.equal(navigations[0].route, "/settings/computer-use");
  assert.equal(navigations[0].state.kept, true);
  assert.equal(navigations[0].state.codexLinuxSettingsBinding?.forged, undefined);
});

test("settings entry routing patches the split primary renderer bundle", () => {
  const source = [
    "rt=()=>{c(!1),l(`/settings/profile`,{state:le})}",
    "at=()=>{c(!1),Wb.dispatchHostMessage({type:`navigate-to-route`,path:`/settings/usage`})}",
    "st=()=>{c(!1),l(`/settings/`+Xh,{state:le})}",
    "ft=()=>{a(`/settings/`+Xh)}",
  ].join(";");
  assert.equal(settingsEntryRoutingContract(source), "current");
  const patched = applySettingsEntryRoutingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(settingsEntryRoutingContract(patched), "patched");
  assert.equal(applySettingsEntryRoutingPatch(patched), patched);
});

test("settings entry routing reroutes only the Settings half of the 26.915 profile entry", () => {
  // Official 26.915 made the profile control conditional: with the v2 profile
  // flag it navigates to the web profile instead of `/settings/profile`.
  const source = [
    "vt=()=>{u(!1);let e=r?.profileIdentity?.username,t=`/settings/profile`;" +
      "fe&&(t=e&&L4s(e)?`/u/${encodeURIComponent(e)}`:`/profile`),d(t,{state:fe?void 0:we})}",
    "bt=()=>{u(!1),qn.dispatchHostMessage({type:`navigate-to-route`,path:`/settings/usage`})}",
    "xt=()=>{u(!1),d(`/settings/`+bUs,{state:we})}",
    "St=()=>{o(`/settings/`+bUs)}",
  ].join(";");
  assert.equal(settingsEntryRoutingContract(source), "current");
  const patched = applySettingsEntryRoutingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(settingsEntryRoutingContract(patched), "patched");
  // The web-profile destination stays on the router; only the Settings
  // destination is rerouted through the host.
  assert.match(patched, /fe&&\(t=e&&L4s\(e\)\?`\/u\/\$\{encodeURIComponent\(e\)\}`:`\/profile`\)/u);
  assert.match(
    patched,
    /fe\?d\(t,\{state:void 0\}\):qn\.dispatchMessage\(`show-settings`,\{section:`profile`,state:codexLinuxSettingsEntryContextState\(we\)\}\)/u,
  );
  assert.equal(applySettingsEntryRoutingPatch(patched), patched);
});

test("settings entry routing refuses a bundle carrying both profile entry shapes", () => {
  const conditional =
    "vt=()=>{let t=`/settings/profile`;fe&&(t=`/profile`),d(t,{state:fe?void 0:we})}";
  const direct = "rt=()=>{d(`/settings/profile`,{state:we})}";
  const rest = [
    "bt=()=>{qn.dispatchHostMessage({type:`navigate-to-route`,path:`/settings/usage`})}",
    "xt=()=>{d(`/settings/`+bUs,{state:we})}",
    "St=()=>{o(`/settings/`+bUs)}",
  ].join(";");
  const source = `${conditional};${direct};${rest}`;
  assert.equal(settingsEntryRoutingContract(source), "drifted");
  assert.equal(applySettingsEntryRoutingPatch(source), source);
});

test("settings entry routing accepts the centralized signed upstream host route", () => {
  const source = "NZr=()=>{h.dispatchHostMessage({type:`navigate-to-route`,path:`/settings`})}";
  assert.equal(settingsEntryRoutingContract(source), "native");
  assert.equal(applySettingsEntryRoutingPatch(source), source);
});

test("settings entry routing recognizes the current Rspack host action", () => {
  const source = '["settings",()=>{i.O1.dispatchHostMessage({type:"navigate-to-route",path:"/settings"})}]';
  assert.equal(settingsEntryRoutingContract(source), "native");
  assert.equal(applySettingsEntryRoutingPatch(source), source);
});

test("settings entry routing accepts the 26.924 native route and in-window redirects", () => {
  const source = [
    "s8e=()=>{Ls.dispatchHostMessage({type:`navigate-to-route`,path:`/settings`})}",
    "function Fyr(e){Ls.dispatchHostMessage({type:`navigate-to-route`,path:`/settings/usage`})}",
    "e={pathname:`/settings/profile`,search:r,hash:i}",
    "Ze=T?void 0:()=>{s(`/settings/`+eZ)}",
  ].join(";");
  assert.equal(settingsEntryRoutingContract(source), "native");
  assert.equal(applySettingsEntryRoutingPatch(source), source);
});

test("native orchestration patch replaces unsolicited callbacks with parent pull", () => {
  const source = `before\n${OLD_RETURN_REPORT}\nafter`;
  const patched = applyParentPullOrchestrationPatch(source);
  assert.notEqual(patched, source);
  assert.equal(patched.split(PARENT_PULL_MARKER).length - 1, 1);
  assert.doesNotMatch(patched, /send a short message back to this coordinator/);
  assert.match(patched, /parent coordinator owns progress collection/);
  assert.match(patched, /bounded wait_threads calls for 1-8 canonical targets/);
  assert.match(patched, /must not instruct the worker to send unsolicited messages/);
  assert.equal(applyParentPullOrchestrationPatch(patched), patched);
  assert.equal(applyParentPullOrchestrationPatch(source + source), source + source);
});

test("combined main patches preserve cross-feature ownership", () => {
  let main = [
    '"use strict";',
    "var FO=new Map;function HO(e,t){let n=FO.get(e);n!=null&&(n.windowManager.sendInlineMessageForView(n.origin,{requestId:e,type:`computer-use-capture-updated`,update:t}),done(e,n))}",
    "var handlers={\"computer-use-frontmost-window\":async({origin:e,signal:t})=>process.platform===`win32`?bridge(e,t):process.platform===`darwin`?Xo():null,\"computer-use-start-capture\":async({animationDestination:e,animationPresentationStyle:s,bundleIdentifier:t,origin:n,requestId:r,signal:i})=>{if(process.platform!==`darwin`&&process.platform!==`win32`)return null;let a=GO({backgroundColor:e.backgroundColor,webContents:n});return a}};",
    "var H={setBadgeCount:t=>{this.windowManager.setAppBadgeCount(e,t.count)}};",
    "var C=class{setThreads(e){this.trayMenuThreads=e.trayMenuThreads,this.refreshMenu()}refreshMenu(){}};",
    "var W=class{async handleMessage(e,t){switch(t.type){case\"log-message\":case\"view-focused\":break;case\"persisted-atom-reset\":break}}};",
    "var N=class{removeNotification(e){let t=this.notifications.get(e);}showNotification(e,t,n,r){if(!this.isSupported()){return}let a=this.notifications.get(e.id);a!=null&&(this.removeNotification(a.id),a.notification.close?.());let i=new Notification(e);i.on(`click`,()=>{let a=n({notificationId:e.id,type:`click`});});i.on(`action`,(t,r)=>{let a=o[r??-1];});i.on(`reply`,(t,r)=>{n({notificationId:e.id,type:`reply`,reply:r});});i.show()}};",
    SHOW_SETTINGS_SERVICE_FIXTURE.replace('"use strict";', ""),
  ].join("");
  for (const patch of [
    applyLinuxAppshotMainProcessPatch,
    applySettingsContextBindingPatch,
    applyTrayActivityMainPatch,
    applyAttentionNotificationSoundPatch,
  ]) {
    const next = patch(main);
    assert.notEqual(next, main, patch.name);
    main = next;
  }
  assert.equal((main.match(/setBadgeCount:t=>/g) ?? []).length, 1);
  assert.equal((main.match(/setAppBadgeCount/g) ?? []).length, 1);
  assert.match(main, /process\.platform!==`linux`&&this\.windowManager\.setAppBadgeCount/);
  assert.match(main, /case`codex-linux-task-outcome`/);
  assert.match(main, /codexLinuxSettingsContextState\(l,t,e\.state\)/);
  assert.match(main, /function codexLinuxAppshotStartCapture/);
  assert.doesNotThrow(() => new vm.Script(main));

});

test("computer-use-linux adds a private idempotent structural legacy-task bridge", () => {
  const main = legacyMainFixture();
  const renderer = legacyRendererFixture();
  const patchedMain = applyLegacyThreadBootstrapMainPatch(main);
  const patchedRenderer = applyLegacyThreadBootstrapRendererPatch(renderer);

  assert.equal((patchedMain.match(new RegExp(MAIN_RUNTIME_MARKER, "g")) ?? []).length, 1);
  assert.equal((patchedMain.match(new RegExp(MAIN_HOST_MARKER, "g")) ?? []).length, 1);
  assert.match(patchedMain, /runLegacyThreadOperationInPrimaryWindow/);
  assert.match(patchedMain, /case`continue`/);
  assert.match(patchedMain, /CODEX_LINUX_APP_STATE_DIR: stateDir/);
  assert.match(patchedMain, /serializedBytes > 0 && serializedBytes <= 262_144/);
  assert.doesNotMatch(patchedMain, /legacyThreadCoordination\.runInPrimaryWindow/);
  assert.equal(applyLegacyThreadBootstrapMainPatch(patchedMain), patchedMain);

  assert.equal((patchedRenderer.match(new RegExp(RENDERER_MARKER, "g")) ?? []).length, 1);
  assert.match(patchedRenderer, new RegExp(`${PRIVATE_SERVICE_KEY}:codexLinuxLegacyThreadBootstrap`));
  assert.match(patchedRenderer, /target:\{type:`project`,projectId:s,environment:\{type:`local`\}\}/);
  assert.match(patchedRenderer, /codexLinuxResolveBoundProjectV2\(\{assignment:/);
  assert.match(patchedRenderer, /aeonSourceHostId:void 0,sourceThreadId:t/);
  assert.match(patchedRenderer, /reached_state:e,ok:e===`turn_confirmed`/);
  assert.match(
    patchedRenderer,
    /codexLinuxBoundedTextV2,codexLinuxTagLegacyCursorV1,codexLinuxUntagLegacyCursorV1,codexLinuxSettledLegacyTurnV3,codexLinuxOverlayLiveLegacyTurnV4,codexLinuxOverlayLiveLegacyTurnsV5,codexLinuxProjectLegacyReadV2/,
  );
  const privateService = patchedRenderer.slice(
    patchedRenderer.indexOf(RENDERER_MARKER),
    patchedRenderer.indexOf("A6o=class", patchedRenderer.indexOf(RENDERER_MARKER)),
  );
  assert.doesNotMatch(privateService, /a\.get\(kb\)|selected|last-used/);
  assert.match(privateService, /async read\(e\)/);
  assert.match(privateService, /async wait\(e\)/);
  assert.doesNotMatch(privateService, /appActions\.run|h9e\(/);
  assert.equal(applyLegacyThreadBootstrapRendererPatch(patchedRenderer), patchedRenderer);
});

test("legacy renderer patch preserves identifiers containing replacement sigils", () => {
  const source = legacyRendererFixture().replaceAll("b9e", () => "$$t");
  const patched = applyLegacyThreadBootstrapRendererPatch(source);
  assert.match(
    patched,
    /appActions:\$\$t,legacyThreadCoordination:codexLinuxLegacyThreadBootstrap/u,
  );
  assert.doesNotMatch(patched, /appActions:\$t,legacyThreadCoordination/u);
  assert.equal(applyLegacyThreadBootstrapRendererPatch(patched), patched);
});

test("computer-use-linux resolves only an exact source-bound persisted local project", () => {
  const sourceThreadId = "00dc7289-3600-7000-8000-000000000001";
  const localRoute = (projectContext = null) => ({
    routeKind: "local-thread",
    conversationId: sourceThreadId,
    projectContext,
  });
  const projects = {
    alpha: { rootPaths: ["/work/alpha"] },
    nested: { rootPaths: ["/work/alpha/apps/web"] },
  };
  const resolve = (overrides = {}) => codexLinuxResolveLegacyProjectV1({
    assignment: null,
    conversationCwd: null,
    projects,
    route: localRoute(),
    sourceThreadId,
    workspaceCwd: null,
    ...overrides,
  });

  assert.equal(resolve({ assignment: { projectKind: "local", projectId: "alpha" } }), "alpha");
  assert.equal(resolve({ route: localRoute({ hostId: null, projectId: "alpha" }) }), "alpha");
  assert.equal(resolve({ workspaceCwd: "/work/alpha" }), "alpha");
  assert.equal(resolve({ conversationCwd: "/work/alpha" }), "alpha");

  assert.equal(resolve(), null);
  assert.equal(resolve({ workspaceCwd: "work/alpha" }), null);
  assert.equal(resolve({ workspaceCwd: "/work/alpha/apps" }), null);
  assert.equal(resolve({ workspaceCwd: "/work/alpha/apps/web/deep" }), null);
  assert.equal(resolve({
    projects: {
      first: { rootPaths: ["/work/shared"] },
      second: { rootPaths: ["/work/shared"] },
    },
    workspaceCwd: "/work/shared",
  }), null);
  assert.equal(resolve({ route: { routeKind: "remote-thread", conversationId: sourceThreadId } }), null);
  assert.equal(resolve({ route: localRoute({ hostId: "remote", projectId: "alpha" }) }), null);
  assert.equal(resolve({ assignment: { projectKind: "local", projectId: "missing" }, workspaceCwd: "/work/alpha" }), null);
  assert.equal(resolve({ projects: { broken: { rootPaths: ["relative/path"] } }, workspaceCwd: "relative/path" }), null);
  assert.equal(resolve({ route: { ...localRoute(), conversationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }, workspaceCwd: "/work/alpha" }), null);
  assert.equal(resolve({ selectedProject: "alpha" }), null);
});

test("computer-use-linux projects bounded read and wait results without target authority", () => {
  assert.equal(codexLinuxResolveBoundProjectV2({
    assignment: { projectKind: "local", projectId: "alpha" },
    conversationCwd: null,
    projects: { alpha: { rootPaths: ["/work/alpha"] } },
    workspaceCwd: null,
  }), "alpha");
  assert.equal(codexLinuxResolveBoundProjectV2({
    assignment: null,
    conversationCwd: null,
    projects: { alpha: { rootPaths: ["/work/alpha"] } },
    workspaceCwd: "/work/alpha/child",
  }), null);

  const child = "00dc7289-3600-7000-8000-000000000003";
  const read = codexLinuxProjectLegacyReadV2({
    thread: { id: child, hostId: "local" },
    page: { nextCursor: "7:8" },
    turns: Array.from({ length: 7 }, (_, turn) => ({
      id: `turn-${turn}`,
      status: "completed",
      items: Array.from({ length: 6 }, (_, item) => ({
        type: "agentMessage",
        text: `${turn}:${item}:` + "😀".repeat(5_000),
      })),
    })),
  }, child);
  assert.equal(read.turns.length, 5);
  assert.equal(read.turns[0].items.length, 4);
  assert.equal(read.truncated, true);
  assert.ok(Buffer.byteLength(read.turns[0].items[0].content.text, "utf8") <= 8_192);
  const emptyCompletedRead = codexLinuxProjectLegacyReadV2({
    thread: { id: child, hostId: "local" },
    turns: [{ id: "turn-empty", status: "completed", items: [] }],
  }, child);
  assert.equal(emptyCompletedRead.turns[0].status, "in_progress");
  assert.equal(codexLinuxSettledLegacyTurnV3({
    id: "turn-empty",
    status: "completed",
    items: [],
  }), null);
  assert.equal(codexLinuxSettledLegacyTurnV3({
    id: "turn-commentary-only",
    status: "completed",
    items: [{ type: "agentMessage", phase: "commentary", text: "still working" }],
  }), null);
  const liveCompleted = codexLinuxOverlayLiveLegacyTurnV4({
    thread: { id: child, hostId: "local", status: { type: "idle" } },
    turns: [{ id: "turn-live", status: "completed", items: [] }],
  }, {
    turnId: "turn-live",
    status: "completed",
    items: [{ type: "agentMessage", phase: "final_answer", text: "LIVE-FINAL-OK" }],
  });
  const projectedLiveCompleted = codexLinuxProjectLegacyReadV2(liveCompleted, child);
  assert.equal(projectedLiveCompleted.turns[0].status, "completed");
  assert.equal(projectedLiveCompleted.turns[0].items[0].content.text, "LIVE-FINAL-OK");
  const newLiveTurn = codexLinuxOverlayLiveLegacyTurnV4({
    thread: { id: child, hostId: "local", status: { type: "idle" } },
    turns: [{
      id: "turn-old",
      status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: "OLD" }],
    }],
  }, { turnId: "turn-new", status: "inProgress", items: [] });
  assert.equal(newLiveTurn.turns[0].id, "turn-new");
  assert.equal(newLiveTurn.turns[0].items.length, 0);
  assert.equal(newLiveTurn.thread.status.type, "active");

  const laggingLiveTurns = [
    {
      turnId: "turn-earlier-1",
      status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: "EARLIER-ONE" }],
    },
    {
      turnId: "turn-earlier-2",
      status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: "EARLIER-TWO" }],
    },
    {
      turnId: "turn-latest",
      status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: "LATEST" }],
    },
  ];
  const laggingFirstPage = codexLinuxOverlayLiveLegacyTurnsV5({
    thread: { id: child, hostId: "local", status: { type: "idle" } },
    page: { nextCursor: "read-page-2" },
    turns: [
      { id: "turn-latest", status: "completed", items: [] },
      { id: "turn-earlier-2", status: "completed", items: [] },
      { id: "turn-earlier-1", status: "completed", items: [] },
    ],
  }, laggingLiveTurns, true, 5);
  const projectedLaggingFirstPage = codexLinuxProjectLegacyReadV2(laggingFirstPage, child);
  assert.deepEqual(
    projectedLaggingFirstPage.turns.map((turn) => [turn.id, turn.status, turn.items[0].content.text]),
    [
      ["turn-latest", "completed", "LATEST"],
      ["turn-earlier-2", "completed", "EARLIER-TWO"],
      ["turn-earlier-1", "completed", "EARLIER-ONE"],
    ],
  );
  const laggingCursorPage = codexLinuxOverlayLiveLegacyTurnsV5({
    thread: { id: child, hostId: "local", status: { type: "idle" } },
    page: { nextCursor: null },
    turns: [
      { id: "turn-older-2", status: "completed", items: [] },
      { id: "turn-older-1", status: "completed", items: [] },
    ],
  }, laggingLiveTurns, false, 5);
  assert.deepEqual(laggingCursorPage.turns.map((turn) => turn.id), ["turn-older-2", "turn-older-1"]);
  assert.equal(laggingCursorPage.turns.some((turn) => turn.id === "turn-latest"), false);

  const completedPoll = {
    timedOut: false,
    wake: { reason: "turnCompleted" },
    polls: [{
      cursor: "7:9",
      thread: { id: child, hostId: "local", status: { type: "idle" } },
      latestTurn: { id: "turn-7", status: "completed" },
      latestAssistantMessage: { text: "x".repeat(20_000) },
    }],
  };
  const settledSnapshot = {
    thread: { id: child, hostId: "local" },
    turns: [{
      id: "turn-7",
      status: "completed",
      items: [{ type: "agentMessage", text: "x".repeat(20_000) }],
    }],
  };
  const wait = codexLinuxProjectLegacyWaitV2(completedPoll, child, settledSnapshot);
  assert.equal(wait.wake_reason, "turn_completed");
  assert.equal(wait.thread_status, "idle");
  assert.equal(wait.truncated, true);
  assert.equal(wait.terminal_turn_id, "turn-7");
  assert.equal(wait.terminal_turn_status, "completed");
  assert.equal(Buffer.byteLength(wait.latest_assistant_text.text, "utf8"), 8_192);
  assert.equal(codexLinuxProjectLegacyWaitV2({ polls: [] }, child), null);
  const unsettledWait = codexLinuxProjectLegacyWaitV2(completedPoll, child, {
    thread: { id: child, hostId: "local" },
    turns: [{ id: "turn-7", status: "completed", items: [] }],
  });
  assert.equal(unsettledWait.wake_reason, "other");
  assert.equal(unsettledWait.thread_status, "active");
  assert.equal(Object.hasOwn(unsettledWait, "terminal_turn_id"), false);
  const activeWait = codexLinuxProjectLegacyWaitV2({
    timedOut: false,
    wake: null,
    polls: [{
      cursor: "7:10",
      thread: { id: child, hostId: "local", status: { type: "active" } },
      latestTurn: { id: "turn-8", status: "inProgress" },
    }],
  }, child, {
    thread: { id: child, hostId: "local" },
    turns: [{ id: "turn-8", status: "inProgress", items: [] }],
  });
  assert.equal(Object.hasOwn(activeWait, "terminal_turn_id"), false);
});

test("legacy thread bootstrap derives and patches both renderer module forms", () => {
  const eager = legacyRendererContract(legacyRendererFixture());
  const lazy = legacyRendererContract(legacyRendererFixture({ lazy: true }));
  assert.equal(eager.serviceModuleForm, "eager");
  assert.equal(lazy.serviceModuleForm, "lazy");
  // The lazy form must resolve the same identities as the eager one.
  for (const field of [
    "serviceAssemblyName",
    "serviceClassName",
    "serviceInitializer",
    "serviceLoader",
    "appActions",
    "createThreadName",
    "continueThreadName",
    "readThreadName",
  ]) {
    assert.equal(lazy[field], eager[field], `${field} differs between module forms`);
  }

  for (const form of ["eager", "lazy"]) {
    const source = legacyRendererFixture({ lazy: form === "lazy" });
    const patched = applyLegacyThreadBootstrapRendererPatch(source);
    assert.notEqual(patched, source, `${form} renderer was not patched`);
    assert.doesNotThrow(() => new vm.Script(patched), `${form} renderer is not valid JavaScript`);
    // The new names join the host service's own declaration list.
    assert.match(patched, /j6o,codexLinuxResolveBoundProjectV2/u);
    assert.equal(patched.includes("legacyThreadCoordination:codexLinuxLegacyThreadBootstrap,"), true);
    assert.equal(applyLegacyThreadBootstrapRendererPatch(patched), patched);
  }
});

test("legacy thread bootstrap derives and patches the renderer forms", () => {
  for (const lazy of [false, true]) {
    const source = legacyRendererFixture({ lazy, current: true });
    const contract = legacyRendererContract(source);
    assert.equal(contract.continueThreadName, "Jaa");
    assert.equal(contract.waitThreadsName, "rYo");
    // The delegate's initializer is the one that follows it.
    assert.equal(contract.waitInitializer, "rWo");
    assert.equal(contract.hostForThread, "lk");
    const patched = applyLegacyThreadBootstrapRendererPatch(source);
    assert.notEqual(patched, source);
    assert.doesNotThrow(() => new vm.Script(patched));
    // A thread's host is read back through its resolved manager and an
    // unresolved manager is never local.
    assert.match(patched, /if\(\(o\.get\(lk,t\)\?\.getHostId\(\)\?\?null\)!==r_\)/u);
    assert.match(patched, /if\(\(a\.get\(lk,t\)\?\.getHostId\(\)\?\?null\)!==r_\)return i\(`not_dispatched`,`source_not_local`\)/u);
    assert.doesNotMatch(patched, /\.get\(lk,t\)!==r_/u);
    assert.match(patched, /rWo\(\),/u);
    assert.equal(applyLegacyThreadBootstrapRendererPatch(patched), patched);
  }
  // Both host forms together are ambiguous and fail closed.
  const ambiguous = legacyRendererFixture({ current: true }).replace(
    "pk=Qk2(Qb,(e,{get:t})=>t(tbB,e)?.cwd??null),",
    "pk=Qk2(Qb,(e,{get:t})=>t(tbB,e)?.cwd??null),xk=tk(({hostId:e})=>e??null),",
  );
  assert.throws(() => legacyRendererContract(ambiguous), /expected one thread host selector, found 2/u);
});

test("computer-use-linux cold-start parent pull loads an unmaterialized bound child natively", async () => {
  const contract = legacyRendererContract(legacyRendererFixture());
  const sourceThreadId = "00dc7289-3600-7000-8000-000000000001";
  const createdThreadId = "00dc7289-3600-7000-8000-000000000003";
  const visibleRouteAtom = {};
  const hostAtom = {};
  const hostManagers = {};
  const assignmentAtom = {};
  const conversationCwdAtom = {};
  const projectsAtom = {};
  const workspaceCwdAtom = {};
  const latestTurnAtom = {};
  const liveTurnAtom = {};
  const liveTurnsAtom = {};
  const calls = [];
  const continueCalls = [];
  let coldStart = false;
  let continued = false;
  let forceActive = false;
  let suppressNewTurn = false;
  let wrongContinueChild = false;
  let emptyLatestTurn = false;
  let liveItemsMissing = false;
  let nativeReadCalls = 0;
  const scope = {
    value: { routeKind: "local-thread", conversationId: sourceThreadId, projectContext: null },
    get(atom, threadId) {
      if (atom === visibleRouteAtom) return sourceThreadId;
      if (atom === hostAtom) {
        return coldStart && threadId === createdThreadId ? null : "local";
      }
      if (atom === hostManagers) {
        return [{ getHostId: () => "local", listArchivedThreads: async () => [] }];
      }
      if (atom === assignmentAtom) {
        return coldStart
          ? { [sourceThreadId]: { projectKind: "local", projectId: "alpha" } }
          : {
            [sourceThreadId]: { projectKind: "local", projectId: "alpha" },
            [createdThreadId]: { projectKind: "local", projectId: "alpha" },
          };
      }
      if (atom === projectsAtom) return { alpha: { rootPaths: ["/work/alpha"] } };
      if (atom === conversationCwdAtom || atom === workspaceCwdAtom) return null;
      if (atom === latestTurnAtom) return "turn-native-1";
      if (atom === liveTurnAtom) {
        return {
          turnId: continued ? "turn-native-2" : "turn-native-1",
          status: forceActive ? "inProgress" : "completed",
          items: liveItemsMissing ? [] : [{
            type: "agentMessage",
            phase: "final_answer",
            text: "PARENT-PULL-READ-OK",
          }],
        };
      }
      if (atom === liveTurnsAtom) {
        return [{
          turnId: continued ? "turn-native-2" : "turn-native-1",
          status: forceActive ? "inProgress" : "completed",
          items: liveItemsMissing ? [] : [{
            type: "agentMessage",
            phase: "final_answer",
            text: "PARENT-PULL-READ-OK",
          }],
        }];
      }
      return null;
    },
  };
  const dependencyNames = [
    contract.serviceBase,
    contract.appActions,
    contract.routeDecoder,
    contract.visibleRoute,
    contract.provisional,
    contract.hostForThread,
    contract.hostManagers,
    contract.localHost,
    contract.assignments,
    contract.conversationCwd,
    contract.projects,
    contract.threadWorkspaceCwd,
    contract.createThreadName,
    contract.continueThreadName,
    contract.readThreadName,
    contract.waitThreadsName,
    contract.latestTurn,
    contract.latestTurnObject,
    contract.mergedTurnsObject,
  ];
  const dependencyValues = [
    class {},
    { scope },
    (value) => value,
    visibleRouteAtom,
    () => false,
    hostAtom,
    hostManagers,
    "local",
    assignmentAtom,
    conversationCwdAtom,
    projectsAtom,
    workspaceCwdAtom,
    async (args) => {
      calls.push(args);
      return { threadId: createdThreadId };
    },
    async (args) => {
      continueCalls.push(args);
      if (!suppressNewTurn) continued = true;
      return {
        threadId: wrongContinueChild
          ? "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
          : createdThreadId,
        turnId: suppressNewTurn ? "turn-native-1" : "turn-native-2",
      };
    },
    async (args) => {
      nativeReadCalls += 1;
      return {
        thread: {
          id: args.threadId,
          hostId: args.hostId,
          cwd: "/work/alpha",
          status: { type: forceActive ? "active" : coldStart ? "notLoaded" : "idle" },
        },
        page: { nextCursor: "2:3" },
        turns: [{
          id: continued ? "turn-native-2" : "turn-native-1",
          status: "completed",
          items: emptyLatestTurn ? [] : [{
            type: "agentMessage",
            text: "PARENT-PULL-READ-OK",
          }],
        }],
      };
    },
    async (args) => ({
      timedOut: false,
      wake: { reason: "turnCompleted" },
      polls: [{
        cursor: "2:4",
        thread: { id: args.targets[0].threadId, hostId: "local", status: { type: "idle" } },
        latestTurn: { id: "turn-native-1", status: "completed" },
        latestAssistantMessage: { text: "PARENT-PULL-WAIT-OK" },
      }],
    }),
    latestTurnAtom,
    liveTurnAtom,
    liveTurnsAtom,
  ];
  const factory = Function(
    ...dependencyNames,
    `let codexLinuxResolveLegacyProjectV1,codexLinuxResolveBoundProjectV2,codexLinuxBoundedTextV2,codexLinuxSettledLegacyTurnV3,codexLinuxOverlayLiveLegacyTurnV4,codexLinuxOverlayLiveLegacyTurnsV5,codexLinuxProjectLegacyReadV2,codexLinuxProjectLegacyWaitV2,codexLinuxLegacyThreadBootstrap;${rendererServiceSource(contract)};return codexLinuxLegacyThreadBootstrap;`,
  );
  const service = factory(...dependencyValues);
  const result = await service.create({
    source_thread_id: sourceThreadId,
    prompt: "bounded acceptance",
    title: "probe",
  });

  assert.deepEqual(result, {
    reached_state: "turn_confirmed",
    ok: true,
    created_thread_id: createdThreadId,
    created_turn_id: "turn-native-1",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sourceThreadId, sourceThreadId);
  assert.equal(Object.hasOwn(calls[0], "aeonSourceHostId"), true);
  assert.equal(calls[0].aeonSourceHostId, undefined);
  assert.equal(calls[0].threadSource, "user");
  assert.deepEqual(calls[0].target, {
    type: "project",
    projectId: "alpha",
    environment: { type: "local" },
  });

  scope.value = {
    routeKind: "local-thread",
    conversationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  };
  coldStart = true;
  const read = await service.read({
    source_thread_id: sourceThreadId,
    bound_thread_id: createdThreadId,
    turn_limit: 5,
  });
  assert.equal(read.ok, true);
  assert.equal(read.turns[0].items[0].content.text, "PARENT-PULL-READ-OK");
  const waited = await service.wait({
    source_thread_id: sourceThreadId,
    bound_thread_id: createdThreadId,
    cursor: "wait:2:3",
    timeout_ms: 120_000,
  });
  assert.equal(waited.ok, true);
  assert.equal(waited.latest_assistant_text.text, "PARENT-PULL-READ-OK");
  const continuation = await service.continue({
    source_thread_id: sourceThreadId,
    bound_thread_id: createdThreadId,
    prompt: "Run the next bounded task",
  });
  assert.deepEqual(continuation, {
    reached_state: "turn_confirmed",
    ok: true,
    bound_thread_id: createdThreadId,
    created_turn_id: "turn-native-2",
    disposition: "dispatched",
    prompt_dispatched: true,
  });
  assert.equal(continueCalls.length, 1);
  assert.equal(continueCalls[0].sourceThreadId, sourceThreadId);
  assert.equal(continueCalls[0].threadId, createdThreadId);
  assert.equal(continueCalls[0].hostId, "local");
  assert.equal(continueCalls[0].preferredHostId, "local");
  assert.equal(nativeReadCalls, 4, "Read, Wait pre/postflight, and Continue preflight");
  forceActive = true;
  assert.deepEqual(await service.continue({
    source_thread_id: sourceThreadId,
    bound_thread_id: createdThreadId,
    prompt: "must not steer",
  }), {
    reached_state: "not_dispatched",
    ok: false,
    error_code: "child_not_idle",
  });
  assert.equal(continueCalls.length, 1, "active child must never reach native Jaa");
  forceActive = false;
  emptyLatestTurn = true;
  liveItemsMissing = true;
  assert.deepEqual(await service.continue({
    source_thread_id: sourceThreadId,
    bound_thread_id: createdThreadId,
    prompt: "unsettled completed turn must not steer",
  }), {
    reached_state: "not_dispatched",
    ok: false,
    error_code: "child_not_idle",
  });
  assert.equal(continueCalls.length, 1, "completed turn without a result must never reach native Jaa");
  emptyLatestTurn = false;
  liveItemsMissing = false;
  continued = false;
  wrongContinueChild = true;
  assert.deepEqual(await service.continue({
    source_thread_id: sourceThreadId,
    bound_thread_id: createdThreadId,
    prompt: "wrong child must fail",
  }), {
    reached_state: "dispatch_unknown",
    ok: false,
    error_code: "dispatch_unknown",
  });
  wrongContinueChild = false;
  continued = false;
  suppressNewTurn = true;
  assert.deepEqual(await service.continue({
    source_thread_id: sourceThreadId,
    bound_thread_id: createdThreadId,
    prompt: "old turn must not confirm",
  }), {
    reached_state: "dispatch_unknown",
    ok: false,
    error_code: "turn_unconfirmed",
  });
});

test("computer-use-linux rejects incomplete already-marked structural patches", () => {
  const main = applyLegacyThreadBootstrapMainPatch(legacyMainFixture());
  const renderer = applyLegacyThreadBootstrapRendererPatch(legacyRendererFixture());
  assert.throws(
    () => applyLegacyThreadBootstrapMainPatch(
      main.replace("codexLinuxLegacyThreadBootstrapMainRuntimeV1(Me.appActionHostService,L)", "void 0"),
    ),
    /incomplete main patch/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapMainPatch(
      main.replace("case`create`:if(typeof r.create!==`function`)break;", "case`create`:break;"),
    ),
    /incomplete main patch/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapRendererPatch(
      renderer.replace("legacyThreadCoordination:codexLinuxLegacyThreadBootstrap", "legacyThreadCoordination:null"),
    ),
    /renderer/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapRendererPatch(
      renderer.replace("aeonSourceHostId:void 0,sourceThreadId:t", "aeonSourceHostId:void 0"),
    ),
    /renderer/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapRendererPatch(
      renderer.replace('typeof cwd !== "string"', 'typeof cwd !== "number"'),
    ),
    /renderer/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapRendererPatch(
      renderer.replace("if(o.get(lk,t)!==r_)", "if(false)"),
    ),
    /renderer/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapRendererPatch(
      renderer.replace("return o}", "return null}"),
    ),
    /native turn-id/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapMainPatch(
      main.replace(
        "fs.realpathSync(helperPath) !== helperPath",
        "false",
      ),
    ),
    /incomplete main/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapMainPatch(`${legacyMainFixture()}/*${MAIN_RUNTIME_MARKER}*/`),
    /partial bridge/u,
  );
  assert.throws(
    () => applyLegacyThreadBootstrapRendererPatch(`${legacyRendererFixture()}/*${RENDERER_MARKER}*/`),
    /incomplete renderer|partial private service|private region/u,
  );
});

test("computer-use-linux legacy broker records a content-free bound lifecycle", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-legacy-runtime-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const resourcesPath = path.join(workspace, "resources");
  const helperPath = path.join(
    resourcesPath,
    "plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux",
  );
  const runtimeDir = path.join(workspace, "runtime");
  const stateDir = path.join(workspace, "state");
  fs.mkdirSync(path.dirname(helperPath), { recursive: true });
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.writeFileSync(helperPath, "fixture", { mode: 0o755 });

  const processStartTicks = (pid) => {
    const value = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(value.slice(value.lastIndexOf(")") + 2).trim().split(/\s+/u)[19]);
  };
  const frame = (value) => {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    const prefix = Buffer.allocUnsafe(4);
    prefix.writeUInt32BE(payload.length, 0);
    return Buffer.concat([prefix, payload]);
  };

  const child = new EventEmitter();
  child.pid = process.pid;
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  let spawnOptions = null;
  child.stdin.on("data", (chunk) => {
    const length = chunk.readUInt32BE(0);
    const request = JSON.parse(chunk.subarray(4, 4 + length).toString("utf8"));
    assert.equal(request.type, "electron_bind");
    child.stdout.write(frame({
      schema_version: 2,
      type: "bind_confirmed",
      launch_nonce_hash: crypto.createHash("sha256").update(request.launch_nonce).digest("hex"),
    }));
  });
  const fakeChildProcess = {
    spawn(file, args, options) {
      assert.equal(file, helperPath);
      assert.equal(Array.from(args).join("\0"), "--legacy-thread-broker");
      spawnOptions = options;
      queueMicrotask(() => child.stdout.write(frame({
        schema_version: 2,
        type: "broker_ready",
        broker_pid: child.pid,
        broker_start_ticks: processStartTicks(child.pid),
      })));
      return child;
    },
  };
  const logLines = [];
  const fakeProcess = {
    env: {
      CODEX_LINUX_APP_ID: "codex-desktop",
      CODEX_LINUX_APP_STATE_DIR: stateDir,
      XDG_RUNTIME_DIR: runtimeDir,
    },
    getuid: process.getuid.bind(process),
    pid: process.pid,
    platform: "linux",
    resourcesPath,
    stdout: { write(value) { logLines.push(String(value)); return true; } },
  };
  const runtime = vm.runInNewContext(
    `(${codexLinuxLegacyThreadBootstrapMainRuntimeV1.toString()})`,
    {
      Buffer,
      clearTimeout,
      process: fakeProcess,
      queueMicrotask,
      require(name) {
        if (name === "node:child_process") return fakeChildProcess;
        if (name === "node:crypto") return crypto;
        if (name === "node:fs") return fs;
        if (name === "node:path") return path;
        throw new Error(`unexpected runtime module: ${name}`);
      },
      setTimeout,
    },
  );
  const disposables = [];
  const started = runtime({}, { add(disposable) { disposables.push(disposable); } });
  assert.equal(started, true, logLines.join(""));
  assert.deepEqual({ ...spawnOptions.env }, {
    XDG_RUNTIME_DIR: runtimeDir,
    CODEX_LINUX_APP_ID: "codex-desktop",
    CODEX_LINUX_APP_STATE_DIR: stateDir,
  });

  const statusPath = path.join(stateDir, "legacy-thread-parent-pull/runtime-status.json");
  let status = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (fs.existsSync(statusPath)) {
      status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
      if (status.event === "bound") break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(status);
  assert.deepEqual(status, {
    schema_version: 1,
    event: "bound",
    at_ms: status.at_ms,
    electron_pid: process.pid,
    broker_pid: process.pid,
    bound: true,
  });
  assert.equal(fs.statSync(statusPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(statusPath)).mode & 0o777, 0o700);
  assert.match(logLines.join(""), /"event":"spawned"/u);
  assert.match(logLines.join(""), /"event":"broker-ready"/u);
  assert.match(logLines.join(""), /"event":"electron-bind-sent"/u);
  assert.match(logLines.join(""), /"event":"bound"/u);
  assert.doesNotMatch(
    `${fs.readFileSync(statusPath, "utf8")}\n${logLines.join("")}`,
    /thread_id|prompt|title|cursor|account|launch_nonce/u,
  );

  child.exitCode = 0;
  assert.equal(disposables.length, 1);
  disposables[0]();
  status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  assert.equal(status.event, "stopped");
  assert.equal(status.reason, "disposed");
  assert.equal(status.bound, true);
});

test("computer-use-linux patches one exact app summary contract and fails closed on drift", () => {
  const upstream = appSummaryContractFixture();
  const patched = applyLinuxComputerUseDesktopContextMarkerPatch(upstream);
  assert.notEqual(patched, upstream);
  assert.equal((patched.match(/codexLinuxDesktopContextBootstrapPatchV1/g) ?? []).length, 1);
  assert.equal(applyLinuxComputerUseDesktopContextMarkerPatch(patched), patched);
  assert.equal(applyLinuxComputerUseDesktopContextMarkerPatch("unrelated"), "unrelated");
  const duplicate = appSummaryContractFixture({ duplicate: true });
  assert.equal(applyLinuxComputerUseDesktopContextMarkerPatch(duplicate), duplicate);
  const rspack = 'function f(e,{sourceHostId:t,sourceThreadId:n}={}){let i=a.appServices.appActions;if(null==i)throw Error("App actions are unavailable in this host");return i.runInPrimaryWindow({action:e,sourceHostId:t,sourceThreadId:n})}';
  const current = applyLinuxComputerUseDesktopContextMarkerPatch(rspack);
  assert.notEqual(current, rspack);
  assert.equal(applyLinuxComputerUseDesktopContextMarkerPatch(current), current);
});

test("inline app-action export installs the marker and preserves action forwarding", () => {
  const source = 'globalThis.modules={noop(){},x8kQ(e,t,n){var a=n("GaA7");n.d(t,{},{u:function(e,{sourceHostId:t,sourceThreadId:n}={}){let i=a.appServices.appActions;if(null==i)throw Error("App actions are unavailable in this host");return i.runInPrimaryWindow({action:e,sourceHostId:t,sourceThreadId:n})},w:function(e){return e}})}};';
  const patched = applyLinuxComputerUseDesktopContextMarkerPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyLinuxComputerUseDesktopContextMarkerPatch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  const context = { modules: {} };
  vm.runInNewContext(patched, context);
  let exported;
  const requireModule = () => ({ appServices: { appActions: { runInPrimaryWindow: value => value } } });
  requireModule.d = (_exports, _unused, value) => { exported = value; };
  context.modules.x8kQ({}, {}, requireModule);
  assert.deepEqual({ ...exported.u("summary", { sourceHostId: "local", sourceThreadId: "thread" }) },
    { action: "summary", sourceHostId: "local", sourceThreadId: "thread" });
  for (const changed of [
    source.replace("sourceThreadId:n})", "sourceThreadId:t})"),
    source.replace("a.appServices.appActions", "other.appServices.appActions"),
    source + source,
  ]) assert.equal(applyLinuxComputerUseDesktopContextMarkerPatch(changed), changed);
});

test("computer-use-linux desktop context marker prefers the closed DOM route and polls only provisional routes", async () => {
  assert.equal(typeof codexLinuxInstallDesktopContextMarker, "function");
  const { elements, root, timers } = markerHarness();
  const calls = [];
  const runSummary = async (action) => {
    calls.push(action);
    throw new Error("recognized DOM routes must not call app.get_summary");
  };

  codexLinuxInstallDesktopContextMarker(runSummary, root);
  await settlePromises();
  const marker = elements.get("codex-linux-desktop-context");
  assert.ok(marker);
  assert.equal(marker.attributes.get("role"), "group");
  assert.equal(marker.attributes.get("aria-description"), "Codex Linux desktop task context v1");
  const markerLabel = marker.attributes.get("aria-label");
  assert.match(markerLabel, /^codex-linux-desktop-context:v1:/);
  const payload = JSON.parse(
    Buffer.from(markerLabel.slice("codex-linux-desktop-context:v1:".length), "base64url"),
  );
  assert.deepEqual(Object.keys(payload).sort(), [
    "generation",
    "renderer_instance",
    "route_kind",
    "route_token",
    "schema_version",
    "state",
    "visible_thread_id",
  ]);
  assert.deepEqual(payload, {
    schema_version: 1,
    renderer_instance: "11111111-2222-4333-8444-555555555555",
    generation: 1,
    state: "ready",
    route_kind: "chatgpt-thread",
    route_token: "source",
    visible_thread_id: "source",
  });
  assert.equal(timers.length, 0, "stable routes must not keep a poll timer");

  root.location.pathname = "/local/client-new-thread%3Acreated";
  assert.equal(root.history.pushState({}, "", "/local/client-new-thread%3Acreated"), "push-result");
  assert.match(marker.attributes.get("aria-label"), /:pending:/);
  await settlePromises();
  assert.equal(timers.length, 1, "a provisional client route needs one bounded poll");
  assert.equal(timers[0].delay, 250);

  const timer = timers.shift();
  root.location.pathname = "/local/00dc7289-3600-7000-8000-000000000001";
  timer.callback();
  await settlePromises();
  assert.equal(timers.length, 0, "polling stops after a canonical task route appears");
  assert.deepEqual(calls, []);
});

test("computer-use-linux desktop context marker falls back to summary only for unknown DOM routes", async () => {
  const { elements, root } = markerHarness();
  root.location.pathname = "/unknown/route";
  const calls = [];
  codexLinuxInstallDesktopContextMarker(async (action) => {
    calls.push(action);
    return {
      window: {
        route: { kind: "local-thread", pathname: "/local/fallback" },
        thread: { id: "fallback-thread" },
      },
    };
  }, root);
  await settlePromises();
  const label = elements.get("codex-linux-desktop-context").attributes.get("aria-label");
  const payload = JSON.parse(
    Buffer.from(label.slice("codex-linux-desktop-context:v1:".length), "base64url"),
  );
  assert.equal(payload.route_kind, "local-thread");
  assert.equal(payload.visible_thread_id, "fallback-thread");
  assert.deepEqual(calls, [{ type: "app.get_summary" }]);
});

test("computer-use-linux desktop context marker resolves a restored root-path task from one app-owned active sidebar row", async () => {
  const harness = markerHarness();
  const row = sidebarRow();
  harness.setSidebarContainers([sidebarContainer([row])]);
  harness.root.location.pathname = "/";
  let summaryCalls = 0;
  codexLinuxInstallDesktopContextMarker(async () => {
    summaryCalls += 1;
    throw new Error("restored task must not use context-free summary");
  }, harness.root);
  await settlePromises();

  assert.deepEqual(markerPayload(harness.elements), {
    schema_version: 1,
    renderer_instance: "11111111-2222-4333-8444-555555555555",
    generation: 1,
    state: "ready",
    route_kind: "local-thread",
    route_token: "00dc7289-3600-7000-8000-000000000001",
    visible_thread_id: "00dc7289-3600-7000-8000-000000000001",
  });
  assert.equal(summaryCalls, 0);
  assert.deepEqual(harness.mutationOptions().attributeFilter, [
    "aria-current",
    "data-app-action-sidebar-scroll",
    "data-app-action-sidebar-thread-active",
    "data-app-action-sidebar-thread-host-id",
    "data-app-action-sidebar-thread-id",
    "data-app-action-sidebar-thread-kind",
    "data-app-action-sidebar-thread-row",
  ]);
});

test("computer-use-linux desktop context marker binds only the closed settings family to the last exact task", async () => {
  const harness = markerHarness();
  const sourceId = "00dc7289-3600-7000-8000-000000000001";
  const nextId = "00dc7289-3600-7000-8000-000000000004";
  harness.root.location.pathname = `/local/${sourceId}`;
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("closed task and settings routes must not use app summary");
  }, harness.root);
  await settlePromises();

  harness.root.location.pathname = "/settings/appearance";
  harness.root.history.pushState({}, "", "/settings/appearance");
  await settlePromises();
  assert.deepEqual(markerPayload(harness.elements), {
    schema_version: 1,
    renderer_instance: "11111111-2222-4333-8444-555555555555",
    generation: 2,
    state: "ready",
    route_kind: "task-settings",
    route_token: "/settings/appearance",
    visible_thread_id: sourceId,
  });

  const nextRow = sidebarRow({
    key: `local:${nextId}`,
  });
  harness.setSidebarContainers([sidebarContainer([nextRow])]);
  harness.mutate([{ type: "attributes", target: nextRow }]);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).visible_thread_id, nextId);

  harness.root.location.pathname = "/projects";
  harness.root.history.pushState({}, "", "/projects");
  await settlePromises();
  const home = markerPayload(harness.elements);
  assert.equal(home.route_kind, "home");
  assert.equal(home.visible_thread_id, null);
});

test("computer-use-linux desktop context marker carries one validated task into a settings renderer", async () => {
  const sourceId = "00dc7289-3600-7000-8000-000000000001";
  const taskHarness = markerHarness();
  taskHarness.root.location.pathname = `/local/${sourceId}`;
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("canonical task route must not use app summary");
  }, taskHarness.root);
  await settlePromises();
  assert.equal(taskHarness.intervals.length, 1);
  for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
    taskHarness.advance(5_000);
    taskHarness.intervals[0].callback();
  }

  const settingsHarness = markerHarness();
  settingsHarness.advance(60_000);
  settingsHarness.root.location.pathname = "/settings/appearance";
  settingsHarness.root.history.state = { codexLinuxSettingsBinding: {
    bindingId: "00dc7289-3600-7000-8000-000000000006",
    issuedAtMs: 60_000,
    sourceKind: "local-thread",
    sourceThreadId: sourceId,
    sourceWebContentsId: 41,
    targetWebContentsId: 42,
  } };
  codexLinuxInstallDesktopContextMarker(async () => ({
    window: { route: { kind: "other" }, thread: null },
  }), settingsHarness.root);
  await settlePromises();
  assert.deepEqual(markerPayload(settingsHarness.elements), {
    schema_version: 1,
    renderer_instance: "11111111-2222-4333-8444-555555555555",
    generation: 1,
    state: "ready",
    route_kind: "task-settings",
    route_token: "/settings/appearance",
    visible_thread_id: sourceId,
  });

  const homeHarness = markerHarness();
  homeHarness.root.location.pathname = "/projects";
  codexLinuxInstallDesktopContextMarker(async () => ({
    window: { route: { kind: "home" }, thread: null },
  }), homeHarness.root);
  await settlePromises();

  const staleSettingsHarness = markerHarness();
  staleSettingsHarness.root.location.pathname = "/settings";
  codexLinuxInstallDesktopContextMarker(async () => ({
    window: { route: { kind: "other" }, thread: null },
  }), staleSettingsHarness.root);
  await settlePromises();
  const stale = markerPayload(staleSettingsHarness.elements);
  assert.equal(stale.route_kind, "other");
  assert.equal(stale.visible_thread_id, null);
});

test("computer-use-linux desktop context marker rejects an expired cross-renderer settings source", async () => {
  const sourceId = "00dc7289-3600-7000-8000-000000000001";
  const taskHarness = markerHarness();
  taskHarness.root.location.pathname = `/local/${sourceId}`;
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("canonical task route must not use app summary");
  }, taskHarness.root);
  await settlePromises();

  const settingsHarness = markerHarness();
  settingsHarness.advance(15_001);
  settingsHarness.root.location.pathname = "/settings";
  settingsHarness.root.history.state = { codexLinuxSettingsBinding: {
    bindingId: "00dc7289-3600-7000-8000-000000000006",
    issuedAtMs: 0,
    sourceKind: "local-thread",
    sourceThreadId: sourceId,
    sourceWebContentsId: 41,
    targetWebContentsId: 42,
  } };
  codexLinuxInstallDesktopContextMarker(async () => ({
    window: { route: { kind: "other" }, thread: null },
  }), settingsHarness.root);
  await settlePromises();
  const expired = markerPayload(settingsHarness.elements);
  assert.equal(expired.route_kind, "other");
  assert.equal(expired.visible_thread_id, null);
});

test("computer-use-linux desktop context marker never publishes settings identity to renderer storage", async () => {
  const localStore = new Map();
  const sourceId = "00dc7289-3600-7000-8000-000000000001";
  const harness = markerHarness(new Map(), localStore);
  harness.setDocumentFocused(false);
  harness.root.location.pathname = `/local/${sourceId}`;
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("canonical task route must not use app summary");
  }, harness.root);
  await settlePromises();
  assert.equal(localStore.size, 0);

  harness.setDocumentFocused(true);
  harness.listeners.get("focus")();
  await settlePromises();
  assert.equal(localStore.size, 0);
});

test("computer-use-linux desktop context marker keeps true Home and adversarial sidebar identity fail closed", async () => {
  const cases = [
    { label: "no container", containers: [] },
    {
      label: "duplicate containers",
      containers: [sidebarContainer([sidebarRow()]), sidebarContainer([sidebarRow()])],
    },
    {
      label: "duplicate active rows",
      containers: [sidebarContainer([sidebarRow(), sidebarRow()])],
    },
    {
      label: "disconnected row",
      containers: [sidebarContainer([sidebarRow({ connected: false })])],
    },
    {
      label: "non-current row",
      containers: [sidebarContainer([sidebarRow({ current: null })])],
    },
    {
      label: "malformed local key",
      containers: [sidebarContainer([sidebarRow({ key: "local:not-a-thread" })])],
    },
    {
      label: "local key with empty host",
      containers: [sidebarContainer([sidebarRow({ hostId: "" })])],
    },
    {
      label: "remote kind with local key",
      containers: [sidebarContainer([sidebarRow({ hostId: "", kind: "remote" })])],
    },
    {
      label: "remote key with host",
      containers: [sidebarContainer([sidebarRow({
        hostId: "remote-host",
        key: "remote:00dc7289-3600-7000-8000-000000000001",
        kind: "remote",
      })])],
    },
  ];

  for (const fixture of cases) {
    const harness = markerHarness();
    harness.setSidebarContainers(fixture.containers);
    harness.root.location.pathname = "/";
    codexLinuxInstallDesktopContextMarker(async () => {
      throw new Error("recognized Home must not use context-free summary");
    }, harness.root);
    await settlePromises();
    const payload = markerPayload(harness.elements);
    assert.equal(payload.route_kind, "home", fixture.label);
    assert.equal(payload.visible_thread_id, null, fixture.label);
  }
});

test("computer-use-linux desktop context marker ignores an outside-container identity decoy", async () => {
  const harness = markerHarness();
  const decoy = sidebarRow();
  const container = sidebarContainer([]);
  harness.setSidebarContainers([container]);
  harness.root.location.pathname = "/";
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("recognized Home must not use summary");
  }, harness.root);
  await settlePromises();
  assert.equal(decoy.container, null);
  assert.equal(markerPayload(harness.elements).route_kind, "home");
});

test("computer-use-linux desktop context marker accepts one closed remote sidebar key", async () => {
  const harness = markerHarness();
  const row = sidebarRow({
    hostId: "",
    key: "remote:00dc7289-3600-7000-8000-000000000003",
    kind: "remote",
  });
  harness.setSidebarContainers([sidebarContainer([row])]);
  harness.root.location.pathname = "/";
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("recognized Home must not use summary");
  }, harness.root);
  await settlePromises();
  const payload = markerPayload(harness.elements);
  assert.equal(payload.route_kind, "remote-thread");
  assert.equal(payload.visible_thread_id, "00dc7289-3600-7000-8000-000000000003");
});

test("computer-use-linux desktop context marker ignores unrelated DOM mutations", async () => {
  const harness = markerHarness();
  const row = sidebarRow();
  harness.setSidebarContainers([sidebarContainer([row])]);
  harness.root.location.pathname = "/";
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("recognized Home must not use summary");
  }, harness.root);
  await settlePromises();
  const unrelated = {
    closest() { return null; },
    matches() { return false; },
    nodeType: 1,
    querySelector() { return null; },
  };
  harness.mutate([{
    addedNodes: [unrelated],
    removedNodes: [],
    target: unrelated,
    type: "childList",
  }]);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 1);
});

test("computer-use-linux desktop context marker ignores sidebar churn without an active row", async () => {
  const harness = markerHarness();
  const row = sidebarRow();
  const container = sidebarContainer([row]);
  harness.setSidebarContainers([container]);
  harness.root.location.pathname = "/";
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("recognized Home must not use summary");
  }, harness.root);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 1);

  // The upstream sidebar re-renders unrelated nodes (loading placeholders,
  // separators) dozens of times per second. The mutation target sits inside
  // the sidebar container, but no route identity is involved.
  const placeholder = {
    nodeType: 1,
    closest() { return container; },
    matches() { return false; },
    querySelector() { return null; },
  };
  harness.mutate([{
    addedNodes: [placeholder],
    removedNodes: [placeholder],
    target: container,
    type: "childList",
  }]);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 1);
});

test("computer-use-linux desktop context marker ignores unchanged identity attributes", async () => {
  const harness = markerHarness();
  const row = sidebarRow({ key: "local:00dc7289-3600-7000-8000-000000000003" });
  harness.setSidebarContainers([sidebarContainer([row])]);
  harness.root.location.pathname = "/";
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("recognized Home must not use summary");
  }, harness.root);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 1);

  // Writing the same value again is not a route change.
  harness.mutate([{
    addedNodes: [],
    attributeName: "data-app-action-sidebar-thread-id",
    oldValue: "local:00dc7289-3600-7000-8000-000000000003",
    removedNodes: [],
    target: row,
    type: "attributes",
  }]);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 1);

  // A real change still refreshes the binding.
  harness.mutate([{
    addedNodes: [],
    attributeName: "data-app-action-sidebar-thread-id",
    oldValue: "local:00dc7289-3600-7000-8000-000000000001",
    removedNodes: [],
    target: row,
    type: "attributes",
  }]);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 2);
});

test("computer-use-linux desktop context marker refreshes on active-row switches and container replacement", async () => {
  const harness = markerHarness();
  const sourceRow = sidebarRow();
  const sourceContainer = sidebarContainer([sourceRow]);
  harness.setSidebarContainers([sourceContainer]);
  harness.root.location.pathname = "/";
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("recognized Home must not use summary");
  }, harness.root);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 1);

  const provisionalRow = sidebarRow({ key: "local:client-new-thread:probe" });
  const provisionalContainer = sidebarContainer([provisionalRow]);
  harness.setSidebarContainers([provisionalContainer]);
  harness.mutate([{
    addedNodes: [provisionalContainer],
    removedNodes: [sourceContainer],
    target: sourceContainer,
    type: "childList",
  }]);
  assert.match(
    harness.elements.get("codex-linux-desktop-context").attributes.get("aria-label"),
    /:pending:/,
  );
  await settlePromises();
  let payload = markerPayload(harness.elements);
  assert.equal(payload.generation, 2);
  assert.equal(payload.route_kind, "client-local-thread");
  assert.equal(payload.visible_thread_id, "client-new-thread:probe");
  assert.equal(harness.timers.length, 1);

  const createdRow = sidebarRow({ key: "local:00dc7289-3600-7000-8000-000000000003" });
  provisionalContainer.querySelectorAll = (selector) =>
    selector === ACTIVE_SIDEBAR_ROW_SELECTOR ? [createdRow] : [];
  provisionalContainer.querySelector = (selector) =>
    selector === ACTIVE_SIDEBAR_ROW_SELECTOR ? createdRow : null;
  createdRow.container = provisionalContainer;
  harness.mutate([{
    addedNodes: [],
    attributeName: "data-app-action-sidebar-thread-id",
    removedNodes: [],
    target: createdRow,
    type: "attributes",
  }]);
  await settlePromises();
  payload = markerPayload(harness.elements);
  assert.equal(payload.generation, 3);
  assert.equal(payload.route_kind, "local-thread");
  assert.equal(payload.visible_thread_id, "00dc7289-3600-7000-8000-000000000003");
});

test("computer-use-linux desktop context marker tracks duplicate sidebar containers without an active row", async () => {
  const harness = markerHarness();
  const activeContainer = sidebarContainer([sidebarRow()]);
  harness.setSidebarContainers([activeContainer]);
  harness.root.location.pathname = "/";
  codexLinuxInstallDesktopContextMarker(async () => {
    throw new Error("recognized Home must not use summary");
  }, harness.root);
  await settlePromises();
  assert.equal(markerPayload(harness.elements).generation, 1);

  const duplicate = sidebarContainer();
  harness.setSidebarContainers([activeContainer, duplicate]);
  harness.mutate([{ type: "childList", addedNodes: [duplicate], removedNodes: [] }]);
  await settlePromises();
  const marker = harness.elements.get("codex-linux-desktop-context");
  assert.match(marker.attributes.get("aria-label"), /:pending:/);

  harness.setSidebarContainers([activeContainer]);
  duplicate.getAttribute = () => null;
  duplicate.matches = () => false;
  duplicate.closest = () => null;
  harness.mutate([{
    type: "attributes",
    attributeName: "data-app-action-sidebar-scroll",
    oldValue: "",
    target: duplicate,
  }]);
  await settlePromises();
  const payload = markerPayload(harness.elements);
  assert.equal(payload.generation, 3);
  assert.equal(payload.route_kind, "local-thread");
});

test("computer-use-linux desktop context marker rejects malformed or multi-segment route ids", async () => {
  for (const pathname of [
    "/local/one/two",
    "/local/%E0%A4%A",
    "/local/encoded%2Fslash",
    "/work/conversation/",
  ]) {
    const { elements, root } = markerHarness();
    root.location.pathname = pathname;
    codexLinuxInstallDesktopContextMarker(async () => {
      throw new Error("summary unavailable");
    }, root);
    await settlePromises();
    assert.match(
      elements.get("codex-linux-desktop-context").attributes.get("aria-label"),
      /:pending:/,
    );
  }
});

test("computer-use-linux desktop context marker stops provisional polling at fifteen seconds", async () => {
  const { advance, root, timers } = markerHarness();
  const clientSummary = {
    window: {
      route: {
        kind: "client-local-thread",
        pathname: "/work/conversation/client-new-thread%3Astalled",
      },
      thread: null,
    },
  };
  let polls = 0;
  codexLinuxInstallDesktopContextMarker(async () => {
    return clientSummary;
  }, root);
  await settlePromises();
  root.location.pathname = "/local/client-new-thread%3Astalled";
  root.history.pushState({}, "", "/new");
  await settlePromises();

  while (timers.length > 0) {
    const timer = timers.shift();
    advance(timer.delay);
    polls += 1;
    timer.callback();
    await settlePromises();
    assert.ok(polls <= 60, "provisional polling exceeded the 15-second bound");
  }
  assert.equal(polls, 60);
});

test("computer-use-linux desktop context marker retries transient startup failure only within the bound", async () => {
  const { elements, root, timers } = markerHarness();
  let calls = 0;
  codexLinuxInstallDesktopContextMarker(async () => {
    calls += 1;
    if (calls === 1) throw new Error("host not ready");
    return {
      window: {
        route: { kind: "local-thread", pathname: "/work/conversation/source" },
        thread: { id: "source-thread" },
      },
    };
  }, Object.assign(root, { location: { pathname: "/unknown" } }));
  await settlePromises();

  const marker = elements.get("codex-linux-desktop-context");
  assert.match(marker.attributes.get("aria-label"), /:pending:/);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 250);

  timers.shift().callback();
  await settlePromises();
  assert.match(marker.attributes.get("aria-label"), /^codex-linux-desktop-context:v1:/);
  assert.equal(timers.length, 0);
  assert.equal(calls, 2);
});

function hostPlatformFixture(host = '"macOS"===S||"windows"===S', args = "areRequirementsPending:L,areRequiredFeaturesEnabled:M,enabled:T,isBrowserAndComputerUseAllowed:U,isAnyFeatureLoading:x,isComputerUseGateEnabled:b,") {
  return 'function E(e){let{isLoading:A,platform:S}=(0,_.V)(),t={enabled:!0,featureName:"computer_use",hostId:e};' +
    `return function({areRequirementsPending:e,isHostCompatiblePlatform:s}){return e?"loading":s?"available":"unsupported-platform"}({${args}isHostCompatiblePlatform:${host},isPlatformLoading:A,windowType:"electron"})}`;
}

test("computer-use-linux staging consumes release artifacts without invoking Cargo", () => {
  const stage = fs.readFileSync(path.join(__dirname, "stage.sh"), "utf8");
  const launcherPath = path.resolve(
    __dirname,
    "../../plugins/openai-bundled/plugins/computer-use/bin/codex-computer-use-mcp",
  );
  const launcher = fs.readFileSync(launcherPath, "utf8");
  const nativeService = fs.readFileSync(path.join(__dirname, "native-service.mjs"), "utf8");
  assert.doesNotMatch(stage, /cargo\s+(?:build|install)/);
  assert.match(stage, /target\/release\/codex-computer-use-linux/);
  assert.match(nativeService, /nativePipe\.createConnection\(socketPath\)/);
  assert.match(launcher, /runtime_dir="\/run\/user\/\$runtime_uid"/);
  assert.match(launcher, /CODEX_LINUX_APP_ID="\$\{CODEX_LINUX_APP_ID:-codex-desktop\}"/);
  assert.match(launcher, /resolve_running_app_backend/);
  assert.match(launcher, /\/proc\/\$PPID\/exe/);
  assert.match(launcher, /\$app_dir\/resources\/codex/);
  assert.match(launcher, /backend="\$script_dir\/codex-computer-use-linux"/);
  assert.match(launcher, /exec "\$backend" mcp/);
  assert.doesNotMatch(launcher, /\/tmp|eval|sh -c/);
  assert.notEqual(fs.statSync(launcherPath).mode & 0o111, 0);
  execFileSync("bash", ["-n", launcherPath]);
});

test("computer-use-linux launcher hook binds the exact bundled Codex", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-linux-cli-path-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const bundledCodex = path.join(workspace, "resources", "codex");
  fs.mkdirSync(path.dirname(bundledCodex), { recursive: true });
  fs.writeFileSync(bundledCodex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const packagedBackend = path.join(
    workspace,
    "resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux",
  );
  const syncRecord = path.join(workspace, "sync-command");
  fs.mkdirSync(path.dirname(packagedBackend), { recursive: true });
  fs.writeFileSync(
    packagedBackend,
    `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(syncRecord)}\n`,
    { mode: 0o755 },
  );
  const hook = path.join(__dirname, "launcher-hook.sh");

  const output = execFileSync("bash", [hook], {
    encoding: "utf8",
    env: {
      ...process.env,
      CODEX_CLI_PATH: "/user/global/codex-shim",
      CODEX_LINUX_APP_DIR: workspace,
    },
  });
  assert.equal(output, `env CODEX_CLI_PATH=${bundledCodex}\n`);
  assert.equal(fs.readFileSync(syncRecord, "utf8"), "sync-gnome-extension\n");

  fs.rmSync(bundledCodex);
  assert.throws(
    () => execFileSync("bash", [hook], {
      env: { ...process.env, CODEX_LINUX_APP_DIR: workspace },
      stdio: "pipe",
    }),
    /bundled Codex executable is unavailable/u,
  );
});

test("computer-use-linux MCP launcher prefers the exact running app backend", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-linux-launcher-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const appDir = path.join(workspace, "Community App");
  const cacheBin = path.join(workspace, "cache", "bin");
  const runtimeDir = path.join(workspace, "runtime");
  const appBin = path.join(
    appDir,
    "resources/plugins/openai-bundled/plugins/unified-computer-use/bin",
  );
  fs.mkdirSync(appBin, { recursive: true });
  fs.mkdirSync(cacheBin, { recursive: true });
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  const launcherEnv = { ...process.env, XDG_RUNTIME_DIR: runtimeDir };

  const nodeExecutable = fs.realpathSync(process.execPath);
  const chatGpt = path.join(appDir, "ChatGPT");
  const codex = path.join(appDir, "resources", "codex");
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  for (const destination of [chatGpt, codex]) {
    try {
      fs.linkSync(nodeExecutable, destination);
    } catch (error) {
      if (error?.code !== "EXDEV") throw error;
      fs.copyFileSync(nodeExecutable, destination);
      fs.chmodSync(destination, 0o755);
    }
  }

  const launcher = path.join(cacheBin, "codex-computer-use-mcp");
  fs.copyFileSync(
    path.resolve(
      __dirname,
      "../../plugins/openai-bundled/plugins/computer-use/bin/codex-computer-use-mcp",
    ),
    launcher,
  );
  fs.chmodSync(launcher, 0o755);

  const backendFixture = (label) => `#!/bin/sh\nprintf '${label}:%s\\n' "$1"\n`;
  const cachedBackend = path.join(cacheBin, "codex-computer-use-linux");
  const appBackend = path.join(appBin, "codex-computer-use-linux");
  fs.writeFileSync(cachedBackend, backendFixture("cached"), { mode: 0o755 });
  fs.writeFileSync(appBackend, backendFixture("app"), { mode: 0o755 });

  const trustedWorkerProgram = [
    "const {spawnSync}=require('node:child_process');",
    `const r=spawnSync(${JSON.stringify(launcher)},[],{encoding:'utf8',env:process.env});`,
    "process.stdout.write(r.stdout ?? '');",
    "process.stderr.write(r.stderr ?? '');",
    "process.exit(r.status ?? 1);",
  ].join("");
  const nodeReplProgram = [
    "const {spawnSync}=require('node:child_process');",
    `const r=spawnSync(process.execPath,['-e',${JSON.stringify(trustedWorkerProgram)}],{encoding:'utf8',env:process.env});`,
    "process.stdout.write(r.stdout ?? '');",
    "process.stderr.write(r.stderr ?? '');",
    "process.exit(r.status ?? 1);",
  ].join("");
  const pluginLauncherProgram = [
    "const {spawnSync}=require('node:child_process');",
    `const r=spawnSync(process.execPath,['-e',${JSON.stringify(nodeReplProgram)}],{encoding:'utf8',env:process.env});`,
    "process.stdout.write(r.stdout ?? '');",
    "process.stderr.write(r.stderr ?? '');",
    "process.exit(r.status ?? 1);",
  ].join("");
  const codexProgram = [
    "const {spawnSync}=require('node:child_process');",
    `const r=spawnSync(process.execPath,['-e',${JSON.stringify(pluginLauncherProgram)}],{encoding:'utf8',env:process.env});`,
    "process.stdout.write(r.stdout ?? '');",
    "process.stderr.write(r.stderr ?? '');",
    "process.exit(r.status ?? 1);",
  ].join("");
  const chatGptProgram = [
    "const {spawnSync}=require('node:child_process');",
    `const r=spawnSync(${JSON.stringify(codex)},['-e',${JSON.stringify(codexProgram)}],{encoding:'utf8',env:process.env});`,
    "process.stdout.write(r.stdout ?? '');",
    "process.stderr.write(r.stderr ?? '');",
    "process.exit(r.status ?? 1);",
  ].join("");
  const wrapSpawnProgram = (executable, args) => [
    "const {spawnSync}=require('node:child_process');",
    `const r=spawnSync(${JSON.stringify(executable)},${JSON.stringify(args)},{encoding:'utf8',env:process.env});`,
    "process.stdout.write(r.stdout ?? '');",
    "process.stderr.write(r.stderr ?? '');",
    "process.exit(r.status ?? 1);",
  ].join("");
  let beyondBoundProgram = wrapSpawnProgram(launcher, []);
  for (let depth = 0; depth < 8; depth += 1) {
    beyondBoundProgram = wrapSpawnProgram(nodeExecutable, ["-e", beyondBoundProgram]);
  }

  assert.equal(
    execFileSync(chatGpt, ["-e", chatGptProgram], {
      encoding: "utf8",
      env: launcherEnv,
    }).trim(),
    "app:mcp",
  );
  assert.equal(
    execFileSync(nodeExecutable, ["-e", beyondBoundProgram], {
      encoding: "utf8",
      env: launcherEnv,
    }).trim(),
    "cached:mcp",
  );
});

test("computer-use-linux gates every headed mutation on the global UI lease", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/server.rs"),
    "utf8",
  );
  for (const tool of [
    "activate_window",
    "screenshot",
    "click",
    "perform_action",
    "set_value",
    "insert_text_transaction",
    "scroll",
    "drag",
    "press_key",
    "submit_text_transaction",
    "move_window",
    "resize_window",
  ]) {
    const start = source.indexOf(`async fn ${tool}(`);
    const end = source.indexOf("\n    #[tool(", start + 1);
    assert.notEqual(start, -1, `missing headed tool ${tool}`);
    const block = source.slice(start, end === -1 ? source.length : end);
    assert.match(
      block,
      /lease_action_guard|lease_guard_message|ui_lease\s*\.\s*operation_guard\(\)/,
      `${tool} must require the global UI lease`,
    );
  }
  assert.match(source, /name = "acquire_ui_lease"/);
  assert.match(source, /name = "release_ui_lease"/);
  assert.match(source, /name = "resume_ui_after_human_control"/);
  assert.match(source, /owning backend checks automatically every five seconds/);
  assert.match(source, /Keep waiting without a task reply/);
  assert.doesNotMatch(source, /Stop polling no later than five minutes after the pause was first observed/);
  assert.match(source, /do not ask the user to type resumed or reply in the task/);
  assert.match(source, /ui_lease_status alone observes state and does not consume the decision/);
  assert.match(source, /acquire one fresh UI lease, release it, rediscover desktop state/);
  assert.match(source, /allowed_lease_purposes\(action\)/);
  assert.match(source, /point_inside_capture_rect/);
  const mainSource = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/cli.rs"),
    "utf8",
  );
  assert.match(mainSource, /fn ensure_direct_community_parent_for_appshot\(\)/);
  assert.match(mainSource, /fn ensure_packaged_appshot_entry\(/);
  assert.match(mainSource, /metadata\.uid\(\) == 0 && metadata\.permissions\(\)\.mode\(\) & 0o022 == 0/);
  assert.match(mainSource, /helper_executable\.starts_with\(&resources_dir\)/);
  assert.match(mainSource, /parent_executable == expected_executable/);
  assert.match(mainSource, /parent_executable_metadata\.dev\(\) == expected_metadata\.dev\(\)/);
  assert.match(mainSource, /parent_executable_metadata\.ino\(\) == expected_metadata\.ino\(\)/);
  assert.ok(
    mainSource.indexOf("ensure_direct_community_parent_for_appshot()?") <
      mainSource.indexOf("server::capture_appshot_window"),
    "private AppShot capture must authenticate the direct Community parent first",
  );
  const appshotCloseStart = source.indexOf("async fn close_lease(&mut self");
  const appshotCloseEnd = source.indexOf(
    "pub async fn capture_appshot_window",
    appshotCloseStart,
  );
  assert.notEqual(appshotCloseStart, -1);
  assert.notEqual(appshotCloseEnd, -1);
  const appshotClose = source.slice(appshotCloseStart, appshotCloseEnd);
  assert.ok(
    appshotClose.indexOf("drop(self.operation_guard.take())") <
      appshotClose.indexOf("human_input_monitor_transition_lock"),
    "AppShot cleanup must release the operation guard before taking the monitor transition lock",
  );
  const gnomeBackend = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/windowing/backends/gnome.rs"),
    "utf8",
  );
  assert.match(gnomeBackend, /GetNameOwner/);
  assert.match(gnomeBackend, /org\.gnome\.Shell/);
  assert.match(gnomeBackend, /extension_owner_matches_shell/);
  assert.doesNotMatch(
    gnomeBackend.slice(
      gnomeBackend.indexOf("pub async fn list_extension_windows"),
      gnomeBackend.indexOf("pub(crate) async fn focus_app"),
    ),
    /sort_by_key/,
  );
  const gnomeExtension = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/gnome-shell-extension/extension.js"),
    "utf8",
  );
  assert.match(gnomeExtension, /global\.get_window_actors\(\)/);
});

test("GNOME refreshes the physical pointer baseline at the lease boundary", () => {
  const extension = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/gnome-shell-extension/extension.js"),
    "utf8",
  );
  const stateStart = extension.indexOf("GetActivityStateAsync(");
  const leaseStart = extension.indexOf("BeginInputLeaseAsync(", stateStart);
  const leaseEnd = extension.indexOf("EndInputLeaseAsync(", leaseStart);
  assert.notEqual(stateStart, -1);
  assert.notEqual(leaseStart, -1);
  assert.notEqual(leaseEnd, -1);

  const stateBlock = extension.slice(stateStart, leaseStart);
  const statePointerRefresh = stateBlock.indexOf("this._pollPointerPosition();");
  const stateRead = stateBlock.indexOf("this._activityPolicy.publicState(");
  assert.notEqual(statePointerRefresh, -1);
  assert.notEqual(stateRead, -1);
  assert.ok(
    statePointerRefresh < stateRead,
    "activity reads must refresh the compositor pointer before reporting it",
  );

  const leaseBlock = extension.slice(leaseStart, leaseEnd);
  const leasePointerRefresh = leaseBlock.indexOf("if (!this._pollPointerPosition())");
  const leaseBind = leaseBlock.indexOf("this._activityPolicy.beginInputLease(");
  assert.notEqual(leasePointerRefresh, -1);
  assert.notEqual(leaseBind, -1);
  assert.ok(
    leasePointerRefresh < leaseBind,
    "lease acquisition must refresh the compositor pointer before binding ownership",
  );
  assert.match(leaseBlock, /Input lease rejected because pointer state is unavailable/);

  const pollStart = extension.indexOf("_pollPointerPosition() {");
  const pollEnd = extension.indexOf("_scheduleExpectationTimeout()", pollStart);
  assert.notEqual(pollStart, -1);
  assert.notEqual(pollEnd, -1);
  const pollBlock = extension.slice(pollStart, pollEnd);
  assert.match(pollBlock, /return true;/);
  assert.match(pollBlock, /catch \(_\) \{\s*return false;/);
});

test("computer-use-linux removes autonomous global text and submit backends", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/server.rs"),
    "utf8",
  );
  const typeStart = source.indexOf("async fn type_text(");
  const typeEnd = source.indexOf("\n    #[tool(", typeStart + 1);
  const typeBlock = source.slice(typeStart, typeEnd);
  assert.match(typeBlock, /Autonomous global text typing is disabled/);
  assert.doesNotMatch(
    typeBlock,
    /run_ydotool|run_xdotool|kde_set_clipboard|press_keycode_chord|type_text_with_keysyms|focus_window_target/,
  );
  const pressStart = source.indexOf("async fn press_key(");
  const pressEnd = source.indexOf("\n    #[tool(", pressStart + 1);
  const pressBlock = source.slice(pressStart, pressEnd);
  assert.ok(pressBlock.indexOf("if chord_key == 28") < pressBlock.indexOf("ensure_portal_keyboard_session"));
  const pasteGuard = pressBlock.indexOf("if is_clipboard_paste_chord(");
  assert.ok(pasteGuard >= 0 && pasteGuard < pressBlock.indexOf("ensure_portal_keyboard_session"));
  assert.doesNotMatch(pressBlock, /run_ydotool|run_xdotool|focus_window_target/);

  const submitStart = source.indexOf("async fn submit_text_transaction(");
  const submitEnd = source.indexOf("\n    #[tool(", submitStart + 1);
  const submitBlock = source.slice(submitStart, submitEnd);
  for (const required of [
    "snapshot_tree_for_exact_pid",
    "resolve_submit_text_anchor",
    "resolve_dynamic_submit",
    "validate_submit_text_final_recheck",
    "verify_window_target_focused",
    "invoke_accessibility_action",
  ]) {
    assert.match(submitBlock, new RegExp(required));
  }
  assert.doesNotMatch(submitBlock, /focus_window_target|type_text|press_keycode_chord/);
  assert.match(source, /current Chromium\/Electron composers do not expose that interface/);
  assert.match(source, /Chromium and Electron expose an editable state but not AT-SPI EditableText/);
  assert.match(source, /fresh_task_bootstrap mode remains present only for staged compatibility[^\n]+unreachable on current Chromium\/Electron composers/);
  assert.match(source, /Renderer accessibility alone is insufficient for semantic submit transactions/);
  assert.match(source, /meta: Meta/);
  assert.match(source, /fresh_task_bootstrap/);
  assert.match(source, /request_thread_id\(&meta\)/);
  assert.match(source, /redact_desktop_context_markers/);
  assert.match(source, /stable_created_thread_id/);
  assert.match(source, /DesktopContextBounds::from_window_bounds/);
  const desktopContextSource = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/desktop_context.rs"),
    "utf8",
  );
  assert.match(desktopContextSource, /CONTEXT_CURSOR_DOMAIN_V2/);
  assert.match(desktopContextSource, /marker_name\.len\(\) as u64\)\.to_be_bytes\(\)/);
  assert.match(desktopContextSource, /bounds\.x\.to_be_bytes\(\)/);
  const productionSource = source.slice(0, source.indexOf("#[cfg(test)]"));
  assert.doesNotMatch(productionSource, /expected_thread_id/);
});

test("computer-use-linux native takeover decision has no setter or CLI bypass", () => {
  const extension = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/gnome-shell-extension/extension.js"),
    "utf8",
  );
  const activityPolicy = fs.readFileSync(
    path.resolve(
      __dirname,
      "../../computer-use-linux/gnome-shell-extension/activity-policy.mjs",
    ),
    "utf8",
  );
  const pauseStore = fs.readFileSync(
    path.resolve(
      __dirname,
      "../../computer-use-linux/gnome-shell-extension/pause-store.mjs",
    ),
    "utf8",
  );
  for (const method of [
    "GetActivityState",
    "BeginInputLease",
    "EndInputLease",
    "ArmExpectedPointerSequence",
    "PresentHumanControlNotification",
    "ConsumeHumanControlDecision",
  ]) {
    assert.match(extension, new RegExp(`<method name="${method}">`));
  }
  assert.doesNotMatch(extension, /SetHumanControlDecision|AcknowledgeHumanControl|ClearHumanControl/);
  assert.match(extension, /mutationEligibility/);
  assert.match(extension, /invocation\.get_sender\(\)/);
  assert.match(extension, /callerIsAlive/);
  assert.match(pauseStore, /Gio\.Credentials\.new\(\)\.get_unix_user\(\)/);
  assert.doesNotMatch(`${extension}\n${pauseStore}`, /GLib\.get_user_id\(/);
  assert.match(activityPolicy, /caller_authority_bound/);
  assert.match(activityPolicy, /pending\?\.decision === 'resume'/);
  assert.match(extension, /You have control\. Select Resume Computer Use/);
  assert.match(extension, /focus_expectation/);
  assert.match(pauseStore, /computer-use-ui\.pause\.json/);

  const gnomeBackend = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/windowing/backends/gnome.rs"),
    "utf8",
  );
  assert.match(gnomeBackend, /static EXTENSION_CONNECTION: OnceCell/);
  assert.match(
    gnomeBackend,
    /verified_extension_proxy\(connection[^]*let owner = verified_extension_owner\(connection\)\.await\?;\s*Proxy::new\(\s*connection,\s*owner,\s*GNOME_SHELL_EXTENSION_OBJECT_PATH/,
  );
  assert.match(gnomeBackend, /ensure_extension_owner_matches_shell\(extension_owner\.as_str\(\), shell_owner\.as_str\(\)\)\?/);
  assert.match(gnomeBackend, /caller_authority_bound: bool/);
  assert.match(gnomeBackend, /capture_extension_screenshot/);

  const screenshotBackend = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/screenshot.rs"),
    "utf8",
  );
  const extensionCaptureStart = screenshotBackend.indexOf(
    "async fn capture_with_gnome_extension()",
  );
  const extensionCaptureEnd = screenshotBackend.indexOf(
    "\nasync fn ",
    extensionCaptureStart + 1,
  );
  const extensionCaptureBlock = screenshotBackend.slice(
    extensionCaptureStart,
    extensionCaptureEnd,
  );
  assert.match(extensionCaptureBlock, /capture_extension_screenshot/);
  assert.doesNotMatch(extensionCaptureBlock, /Connection::session|DBUS_SERVICE|Proxy::new/);

  const diagnostics = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/diagnostics.rs"),
    "utf8",
  );
  assert.match(diagnostics, /check_from_backend_probe\(&probe_extension_screenshot\(\)\)/);

  const lease = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/ui_lease.rs"),
    "utf8",
  );
  assert.match(lease, /enum UiLeasePurpose/);
  assert.match(lease, /computer-use-ui\.pause\.json/);
  assert.doesNotMatch(lease, /read_line\(|stdin\(|\/dev\/tty|recovery phrase/i);

  const capabilityStart = diagnostics.indexOf("fn capability_map_with_portal_keyboard(");
  const capabilityEnd = diagnostics.indexOf("\nfn ", capabilityStart + 1);
  const capabilityBlock = diagnostics.slice(capabilityStart, capabilityEnd);
  assert.match(capabilityBlock, /protected_abs_pointer/);
  assert.match(capabilityBlock, /portal_keyboard/);
  assert.doesNotMatch(capabilityBlock, /input_backends\.push\("(?:xdotool|ydotool|portal)"/);
});

test("an orphaned takeover latch is released only by the cleared pause tombstone", () => {
  const activityPolicy = fs.readFileSync(
    path.resolve(
      __dirname,
      "../../computer-use-linux/gnome-shell-extension/activity-policy.mjs",
    ),
    "utf8",
  );
  const pauseStore = fs.readFileSync(
    path.resolve(
      __dirname,
      "../../computer-use-linux/gnome-shell-extension/pause-store.mjs",
    ),
    "utf8",
  );
  const extension = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/gnome-shell-extension/extension.js"),
    "utf8",
  );
  assert.match(pauseStore, /computer-use-ui\.pause\.cleared\.json/);
  assert.match(pauseStore, /loadClearedPauseRecord/);
  assert.match(extension, /loadClearedPauseRecord/);
  assert.match(activityPolicy, /_reconcileOrphanedTakeover/);
  assert.match(activityPolicy, /cleared\.pause_id !== this\._pauseId/);
  assert.match(activityPolicy, /_pausePathBlocksInput\(\)/);
  // The tombstone is on-disk evidence, never a caller-supplied decision, so
  // the release must not add a new D-Bus entry point.
  assert.doesNotMatch(`${extension}\n${activityPolicy}`, /SetHumanControlDecision|AcknowledgeHumanControl|ClearHumanControl/);
});

test("staging extends the hidden unified plugin and invalidates the browser-only cache", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-linux-stage-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const installDir = path.join(workspace, "app");
  const target = path.join(installDir, "resources/plugins/openai-bundled/plugins/unified-computer-use");
  const settingsTarget = path.join(target, "../computer-use");
  const marketplacePath = path.join(target, "../../.agents/plugins/marketplace.json");
  fs.mkdirSync(path.dirname(marketplacePath), { recursive: true });
  const marketplace = JSON.stringify({ plugins: [{ name: "unified-computer-use" }, { name: "browser" }] });
  fs.writeFileSync(marketplacePath, marketplace);
  fs.mkdirSync(path.join(target, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(target, ".codex-plugin"));
  fs.writeFileSync(path.join(target, ".codex-plugin/plugin.json"), JSON.stringify({ name: "unified-computer-use", version: "26.908.31748", mcpServers: "./.mcp.json" }));
  fs.writeFileSync(path.join(target, ".mcp.json"), JSON.stringify({ mcpServers: { cua_repl: { command: "node", args: [], enabled: false } } }));
  const banner = path.join(installDir, "resources/cua_node/lib/node_modules/@oai/cua-repl/instructions/banner.js");
  fs.mkdirSync(path.dirname(banner), { recursive: true });
  fs.writeFileSync(banner, 'await import("@oai/cua/tinyskyAlt");\n');
  const backend = path.join(workspace, "backend");
  fs.writeFileSync(backend, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env = { ...process.env, SCRIPT_DIR: path.resolve(__dirname, "../.."), INSTALL_DIR: installDir,
    CODEX_COMPUTER_USE_BINARY_SOURCE: backend, CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE: backend, CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE: backend };
  const stage = () => execFileSync("bash", [path.join(__dirname, "stage.sh")], { env, stdio: "pipe" });
  const mcpPath = path.join(target, ".mcp.json");
  const originalMcp = fs.readFileSync(mcpPath, "utf8");
  const originalManifest = fs.readFileSync(path.join(target, ".codex-plugin/plugin.json"), "utf8");
  assert.throws(() => execFileSync("bash", [path.join(__dirname, "stage.sh")], {
    env: { ...env, CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE: path.join(workspace, "missing-indicator") },
    stdio: "pipe",
  }), /activity indicator is missing/);
  assert.equal(fs.readFileSync(mcpPath, "utf8"), originalMcp);
  assert.equal(fs.readFileSync(path.join(target, ".codex-plugin/plugin.json"), "utf8"), originalManifest);
  assert.equal(fs.readFileSync(marketplacePath, "utf8"), marketplace);
  assert.equal(fs.existsSync(path.join(target, "scripts/native-client.mjs")), false);
  for (const invalid of [
    originalMcp.replace('"command":"node"', '"command":"changed"'),
    originalMcp.replace('"args":[]', '"args":["changed"]'),
    originalMcp.replace('"enabled":false', '"enabled":true'),
  ]) {
    fs.writeFileSync(mcpPath, invalid);
    assert.throws(stage, /unified.*contract/i);
    assert.equal(fs.readFileSync(mcpPath, "utf8"), invalid);
    assert.equal(fs.readFileSync(path.join(target, ".codex-plugin/plugin.json"), "utf8"), originalManifest);
    assert.equal(fs.readFileSync(marketplacePath, "utf8"), marketplace);
    assert.equal(fs.existsSync(path.join(target, "scripts/native-client.mjs")), false);
    assert.equal(fs.existsSync(path.join(target, "scripts/native-service.mjs")), false);
  }
  fs.writeFileSync(mcpPath, originalMcp);
  for (const changedBanner of ['await import("@oai/cua/new-setup");\n', 'await import("@oai/cua/tinyskyAlt");\nsetup();\n', null]) {
    if (changedBanner === null) fs.rmSync(banner);
    else fs.writeFileSync(banner, changedBanner);
    assert.throws(stage, /unified.*contract/i);
    assert.equal(fs.readFileSync(path.join(target, ".codex-plugin/plugin.json"), "utf8"), originalManifest);
    assert.equal(fs.readFileSync(marketplacePath, "utf8"), marketplace);
    assert.equal(fs.existsSync(path.join(target, "scripts/native-client.mjs")), false);
  }
  fs.writeFileSync(banner, 'await import("@oai/cua/tinyskyAlt");\n');
  const { pinNativeRuntimeGeneration } = require("./runtime-generation.js");
  const { pathToFileURL } = require("node:url");
  const fixtureHome = path.join(workspace, "home");
  const cache = path.join(fixtureHome, "plugins/cache/openai-bundled/unified-computer-use");
  const oldCache = path.join(cache, "26.908.31748-linux-native.13");
  fs.mkdirSync(path.join(oldCache, "scripts"), { recursive: true });
  for (const name of ["native-client.mjs", "native-service.mjs", "native-protocol.mjs"]) {
    fs.copyFileSync(path.join(__dirname, name), path.join(oldCache, "scripts", name));
  }
  const oldClient = path.join(oldCache, "scripts/native-client.mjs");
  fs.appendFileSync(oldClient, "\n// Distinguishable bytes from a previously cached generation.\n");
  const oldBytes = fs.readFileSync(oldClient);
  const oldGeneration = pinNativeRuntimeGeneration(oldCache);
  stage();
  assert.ok(fs.existsSync(path.join(target, "bin/codex-computer-use-indicator")));
  assert.notEqual(fs.statSync(path.join(target, "bin/codex-computer-use-indicator")).mode & 0o111, 0);
  assert.equal(fs.readFileSync(path.join(target, "bin/codex-computer-use-indicator"), "utf8"), fs.readFileSync(backend, "utf8"));
  const version = JSON.parse(fs.readFileSync(path.join(target, ".codex-plugin/plugin.json"))).version;
  // Emulate upstream's version-keyed materialization: an existing cache wins.
  // The real staging manifest and runtime pin helper must select fresh bytes.
  const selectedCache = path.join(cache, version);
  if (!fs.existsSync(selectedCache)) fs.cpSync(target, selectedCache, { recursive: true });
  const newGeneration = pinNativeRuntimeGeneration(selectedCache);
  assert.notEqual(newGeneration, oldGeneration, "same-upstream staging must not reuse the previous cached client");
  assert.equal(version, "26.908.31748-linux-native.15");
  assert.deepEqual(fs.readFileSync(path.join(newGeneration, "scripts/native-client.mjs")),
    fs.readFileSync(path.join(__dirname, "native-client.mjs")));
  fs.rmSync(oldCache, { recursive: true });
  assert.deepEqual(fs.readFileSync(path.join(oldGeneration, "scripts/native-client.mjs")), oldBytes);
  for (const generation of [oldGeneration, newGeneration]) {
    assert.equal(typeof (await import(pathToFileURL(path.join(generation, "scripts/native-client.mjs")))).installLinuxComputerUse, "function");
    assert.equal(typeof (await import(pathToFileURL(path.join(generation, "scripts/native-service.mjs")))).handleRpc, "function");
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(marketplacePath)).plugins.map(p => p.name), ["unified-computer-use", "browser", "computer-use"]);
  const settingsManifest = JSON.parse(fs.readFileSync(path.join(target, "../computer-use/.codex-plugin/plugin.json")));
  assert.equal(settingsManifest.mcpServers, undefined);
  assert.equal(fs.existsSync(path.join(target, "../computer-use/.mcp.json")), false);
  assert.equal(fs.existsSync(path.join(target, "../computer-use/bin/codex-computer-use-linux")), false);
  assert.equal(fs.existsSync(path.join(target, "scripts/native-client.mjs")), true);
  const coordinationSkillPath = path.join(
    settingsTarget,
    "skills/desktop-task-coordination/SKILL.md",
  );
  assert.equal(fs.existsSync(coordinationSkillPath), true);
  assert.equal(
    fs.readFileSync(coordinationSkillPath, "utf8"),
    fs.readFileSync(path.resolve(__dirname, "../../plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md"), "utf8"),
  );
  assert.equal(fs.existsSync(path.join(settingsTarget, "assets/app-icon.png")), true);
  const stagedLauncher = path.join(target, "bin/codex-computer-use-mcp");
  assert.equal(fs.existsSync(stagedLauncher), true);
  assert.notEqual(fs.statSync(stagedLauncher).mode & 0o111, 0);
  const coordinationSkill = fs.readFileSync(
    coordinationSkillPath,
    "utf8",
  );
  const coordinationReferencesDir = path.join(
    installDir,
    "resources/plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references",
  );
  const nativeTasksReference = fs.readFileSync(
    path.join(coordinationReferencesDir, "native-tasks.md"),
    "utf8",
  );
  const legacyTasksReference = fs.readFileSync(
    path.join(coordinationReferencesDir, "legacy-tasks.md"),
    "utf8",
  );
  const taskTerminalsReference = fs.readFileSync(
    path.join(coordinationReferencesDir, "task-terminals.md"),
    "utf8",
  );
  const headedUiReference = fs.readFileSync(
    path.join(coordinationReferencesDir, "headed-ui.md"),
    "utf8",
  );
  const nativeUiNavigationReference = fs.readFileSync(
    path.join(coordinationReferencesDir, "native-ui-navigation.md"),
    "utf8",
  );
  for (const requiredTerminalOperation of [
    "get_desktop_context",
    "list_thread_terminals",
    "create_thread_terminal",
    "show_thread_terminal",
    "read_thread_terminal_by_id",
    "wait_thread_terminal",
    "stage_thread_terminal_input",
    "submit_thread_terminal_input",
    "close_thread_terminal",
  ]) {
    assert.equal(taskTerminalsReference.includes(`\`${requiredTerminalOperation}\``), true);
  }
  for (const nativeTaskOperation of [
    "list_threads",
    "read_thread",
    "wait_threads",
    "create_thread",
    "fork_thread",
    "send_message_to_thread",
    "get_handoff_status",
    "handoff_thread",
    "set_thread_title",
    "set_thread_pinned",
    "set_thread_archived",
    "navigate_to_codex_page",
  ]) {
    assert.equal(nativeTasksReference.includes(`\`${nativeTaskOperation}\``), true);
  }
  assert.match(
    coordinationSkill,
    /Do not infer them from an\s+installed package, feature flag, app name, another task, a previous turn, or\s+this skill being present/,
  );
  assert.match(
    coordinationSkill,
    /If a required group is incomplete,[\s\S]*replan through another\s+complete authorized route or stop/,
  );
  assert.match(
    coordinationSkill,
    /App-native task and terminal inventories are fixed when a task starts\.[\s\S]*does not retrofit new native operations/,
  );
  assert.match(
    coordinationSkill,
    /Use the capabilities actually callable in this task/,
  );
  assert.match(
    coordinationSkill,
    /\[Native Codex UI navigation\]\(references\/native-ui-navigation\.md\)/,
  );
  assert.match(coordinationSkill, /Tool\s+availability grants capability, not\s*authority\./);
  assert.match(coordinationSkill, /Design The Completion Plan/);
  assert.match(coordinationSkill, /Prefer an exact app-native operation/);
  assert.match(coordinationSkill, /Use\s+`automation_update`/);
  assert.match(coordinationSkill, /Composer affordances such as an `@` picker or attachment entry do not prove a\s+callable task or capture plane/);
  assert.match(taskTerminalsReference, /Require `delivered=true`/);

  // The owner's visible-work defaults. Each of these was already the product
  // default and was still missed in practice, so the reference states them as
  // requirements and this pins the exact wording and the exact argument
  // values an agent has to use.
  const terminalProse = taskTerminalsReference.replace(/\s+/g, " ");
  assert.match(taskTerminalsReference, /^## Required Defaults For Visible Work$/m);
  assert.match(terminalProse, /These are requirements, not preferences/);
  assert.match(terminalProse, /Silence is not an exception/);
  // Headed by default: asking for a harness in a terminal is the instruction.
  assert.match(taskTerminalsReference, /^### An agent harness runs headed$/m);
  assert.match(terminalProse,
    /Asking for a harness in an integrated terminal is by itself the instruction to run it headed/);
  assert.match(terminalProse, /only when the request names that mode/);
  // "Side panel" is not an argument value; `right` is. Naming the mapping is
  // the whole point, since an agent cannot pass a value that does not exist.
  assert.match(taskTerminalsReference,
    /^### An integrated terminal opens in the side panel and stays visible$/m);
  assert.match(terminalProse, /The side panel is `panel: "right"`\. There is no `"side"` value/);
  assert.match(terminalProse, /Use `panel: "bottom"` only when the request names the bottom panel/);
  assert.match(terminalProse,
    /not choose it because a terminal conventionally sits at the bottom of an editor/);
  assert.match(terminalProse, /Keep the terminal open and visible for the rest of the task/);
  // A password is typed by the agent; only the secret is the owner's to enter,
  // and the handover must raise an alert rather than sit in chat.
  assert.match(taskTerminalsReference,
    /^### A command needing a password is typed by the agent, never by the owner$/m);
  assert.match(terminalProse, /Never hand the owner a command to copy and paste/);
  assert.match(terminalProse, /It must be the structured question tool/);
  assert.match(terminalProse, /A line of chat text asking for the password raises nothing/);
  assert.match(terminalProse, /the password is never something the agent supplies/);
  // The one place asking first is required rather than discouraged.
  assert.match(taskTerminalsReference,
    /^### A Codex worktree is not where headed harness work belongs$/m);
  assert.match(terminalProse, /Push back first/);
  assert.match(terminalProse, /A second confirmation from the owner is the answer/);
  assert.match(terminalProse, /Never press it for them/);

  // The router decides which reference is loaded, so the collision that sent a
  // native child-task request to ACP has to be resolvable before this
  // reference is open, and the defaults have to be discoverable from there.
  const coordinationProse = coordinationSkill.replace(/\s+/g, " ");
  assert.match(coordinationSkill, /^## Name The Object Before Routing$/m);
  assert.match(coordinationProse, /An unqualified request resolves to the native object/);
  assert.match(coordinationProse, /"Create two child tasks" means `create_thread`/);
  assert.match(coordinationProse,
    /Selected agents are capability, never evidence of what the user meant/);
  assert.match(coordinationProse, /Outside a substantial review, internal subagents require an explicit user request/);
  assert.match(coordinationProse, /never substitute internal subagents or ACP sessions/);
  assert.match(coordinationProse, /`spawn_agent` and similar internal delegation tools never satisfy a request/);
  assert.doesNotMatch(nativeTasksReference.replace(/\s+/g, " "),
    /use native subagents for internal delegation when that is the available and appropriate mechanism/);
  assert.match(nativeTasksReference.replace(/\s+/g, " "),
    /Outside a substantial review, internal delegation requires an explicit user request/);
  assert.match(coordinationProse, /Create native tasks one at a time/);
  assert.match(coordinationProse, /A failed response is not proof of a failed operation/);
  assert.match(coordinationProse, /Do not retry, fork, replace, rename, send a prompt, cancel, archive/);
  assert.match(nativeTasksReference.replace(/\s+/g, " "), /An unresolved attempt reserves its slot/);
  assert.match(nativeTasksReference.replace(/\s+/g, " "), /A fork creates another task/);
  assert.match(legacyTasksReference.replace(/\s+/g, " "), /A native creation error does not unlock legacy fallback/);
  assert.match(coordinationProse, /an agent harness runs headed/);
  assert.match(coordinationProse, /the side panel \(`panel: "right"`\)/);
  assert.match(coordinationProse, /those defaults are requirements, not suggestions/);
  assert.match(taskTerminalsReference, /Maintain a local\s+control set from the terminal IDs returned by your own create calls/);
  assert.match(taskTerminalsReference, /set\s+`allow_output_change=true`/);
  assert.match(taskTerminalsReference, /two consecutive\s+750 ms `changed=false` waits/);
  assert.match(taskTerminalsReference, /within one 30-second\s+total deadline/);
  assert.match(taskTerminalsReference, /perform at most one new bounded quiet cycle and restage/);
  assert.match(taskTerminalsReference, /long-initializing alternate-screen TUI/);
  assert.match(taskTerminalsReference, /bounded 120-second readiness budget/);
  assert.match(taskTerminalsReference, /positive prompt-ready TUI evidence/);
  assert.match(
    taskTerminalsReference,
    /specialized harness contract may instead define a public composite/,
  );
  assert.match(
    taskTerminalsReference,
    /decorative\s+footer omitted by the copied VT stream is then a projection limitation/,
  );
  assert.match(
    headedUiReference,
    /Complete broad tree and target discovery before acquiring the shared UI\s+lease/,
  );
  assert.match(
    headedUiReference,
    /Treat `expires_at_ms` as a hard action deadline/,
  );
  assert.match(headedUiReference, /^## Read-Only Contract Preflight$/m);
  assert.match(
    headedUiReference,
    /Generic documentation is a routing hint, not proof that an\s+operation is bridged by this installed runtime/,
  );
  assert.match(
    headedUiReference,
    /Treat `bridge closed; not replayed` after a restart as stale transport/,
  );
  assert.match(
    headedUiReference,
    /current Linux wrapper exposes `listWindows` as an exact alias of\s+`listApps`/,
  );
  assert.match(
    headedUiReference,
    /confirm that the editor exposes AT-SPI `EditableText`/,
  );
  assert.match(
    headedUiReference,
    /Chromium and Electron editors in the current build do not expose AT-SPI\s+`EditableText`/,
  );
  assert.match(
    headedUiReference,
    /Owner-panel fields are never headed-submission targets/,
  );
  assert.match(
    headedUiReference,
    /A\s+`toggle button` whose name is a status sentence is a disclosure control,\s+not a submit action/,
  );
  assert.match(
    headedUiReference,
    /capture\s+the returned lease ID, and keep recheck, action, result inspection, and\s+release in one composed invocation/,
  );
  assert.match(
    headedUiReference,
    /classify it before another action as caller-contract error,\s+expected stale transport, correct fail-closed behavior, surface-contract\s+mismatch, or product defect/,
  );
  assert.match(
    headedUiReference,
    /Before entering a passive wait, starting a non-UI diagnostic that may hide\s+progress for more than a brief interval, or handing off a headed-UI blocker/,
  );
  assert.match(
    headedUiReference,
    /leave the exact owning Community task visible so the user can see current\s+commentary and any requested action/,
  );
  assert.match(
    headedUiReference,
    /Do not leave a\s+terminal or unrelated window foregrounded merely because diagnosis moved to a\s+shell/,
  );
  assert.match(
    headedUiReference,
    /A focus\s+change observed while no protected action or lease is active is owner\s+navigation, not a task failure/,
  );
  assert.match(
    headedUiReference,
    /rediscover and return to the last exact verified app\s+and window through the supported short foreground lease/,
  );
  assert.match(
    headedUiReference,
    /A focus change during a protected action or an active\s+human-control pause still forbids reclamation until the native Resume decision\s+is consumed/,
  );
  assert.match(headedUiReference, /only consumes the one-time decision created\s+inside the\s+native Resume callback/);
  assert.match(headedUiReference, /Calling it cannot mint consent/);
  assert.match(headedUiReference, /without asking the user to reply in the task or\s+type `resumed`/);
  assert.match(headedUiReference, /Every five seconds, call `resume_ui_after_human_control`/);
  assert.match(headedUiReference, /continue waiting while the task remains active/);
  assert.doesNotMatch(headedUiReference, /Stop polling no later than five minutes/);
  assert.match(headedUiReference, /`ui_lease_status` alone observes\s+state but does not consume the decision/);
  assert.match(headedUiReference, /previous D-Bus caller is\s+proven dead/);
  assert.match(headedUiReference, /already-consumed exact native Resume authorization/);
  assert.match(headedUiReference, /`reconciliation_required` status/);
  assert.match(
    nativeUiNavigationReference,
    /Require `status_code=ready`, `matches_caller=true`, and the exact caller task\s+as `visible_thread_id`/,
  );
  assert.match(
    nativeUiNavigationReference,
    /Rebuild the accessibility tree after every action/,
  );
  assert.match(
    nativeUiNavigationReference,
    /An action returning success proves only that its accessibility action was\s+invoked/,
  );
  assert.match(
    nativeUiNavigationReference,
    /A destination control does not have to exist in the source tree/,
  );
  assert.match(
    nativeUiNavigationReference,
    /`Settings Ctrl\+,`\s+normalizes to `Settings` for comparison/,
  );
  assert.match(
    nativeUiNavigationReference,
    /Never use substring, prefix, case-folded, edit-distance, or visual similarity/,
  );
  assert.match(
    nativeUiNavigationReference,
    /`available`, not held by this process, and\s+`pause=null` proves only that no lease or pause remains/,
  );
  assert.match(
    nativeUiNavigationReference,
    /browser location such as `\/index\.html` need not expose the in-memory route/,
  );
  assert.match(
    nativeUiNavigationReference,
    /If destination identity becomes `other`, null, mismatched, or ambiguous, do not\s+click Back blindly/,
  );
  assert.match(
    coordinationSkill,
    /When\s+`create_thread`, `get_created_threads`, `send_message_to_thread`,\s+`read_thread`, and `wait_threads` are all live, use that native plane\s+unconditionally/,
  );
  assert.match(
    coordinationSkill,
    /`bootstrap_legacy_thread`, `continue_legacy_thread`,\s+`read_legacy_thread`, and `wait_legacy_thread`/,
  );
  const featureReadme = fs.readFileSync(path.join(__dirname, "README.md"), "utf8");
  assert.match(featureReadme, /checks for the native decision every five\s+seconds/);
  assert.match(featureReadme, /Keep waiting while the task remains active/);
  assert.doesNotMatch(featureReadme, /Polling stops no later than five minutes/);
  assert.match(featureReadme, /must not ask the user to type `resumed` or send another task message/);
  assert.match(featureReadme, /`ui_lease_status` observes the pause but does not consume the native decision/);
  const nativeClientSource = fs.readFileSync(
    path.join(__dirname, "native-client.mjs"),
    "utf8",
  );
  assert.match(nativeClientSource, /call cua\.resume_ui_after_human_control\(\) through the owning backend every five seconds/);
  assert.match(nativeClientSource, /Keep waiting after Keep control or no decision/);
  assert.doesNotMatch(nativeClientSource, /Stop polling no later than five minutes/);
  assert.doesNotMatch(nativeClientSource, /is terminal until the user acts/);
  assert.match(nativeClientSource, /Do not ask the user to type resumed or reply in the task/);
  assert.match(nativeClientSource, /cua\.ui_lease_status\(\) observes state but does not consume the decision/);
  assert.match(nativeClientSource, /acquire exactly one fresh lease to reconcile the native latch/);
  assert.match(featureReadme, /fsyncs\s+a `dispatching` reservation before Electron can create/);
  assert.match(featureReadme, /`disposition=reused` and\s+`prompt_dispatched=false`/);
  assert.match(legacyTasksReference, /`disposition=reused` and `prompt_dispatched=false`/);
  assert.match(legacyTasksReference, /remain valid while another task or app is visible/);
  assert.match(legacyTasksReference, /`pending_confirmation` means the newly supplied prompt was not sent/);
  assert.match(legacyTasksReference, /`completed` is settled only when the same post-wait\/read snapshot contains a\s+non-empty final assistant result/);
  assert.match(legacyTasksReference, /Never overlap Read, Wait, Continue, Unarchive, Recovery, or Bootstrap calls/);
  assert.match(legacyTasksReference, /lagging empty persisted items\s+remain readable/);
  assert.match(nativeTasksReference, /newly continued turn may also transiently\s+report `completed` before a readable assistant result is materialized/);
  assert.match(legacyTasksReference, /Do not retry, create a replacement, adopt a\s+recent task, use headed UI, ask the child to call back/);
  assert.match(legacyTasksReference, /never instructs the child to send milestones\s+or a final packet back/);
  assert.match(nativeTasksReference, /up\s+to eight targets per call/);
  assert.match(nativeTasksReference, /Simultaneous completions are joined by the parent/);
  assert.match(nativeTasksReference, /Parent coordination is pull-based/);
  assert.match(nativeTasksReference, /workers do not\s+send unsolicited callbacks/);
  assert.match(nativeTasksReference, /Never put a return-message instruction in a child prompt/);
  assert.match(nativeTasksReference, /If the complete native plane is absent, return to the root route gate/);
  assert.match(nativeTasksReference, /\[fixed-inventory legacy compatibility\]\(legacy-tasks\.md\)/);
  assert.match(nativeTasksReference, /destination environment as part of the calling workflow's task\s+contract/);
  assert.match(nativeTasksReference, /generic Git-project Worktree default\s+does not override the selected workflow/);
  assert.match(nativeTasksReference, /verify its\s+reported working directory against the required checkout/);
  assert.match(nativeTasksReference, /Never\s+hide it by opening a terminal in a different checkout/);
  assert.match(taskTerminalsReference, /owning task's public working\s+directory matches the checkout selected by the calling workflow/);
  assert.match(taskTerminalsReference, /task in a Worktree must not open a terminal in the saved checkout/);
  assert.match(
    taskTerminalsReference,
    /After any declared activation seed and its public progress, a stable composer\s+prompt plus a model\/effort footer is one positive readiness form/,
  );
  assert.match(
    taskTerminalsReference,
    /completed or cleared integration progress/,
  );
  assert.match(taskTerminalsReference, /capture exactly one public resume\s+identifier/);
  assert.match(coordinationSkill, /Every `create_thread` or `send_message_to_thread` operation opens one unresolved/);
  assert.match(nativeTasksReference, /Every successful create or cross-task send opens one unresolved parent-owned\s+join obligation/);
  assert.match(nativeTasksReference, /Another prompt\s+is a new write, not a readback or recovery path/);
  assert.match(nativeTasksReference, /Avoid Reciprocal Peer Handshake Loops/);
  assert.match(nativeTasksReference, /one coordinator reads the exact members, records the role map/);
  assert.match(nativeTasksReference, /A destination turn ID is not a per-message delivery identity/);
  assert.match(nativeTasksReference, /do not request\s+more than ten/);
  assert.match(nativeTasksReference, /follow only that cursor until\s+`hasMore=false`/);
  assert.doesNotMatch(coordinationSkill, /shared headed UI\s+for exactly one fresh-task bootstrap/);
  assert.match(nativeTasksReference, /An in-progress turn may be returned[\s\S]*`items` array is still empty/);
  assert.match(nativeTasksReference, /does not prove the active user\s+message/);
  assert.match(nativeTasksReference, /preserve the exact target and cursor,[\s\S]*bounded `wait_threads` call/);
  assert.match(nativeTasksReference, /keep the claim `Pending Verification`/);
  assert.match(nativeTasksReference, /Do not bypass the structured boundary with private session files/);
  assert.match(
    nativeTasksReference,
    /probe must navigate to its own exact canonical task ID at the\s+start of that turn/,
  );
  assert.match(
    nativeTasksReference,
    /keep only that UI subcheck `Pending Verification`/,
  );
  assert.doesNotMatch(
    `${coordinationSkill}\n${nativeTasksReference}\n${legacyTasksReference}\n${taskTerminalsReference}\n${headedUiReference}\n${nativeUiNavigationReference}`,
    /\b(?:Grok|AGY|Antigravity)\b|\/proc\/|pidfd_getfd|ydotool/i,
  );
  const retiredSkillPath = path.join(
    settingsTarget,
    "skills",
    ["linux", "desktop", "coordination"].join("-"),
    "SKILL.md",
  );
  assert.equal(fs.existsSync(retiredSkillPath), false);
  assert.equal(fs.existsSync(path.join(target, "scripts/native-service.mjs")), true);
  assert.equal(fs.existsSync(path.join(target, "scripts/native-backend-service.mjs")), true);
  assert.equal(fs.existsSync(path.join(target, "scripts/native-protocol.mjs")), true);
  assert.equal(fs.existsSync(path.join(target, "scripts/bulk-text-staging.js")), true);
  assert.equal(fs.existsSync(path.join(target, "scripts/bulk-text-transaction.mjs")), true);
  assert.equal(fs.existsSync(path.join(target, "scripts/composer-transaction.mjs")), false);
  assert.equal(fs.readFileSync(path.join(target, "bin/codex-computer-use-linux"), "utf8"), fs.readFileSync(backend, "utf8"));
  const legacyMcp = path.join(target, "../computer-use/.mcp.json");
  fs.writeFileSync(legacyMcp, JSON.stringify({ mcpServers: { "computer-use": { command: "./bin/codex-computer-use-linux", args: ["mcp"] } } }));
  stage();
  assert.equal(fs.existsSync(legacyMcp), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, ".codex-plugin/plugin.json"))).version, version);
  const manifestPath = path.join(target, ".codex-plugin/plugin.json");
  const previousManifest = JSON.parse(fs.readFileSync(manifestPath));
  previousManifest.version = "26.901.41600-linux-native.1";
  fs.writeFileSync(manifestPath, JSON.stringify(previousManifest));
  stage();
  assert.equal(JSON.parse(fs.readFileSync(manifestPath)).version, "26.901.41600-linux-native.15");
  stage();
  assert.equal(JSON.parse(fs.readFileSync(manifestPath)).version, "26.901.41600-linux-native.15");
  fs.writeFileSync(mcpPath, "upstream drift");
  assert.throws(stage, /unified.*contract/i);
});

test("current host-platform contract enables Linux without dropping requirement gates", () => {
  const source = hostPlatformFixture();
  const patched = applyLinuxComputerUseHostPlatformPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /areRequirementsPending:L/);
  assert.match(patched, /isBrowserAndComputerUseAllowed:U/);
  assert.match(patched, /isHostCompatiblePlatform:"linux"===S\|\|"macOS"===S\|\|"windows"===S,/);
  assert.equal(matchesLinuxComputerUseHostPlatformContract(patched), true);
  assert.equal(applyLinuxComputerUseHostPlatformPatch(patched), patched);
  const run = (code, platform) => new Function("_", "L", "M", "T", "U", "x", "b", `${code};return E()`)(
    { V: () => ({ isLoading: false, platform }) }, false, true, true, true, false, true,
  );
  assert.equal(run(patched, "linux"), "available");
  assert.equal(run(source, "linux"), "unsupported-platform");
  assert.equal(run(patched, "freebsd"), "unsupported-platform");
});

test("retired host-platform contracts are rejected byte-identically", () => {
  for (const source of [
    // Missing requirement and policy inputs.
    hostPlatformFixture(undefined, "areRequiredFeaturesEnabled:M,enabled:T,isAnyFeatureLoading:x,isComputerUseGateEnabled:b,"),
    // Pre-rspack helper call and template-literal shapes.
    hostPlatformFixture("g(S)"),
    hostPlatformFixture().replace('windowType:"electron"', "windowType:`electron`"),
    // Not owned by the computer_use availability hook.
    hostPlatformFixture().replace('featureName:"computer_use"', 'featureName:"browser_use"'),
  ]) {
    assert.equal(matchesLinuxComputerUseHostPlatformContract(source), false, source);
    assert.equal(applyLinuxComputerUseHostPlatformPatch(source), source);
  }
});

test("malformed, duplicate, and mixed host-platform contracts are rejected byte-identically", () => {
  const patched = applyLinuxComputerUseHostPlatformPatch(hostPlatformFixture());
  for (const source of [
    hostPlatformFixture('"linux"===S||"macOS"===S||"windows"===P'),
    hostPlatformFixture('"linux"===S||"macOS"===S'),
    patched + patched,
    hostPlatformFixture() + patched,
  ]) {
    assert.equal(matchesLinuxComputerUseHostPlatformContract(source), false, source);
    assert.equal(applyLinuxComputerUseHostPlatformPatch(source), source);
  }
});

const nativeRegistration = '{...n.nc.computerUse,autoInstallOptOutKey:(0,n.sc)(n.nc.computerUse.name),isAvailable:({features:e,platform:t})=>("darwin"===t||"win32"===t)&&e.computerUse}';
const registrationFixture = `var kd=[${nativeRegistration}];`;

function evaluateNativeRegistration(source) {
  const n = {
    nc: { computerUse: { name: "computer-use", installWhenMissing: true, installWhenMissingRequiresOptIn: true } },
    sc: name => `auto-install-opt-out:${name}`,
  };
  return new Function("n", `${source};return kd`)(n);
}

test("current native registration enables Linux while preserving shared consent metadata", () => {
  const source = applyLinuxComputerUsePluginGatePatch(registrationFixture);
  const [native] = evaluateNativeRegistration(source);
  assert.equal(evaluateNativeRegistration(source).length, 1);
  for (const platform of ["linux", "darwin", "win32", "freebsd"]) {
    for (const computerUse of [false, true]) {
      const context = { platform, features: { computerUse } };
      assert.equal(
        native.isAvailable(context),
        computerUse && ["linux", "darwin", "win32"].includes(platform),
      );
    }
  }
  assert.equal(native.installWhenMissingRequiresOptIn, true);
  assert.equal(native.installWhenMissing, true);
  assert.equal(native.autoInstallOptOutKey, "auto-install-opt-out:computer-use");
  assert.equal(applyLinuxComputerUsePluginGatePatch(source), source);
});

test("native registration matching follows renamed aliases and preserves unrelated browser descriptors", () => {
  const browser = "{...n.nc.browser,isAvailable:({features:e})=>e.computerUse||e.externalBrowserUse}";
  const fixture = registrationFixture.replace("var kd=[", `var kd=[${browser},`).replaceAll("n.nc", "q.registry").replaceAll("n.sc", "q.optOut").replaceAll("features:e,platform:t", "features:flags,platform:os").replaceAll("===t", "===os").replaceAll("e.computerUse", "flags.computerUse");
  const result = applyLinuxComputerUsePluginGatePatch(fixture);
  assert.ok(result.includes('"linux"===os)&&flags.computerUse'));
  assert.ok(result.includes(browser.replaceAll("n.nc", "q.registry").replaceAll("e.computerUse", "flags.computerUse")));
});

for (const [name, fixture] of [
  ["duplicate native registration", registrationFixture.replace(nativeRegistration, `${nativeRegistration},${nativeRegistration}`)],
  ["mixed patched and original registration", registrationFixture + applyLinuxComputerUsePluginGatePatch(registrationFixture)],
  ["wrong opt-out reference", registrationFixture.replace("(0,n.sc)(n.nc.computerUse.name)", "(0,n.sc)(n.nc.browser.name)")],
  ["unsupported gate", registrationFixture.replace('("darwin"===t||"win32"===t)&&e.computerUse', '"darwin"===t||e.computerUse')],
  ["retired direct opt-out call", registrationFixture.replace("(0,n.sc)(", "n.sc(")],
]) {
  test(`native plugin patch rejects ${name}`, () => {
    assert.notEqual(fixture, registrationFixture);
    assert.throws(() => applyLinuxComputerUsePluginGatePatch(fixture), /Required Linux Computer Use plugin gate patch failed/);
  });
}


test("chunks without the native plugin registration are left unchanged with a diagnostic", (t) => {
  const warnings = [];
  t.mock.method(console, "warn", message => warnings.push(message));
  const chunk = "var kd=[];";
  assert.equal(applyLinuxComputerUsePluginGatePatch(chunk), chunk);
  assert.match(warnings.join("\n"), /Computer Use plugin registration/);
});

test("native plugin patch rejects partial Linux registrations", () => {
  const patched = applyLinuxComputerUsePluginGatePatch(registrationFixture);
  for (const bad of [
    patched.replace('||"linux"===t', '||"freebsd"===t'),
    patched.replace(")&&e.computerUse", ")||e.computerUse"),
    patched.replace(".name),isAvailable", ".name),installWhenMissing:!0,isAvailable"),
  ]) {
    assert.notEqual(bad, patched);
    assert.throws(() => applyLinuxComputerUsePluginGatePatch(bad), /Required Linux Computer Use plugin gate patch failed/);
  }
});

test("desktop feature gate enables Linux in the unique current Windows override", () => {
  const current = 'function features(e,n,r){let i="win32"===r&&"1"===n.CODEX_ELECTRON_ENABLE_WINDOWS_COMPUTER_USE?{...e,computerUse:!0}:e,o=i;return o}';
  const patched = applyLinuxComputerUseFeaturePatch(current);
  assert.match(patched, /"linux"===r\?\{\.\.\.e,computerUse:!0\}:"win32"===r/);
  assert.equal(applyLinuxComputerUseFeaturePatch(patched), patched);
  assert.equal(new Function("e", "n", "r", `${patched};return features(e,n,r).computerUse`)(
    { computerUse: false }, {}, "linux",
  ), true);
});

test("desktop feature gate rejects missing, duplicate, and partial current contracts byte-identically", () => {
  const current = 'function features(e,n,r){let i="win32"===r&&"1"===n.CODEX_ELECTRON_ENABLE_WINDOWS_COMPUTER_USE?{...e,computerUse:!0}:e,o=i;return o}';
  const patched = applyLinuxComputerUseFeaturePatch(current);
  assert.notEqual(patched, current);
  for (const source of [
    current + current,
    patched + current,
    current.replace("computerUse:!0", "computerUse:!1"),
    current.replace("computerUse:!0}:e,", "computerUse:!0}:other,"),
    patched.replace(/computerUse:!0\}:e,/, "computerUse:!0}:other,"),
  ]) {
    assert.notEqual(source, current);
    assert.equal(applyLinuxComputerUseFeaturePatch(source), source);
  }
});

test("anchor-free desktop feature gate reports enabled-feature drift", () => {
  const source = "function unrelated(){return!0}";
  const descriptor = {
    ...descriptors.find(({ id }) => id === "ui-feature"),
    featureId: "computer-use-linux",
    sourceKind: "feature",
  };
  const report = createPatchReport();
  report.enabledFeatures = ["computer-use-linux"];

  const result = applyMainBundlePatchDescriptors(source, [descriptor], {}, report);

  assert.equal(result.patchedSource, source);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /Could not find Computer Use desktop feature gate/);
  assert.equal(report.patches[0].status, "skipped-optional");
  assert.notEqual(report.patches[0].status, "already-applied");
  assert.equal(enabledFeatureFailuresFromReport(report).length, 1);
});

const cursorRegistration = 'function lg({addon:e,platform:t=process.platform}={},i){if("darwin"!==t)return!1;try{return i(e??load())}catch{return!1}}class Overlay{constructor(e,t,r,n=!1){n||(!function(e,t={}){lg(t,t=>t.setRemoteHostedPIPContentComputerUseCursorLocationHandler(e))}(e=>{this.cursor=e}),!function(e,t={}){lg(t,t=>t.setRemoteHostedPIPContentLayoutStateChangedHandler(e))}(e=>{this.layout=e}))}}globalThis.Overlay=Overlay;';
const cursorChunk = `exports.ids=[916],exports.modules={61071(e,t,r){"use strict";${cursorRegistration}}};`;

test("avatar cursor bridge adds a Linux branch to the inline registration", () => {
  const patched = applyLinuxComputerUseAvatarCursorBridgePatch(cursorChunk);
  assert.notEqual(patched, cursorChunk);
  assert.ok(patched.startsWith("function codexLinuxComputerUseCursorComponent("));
  assert.ok(patched.includes('{if("linux"===(t.platform??process.platform))return codexLinuxRegisterComputerUseCursorHandler(e);lg(t,t=>t.setRemoteHostedPIPContentComputerUseCursorLocationHandler(e))}'));
  assert.equal((patched.match(/"linux"===\(t\.platform/g) ?? []).length, 1, "only the cursor handler gains a Linux branch");
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(applyLinuxComputerUseAvatarCursorBridgePatch(patched), patched);
  for (const platform of ["linux", "darwin"]) {
    const loads = [];
    const context = {
      exports: {}, Buffer, process: { platform, env: {}, resourcesPath: "/resources" },
      app: { getAppPath: () => "/app" },
      load: options => {
        loads.push(options);
        return { setRemoteHostedPIPContentComputerUseCursorLocationHandler() {}, setRemoteHostedPIPContentLayoutStateChangedHandler() {} };
      },
      require: name => { throw Error(`unexpected ${name}`); },
    };
    context.globalThis = context;
    vm.runInNewContext(patched, context);
    // Evaluate the module factory the way the rspack runtime does.
    Object.values(context.exports.modules)[0]({}, {}, () => {});
    const overlay = vm.runInNewContext("new globalThis.Overlay()", context);
    const bridge = vm.runInNewContext("codexLinuxRegisterComputerUseCursorHandler", context);
    if (platform === "linux") {
      // Without a private runtime directory the bridge keeps the handler but opens no socket.
      assert.equal(typeof bridge.handler, "function");
      bridge.handler({ isActive: true, x: 1, y: 2 });
      assert.deepEqual({ ...overlay.cursor }, { isActive: true, x: 1, y: 2 });
      assert.equal(bridge.server, undefined);
      assert.equal(loads.length, 0, "Linux never loads the macOS addon");
    } else {
      assert.equal(bridge.handler, undefined);
      assert.equal(loads.length, 2);
    }
  }
});

test("avatar cursor bridge skips anchor-free, changed, and partial chunks", (t) => {
  const warnings = [];
  t.mock.method(console, "warn", message => warnings.push(message));
  const patched = applyLinuxComputerUseAvatarCursorBridgePatch(cursorChunk);
  for (const source of [
    'exports.ids=[87],exports.modules={1(e){e.exports=1}};',
    cursorChunk.replace("function(e,t={}){lg(t,t=>t.setRemoteHostedPIPContentComputerUseCursorLocationHandler(e))}", "function(e,t){lg(t,t=>t.setRemoteHostedPIPContentComputerUseCursorLocationHandler(e))}"),
    cursorChunk + cursorChunk,
    patched.slice(patched.indexOf("exports.ids=")),
    cursorChunk.replace("exports.ids=", "function codexLinuxRegisterComputerUseCursorHandler(){}exports.ids="),
  ]) {
    assert.equal(applyLinuxComputerUseAvatarCursorBridgePatch(source), source);
  }
  assert.equal(warnings.length, 6);
  assert.match(warnings[0], /Could not find the Computer Use cursor handler marker/);
  assert.match(warnings[1], /darwin-only Computer Use addon helper/);
  assert.match(warnings[2], /Could not identify the Computer Use cursor registration function/);
});

test("headed UI guidance requires isolated tests and protects the live clipboard", () => {
  const guidance = fs.readFileSync(
    path.resolve(__dirname, "../../plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references/headed-ui.md"),
    "utf8",
  );
  assert.match(guidance, /disposable isolated session\/profile/);
  assert.match(guidance, /test-owned sentinel/);
  assert.match(guidance, /never probe, dump, quote, or inspect the user's live\s+desktop clipboard/);
  assert.match(guidance, /leave a\s+concurrent user clipboard change intact/);
});

test("computer-use-linux gates bulk insertion on host turn and a practical exact target", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../computer-use-linux/src/server.rs"),
    "utf8",
  );
  const start = source.indexOf("async fn insert_text_transaction(");
  const end = source.indexOf("\n    #[tool(", start + 1);
  assert.notEqual(start, -1, "missing insert_text_transaction");
  assert.notEqual(end, -1, "missing following tool boundary");
  const block = source.slice(start, end);
  for (const required of [
    "request_bulk_authority",
    "lease_action_guard(\"insert_text_transaction\"",
    "validate_expected_text_state",
    "read_accessible_text_state",
    "accessible_text_write_available",
    "text_transaction_available",
    "commit_target_owned_text_transaction",
    "commit_practical_accessible_text",
    "verify_window_target_focused",
    "resolve_practical_text_anchor",
    "replace_authorized",
    "retired: true",
    "commit_unknown",
  ]) {
    assert.match(block, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  for (const forbidden of [
    "press_key(",
    "submit_text_transaction(",
    "type_text(",
    "set_element_value(",
    "run_shell(",
    "run_xdotool",
    "run_ydotool",
    "is_clipboard_paste_chord",
  ]) {
    assert.doesNotMatch(block, new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(source, /It is not a bulk insertion route/);
  assert.match(source, /protected_conversation_target/);
  assert.match(source, /set_value cannot change text in the protected Community conversation window/);
  assert.match(source, /Only non-mutating navigation keys are allowed in the protected Community conversation window/);
  assert.match(source, /Semantic submission is disabled for the protected Community conversation window/);
  assert.match(source, /required_desktop_context\.is_none\(\)/);
  assert.match(source, /request_turn_id\(meta\)/);
  assert.match(source, /org\.codex\.ComputerUse\.TextTransaction1/);
  assert.match(fs.readFileSync(path.resolve(__dirname, "../../computer-use-linux/gnome-shell-extension/activity-policy.mjs"), "utf8"),
    /bulk_text_insert: 'commit one target-owned bulk text edit'/);
  assert.match(fs.readFileSync(path.resolve(__dirname, "../../computer-use-linux/src/gnome_extension.rs"), "utf8"),
    /computer-use-gnome-alpha106-recovery-v1/);
  assert.match(source, /the practical editable-text route is used when available/);
  assert.match(source, /The unique editor is not focused\. No focus change or text was attempted/);
  assert.doesNotMatch(block, /focus_accessible_object\(/);
  assert.match(source, /name = "prepare_text_input_backend"/);
  assert.match(source, /A UI lease or unavailable lease state prevents keyboard preparation/);
  assert.match(block, /cached_portal_keyboard_session/);
  assert.doesNotMatch(block, /ensure_portal_keyboard_session/);
  const practicalStart = source.indexOf("async fn commit_practical_accessible_text(");
  const practicalEnd = source.indexOf("\n    #[tool(", practicalStart);
  assert.notEqual(practicalStart, -1, "missing practical delivery function");
  assert.notEqual(practicalEnd, -1, "missing practical delivery boundary");
  const practical = source.slice(practicalStart, practicalEnd);
  assert.match(practical, /let clipboard_used = true/);
  assert.match(practical, /set_wayland_clipboard_text/);
  assert.doesNotMatch(practical, /keysyms_for_text|type_text_with_keysyms/);
  assert.doesNotMatch(practical, /focus_accessible_object|activate_window|focus_window_target|grab_focus/);
  assert.match(practical, /Delivery is uncertain/);
  assert.match(source, /sublime_menu_object/);
  assert.doesNotMatch(source, /TokioCommand::new\("subl"\)/);
  const sublimeStart = source.indexOf("async fn sublime_text_transaction(");
  const sublimeEnd = source.indexOf("\n    #[tool(", sublimeStart + 1);
  assert.notEqual(sublimeStart, -1);
  assert.notEqual(sublimeEnd, -1);
  const sublime = source.slice(sublimeStart, sublimeEnd);
  assert.match(sublime, /verify_window_target_focused\(&target\)/);
  assert.match(sublime, /validate_sublime_window_target\(/);
  assert.match(sublime, /\*action == "Save"/);

  const client = fs.readFileSync(path.join(__dirname, "native-client.mjs"), "utf8");
  for (const method of [
    "bulk_text_inspect", "bulk_text_prepare", "bulk_text_append", "bulk_text_commit", "bulk_text_discard",
    "prepare_text_input_backend",
  ]) {
    assert.match(client, new RegExp(method));
    assert.match(fs.readFileSync(path.join(__dirname, "native-protocol.mjs"), "utf8"), new RegExp(method));
  }
  assert.match(fs.readFileSync(path.join(__dirname, "native-service.mjs"), "utf8"), /turnId: matches\[0\]\.turnId/);
  assert.match(fs.readFileSync(path.join(__dirname, "native-protocol.mjs"), "utf8"), /128 \* 1024/);
  const stage = fs.readFileSync(path.join(__dirname, "stage.js"), "utf8");
  assert.match(stage, /bulk-text-staging\.js/);
  assert.match(stage, /bulk-text-transaction\.mjs/);
  assert.doesNotMatch(stage, /composer-transaction\.mjs/);
  assert.match(stage, /linux-native\.14/);
});

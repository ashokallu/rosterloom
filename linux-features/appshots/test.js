#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { makeSocketTempDir } = require("../../scripts/lib/unix-socket-dir.test-helpers.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");

const {
  loadLinuxFeaturePatchDescriptors,
} = require("../../scripts/lib/linux-features.js");
const {
  applyLinuxAppshotAvailabilityPatch,
  applyLinuxAppshotCodexComposerPatch,
  applyLinuxAppshotCurrentWindowMenuPatch,
  applyLinuxAppshotHotkeyPatch,
  applyLinuxAppshotMainProcessPatch,
  patchLinuxAppshotCodexComposerAssets,
  patchLinuxAppshotCurrentWindowMenuAssets,
  descriptors,
  matchesLinuxAppshotAvailabilityContract,
  matchesLinuxAppshotCodexComposerContract,
  matchesLinuxAppshotCurrentWindowMenuContract,
  matchesLinuxAppshotHotkeyContract,
} = require("./patch.js");

function applyPatchTwice(patchFn, source) {
  const once = patchFn(source);
  assert.notEqual(once, source);
  assert.equal(patchFn(once), once);
  return once;
}

function captureWarnings(callback) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    callback();
  } finally {
    console.warn = originalWarn;
  }
  return warnings;
}

function appshotAvailabilityAtomBundleFixture() {
  return [
    'let l=["appshot-hotkey-state"];',
    'async function q1o({scope:e,hostId:t,queryClient:n}){let r=e.get(platform);return!J1o(r)||!flag(e,"1304276663")||r==="windows"&&(!flag(e,"2124127696")||!(await e.query.getOrFetch(support)).supported)?!1:(await n.ensureQueryData({queryKey:Adn({hostId:t}),queryFn:()=>Mdn(e,t)})).requirements?.allowAppshots!==!1}',
    'function J1o(e){return"macOS"===e||"windows"===e}',
    'var availableAtom=atom(hostKey,(e,{get:t})=>{let n=t(platform);if(!J1o(n)||!t(flags,"1304276663")||n==="windows"&&!t(flags,"2124127696"))return!1;let{data:r}=t(hostRequirements,{hostId:e});return r!=null&&r.requirements?.allowAppshots!==!1}),available=atom(hostKey,(e,{get:t})=>t(availableAtom,e)&&(t(platform)!=="windows"||t(support).data?.supported===!0));',
    "globalThis.availabilityAsync=q1o;globalThis.availabilityAtom=available;",
  ].join("");
}

function appshotMainProcessBundleFixture() {
  // rspack main-process shape: an `appshotCapture` app service class built
  // only for macOS and Windows; capture updates flow through the retained
  // `onUpdate` RPC callback passed as the second `start` argument.
  return [
    "var OH=new Map;",
    "function OG(e){let{origin:r,windowManager:i,requestId:n,onUpdate:a}=e;let l={origin:r,windowManager:i,onUpdate:a.dup(),abortController:new AbortController};return OH.set(n,l),l}",
    "class OZ extends TF{options;abortController=new AbortController;constructor(e){super(),this.options=e}",
    '[Symbol.dispose](){this.abortController.abort()}async getFrontmostWindow(){return this.abortController.signal.aborted||this.options.origin.isDestroyed()||this.options.windowManager.accountWindows.isCovered(this.options.origin)?null:"win32"===process.platform?bridge(this.options.origin):oI()}',
    "async start({animationDestination:e,animationPresentationStyle:t,bundleIdentifier:r,requestId:i},n){let{origin:s,settings:a,windowManager:o,requestComputerUseCaptureWorker:l,subscribeComputerUseCaptureWorkerEvent:c,windowsCaptureNativeBridge:d}=this.options;if(this.abortController.signal.aborted||s.isDestroyed()||o.accountWindows.isCovered(s))return null;",
    'return"win32"===process.platform?OK({bundleIdentifier:r,origin:s,requestId:i,onUpdate:n,windowManager:o}):null==l||null==c?null:Oz({bundleIdentifier:r,origin:s,requestId:i,onUpdate:n,windowManager:o})}}',
    "function services(e,g){return{",
    'appshotCapture:"darwin"===process.platform&&null!=this.options.requestComputerUseWorker&&null!=this.options.subscribeComputerUseCaptureWorkerEvent||"win32"===process.platform&&null!=this.options.windowsCaptureNativeBridge?new OZ({origin:e,windowManager:g}):void 0',
    "}}",
  ].join("");
}

// Retired main-process shape that sent `computer-use-capture-updated` view messages.
function retiredViewMessageAppshotMainProcessBundleFixture() {
  // rspack main-process shape: an `appshotCapture` app service class built
  // only for macOS and Windows.
  return [
    "var OH=new Map;",
    'function OG(e,t){let r=OH.get(e);null!=r&&r.windowManager.sendInlineMessageForView(r.origin,{requestId:e,type:"computer-use-capture-updated",update:t})}',
    "class OZ extends TF{options;abortController=new AbortController;constructor(e){super(),this.options=e}",
    '[Symbol.dispose](){this.abortController.abort()}async getFrontmostWindow(){return this.abortController.signal.aborted||this.options.origin.isDestroyed()||this.options.windowManager.accountWindows.isCovered(this.options.origin)?null:"win32"===process.platform?bridge(this.options.origin):oI()}',
    "async start({animationDestination:e,animationPresentationStyle:t,bundleIdentifier:r,requestId:n},u){let{origin:i,settings:s,windowManager:a,requestComputerUseCaptureWorker:o,subscribeComputerUseCaptureWorkerEvent:l,windowsCaptureNativeBridge:c}=this.options;if(this.abortController.signal.aborted||i.isDestroyed()||a.accountWindows.isCovered(i))return null;",
    'return"win32"===process.platform?OK({bundleIdentifier:r,origin:i,requestId:n,windowManager:a}):null==o||null==l?null:Oz({bundleIdentifier:r,origin:i,requestId:n,windowManager:a})}}',
    "function services(e,g){return{",
    'appshotCapture:"darwin"===process.platform&&null!=this.options.requestComputerUseWorker&&null!=this.options.subscribeComputerUseCaptureWorkerEvent||"win32"===process.platform&&null!=this.options.windowsCaptureNativeBridge?new OZ({origin:e,windowManager:g}):void 0',
    "}}",
  ].join("");
}

function appshotComposerMenuBundleFixture() {
  const handlerSource = [
    "function createHandler(refetch){let t,input={},r={useEffectEvent:e=>e},s={Hl:(type,input,fn)=>globalThis.onAppshot=fn};",
    "t=async function(e){try{let started=performance.now();logger.info(`Appshot shortcut received`);",
    "let t=e??(await refetch()).data,n=Math.round(performance.now()-started);",
    "if(null==t){logger.info(`Appshot shortcut had no target`);return}",
    'globalThis.target=t}catch(e){logger.error(e)}};let effect=(0,r.useEffectEvent)(t);',
    'let register=()=>s.Hl("appshot-shortcut",input,()=>{effect()});register();return t}',
  ].join("");
  const helperSource = [
    "function s({disabled:e,disabledReason:t,intl:n,key:l,onCapture:c,target:d}){",
    'return{action:c??(()=>r.O1.dispatchHostMessage({type:"appshot-shortcut"})),',
    "disabled:e||null==d,key:l,label:null==d?n.formatMessage({id:`attach`}):n.formatMessage({id:`attachApp`},{appName:d.name}),",
    "detail:e?t??null:null,iconElement:d?.iconSmallDataURL==null?(0,i.jsx)(a.I,{asset:o.l}):null,type:`action`}}",
    "globalThis.messages=[];var i={jsx:(component,props)=>({component,props})},a={I:`icon`},o={l:`icon`},r={O1:{dispatchHostMessage:message=>globalThis.messages.push(message)}};",
  ].join("");
  const menuSource = [
    "var o8={E:s};",
    "function menu(){let n={name:`Terminal`,iconSmallDataURL:null},ex=!1,eP=!1,eI=!0,ny={formatMessage:message=>message.defaultMessage??message.id},ey=n,Ue;",
    'Ue=eI?[o8.E({disabled:ex||eP,intl:ny,key:"chatgpt-context:attach-appshot",target:ey})]:[];return Ue}',
  ].join("");
  return { menuSource, helperSource, handlerSource };
}

function currentAppshotHotkeyMainBundleFixture() {
  return [
    "var R8=`DoubleCommand`,T8=`DoubleAlt`;",
    "var qO=new Set([\"cmdorctrl\",\"command\",\"cmd\",\"control\",\"ctrl\",\"alt\",\"option\",\"super\"]),qF=new Set([...qO,\"shift\"]);",
    "function ot(e){return e.replace(/[\\s_-]/g,``).toLowerCase()}",
    'function oe(e){return"doublealt"===ot(e)?`DoubleOption`:null}',
    'function a7(e){return"Alt+Space"===e?`Alt+Space`:null}',
    'function a6(e,t=process.platform){return"darwin"===t&&null!=a7(e)}',
    'function a8(e,t=process.platform){return"darwin"===t&&null!=oe(e)}',
    'function a9(e){return null!=oe(e)||ot(e).split("+").includes("fn")}',
    'function qN(e,t,r){if(a9(e)||a6(e))return a8(e)||a6(e)?function(e,t,r=`press`){var n;if("darwin"!==process.platform)return null;let m=oe(e)??a7(e);if(null==m)return null;globalThis.registered={hotkey:m,handlers:t,trigger:r};return{unregister(){}}}(e,t,r?.bareModifierTrigger):null;return null}',
    "var B8=class{configuredHotkey;registration=null;windowsCaptureNativeBridgeFailed=!1;hotkeys={chat:null,dot:null,otherChat:null};registrations=new Map;shortcutMode=\"legacy\";constructor(e){this.enabled=!0,this.windowsCaptureNativeBridge=null;let a=e.getStored(`appshotHotkey`);this.hotkeys.chat=a===void 0?process.platform===`win32`?T8:R8:a;this.sync()}getState(){return{supported:this.enabled&&(process.platform===`darwin`||process.platform===`win32`&&this.windowsCaptureNativeBridge!=null&&!this.windowsCaptureNativeBridgeFailed),configuredHotkey:this.hotkeys.chat,...\"legacy\"!==this.shortcutMode?{otherChatHotkey:this.hotkeys.otherChat}:{},...!this.dotEnabled?{}:{dotHotkey:this.hotkeys.dot,dotDestination:this.dotDestination,spotSupported:null!=this.companionHandler},isActive:this.registrations.size>0}}sync(){if(!this.getState().supported||this.hotkeys.chat==null)return;this.registrations.set(\"chat\",Mk(this.hotkeys.chat,{onPressed(){}}))}};",
    "globalThis.hotkeyEligible=a8;globalThis.modifiers=qF;globalThis.AppshotHotkeys=B8;",
    "globalThis.appshotHotkeyState=`appshot-hotkey-state`;",
  ].join("").replace(
    /var B8=class\{[^]*?\};(?=globalThis\.hotkeyEligible)/,
    'var B8=class{configuredHotkey;registration=null;windowsCaptureNativeBridgeFailed=!1;hotkeys={chat:null,dot:null,otherChat:null};registrations=new Map;shortcutMode="legacy";constructor(e){this.enabled=!0;this.windowsCaptureNativeBridge=null;let o=e.getStored("appshotHotkey");void 0===o?this.hotkeys.chat="win32"===process.platform?"DoubleAlt":"DoubleCommand":this.hotkeys.chat=o;this.sync()}applyDotDefault(){let r,e=this.globalState.getStored("appshotDotHotkey"),t=void 0===e?null==(r=this.hotkeys.chat)?null:"DoubleShift"===r?eNu:"DoubleShift":e;this.hotkeys.dot=t}getState(){return{supported:this.enabled&&("darwin"===process.platform||"win32"===process.platform&&null!=this.windowsCaptureNativeBridge&&!this.windowsCaptureNativeBridgeFailed),configuredHotkey:this.hotkeys.chat,..."legacy"!==this.shortcutMode?{otherChatHotkey:this.hotkeys.otherChat}:{},...!this.dotEnabled?{}:{dotHotkey:this.hotkeys.dot,dotDestination:this.dotDestination,spotSupported:null!=this.companionHandler},isActive:this.registrations.size>0}}sync(){if(!this.getState().supported||null==this.hotkeys.chat)return;this.registrations.set("chat",qN(this.hotkeys.chat,{onPressed(){}},{bareModifierTrigger:"immediatePress"}))}};',
  );
}

// The Codex composer owns its own context menu. Upstream keeps its appshot
// entry disabled until the frontmost-window query resolves, and Linux never
// resolves it, so the action stays greyed out.
function appshotCodexComposerBundleFixture() {
  return [
    "function VW(e){let t=[{disabled:!1,icon:`paperclip`,id:`pick-local-files`,label:e.labels.filesAndFolders,run:()=>{}}];",
    'if(null!=e.appshot){let{actionTarget:a,capture:n,target:o}=e.appshot;t.push({actionTarget:null==o?void 0:a,disabled:null==o,icon:"appshot",iconDataUrl:o?.iconSmallDataURL,id:"capture-appshot",label:null==o?e.labels.attachAppshot:e.labels.attachApp(o.name),run:async()=>{null!=o&&(null==a||a.isCurrent())&&await n(o)}})}',
    "return t}",
    "function buildCodexComposerMenu({data,isFetching,appshotEnabled}){",
    "let E=data,L=isFetching,P=appshotEnabled,h=`local`,p=function(){},t;",
    "t=P&&null!=p?{target:L?null:E??null,capture:e=>{globalThis.__capturedTarget=e}}:null;",
    "let m={appshot:t,executionTargetHostId:h,supportsFileAttachments:!0,labels:{addPhotos:`Add photos`,filesAndFolders:`Files and folders`,addRemoteFiles:`Add remote files`,attachAppshot:`Attach appshot`,attachApp:name=>`Attach ${name}`}};",
    "return VW(m)}",
  ].join("");
}

function runCodexComposerMenu(source, options) {
  const context = vm.createContext({});
  vm.runInContext(`${source}\nthis.buildCodexComposerMenu=buildCodexComposerMenu;`, context);
  return context.buildCodexComposerMenu(options);
}

function applyCodexComposerPatchTwice(source) {
  const once = applyLinuxAppshotCodexComposerPatch(source);
  assert.notEqual(once, null);
  assert.equal(once.changed, true);
  const twice = applyLinuxAppshotCodexComposerPatch(once.source);
  assert.notEqual(twice, null);
  assert.equal(twice.changed, false);
  assert.equal(twice.source, once.source);
  return once.source;
}

for (const location of ["installed", "cache", "retired only"]) {
  test(`AppShots backend commands use the staged unified plugin: ${location}`, async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-backend-"));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const installDir = path.join(workspace, "app");
    const resources = path.join(installDir, "resources");
    const codexHome = path.join(workspace, "codex-home");
    const plugin = path.join(resources, "plugins/openai-bundled/plugins/unified-computer-use");
    const marketplace = path.join(plugin, "../../.agents/plugins/marketplace.json");
    fs.mkdirSync(path.dirname(marketplace), { recursive: true });
    fs.writeFileSync(marketplace, JSON.stringify({ plugins: [{ name: "unified-computer-use" }] }));
    fs.mkdirSync(path.join(plugin, ".codex-plugin"), { recursive: true });
    fs.mkdirSync(path.join(plugin, "scripts"));
    fs.writeFileSync(path.join(plugin, ".codex-plugin/plugin.json"), JSON.stringify({
      name: "unified-computer-use", version: "26.908.31748", mcpServers: "./.mcp.json",
    }));
    fs.writeFileSync(path.join(plugin, ".mcp.json"), JSON.stringify({
      mcpServers: { cua_repl: { command: "node", args: [], enabled: false } },
    }));
    const banner = path.join(resources, "cua_node/lib/node_modules/@oai/cua-repl/instructions/banner.js");
    fs.mkdirSync(path.dirname(banner), { recursive: true });
    fs.writeFileSync(banner, 'await import("@oai/cua/tinyskyAlt");\n');
    const backend = path.join(workspace, "backend");
    fs.writeFileSync(backend, '#!/bin/sh\n[ "$1" = windows ] || exit 1\nprintf \'%s\\n\' \'{"backend":"staged-unified","windows":[]}\'\n', { mode: 0o755 });
    execFileSync("bash", [path.join(__dirname, "../computer-use-linux/stage.sh")], {
      env: { ...process.env, SCRIPT_DIR: path.resolve(__dirname, "../.."), INSTALL_DIR: installDir,
        CODEX_COMPUTER_USE_BINARY_SOURCE: backend, CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE: backend, CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE: backend },
      stdio: "pipe",
    });
    if (location === "cache") {
      const cached = path.join(codexHome, "plugins/cache/openai-bundled/unified-computer-use/latest");
      fs.cpSync(plugin, cached, { recursive: true });
    }
    if (location !== "installed") {
      fs.rmSync(plugin, { recursive: true });
      // A leftover legacy helper must neither shadow the unified cache nor act as a fallback.
      for (const retired of [
        path.join(resources, "plugins/openai-bundled/plugins/computer-use/bin"),
        path.join(codexHome, "plugins/cache/openai-bundled/computer-use/latest/bin"),
      ]) {
        fs.mkdirSync(retired, { recursive: true });
        fs.writeFileSync(path.join(retired, "codex-computer-use-linux"),
          '#!/bin/sh\nprintf \'%s\\n\' \'{"backend":"retired"}\'\n', { mode: 0o755 });
      }
    }
    const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
    const context = vm.createContext({
      require, process: { env: { CODEX_HOME: codexHome }, platform: "linux", resourcesPath: resources },
    });
    vm.runInContext(patched.slice(patched.lastIndexOf(";function codexLinuxAppshotRequire")), context);
    if (location === "retired only") {
      await assert.rejects(context.codexLinuxAppshotBackendJson(["windows"]), /backend is not installed/);
    } else {
      const report = await context.codexLinuxAppshotBackendJson(["windows"]);
      assert.equal(report.backend, "staged-unified");
      assert.equal(report.windows.length, 0);
    }
  });
}

test("appshots stays disabled until listed in features.json", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-feature-"));
  const configPath = path.join(tempDir, "features.json");
  const featuresRoot = path.resolve(__dirname, "..");
  const originalConfig = process.env.CODEX_LINUX_FEATURES_CONFIG;

  try {
    process.env.CODEX_LINUX_FEATURES_CONFIG = configPath;
    fs.writeFileSync(configPath, '{"enabled":[]}\n');
    assert.deepEqual(loadLinuxFeaturePatchDescriptors({ featuresRoot }), []);

    fs.writeFileSync(configPath, '{"enabled":["appshots"]}\n');
    const loaded = loadLinuxFeaturePatchDescriptors({ featuresRoot });

    assert.equal(loaded.length, 6);
    assert.deepEqual(
      loaded.map((descriptor) => descriptor.id).sort(),
      [
        "feature:appshots:linux-appshots-availability",
        "feature:appshots:linux-appshots-codex-composer",
        "feature:appshots:linux-appshots-current-window-menu",
        "feature:appshots:linux-appshots-hotkey",
        "feature:appshots:linux-appshots-main-process",
        "feature:appshots:linux-appshots-settings",
      ].sort(),
    );
    assert.ok(loaded.every((descriptor) => descriptor.ciPolicy === "optional"));
  } finally {
    if (originalConfig == null) {
      delete process.env.CODEX_LINUX_FEATURES_CONFIG;
    } else {
      process.env.CODEX_LINUX_FEATURES_CONFIG = originalConfig;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("appshots feature descriptors are optional", () => {
  assert.equal(descriptors.length, 6);
  assert.ok(descriptors.every((descriptor) => descriptor.ciPolicy == null));
  assert.deepEqual(
    descriptors.map((descriptor) => descriptor.id),
    [
      "linux-appshots-main-process",
      "linux-appshots-hotkey",
      "linux-appshots-availability",
      "linux-appshots-current-window-menu",
      "linux-appshots-codex-composer",
      "linux-appshots-settings",
    ],
  );
});

test("supports an anonymous upstream AppShot menu helper", () => {
  const fixture = appshotComposerMenuBundleFixture();
  const menu = fixture.helperSource.replace("function s(", "let s=function(")
    .replace("type:`action`}}globalThis.messages", "type:`action`}};globalThis.messages");
  const patched = applyLinuxAppshotCurrentWindowMenuPatch(fixture.menuSource, menu, fixture.handlerSource);
  assert.equal(patched.changed, true);
  assert.equal(applyLinuxAppshotCurrentWindowMenuPatch(patched.menuSource, patched.helperSources, patched.handlerSource).changed, false);
  assert.doesNotThrow(() => new vm.Script(patched.menuSource));
});

test("adds an exact current-Community-window AppShot menu route", () => {
  const fixture = appshotComposerMenuBundleFixture();
  const patched = applyLinuxAppshotCurrentWindowMenuPatch(fixture.menuSource, [fixture.helperSource], fixture.handlerSource);
  assert.equal(patched.changed, true);
  assert.equal(applyLinuxAppshotCurrentWindowMenuPatch(patched.menuSource, patched.helperSources, patched.handlerSource).changed, false);

  assert.match(patched.menuSource, /chatgpt-context:attach-current-community-appshot/);
  assert.match(patched.menuSource, /Attach current ChatGPT Community window/);
  assert.match(patched.menuSource, /target:null,codexLinuxAppshotTarget:`self`/);
  assert.match(patched.menuSource, /searchTerms:\[`appshot`,`screenshot`,`ChatGPT Community`,`current window`\]/);
  assert.match(patched.helperSources[0], /codexLinuxAppshotTarget==null\?\{\}:\{codexLinuxAppshotTarget\}/);
  assert.match(patched.handlerSource, /bundleIdentifier:`codex-linux-appshot-self`/);
  assert.ok(patched.menuSource.includes('o8.E({disabled:ex||eP,intl:ny,key:"chatgpt-context:attach-appshot",target:ey})'));
  assert.equal(matchesLinuxAppshotCurrentWindowMenuContract(patched.menuSource, patched.helperSources, patched.handlerSource), true);
  assert.doesNotThrow(() => new vm.Script(patched.menuSource));
  assert.doesNotThrow(() => new vm.Script(patched.helperSources[0]));
  assert.doesNotThrow(() => new vm.Script(patched.handlerSource));

  const descriptor = descriptors.find(
    (candidate) => candidate.id === "linux-appshots-current-window-menu",
  );
  assert.equal(descriptor.phase, "extracted-app:post-webview");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-appshots-rspack-"));
  try {
    const assets = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(assets, { recursive: true });
    const menuPath = path.join(assets, "207329.test.js");
    const helperPath = path.join(assets, "719497.test.js");
    const handlerPath = path.join(assets, "559161.test.js");
    fs.writeFileSync(menuPath, fixture.menuSource);
    fs.writeFileSync(helperPath, fixture.helperSource);
    fs.writeFileSync(handlerPath, fixture.handlerSource);
    drainStrategies();
    assert.deepEqual(patchLinuxAppshotCurrentWindowMenuAssets(root), { matched: 1, changed: 3 });
    assert.deepEqual(drainStrategies(), [{ group: "linux-appshots-current-window-menu", strategy: "upstream" }]);
    assert.deepEqual(patchLinuxAppshotCurrentWindowMenuAssets(root), { matched: 1, changed: 0 });
    assert.deepEqual(drainStrategies(), [{ group: "linux-appshots-current-window-menu", strategy: "already-applied" }]);
    fs.writeFileSync(menuPath, fixture.menuSource);
    fs.writeFileSync(handlerPath, fixture.handlerSource);
    fs.writeFileSync(helperPath, fixture.helperSource);
    fs.writeFileSync(path.join(assets, "207330.test.js"), fixture.menuSource);
    assert.deepEqual(patchLinuxAppshotCurrentWindowMenuAssets(root), {
      matched: 0, changed: 0, reason: "AppShots menu or handler asset not unique",
    });
    assert.deepEqual(drainStrategies(), [{ group: "linux-appshots-current-window-menu", strategy: "none" }]);
    assert.equal(fs.readFileSync(menuPath, "utf8"), fixture.menuSource);
    assert.equal(fs.readFileSync(helperPath, "utf8"), fixture.helperSource);
    assert.equal(fs.readFileSync(handlerPath, "utf8"), fixture.handlerSource);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("current AppShots shared helper preserves ordinary capture and routes self capture", { timeout: 3000 }, async () => {
  const fixture = appshotComposerMenuBundleFixture();
  const patched = applyLinuxAppshotCurrentWindowMenuPatch(fixture.menuSource, [fixture.helperSource], fixture.handlerSource);
  const context = vm.createContext({});
  const items = vm.runInNewContext(`${patched.helperSources[0]};${patched.menuSource};menu()`, context);
  assert.equal(items.length, 2);
  assert.equal(items[0].disabled, false);
  assert.equal(items[1].disabled, false);
  assert.equal(items[1].label, "Attach current ChatGPT Community window");
  assert.deepEqual(items[1].iconElement, items[0].iconElement);
  items[0].action(); items[1].action();
  assert.deepEqual(JSON.parse(JSON.stringify(context.messages)), [
    { type: "appshot-shortcut" }, { type: "appshot-shortcut", codexLinuxAppshotTarget: "self" },
  ]);

  const messages = [];
  let fetches = 0;
  let target, resolveOrdinary;
  const ordinaryCaptured = new Promise(resolve => { resolveOrdinary = resolve; });
  const handlerContext = {
    logger: { info(message) { messages.push(message); }, error(error) { throw error; } },
    performance: { now: () => 10 },
    refetch: async () => { fetches++; return { data: { bundleIdentifier: "ordinary-app" } }; },
  };
  Object.defineProperty(handlerContext, "target", {
    get() { return target; },
    set(value) { target = value; if (value?.bundleIdentifier === "ordinary-app") resolveOrdinary(); },
  });
  vm.runInNewContext(`${patched.handlerSource};createHandler(refetch)`, handlerContext);
  handlerContext.onAppshot({ codexLinuxAppshotTarget: "self" });
  assert.equal(handlerContext.target.bundleIdentifier, "codex-linux-appshot-self");
  assert.equal(fetches, 0);
  handlerContext.onAppshot({ type: "appshot-shortcut" });
  await ordinaryCaptured;
  assert.equal(handlerContext.target.bundleIdentifier, "ordinary-app");
  assert.equal(fetches, 1);
  assert.deepEqual(messages, ["Appshot shortcut received", "Appshot shortcut received"]);
});

test("AppShots preserves optional capture callbacks in the current shared helper", () => {
  const fixture = appshotComposerMenuBundleFixture();
  const patched = applyLinuxAppshotCurrentWindowMenuPatch(fixture.menuSource, [fixture.helperSource], fixture.handlerSource);
  assert.equal(patched?.changed, true);
  assert.equal(applyLinuxAppshotCurrentWindowMenuPatch(patched.menuSource, patched.helperSources, patched.handlerSource).changed, false);
  const custom = () => "custom";
  const context = { custom, intl: { formatMessage: () => "capture" } };
  vm.createContext(context);
  const item = vm.runInContext(
    `${patched.helperSources[0]};s({disabled:false,intl,key:"capture",target:{name:"App"},onCapture:custom})`,
    context,
  );
  assert.equal(item.action, custom);
  assert.equal(context.messages.length, 0);
});

test("current AppShots menu rejects missing, duplicate, partial and mismatched owners", () => {
  const fixture = appshotComposerMenuBundleFixture();
  const changes = [
    [fixture.menuSource + fixture.menuSource, [fixture.helperSource], fixture.handlerSource],
    [fixture.menuSource.replace("chatgpt-context:attach-appshot", "chatgpt-context:attach-other"), [fixture.helperSource], fixture.handlerSource],
    [fixture.menuSource, [fixture.helperSource], fixture.handlerSource + fixture.handlerSource],
    [fixture.menuSource, [fixture.helperSource], fixture.handlerSource.replace(
      "let t=e??(await refetch()).data",
      "let t=e??(await refetch()).data;let t=e??(await refetch()).data",
    )],
    [fixture.menuSource, [fixture.helperSource], fixture.handlerSource.replace('input,()=>{effect()}', 'input,()=>{other()}')],
    [fixture.menuSource, [fixture.helperSource], fixture.handlerSource + 's.Hl("appshot-shortcut",input,()=>{effect()})'],
    [fixture.menuSource, [fixture.helperSource.replace('type:"appshot-shortcut"', 'type:"other-shortcut"')], fixture.handlerSource],
    [fixture.menuSource + "/*codexLinuxAppshotCurrentWindowMenuV1*/", [fixture.helperSource], fixture.handlerSource],
  ];
  for (const [menu, helpers, handler] of changes) {
    assert.notDeepEqual([menu, helpers, handler], [fixture.menuSource, [fixture.helperSource], fixture.handlerSource]);
    assert.equal(applyLinuxAppshotCurrentWindowMenuPatch(menu, helpers, handler), null);
  }
  const patched = applyLinuxAppshotCurrentWindowMenuPatch(fixture.menuSource, [fixture.helperSource], fixture.handlerSource);
  const missingForward = patched.handlerSource.replace(
    /codexLinuxAppshotEvent=>\{effect\([\s\S]*?:void 0\)\}/, '()=>{effect()}');
  assert.notEqual(missingForward, patched.handlerSource);
  assert.equal(applyLinuxAppshotCurrentWindowMenuPatch(patched.menuSource, patched.helperSources, missingForward), null);
});

test("the signed AppShots menu routes the current-window event", {
  skip: !process.env.CODEX_DESKTOP_TEST_APPSHOT_ASAR || !process.env.CODEX_DESKTOP_TEST_ASAR_MODULE,
}, async () => {
  const asar = await import(pathToFileURL(process.env.CODEX_DESKTOP_TEST_ASAR_MODULE).href);
  const archive = process.env.CODEX_DESKTOP_TEST_APPSHOT_ASAR;
  const menus = [], handlers = [], helpers = [];
for (const file of asar.listPackage(archive).filter(name => name.startsWith("/webview/assets/") && name.endsWith(".js"))) {
    const source = asar.extractFile(archive, file.slice(1)).toString();
    if (source.includes("chatgpt-context:attach-appshot")) menus.push(source);
    if (source.includes("Appshot shortcut received")) handlers.push(source);
    // Helper chunk(s) own the shared `E` renderer (dispatchHostMessage appshot-shortcut).
    if (source.includes("composer.appshotCapture.attach") && source.includes("dispatchHostMessage") && source.includes("appshot-shortcut")) helpers.push(source);
  }
  assert.equal(menus.length, 1);
  assert.equal(handlers.length, 1);
  assert.ok(helpers.length >= 1, "expected at least one helper chunk");
  const patched = applyLinuxAppshotCurrentWindowMenuPatch(menus[0], helpers, handlers[0]);
  assert.equal(patched?.changed, true);
  assert.equal(matchesLinuxAppshotCurrentWindowMenuContract(patched.menuSource, patched.helperSources, patched.handlerSource), true);
  assert.equal(applyLinuxAppshotCurrentWindowMenuPatch(patched.menuSource, patched.helperSources, patched.handlerSource).changed, false);
  assert.deepEqual(patched.handlerSource.match(/Appshot shortcut [a-z ]+/g),
    handlers[0].match(/Appshot shortcut [a-z ]+/g));
  for (const source of [patched.menuSource, ...patched.helperSources, patched.handlerSource]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: source, maxBuffer: 1024 * 1024 });
    assert.equal(result.status, 0, "patched packed asset must parse as an ES module");
  }
});

test("Codex composer AppShot action captures the ChatGPT Community window", async () => {
  const fixture = appshotCodexComposerBundleFixture();
  const before = runCodexComposerMenu(fixture, { data: undefined, isFetching: false, appshotEnabled: true });
  const beforeEntry = before.find((entry) => entry.id === "capture-appshot");
  assert.ok(beforeEntry, "the Codex composer owns its own AppShot menu entry");
  assert.equal(beforeEntry.disabled, true, "upstream leaves the Codex composer AppShot action disabled");
  assert.equal(beforeEntry.label, "Attach appshot");

  const patched = applyCodexComposerPatchTwice(fixture);
  assert.match(patched, /codexLinuxAppshotCodexComposerTarget/);
  assert.equal(patched.split("codexLinuxAppshotCodexComposerTarget").length - 1, 1);
  assert.match(patched, /bundleIdentifier:`codex-linux-appshot-self`/);
  assert.equal(matchesLinuxAppshotCodexComposerContract(patched), true);

  const context = vm.createContext({});
  const after = vm.runInNewContext(
    `${patched};buildCodexComposerMenu({data:undefined,isFetching:false,appshotEnabled:true})`,
    context,
  );
  const afterEntry = after.find((entry) => entry.id === "capture-appshot");
  assert.ok(afterEntry, "the upstream menu entry keeps its own key");
  assert.equal(afterEntry.disabled, false, "the Codex composer AppShot action must be usable");
  assert.equal(afterEntry.label, "Attach ChatGPT Community");
  await afterEntry.run();
  assert.equal(context.__capturedTarget.bundleIdentifier, "codex-linux-appshot-self");
});

test("Codex composer AppShot patch keeps the upstream external-window and fetching behaviour", async () => {
  const patched = applyCodexComposerPatchTwice(appshotCodexComposerBundleFixture());
  const context = vm.createContext({});
  const external = vm.runInNewContext(
    `${patched};buildCodexComposerMenu({data:{name:"Terminal",iconSmallDataURL:null},isFetching:false,appshotEnabled:true})`,
    context,
  ).find((entry) => entry.id === "capture-appshot");
  assert.ok(external);
  assert.equal(external.disabled, false);
  assert.equal(external.label, "Attach Terminal", "a resolved upstream target still wins");
  await external.run();
  assert.equal(context.__capturedTarget.name, "Terminal");

  const fetching = runCodexComposerMenu(patched, { data: undefined, isFetching: true, appshotEnabled: true })
    .find((entry) => entry.id === "capture-appshot");
  assert.ok(fetching);
  assert.equal(fetching.disabled, true, "upstream keeps the action disabled while the target is loading");

  const disabled = runCodexComposerMenu(patched, { data: undefined, isFetching: false, appshotEnabled: false })
    .find((entry) => entry.id === "capture-appshot");
  assert.equal(disabled, undefined, "the AppShot entry stays absent when the feature is unavailable");
});

test("Codex composer AppShot patch fails closed for drifted contracts", () => {
  const fixture = appshotCodexComposerBundleFixture();
  const changes = [
    fixture + fixture,
    fixture.replace("target:L?null:E??null,capture:", "target:L?null:E??null,other:"),
    fixture.replace('id:"capture-appshot"', 'id:"capture-appshot-v2"'),
    fixture.replace("await n(o)", "await n(o,o)"),
    fixture.replace("label:null==o?e.labels.attachAppshot:", "label:o===null?e.labels.attachAppshot:"),
    fixture + "/*codexLinuxAppshotCodexComposerTarget*/",
    fixture.replace("target:L?null:E??null,capture:", "target:L?null:E??null,codexLinuxAppshotCodexComposerTarget,capture:"),
  ];
  for (const source of changes) {
    assert.notEqual(source, fixture);
    assert.equal(applyLinuxAppshotCodexComposerPatch(source), null);
  }
});

test("Codex composer AppShot asset patch selects exactly one composer owner", () => {
  const fixture = appshotCodexComposerBundleFixture();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-codex-composer-"));
  try {
    const assets = path.join(workspace, "webview", "assets", "async");
    fs.mkdirSync(assets, { recursive: true });
    const ownerPath = path.join(assets, "589850.test.js");
    fs.writeFileSync(ownerPath, fixture);
    fs.writeFileSync(path.join(assets, "other.test.js"), "globalThis.other=1;");
    const result = patchLinuxAppshotCodexComposerAssets(workspace);
    assert.deepEqual(result, { matched: 1, changed: 1 });
    const patched = fs.readFileSync(ownerPath, "utf8");
    assert.match(patched, /codexLinuxAppshotCodexComposerTarget/);
    assert.equal(patchLinuxAppshotCodexComposerAssets(workspace).changed, 0);

    fs.writeFileSync(path.join(assets, "589851.test.js"), fixture);
    const duplicate = patchLinuxAppshotCodexComposerAssets(workspace);
    assert.equal(duplicate.matched, 0);
    assert.match(duplicate.reason, /not unique/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("appshots availability descriptor matches the current bundle", () => {
  const descriptor = descriptors.find(
    (descriptor) => descriptor.id === "linux-appshots-availability",
  );

  assert.equal(descriptor.pattern, undefined);
  assert.deepEqual(descriptor.assetNeedles, ["allowAppshots", "appshot-hotkey-state"]);
  for (const needle of descriptor.assetNeedles) {
    assert.ok(appshotAvailabilityAtomBundleFixture().includes(needle));
  }
  assert.equal(descriptor.assetMatch(appshotAvailabilityAtomBundleFixture()), true);
  assert.equal(descriptor.assetMatch("function unrelated(){return `windows`}"), false);
});

test("stages the Linux bare modifier monitor helper and Wayland portal hook", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "feature.json"), "utf8"));
  const helperSource = fs.readFileSync(
    path.join(__dirname, "bin", "bare-modifier-monitor"),
    "utf8",
  );
  const electronArgsSource = fs.readFileSync(path.join(__dirname, "electron-args"), "utf8");

  assert.deepEqual(manifest.resources, [
    {
      source: "bin/bare-modifier-monitor",
      target: "resources/native/bare-modifier-monitor",
      mode: "0755",
    },
  ]);
  assert.deepEqual(manifest.runtimeHooks, {
    electronArgs: {
      source: "electron-args",
      name: "electron-args",
      mode: "0644",
    },
  });
  assert.equal(electronArgsSource.trim(), "--enable-features=GlobalShortcutsPortal");
  assert.match(helperSource, /xinput test-xi2 --root/);
  assert.match(helperSource, /stdbuf -oL/);
  assert.doesNotMatch(helperSource, /\bmktemp\s+-u\b/);
  assert.doesNotMatch(helperSource, /xinput list --short/);
  assert.doesNotMatch(helperSource, /xinput test "\$device_id"/);
  assert.doesNotMatch(helperSource, /mkfifo/);
  assert.match(helperSource, /parent_pid="\$PPID"/);
  assert.match(helperSource, /kill -0 "\$parent_pid"/);
  assert.match(helperSource, /read -r -t 1 -u "\$event_fd" line/);
  assert.match(helperSource, /kill "\$monitor_pid"/);
  assert.match(helperSource, /doublealt\|doubleoption\|alt\+alt/);
  assert.match(helperSource, /doubleshift\|shift\+shift\|leftshift\+rightshift/);
  assert.match(helperSource, /Shift_L Shift_R/);
  assert.match(helperSource, /last_tap_code=""/);
  assert.match(helperSource, /\[ "\$code" != "\$last_tap_code" \]/);
  assert.match(helperSource, /date \+%s%N/);
  assert.match(helperSource, /10#\$epoch_nanoseconds \/ 1000000/);
  assert.doesNotMatch(helperSource, /date \+%s%3N/);
  assert.doesNotMatch(helperSource, /while IFS= read -r pending code/);
  execFileSync("bash", ["-n", path.join(__dirname, "bin", "bare-modifier-monitor")]);
});

// Behaves like uutils stdbuf (uutils/coreutils#13939): it makes a temporary
// directory in TMPDIR and execs its command, so nothing removes the directory.
const LEAKY_STDBUF = '#!/bin/sh\nmktemp -d "${TMPDIR:-/tmp}/.tmpXXXXXX" >/dev/null || exit 125\nshift\nexec "$@"\n';

// What xinput --version prints for an X server with XInput 2.4; the monitor
// checks it before it starts the event stream.
const XINPUT_VERSION_OK =
  'if [ "$1" = --version ]; then printf \'%s\\n\' \'xinput version 1.6.4\' \'XI version on server: 2.4\'; exit 0; fi';

// What the bare modifier monitor's stdbuf run leaves in TMPDIR.
function stdbufLeftovers(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(".tmp") || name.startsWith("codex-appshots-stdbuf."));
}

test("bare modifier monitor emits one transition from one XInput2 stream", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-xinput2-"));
  const binDir = path.join(tempDir, "bin");
  const helper = path.join(__dirname, "bin", "bare-modifier-monitor");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "xmodmap"),
    "#!/bin/sh\nprintf '%s\\n' 'keycode 50 = Shift_L' 'keycode 62 = Shift_R'\n",
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(binDir, "stdbuf"), LEAKY_STDBUF, { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "xinput"),
    [
      "#!/bin/sh",
      XINPUT_VERSION_OK,
      "[ \"$1 $2\" = \"test-xi2 --root\" ] || exit 2",
      "printf '%s\\n' \\",
      "  'EVENT type 13 (RawKeyPress)' '    detail: 50' \\",
      "  'EVENT type 14 (RawKeyRelease)' '    detail: 50' \\",
      "  'EVENT type 13 (RawKeyPress)' '    detail: 62' \\",
      "  'EVENT type 14 (RawKeyRelease)' '    detail: 62'",
      "sleep 0.25",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(binDir, "date"),
    "#!/bin/sh\n[ \"$1\" = \"+%s%N\" ] || exit 2\nprintf '%s\\n' 1787195182868568236\n",
    { mode: 0o755 },
  );

  try {
    const result = spawnSync(helper, ["--key", "DoubleShift", "--immediate"], {
      encoding: "utf8",
      env: {
        ...process.env,
        DISPLAY: ":99",
        PATH: `${binDir}:${process.env.PATH}`,
        // The monitor makes its stdbuf directory in the fixture, where the test checks it is gone.
        TMPDIR: tempDir,
      },
      timeout: 2_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split("\n"), ["ready", "down", "up"]);
    assert.deepEqual(stdbufLeftovers(tempDir), []);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("bare modifier monitor fails closed before ready when xinput cannot reach the X server", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-xinput2-startup-"));
  const binDir = path.join(tempDir, "bin");
  const helper = path.join(__dirname, "bin", "bare-modifier-monitor");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "xmodmap"),
    "#!/bin/sh\nprintf '%s\\n' 'keycode 50 = Shift_L' 'keycode 62 = Shift_R'\n",
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(binDir, "stdbuf"), LEAKY_STDBUF, { mode: 0o755 });
  // Every xinput command fails, as when the X server is unreachable.
  fs.writeFileSync(path.join(binDir, "xinput"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  try {
    const result = spawnSync(helper, ["--key", "DoubleShift", "--immediate"], {
      encoding: "utf8",
      env: {
        ...process.env,
        DISPLAY: ":99",
        PATH: `${binDir}:${process.env.PATH}`,
        // The monitor makes its stdbuf directory in the fixture, where the test checks it is gone.
        TMPDIR: tempDir,
      },
      timeout: 2_000,
    });
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(result.stdout, "permission-denied\n");
    assert.deepEqual(stdbufLeftovers(tempDir), []);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// The preflight waits for xinput's own answer, so a slow start under load
// cannot turn a failure into ready. The old 0.1 s check printed ready here.
for (const [name, xinput, expected] of [
  ["fails closed for a slow xinput that cannot reach the X server", "#!/bin/sh\nsleep 0.3\nexit 1\n", "permission-denied\n"],
  [
    "fails closed when the X server has no XInput 2",
    "#!/bin/sh\n[ \"$1\" = --version ] && printf '%s\\n' 'xinput version 1.6.4' 'XI version on server: 1.5' && exit 0\nexec sleep 30\n",
    "permission-denied\n",
  ],
]) {
  test(`bare modifier monitor ${name}`, (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-xinput2-preflight-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const binDir = path.join(tempDir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "xmodmap"),
      "#!/bin/sh\nprintf '%s\\n' 'keycode 50 = Shift_L' 'keycode 62 = Shift_R'\n",
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(binDir, "stdbuf"), LEAKY_STDBUF, { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "xinput"), xinput, { mode: 0o755 });
    const result = spawnSync(path.join(__dirname, "bin", "bare-modifier-monitor"), ["--key", "DoubleShift"], {
      encoding: "utf8",
      env: { ...process.env, DISPLAY: ":99", PATH: `${binDir}:${process.env.PATH}`, TMPDIR: tempDir },
      timeout: 5_000,
    });
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
    assert.deepEqual(stdbufLeftovers(tempDir), []);
  });
}

// After a good preflight, a stream that still dies at once is caught by the
// short check when the monitor sees it in time, else it ends after ready.
// Either way the monitor removes its stdbuf directory.
test("bare modifier monitor removes its stdbuf directory when the stream dies after the preflight", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-xinput2-stream-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const binDir = path.join(tempDir, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "xmodmap"),
    "#!/bin/sh\nprintf '%s\\n' 'keycode 50 = Shift_L' 'keycode 62 = Shift_R'\n",
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(binDir, "stdbuf"), LEAKY_STDBUF, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "xinput"), `#!/bin/sh\n${XINPUT_VERSION_OK}\nexit 2\n`, { mode: 0o755 });
  const result = spawnSync(path.join(__dirname, "bin", "bare-modifier-monitor"), ["--key", "DoubleShift"], {
    encoding: "utf8",
    env: { ...process.env, DISPLAY: ":99", PATH: `${binDir}:${process.env.PATH}`, TMPDIR: tempDir },
    timeout: 5_000,
  });
  assert.ok(["permission-denied\n", "ready\n"].includes(result.stdout), result.stdout);
  // A refusal exits non-zero; after ready, the end of the stream is a normal stop.
  if (result.stdout === "permission-denied\n") assert.notEqual(result.status, 0, result.stderr);
  else assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(stdbufLeftovers(tempDir), []);
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  test(`bare modifier monitor removes its stdbuf directory on ${signal}`, { timeout: 15_000 }, async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-xinput2-signal-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const binDir = path.join(tempDir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "xmodmap"),
      "#!/bin/sh\nprintf '%s\\n' 'keycode 50 = Shift_L' 'keycode 62 = Shift_R'\n",
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(binDir, "stdbuf"), LEAKY_STDBUF, { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, "xinput"),
      `#!/bin/sh\n${XINPUT_VERSION_OK}\n[ "$1 $2" = "test-xi2 --root" ] || exit 2\nexec sleep 30\n`,
      { mode: 0o755 },
    );

    const monitor = spawn(path.join(__dirname, "bin", "bare-modifier-monitor"), ["--key", "DoubleShift"], {
      env: { ...process.env, DISPLAY: ":99", PATH: `${binDir}:${process.env.PATH}`, TMPDIR: tempDir },
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so cleanup reaches xinput too if the test fails early.
      detached: true,
    });
    t.after(() => {
      try {
        process.kill(-monitor.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    });
    const exited = once(monitor, "exit");
    let stdout = "";
    monitor.stdout.setEncoding("utf8");
    monitor.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const deadline = Date.now() + 5_000;
    while (!stdout.includes("ready\n")) {
      assert.ok(Date.now() < deadline, `monitor never became ready: ${stdout}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // While xinput runs, its stdbuf directory sits in the monitor's own directory.
    const running = stdbufLeftovers(tempDir);
    assert.equal(running.length, 1, `${running}`);
    assert.match(running[0], /^codex-appshots-stdbuf\./);

    // Only the monitor gets the signal, as when the app stops it.
    monitor.kill(signal);
    const [code, exitSignal] = await exited;
    assert.ok(code !== 0 || exitSignal !== null, "the monitor exited 0 on a signal");
    assert.deepEqual(stdbufLeftovers(tempDir), []);
  });
}

// A live process, not a zombie.
function processRunning(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

async function waitUntil(condition, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message());
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// An X server that never answers: xinput --version records its pid and hangs.
function hangingPreflightFixture(t, prefix) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const binDir = path.join(tempDir, "bin");
  const xinputPidFile = path.join(tempDir, "xinput.pid");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "xmodmap"),
    "#!/bin/sh\nprintf '%s\\n' 'keycode 50 = Shift_L' 'keycode 62 = Shift_R'\n",
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(binDir, "stdbuf"), LEAKY_STDBUF, { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "xinput"),
    `#!/bin/sh\n[ "$1" = --version ] || exit 2\nprintf '%s\\n' "$$" > "${xinputPidFile}"\nexec sleep 30\n`,
    { mode: 0o755 },
  );
  const env = { ...process.env, DISPLAY: ":99", PATH: `${binDir}:${process.env.PATH}`, TMPDIR: tempDir };
  const xinputPid = () => (fs.existsSync(xinputPidFile) ? Number(fs.readFileSync(xinputPidFile, "utf8")) : 0);
  return { tempDir, env, xinputPid };
}

// Its own process group, so the test can end everything it started.
function killGroupAfter(t, child) {
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  });
}

// The preflight waits for the server as long as it takes, but a stop request
// still ends the monitor and the probe with it.
test("bare modifier monitor stops a hanging preflight on SIGTERM", { timeout: 15_000 }, async (t) => {
  const { tempDir, env, xinputPid } = hangingPreflightFixture(t, "appshots-xinput2-hang-term-");
  const monitor = spawn(path.join(__dirname, "bin", "bare-modifier-monitor"), ["--key", "DoubleShift"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  killGroupAfter(t, monitor);
  const exited = once(monitor, "exit");
  let stdout = "";
  monitor.stdout.setEncoding("utf8");
  monitor.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  await waitUntil(() => xinputPid() > 0, 5_000, () => "xinput --version never started");
  monitor.kill("SIGTERM");
  await exited;
  await waitUntil(() => !processRunning(xinputPid()), 2_000, () => "xinput --version outlived the monitor");
  assert.equal(stdout, "");
  assert.deepEqual(stdbufLeftovers(tempDir), []);
});

// The app can exit without stopping the monitor. The monitor then ends on its
// own, during the preflight too.
test("bare modifier monitor stops a hanging preflight when its parent exits", { timeout: 15_000 }, async (t) => {
  const { tempDir, env, xinputPid } = hangingPreflightFixture(t, "appshots-xinput2-hang-parent-");
  const pidFile = path.join(tempDir, "monitor.pid");
  // The parent starts the monitor, waits for the preflight, then exits.
  const parent = spawn(
    "/bin/sh",
    [
      "-c",
      [
        '"$1" --key DoubleShift >/dev/null 2>&1 </dev/null &',
        'printf "%s\\n" "$!" > "$2"',
        "i=0",
        'while [ ! -s "$3" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done',
      ].join("\n"),
      "sh",
      path.join(__dirname, "bin", "bare-modifier-monitor"),
      pidFile,
      path.join(tempDir, "xinput.pid"),
    ],
    { env, stdio: "ignore", detached: true },
  );
  killGroupAfter(t, parent);
  const [code] = await once(parent, "exit");
  assert.equal(code, 0);
  assert.ok(xinputPid() > 0, "xinput --version never started");
  const monitorPid = Number(fs.readFileSync(pidFile, "utf8"));
  await waitUntil(
    () => !processRunning(monitorPid) && !processRunning(xinputPid()),
    5_000,
    () => `still running: monitor ${processRunning(monitorPid)}, xinput --version ${processRunning(xinputPid())}`,
  );
  assert.deepEqual(stdbufLeftovers(tempDir), []);
});

test("enables AppShots availability atom on Linux", () => {
  const patched = applyPatchTwice(
    applyLinuxAppshotAvailabilityPatch,
    appshotAvailabilityAtomBundleFixture(),
  );

  assert.match(
    patched,
    /"linux"===e\/\*codexLinuxAppshotsPlatformAvailable\*\/\|\|"macOS"===e\|\|"windows"===e\}/,
  );
  assert.match(patched, /"windows"===e/);
  assert.equal(patched.split("codexLinuxAppshotsRolloutAvailable").length - 1, 2);
  assert.equal(matchesLinuxAppshotAvailabilityContract(patched), true);
  assert.doesNotThrow(() => new Function(patched));
  const legacy = "requirements?.allowAppshots!==!1}function J(e){return e===`macOS`||e===`windows`}";
  assert.equal(matchesLinuxAppshotAvailabilityContract(legacy), false);
  assert.equal(applyLinuxAppshotAvailabilityPatch(legacy), legacy);
});

test(
  "signed upstream webview exposes one AppShots availability owner",
  { skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null },
  () => {
    const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");
    const descriptor = descriptors.find(
      (descriptor) => descriptor.id === "linux-appshots-availability",
    );
    const root = process.env.CODEX_SIGNED_EXTRACTED_APP;
    const owners = findWebviewAssetsContaining(root, descriptor.assetNeedles)
      .filter((assetName) => descriptor.assetMatch(
        fs.readFileSync(path.join(root, "webview", "assets", assetName), "utf8"),
      ));
    assert.equal(owners.length, 1);
    const source = fs.readFileSync(path.join(root, "webview", "assets", owners[0]), "utf8");
    const patched = applyLinuxAppshotAvailabilityPatch(source);
    assert.notEqual(patched, source);
    assert.equal(patched.split("codexLinuxAppshotsPlatformAvailable").length - 1, 1);
});

test("Linux AppShots gates preserve managed policy and all non-Linux rollout requirements", async () => {
  const original = appshotAvailabilityAtomBundleFixture();
  const patched = applyLinuxAppshotAvailabilityPatch(original);
  async function availability(source, { operatingSystem, rollout, windowsRollout, supported, allowed }) {
    const platform = "platform", flags = "flags", support = "support", hostRequirements = "hostRequirements";
    function flag(_scope, id) { return id === "1304276663" ? rollout : windowsRollout; }
    function get(key, argument) {
      if (typeof key === "function") return key(argument, { get });
      if (key === platform) return operatingSystem;
      if (key === flags) return flag(null, argument);
      if (key === support) return { data: { supported } };
      if (key === hostRequirements) return { data: { requirements: { allowAppshots: allowed } } };
      throw new Error("unexpected availability key");
    }
    const scope = { get, query: { getOrFetch: async () => ({ supported }) } };
    const context = { platform, flags, support, hostRequirements, flag, hostKey: "host",
      atom: (_key, fn) => fn, Adn: value => value, Mdn: async () => ({ requirements: { allowAppshots: allowed } }) };
    vm.runInNewContext(source, context);
    return {
      async: await context.availabilityAsync({ scope, hostId: "local", queryClient: {
        ensureQueryData: ({ queryFn }) => queryFn(),
      } }),
      atom: context.availabilityAtom("local", { get }),
    };
  }
  for (const operatingSystem of ["linux", "macOS", "windows", "other"]) {
    for (const rollout of [false, true]) for (const windowsRollout of [false, true]) {
      for (const supported of [false, true]) for (const allowed of [false, true]) {
        const inputs = { operatingSystem, rollout, windowsRollout, supported, allowed };
        const before = await availability(original, inputs);
        const after = await availability(patched, inputs);
        const expected = allowed && (operatingSystem === "linux" || rollout &&
          (operatingSystem === "macOS" || operatingSystem === "windows" && windowsRollout && supported));
        assert.deepEqual(after, { async: expected, atom: expected }, JSON.stringify(inputs));
        if (operatingSystem !== "linux") assert.deepEqual(after, before, "non-Linux policy is unchanged");
      }
    }
  }
});

test("AppShots availability patch rejects missing, duplicate and partial owners atomically", () => {
  const source = appshotAvailabilityAtomBundleFixture();
  const variants = [
    source + source,
    source + source.slice(0, source.indexOf("function J1o")),
    source + source.slice(source.indexOf("var availableAtom"), source.indexOf(",available=atom")) + ";",
    source.replace("async function q1o", "function q1o"),
    source.replace("1304276663", "changed-rollout"),
    source.replace("{get:t}", "{read:t}"),
    source.replace('!flag(e,"1304276663")',
      'r!=="linux"/*codexLinuxAppshotsRolloutAvailable*/&&!flag(e,"1304276663")'),
    source + "/*codexLinuxAppshotsPlatformAvailable*/",
  ];
  for (const variant of variants) {
    assert.equal(matchesLinuxAppshotAvailabilityContract(variant), false);
    captureWarnings(() => assert.equal(applyLinuxAppshotAvailabilityPatch(variant), variant));
  }
  const platformOnly = source.replace('return"macOS"===e||"windows"===e',
    'return"linux"===e/*codexLinuxAppshotsPlatformAvailable*/||"macOS"===e||"windows"===e');
  assert.equal(matchesLinuxAppshotAvailabilityContract(platformOnly), true);
  const upgraded = applyPatchTwice(applyLinuxAppshotAvailabilityPatch, platformOnly);
  assert.equal(upgraded.split("codexLinuxAppshotsPlatformAvailable").length - 1, 1);
  assert.equal(upgraded.split("codexLinuxAppshotsRolloutAvailable").length - 1, 2);
});

test("rejects the obsolete raw renderer message sender shape", () => {
  const obsolete = "var F=`codex_desktop:message-for-view`;function nS(e,t){e.send(F,t)}";
  assert.equal(applyLinuxAppshotMainProcessPatch(obsolete), obsolete);
});

test("AppShots capture service patch fails closed and warns on drift", () => {
  const current = appshotMainProcessBundleFixture();
  const retiredIpc = [
    'function HO(e,t){e.windowManager.sendInlineMessageForView(e.origin,{requestId:t,type:"computer-use-capture-updated"})}',
    '"computer-use-frontmost-window":async({origin:e,signal:t})=>process.platform===`win32`?bridge(e,t):null,',
  ].join("");
  const patched = applyLinuxAppshotMainProcessPatch(current);
  for (const source of [
    retiredIpc,
    retiredViewMessageAppshotMainProcessBundleFixture(),
    current.replace("appshotCapture:", "appshotCaptureService:"),
    current.replace('isCovered(this.options.origin)?null:"win32"', 'isCovered(this.options.origin)?null:"darwin"'),
    current.replace("windowManager:o,", "windowManager:o,windowManager:b,"),
    current.replace("onUpdate:a.dup(),", "onUpdate:a,"),
    current.replace("},n){let{origin:s", "}){let{origin:s"),
    current.replace("s.isDestroyed()||o.accountWindows.isCovered(s)", "s.isDestroyed()||a.accountWindows.isCovered(s)"),
    current + current,
    patched.replace('"linux"===process.platform||"darwin"', '"darwin"'),
  ]) {
    const warnings = captureWarnings(() => {
      assert.equal(applyLinuxAppshotMainProcessPatch(source), source);
    });
    assert.ok(warnings.some((warning) => /AppShots capture service/.test(warning)), source);
  }
});

test("routes AppShots capture through the self-contained Linux feature", () => {
  const patched = applyPatchTwice(
    applyLinuxAppshotMainProcessPatch,
    appshotMainProcessBundleFixture(),
  );

  assert.match(
    patched,
    /isCovered\(this\.options\.origin\)\?null:"linux"===process\.platform\?codexLinuxAppshotFrontmostWindow\(\):"win32"===process\.platform/,
  );
  assert.match(
    patched,
    /isCovered\(s\)\)return null;if\("linux"===process\.platform\)return codexLinuxAppshotStartCapture\(\{origin:s,requestId:i,bundleIdentifier:r,onUpdate:n,signal:this\.abortController\.signal\}\);/,
  );
  assert.match(patched, /appshotCapture:"linux"===process\.platform\|\|"darwin"===process\.platform/);
  assert.doesNotThrow(() => new Function("TF", "bridge", "oI", "OK", "Oz", "require", patched));
  assert.match(patched, /function codexLinuxAppshotBackendPath/);
  assert.match(patched, /codexLinuxAppshotBackendJson\(\[`windows`\],5000\)/);
  assert.match(
    patched,
    /codexLinuxAppshotBackendJson\(e\.startsWith\(`-`\)\?\[`state`,`--`,e\]:\[`state`,e\],10000\)/,
  );
  assert.match(patched, /function codexLinuxAppshotPreviousExternalWindow/);
  assert.match(patched, /function codexLinuxAppshotExactOwnWindow/);
  assert.match(patched, /function codexLinuxAppshotSelfWindow/);
  assert.match(patched, /n===`codex-linux-appshot-self`/);
  assert.match(patched, /function codexLinuxAppshotHyprlandPickerData/);
  assert.match(patched, /`hyprland-preview-share-picker`,`hyprland-share-picker`/);
  assert.match(patched, /function codexLinuxAppshotHyprlandPickerConfig/);
  assert.match(patched, /function codexLinuxAppshotHyprlandInstanceSignature/);
  assert.match(patched, /default_page: windows/);
  assert.match(patched, /GDK_BACKEND:`wayland`/);
  assert.match(patched, /XDPH_WINDOW_SHARING_LIST:n\.list/);
  assert.doesNotMatch(patched, /focusHistoryID/);
  assert.match(patched, /function codexLinuxAppshotHyprlandFocusWindow/);
  assert.match(patched, /\[`dispatch`,`hl\.dsp\.focus/);
  assert.match(patched, /\[`dispatch`,`focuswindow`,t\]/);
  assert.match(patched, /function codexLinuxAppshotPrepareWindowForCapture/);
  assert.match(patched, /function codexLinuxAppshotNativeGnomeCapture/);
  assert.match(patched, /appshot-capture/);
  assert.match(patched, /let codexLinuxAppshotCaptureQueue=Promise\.resolve\(\)/);
  assert.match(patched, /codexLinuxAppshotVerifyCapturedWindow/);
  assert.match(patched, /codexLinuxAppshotRestoreWindow/);
  assert.match(
    patched,
    /e\.execFile\(`xprop`,\[`-root`,`_NET_CLIENT_LIST_STACKING`\]/,
  );
  assert.match(patched, /function codexLinuxAppshotX11Session/);
  assert.match(patched, /spectacle.*-b.*-n/);
  assert.match(patched, /programs:\[`spectacle`,`\/usr\/bin\/spectacle`\]/);
  assert.match(patched, /codexLinuxAppshotCropWithImageMagick/);
  assert.ok(
    patched.indexOf("await codexLinuxAppshotCropWithImageMagick") <
      patched.indexOf("codexLinuxAppshotCropNativeImage(o,d,c.source===`imagemagick-window`?null:s)"),
  );
  assert.match(patched, /\[linux-appshots\]/);
  assert.match(patched, /codexLinuxAppshotCropRects/);
  assert.match(patched, /codexLinuxAppshotFirstValidCrop/);
  assert.match(patched, /mkdtempSync\(i\.join\(r\.tmpdir\(\),`codex-appshot-`\)\)/);
  assert.match(patched, /chmodSync\(u,448\)/);
  assert.match(patched, /i\.join\(u,`source\.png`\)/);
  assert.match(patched, /i\.join\(u,`crop\.png`\)/);
  assert.match(patched, /rmSync\(u,\{recursive:true,force:true\}\)/);
  assert.doesNotMatch(patched, /i\.join\(r\.tmpdir\(\),`codex-appshot-\$\{/);
  assert.doesNotMatch(patched, /\[`appshot`/);
  assert.doesNotMatch(patched, /bare-modifier-monitor/);
  assert.match(patched, /function codexLinuxAppshotSend\(e,t\)\{try\{e\(t\)\}catch\{\}\}/);
  assert.match(patched, /function codexLinuxAppshotUpdateSink\(e,t\)\{let n=e\.dup\(\)/);
  assert.doesNotMatch(patched, /computer-use-capture-updated/);
  assert.doesNotMatch(
    patched,
    /codex_desktop:message-for-view/,
  );
  assert.match(patched, /transitionSnapshotHeight:140/);
  assert.match(patched, /type:`metadata`,app:\{bundleIdentifier:c\.bundleIdentifier/);
  assert.match(patched, /type:`axText`,text:l/);
  assert.match(patched, /type:`screenshot`,screenshotDataURL:u\.dataURL/);
  assert.match(patched, /type:`completed`,transitionSnapshotDataURL:u\.dataURL/);
});

test("AppShots presents desktop application ids as human-readable names", () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    process: { env: {}, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
  });
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });

  assert.deepEqual(
    structuredClone(context.codexLinuxAppshotWindowForRenderer({
      app_id: "org.gnome.Terminal.desktop",
      pid: 123,
      title: "shell",
      wm_class: "gnome-terminal-server",
    })),
    {
      appIconDataUrl: null,
      appName: "Terminal",
      bundleIdentifier: "org.gnome.Terminal.desktop",
      iconSmallDataURL: null,
      name: "Terminal",
      windowTitle: "shell",
    },
  );
  assert.equal(
    context.codexLinuxAppshotWindowForRenderer({
      app_id: "sublime_text.desktop",
    }).name,
    "Sublime Text",
  );
});

test("AppShots uses launcher identity for picker and return windows without compositor PIDs", () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  for (const [appId, displayName, otherId] of [
    ["codex-desktop", "ChatGPT Community", "rosterloom"],
    ["rosterloom", "Rosterloom", "codex-desktop"],
  ]) {
    const context = vm.createContext({
      process: { pid: process.pid, env: { CODEX_LINUX_APP_ID: appId, CODEX_LINUX_APP_DISPLAY_NAME: displayName } },
    });
    vm.runInContext(patched.slice(patched.lastIndexOf(";function codexLinuxAppshotRequire")), context);
    const win = { window_id: 1, focused: true, bounds: { x: 0, y: 0, width: 800, height: 600 } };
    for (const own of [{ ...win, app_id: appId + ".desktop" }, { ...win, wm_class: displayName.toUpperCase() }]) {
      assert.equal(context.codexLinuxAppshotValidReturnWindow(own), true);
      assert.equal(context.codexLinuxAppshotHyprlandPickerData([own]).windowsById.size, 0);
      assert.equal(context.codexLinuxAppshotExactOwnWindow(own), false);
      for (const pid of [process.pid, String(process.pid + 1), 0]) {
        const candidate = { ...own, pid };
        const expectedOwn = pid === process.pid || pid === 0;
        assert.equal(context.codexLinuxAppshotValidReturnWindow(candidate), expectedOwn);
        assert.equal(context.codexLinuxAppshotHyprlandPickerData([candidate]).windowsById.size, expectedOwn ? 0 : 1);
        assert.equal(context.codexLinuxAppshotExactOwnWindow(candidate), pid === process.pid);
      }
    }
    for (const external of [otherId, appId + "-helper", appId + "Xdesktop"]) {
      const candidate = { ...win, app_id: external };
      assert.equal(context.codexLinuxAppshotValidReturnWindow(candidate), false);
      assert.equal(context.codexLinuxAppshotHyprlandPickerData([candidate]).windowsById.size, 1);
    }
    assert.equal(context.codexLinuxAppshotExactOwnWindow({ ...win, pid: process.pid }), true);
  }
});

test("AppShots maps explicit picker and compositor stacking selections", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  const windows = [
    {
      app_id: "codex-desktop",
      focused: true,
      pid: 101,
      title: "ChatGPT",
      window_id: Number.parseInt("0x100", 16),
      wm_class: "codex-desktop",
    },
    {
      app_id: "chromium",
      focused: false,
      pid: 202,
      title: "Example - Chromium",
      window_id: Number.parseInt("0x200", 16),
      wm_class: "chromium",
    },
  ];
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });

  const exactSelf = {
    ...windows[0],
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    hidden: false,
    mapped: true,
  };
  const selfCapture = context.codexLinuxAppshotSelfWindow({
    backend: "gnome-shell-extension",
    windows: [exactSelf, windows[1]],
  });
  assert.equal(selfCapture.selfCapture, true);
  assert.equal(selfCapture.focusedWindow.window_id, exactSelf.window_id);
  assert.equal(selfCapture.returnWindow.window_id, exactSelf.window_id);
  assert.throws(
    () => context.codexLinuxAppshotSelfWindow({
      backend: "gnome-shell-extension",
      windows: [{ ...exactSelf, pid: 999 }],
    }),
    /exact focused capture target/,
  );

  const portalWindow = {
    app_id: "Xdg-desktop-portal-gtk",
    focused: true,
    pid: 303,
    title: "Select Project Root",
    window_id: Number.parseInt("0x300", 16),
    wm_class: "Xdg-desktop-portal-gtk",
  };
  const pickerData = context.codexLinuxAppshotHyprlandPickerData([
    portalWindow,
    windows[0],
    { ...windows[1], title: "Example [HC>] - Chromium" },
    { ...windows[1], app_id: "hidden", hidden: true, window_id: 0x400 },
  ]);

  assert.equal(pickerData.windowsById.size, 1);
  assert.equal(pickerData.windowsById.get("1")?.app_id, "chromium");
  assert.equal(
    pickerData.list,
    "1[HC>]chromium[HT>]Example   - Chromium[HE>]512[HA>]",
  );
  assert.equal(
    context.codexLinuxAppshotHyprlandPickerSelection(
      "debug output\n[SELECTION]/window:1\n",
    ),
    "1",
  );
  assert.equal(context.codexLinuxAppshotHyprlandPickerSelection("cancelled"), null);
  assert.equal(
    context.codexLinuxAppshotHyprlandPickerSelection(
      "[SELECTION]r/window:not-a-number\n",
    ),
    null,
  );
  assert.equal(
    context.codexLinuxAppshotHyprlandPickerData([portalWindow, windows[0]])
      .windowsById.size,
    0,
  );
  assert.equal(
    context.codexLinuxAppshotHyprlandWindowAddress(windows[1]),
    "address:0x200",
  );
  assert.equal(
    context.codexLinuxAppshotHyprlandWindowAddress({ window_id: "invalid" }),
    null,
  );
  assert.equal(
    context.codexLinuxAppshotUsableBounds({
      bounds: { height: 100, width: 100, x: null, y: 0 },
    }),
    false,
  );
  assert.equal(
    context.codexLinuxAppshotPreviousExternalWindow(
      windows,
      context.codexLinuxAppshotX11StackingCandidates(
        "_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x200, 0x100",
      ),
    )?.app_id,
    "chromium",
  );
  assert.equal(
    context.codexLinuxAppshotPreviousExternalWindow(
      [windows[0]],
      [{ window_id: "0x100" }],
    ),
    null,
  );
  assert.equal(
    context.codexLinuxAppshotPreviousExternalWindow(
      [{ ...windows[1], hidden: true }],
      [{ window_id: "0x200" }],
    ),
    null,
  );
  assert.equal(
    (await context.codexLinuxAppshotResolvedWindow({
      backend: "gnome-shell-extension",
      windows: [
        { ...windows[1], app_id: "terminal", pid: 303, window_id: 0x300 },
        windows[1],
        windows[0],
      ],
    })).focusedWindow?.app_id,
    "chromium",
  );
  context.process.env = { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" };
  assert.equal(context.codexLinuxAppshotX11Session(), true);
  context.process.env = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1" };
  assert.equal(context.codexLinuxAppshotX11Session(), false);
});

test("AppShots never treats external window titles as app or portal identity", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() { throw new Error("No module access expected"); },
  });
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });

  const community = {
    app_id: "codex-desktop",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: true, hidden: false, mapped: true, pid: 101,
    title: "ChatGPT", window_id: 0x100, wm_class: "codex-desktop",
  };
  const terminal = {
    ...community, app_id: "org.gnome.Terminal.desktop", focused: false,
    pid: 202, title: "ubuntu@host: ~/work/codex-desktop-linux",
    window_id: 0x200, wm_class: "gnome-terminal-server",
  };
  const externalWindows = [
    terminal,
    { ...terminal, app_id: "chromium", wm_class: "chromium", title: "ChatGPT Community" },
    { ...terminal, app_id: "chatgpt", wm_class: "chatgpt", title: "codex-desktop discussion" },
    { ...terminal, title: "Inspect xdg-desktop-portal logs" },
  ];
  for (const external of externalWindows) {
    assert.equal(context.codexLinuxAppshotOwnWindow(external), false);
    assert.equal(context.codexLinuxAppshotOwnOrPortalWindow(external), false);
    assert.equal(context.codexLinuxAppshotValidReturnWindow(external), false);
    assert.equal(context.codexLinuxAppshotExactOwnWindow({ ...external, focused: true }), false);
    assert.equal(context.codexLinuxAppshotPreviousExternalWindow(
      [external, community], [{ window_id: external.window_id }],
    ), external);
    assert.equal(context.codexLinuxAppshotHyprlandPickerData([community, external])
      .windowsById.get("1"), external);
  }
  assert.equal((await context.codexLinuxAppshotResolvedWindow({
    backend: "gnome-shell-extension", windows: [terminal, community],
  })).focusedWindow, terminal);
  context.codexLinuxAppshotBackendJson = async () => ({
    backend: "gnome-shell-extension",
    windows: [{ ...terminal, focused: true }, { ...community, focused: false }],
  });
  const selected = await context.codexLinuxAppshotFocusedWindow();
  assert.equal(selected.focusedWindow.window_id, terminal.window_id);
  assert.equal(selected.returnWindow.window_id, community.window_id);

  assert.equal(context.codexLinuxAppshotOwnWindow(community), true);
  assert.equal(context.codexLinuxAppshotExactOwnWindow(community), true);
  assert.equal(context.codexLinuxAppshotValidReturnWindow(community), true);
  assert.equal(context.codexLinuxAppshotOwnWindow({ ...community, pid: undefined }), true);
  assert.equal(context.codexLinuxAppshotOwnWindow({ ...community, app_id: "", wm_class: "" }), true);
  assert.equal(context.codexLinuxAppshotOwnOrPortalWindow({
    ...terminal, app_id: "Xdg-desktop-portal-gtk", title: "Select a window",
  }), true);
});

test("AppShots keeps custom pickers argument-free and forces native Wayland backends", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const pickerPath = "/test/custom-share-picker";
  let invocation = null;
  const fakeFs = {
    ...fs,
    accessSync(target, mode) {
      assert.equal(target, pickerPath);
      assert.equal(mode, fs.constants.X_OK);
    },
  };
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: {
      env: {
        CODEX_LINUX_APPSHOT_PICKER: pickerPath,
        GDK_BACKEND: "x11",
        HOME: "/nonexistent",
        KEEP_ME: "yes",
        QT_QPA_PLATFORM: "xcb",
      },
      pid: 101,
      platform: "linux",
      resourcesPath: "",
    },
    require(moduleName) {
      if (moduleName === "node:fs") return fakeFs;
      if (moduleName === "node:os") return os;
      if (moduleName === "node:path") return path;
      if (moduleName === "node:child_process") {
        return {
          execFile(program, args, options, callback) {
            invocation = { args, options, program };
            callback(null, "[SELECTION]/window:1\n", "");
          },
        };
      }
      throw new Error(`Unexpected module: ${moduleName}`);
    },
    setTimeout,
  });
  const window = {
    app_id: "org.gnome.Nautilus",
    focused: false,
    title: "Documents",
    window_id: 0x200,
    wm_class: "org.gnome.Nautilus",
  };

  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  const selected = await context.codexLinuxAppshotHyprlandPickWindow([window]);

  assert.equal(selected?.app_id, window.app_id);
  assert.equal(invocation?.program, pickerPath);
  assert.deepEqual(Array.from(invocation?.args ?? []), []);
  assert.equal(invocation?.options.env.GDK_BACKEND, "wayland");
  assert.equal(invocation?.options.env.QT_QPA_PLATFORM, "wayland");
  assert.equal(invocation?.options.env.KEEP_ME, "yes");
  assert.match(invocation?.options.env.XDPH_WINDOW_SHARING_LIST ?? "", /Documents/);
});

test("AppShots overrides only the picker default page and removes the temporary config", () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-picker-config-"));
  const configDir = path.join(home, ".config", "hyprland-preview-share-picker");
  const configPath = path.join(configDir, "config.yaml");
  const source = [
    'stylesheets: ["../../theme/picker.css"]',
    "default_page: outputs",
    "window:",
    "  width: 1000",
    "",
  ].join("\n");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: { HOME: home }, pid: 101, platform: "linux", resourcesPath: "" },
    require,
    setTimeout,
  });

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configPath, source);

  try {
    vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
    const override = context.codexLinuxAppshotHyprlandPickerConfig({ preview: true });
    const args = Array.from(override.args);

    assert.equal(args[0], "--config");
    assert.equal(path.dirname(args[1]), configDir);
    assert.notEqual(args[1], configPath);
    assert.equal(fs.readFileSync(configPath, "utf8"), source);
    assert.equal(
      fs.readFileSync(args[1], "utf8"),
      source.replace("default_page: outputs", "default_page: windows"),
    );

    override.cleanup();
    assert.equal(fs.existsSync(args[1]), false);

    fs.writeFileSync(configPath, source.replace("default_page: outputs", "default_page: windows"));
    const unchanged = context.codexLinuxAppshotHyprlandPickerConfig({ preview: true });
    assert.deepEqual(Array.from(unchanged.args), []);
    assert.deepEqual(
      Array.from(context.codexLinuxAppshotHyprlandPickerConfig({ preview: false }).args),
      [],
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("AppShots resolves the live Hyprland instance when Electron did not inherit it", () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const fakeFs = {
    ...fs,
    existsSync(target) {
      return target === "/proc/111" || target === "/proc/222";
    },
    readFileSync(target) {
      if (target.endsWith("/older/hyprland.lock")) return "111\nwayland-0\n";
      if (target.endsWith("/matching/hyprland.lock")) return "222\nwayland-1\n";
      throw new Error(`Unexpected read: ${target}`);
    },
    readdirSync(target) {
      assert.equal(target, "/runtime/hypr");
      return ["older", "matching"];
    },
    statSync(target) {
      if (!target.endsWith("/.socket.sock")) throw new Error(`Unexpected stat: ${target}`);
      return {
        isSocket: () => true,
        mtimeMs: target.includes("matching") ? 10 : 20,
      };
    },
  };
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: {
      env: { XDG_RUNTIME_DIR: "/runtime", WAYLAND_DISPLAY: "wayland-1" },
      getuid: () => 1000,
      pid: 101,
      platform: "linux",
      resourcesPath: "",
    },
    require(moduleName) {
      if (moduleName === "node:fs") return fakeFs;
      if (moduleName === "node:path") return path;
      throw new Error(`Unexpected module: ${moduleName}`);
    },
    setTimeout,
  });

  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });

  assert.equal(context.codexLinuxAppshotHyprlandInstanceSignature(), "matching");
  assert.deepEqual(
    Array.from(context.codexLinuxAppshotHyprctlArgs(["clients", "-j"])),
    ["-i", "matching", "clients", "-j"],
  );
  assert.equal(
    context.codexLinuxAppshotHyprlandEnv().HYPRLAND_INSTANCE_SIGNATURE,
    "matching",
  );

  context.process.env.HYPRLAND_INSTANCE_SIGNATURE = "inherited";
  assert.deepEqual(
    Array.from(context.codexLinuxAppshotHyprctlArgs(["clients", "-j"])),
    ["clients", "-j"],
  );
});

test("AppShots ends backend flags before a candidate that starts with a dash", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  const calls = [];
  context.codexLinuxAppshotBackendJson = async (args) => {
    calls.push(Array.from(args));
    // The backend refuses an unknown flag with exit 2, so only `--` reaches
    // the terminal frame named after the login shell.
    if (args[1] === "-zsh") throw new Error("unknown option '-zsh' for 'state'");
    return args[2] === "-zsh" ? [{ role: "frame", name: "-zsh" }] : [];
  };

  const result = await context.codexLinuxAppshotAccessibilityNodes(
    { app_id: "org.example.Terminal", wm_class: "example-terminal", title: "-zsh" },
    "org.example.Terminal",
  );

  assert.equal(result.candidate, "-zsh");
  assert.equal(result.nodes.length, 1);
  assert.deepEqual(calls, [
    ["state", "org.example.Terminal"],
    ["state", "example-terminal"],
    ["state", "--", "-zsh"],
  ]);
});

test("AppShots requires a safe return target before changing Hyprland focus", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  let focusCalls = 0;
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  context.codexLinuxAppshotHyprlandFocusWindow = async () => {
    focusCalls += 1;
    return true;
  };

  await assert.rejects(
    context.codexLinuxAppshotPrepareWindowForCapture({
      backend: "hyprland",
      focusedWindow: {
        app_id: "chromium",
        bounds: { height: 800, width: 1200, x: 0, y: 0 },
        focused: false,
        window_id: 0x200,
        wm_class: "chromium",
      },
      returnWindow: null,
    }),
    /No safe ChatGPT return target/,
  );
  assert.equal(focusCalls, 0);

  const hiddenReturn = {
    app_id: "codex-desktop",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    hidden: true,
    pid: 101,
    window_id: 0x100,
    wm_class: "codex-desktop",
  };
  assert.equal(context.codexLinuxAppshotValidReturnWindow(hiddenReturn), false);
  assert.equal(
    context.codexLinuxAppshotValidReturnWindow({ ...hiddenReturn, hidden: false }),
    true,
  );
});

test("AppShots rejects changed, hidden, unfocused, or moved capture targets", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  const selected = {
    app_id: "chromium",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: true,
    pid: 202,
    window_id: 0x200,
    wm_class: "chromium",
  };
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });

  assert.equal(
    context.codexLinuxAppshotCaptureReadyWindow([selected], selected, "0:0:1200:800")
      ?.window_id,
    0x200,
  );
  for (const changed of [
    { ...selected, app_id: "other" },
    { ...selected, focused: false },
    { ...selected, hidden: true },
    { ...selected, bounds: { ...selected.bounds, x: 20 } },
  ]) {
    assert.equal(
      context.codexLinuxAppshotCaptureReadyWindow(
        [changed],
        selected,
        "0:0:1200:800",
      ),
      null,
    );
  }

  context.codexLinuxAppshotBackendJson = async () => ({
    backend: "hyprland",
    windows: [{ ...selected, app_id: "other" }],
  });
  await assert.rejects(
    context.codexLinuxAppshotVerifyCapturedWindow(selected, "0:0:1200:800"),
    /changed during capture/,
  );
});

test("AppShots activates a selected Hyprland window and waits for stable bounds", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  const selected = {
    app_id: "chromium",
    bounds: { height: 400, width: 600, x: 900, y: 100 },
    focused: false,
    window_id: 0x200,
    wm_class: "chromium",
  };
  const refreshed = {
    ...selected,
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: true,
  };
  const ownWindow = {
    app_id: "codex-desktop",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: false,
    pid: 101,
    window_id: 0x100,
    wm_class: "codex-desktop",
  };
  const focusCalls = [];
  let windowReports = 0;

  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  context.codexLinuxAppshotHyprlandFocusWindow = async (window) => {
    focusCalls.push(window.window_id);
    return true;
  };
  context.codexLinuxAppshotBackendJson = async () => {
    windowReports += 1;
    return { backend: "hyprland", windows: [ownWindow, refreshed] };
  };
  context.codexLinuxAppshotDelay = async () => {};

  const prepared = await context.codexLinuxAppshotPrepareWindowForCapture({
    backend: "hyprland",
    focusedWindow: selected,
    returnWindow: ownWindow,
    windows: [ownWindow, selected],
  });

  assert.deepEqual(focusCalls, [0x200]);
  assert.equal(windowReports, 4);
  assert.equal(prepared.focusedWindow.window_id, 0x200);
  assert.equal(prepared.focusedWindow.focused, true);
  assert.equal(prepared.focusedWindow.bounds.width, 1200);
});

function x11AppshotCaptureFixture({ backend = "x11", initiallyFocused = false, failure } = {}) {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const desktop = {
    app_id: "codex-desktop", wm_class: "codex-desktop", pid: 101,
    window_id: 0x100, focused: !initiallyFocused,
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
  };
  const external = {
    app_id: "chromium", wm_class: "chromium", pid: 202,
    window_id: 0x200, focused: initiallyFocused, title: "Example - Chromium",
    bounds: { ...desktop.bounds },
  };
  const updates = [];
  const activations = [];
  let screenshots = 0;
  const context = vm.createContext({
    Buffer, console: { warn() {} }, setTimeout,
    process: { env: { DISPLAY: ":fixture", XDG_SESSION_TYPE: "x11" }, pid: 101, platform: "linux" },
    require(name) {
      assert.equal(name, "node:child_process");
      return { execFile(program, args, _options, callback) {
        // i3 and Sway take the decimal X11 id; Sway rejects the hex form.
        const id = backend === "i3" ? Number(args[0].match(/^\[id="(\d+)"\] focus$/)[1]) : Number(args[2]);
        assert.equal(program, backend === "i3" ? "i3-msg" : "wmctrl");
        assert.deepEqual(Array.from(args), backend === "i3"
          ? [`[id="${id}"] focus`] : ["-i", "-a", `0x${id.toString(16)}`]);
        activations.push(id);
        if (failure === "activation-command" && id === external.window_id) {
          callback(new Error("activation failed"), "", "");
          return;
        }
        if (!(failure === "activation-ignored" && id === external.window_id)
            && !(failure === "restore-ignored" && id === desktop.window_id)) {
          desktop.focused = id === desktop.window_id;
          external.focused = id === external.window_id;
        }
        callback(null, backend === "i3" ? '[{"success":true}]' : "", "");
      } };
    },
  });
  vm.runInContext(patched.slice(patched.lastIndexOf(";function codexLinuxAppshotRequire")), context);
  context.codexLinuxAppshotI3Program = () => "i3-msg";
  context.codexLinuxAppshotI3Socket = () => null;
  context.codexLinuxAppshotBackendJson = async () => ({
    backend, windows: [structuredClone(desktop), structuredClone(external)],
  });
  context.codexLinuxAppshotX11Stacking = async () => [{ window_id: "0x100" }, { window_id: "0x200" }];
  context.codexLinuxAppshotDelay = async () => {};
  context.codexLinuxAppshotAccessibilityNodes = async () => ({ nodes: [], error: null });
  context.codexLinuxAppshotScreenshot = async (target) => {
    screenshots++;
    assert.equal(target.window_id, external.window_id);
    // Model the actual root screenshot: the covering Desktop supplies the pixels until activation.
    const dataURL = `data:image/png;base64,${desktop.focused ? "DESKTOP" : "CHROMIUM"}`;
    if (failure === "target-changed") external.pid = 999;
    if (failure === "focus-changed") { external.focused = false; desktop.focused = true; }
    if (failure === "bounds-changed") external.bounds.x = 20;
    return { dataURL };
  };
  context.codexLinuxAppshotSend = (_emit, update) => {
    if (!initiallyFocused) assert.equal(desktop.focused, true, "restore before delivering any content");
    updates.push(update);
  };
  return {
    context, desktop, external, updates, activations,
    screenshots: () => screenshots,
    capture: () => context.codexLinuxAppshotCapture({ origin: "fixture", requestId: "fixture", emit: () => {} }),
  };
}

for (const backend of ["x11", "i3"]) {
  test(`AppShots activates the covered ${backend} target and restores Desktop before delivery`, async () => {
    const fixture = x11AppshotCaptureFixture({ backend });
    await fixture.capture();
    assert.equal(fixture.updates.find((update) => update.type === "metadata").app.name, "Chromium");
    assert.equal(fixture.updates.find((update) => update.type === "screenshot").screenshotDataURL,
      "data:image/png;base64,CHROMIUM");
    assert.deepEqual(fixture.activations, [0x200, 0x100]);
    assert.equal(fixture.updates.at(-1).type, "completed");
  });
}

test("AppShots focuses i3 and Sway windows the way the i3 backend reports them", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const calls = [];
  const context = vm.createContext({
    Buffer, console: { warn() {} }, setTimeout,
    process: { env: {}, pid: 101, platform: "linux" },
    require(name) {
      assert.equal(name, "node:child_process");
      return { execFile(program, args, _options, callback) {
        calls.push([program, ...args]);
        callback(null, '[{"success":true}]', "");
      } };
    },
  });
  vm.runInContext(patched.slice(patched.lastIndexOf(";function codexLinuxAppshotRequire")), context);

  // swaymsg only when i3-msg is missing, as the backend's ipc_program does.
  for (const [installed, expected] of [
    [["i3-msg", "swaymsg"], "i3-msg"],
    [["swaymsg"], "swaymsg"],
    [["i3-msg"], "i3-msg"],
    [[], "i3-msg"],
  ]) {
    context.codexLinuxAppshotExecutablePath = (names) =>
      names.find((name) => installed.includes(name)) ?? null;
    assert.equal(context.codexLinuxAppshotI3Program(), expected);
  }

  // X11 windows take their decimal id; a native Wayland window on Sway is
  // 2^32 plus its container id and is focused by con_id, as i3_focus_command
  // does. The socket the backend would pick goes in front with -s.
  context.codexLinuxAppshotI3Program = () => "swaymsg";
  context.codexLinuxAppshotI3Socket = () => null;
  for (const window_id of [0x200, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 7]) {
    assert.equal(await context.codexLinuxAppshotFocusWindow({ window_id }, "i3"), true);
  }
  context.codexLinuxAppshotI3Socket = () => "/run/user/1000/sway-ipc.1000.42.sock";
  assert.equal(await context.codexLinuxAppshotFocusWindow({ window_id: 0x200 }, "i3"), true);
  assert.deepEqual(calls, [
    ["swaymsg", '[id="512"] focus'],
    ["swaymsg", '[id="4294967295"] focus'],
    ["swaymsg", '[con_id="0"] focus'],
    ["swaymsg", '[con_id="7"] focus'],
    ["swaymsg", "-s", "/run/user/1000/sway-ipc.1000.42.sock", '[id="512"] focus'],
  ]);
});

test("AppShots finds the i3 or Sway socket in the backend's order", async (t) => {
  const net = require("node:net");
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const runtime = makeSocketTempDir("as-", "sway-ipc.1000.42.sock");
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(runtime, { recursive: true, force: true });
  });
  const listen = (socketPath) => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(socketPath, () => { servers.push(server); resolve(socketPath); });
  });
  const env = {};
  const context = vm.createContext({
    Buffer, console: { warn() {} }, setTimeout,
    process: { env, pid: 101, platform: "linux" },
    require,
  });
  vm.runInContext(patched.slice(patched.lastIndexOf(";function codexLinuxAppshotRequire")), context);
  const missing = path.join(runtime, "missing.sock");
  env.XDG_RUNTIME_DIR = runtime;
  assert.equal(context.codexLinuxAppshotI3Socket(), null);
  env.I3SOCK = missing;
  assert.equal(context.codexLinuxAppshotI3Socket(), missing, "a set variable is the last resort");
  const sway = await listen(path.join(runtime, "sway-ipc.1000.42.sock"));
  assert.equal(context.codexLinuxAppshotI3Socket(), sway);
  fs.mkdirSync(path.join(runtime, "i3"));
  const i3 = await listen(path.join(runtime, "i3", "ipc-socket.7"));
  assert.equal(context.codexLinuxAppshotI3Socket(), i3, "the i3 runtime socket comes before Sway's");
  env.SWAYSOCK = sway;
  assert.equal(context.codexLinuxAppshotI3Socket(), sway, "a set variable naming a socket comes first");
});

test("AppShots ranks Sway windows by Xwayland stacking only when it lists every target", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const context = vm.createContext({
    Buffer, console: { warn() {} }, setTimeout,
    process: { env: { WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "wayland" }, pid: 101, platform: "linux" },
    require() {
      throw new Error("No module access expected");
    },
  });
  vm.runInContext(patched.slice(patched.lastIndexOf(";function codexLinuxAppshotRequire")), context);
  let stackingReads = 0;
  context.codexLinuxAppshotX11Stacking = async () => {
    stackingReads++;
    return [{ window_id: "0x1200003" }];
  };
  const chatgpt = { app_id: "codex-desktop", pid: 101, window_id: 2 ** 32 + 1, focused: true };
  const code = { app_id: "code", wm_class: "code", pid: 303, window_id: 0x1200003, focused: false };
  const firefox = { app_id: "firefox", pid: 404, window_id: 2 ** 32 + 2, focused: false };

  // Every external window is Xwayland: the stacking list covers them.
  const covered = await context.codexLinuxAppshotResolvedWindow({ backend: "i3", windows: [chatgpt, code] });
  assert.equal(covered.focusedWindow?.app_id, "code");
  assert.equal(stackingReads, 1);

  // A native Wayland window is missing from Xwayland stacking, so no target is guessed.
  const mixed = await context.codexLinuxAppshotResolvedWindow({ backend: "i3", windows: [chatgpt, firefox, code] });
  assert.equal(mixed.focusedWindow, null);
  assert.equal(stackingReads, 1);
});

for (const failure of ["activation-command", "activation-ignored", "target-changed", "focus-changed", "bounds-changed", "restore-ignored"]) {
  test(`AppShots delivers no X11 attachment on ${failure}`, async () => {
    const fixture = x11AppshotCaptureFixture({ failure });
    await assert.rejects(fixture.capture(), /activate|capture-ready|changed during capture|focus restoration/);
    assert.deepEqual(fixture.updates, []);
    assert.equal(fixture.activations.at(-1), 0x100);
    if (failure.startsWith("activation")) assert.equal(fixture.screenshots(), 0);
  });
}

test("AppShots rejects an unfocused X11 fallback from an unsupported compositor backend", async () => {
  const fixture = x11AppshotCaptureFixture({ backend: "unsupported" });
  await assert.rejects(fixture.capture(), /Unsupported.*capture/);
  assert.deepEqual(fixture.updates, []);
  assert.deepEqual(fixture.activations, []);
  assert.equal(fixture.screenshots(), 0);
});

test("AppShots binds previous windows and AX subtrees without falling back to same-process siblings", () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const context = vm.createContext({
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() { throw new Error("No module access expected"); },
  });
  vm.runInContext(patched.slice(patched.lastIndexOf(";function codexLinuxAppshotRequire")), context);
  const selected = { app_id: "chromium", wm_class: "chromium", pid: 202, title: "Selected", window_id: 512 };
  const sibling = { ...selected, title: "Sibling", window_id: 513 };
  const windows = [sibling, selected];
  assert.equal(context.codexLinuxAppshotPreviousExternalWindow(windows,
    [{ wm_class: selected.wm_class, pid: selected.pid, address: "0x200" }]), selected);
  assert.equal(context.codexLinuxAppshotPreviousExternalWindow([sibling], [selected]), null);
  assert.equal(context.codexLinuxAppshotPreviousExternalWindow(windows,
    [{ wm_class: selected.wm_class, pid: selected.pid }]), null);

  const nodes = [
    { index: 0, depth: 0, role: "application" },
    { index: 1, parent_index: 0, depth: 1, role: "frame", name: selected.title },
    { index: 2, parent_index: 1, depth: 2, role: "panel" },
    { index: 3, parent_index: 2, depth: 3, role: "label", name: "Selected content" },
    { index: 4, parent_index: 0, depth: 1, role: "frame", name: sibling.title },
    { index: 5, parent_index: 4, depth: 2, role: "label", name: "Sibling content" },
  ];
  const scoped = context.codexLinuxAppshotWindowScopedNodes(selected, nodes);
  assert.equal(scoped.error, null);
  const unnamedSibling = nodes.map(node => node.index === 4 ? { ...node, name: "" } : node);
  const unnamedScoped = context.codexLinuxAppshotWindowScopedNodes(selected, unnamedSibling);
  assert.equal(unnamedScoped.error, null);
  assert.ok(unnamedScoped.nodes.every(node => node.index < 4), "an unnamed sibling must still be excluded");
  for (const role of ["dialog", "frame", "window", "file chooser"]) {
    const mixed = nodes.map(node => node.index === 1 ? { ...node, role } : node);
    const exact = context.codexLinuxAppshotWindowScopedNodes(selected, mixed);
    assert.equal(exact.error, null);
    assert.ok(exact.nodes.every(node => node.index < 4), role + " capture leaked a sibling");
    assert.deepEqual(Array.from(exact.nodes, node => node.index), [1, 2, 3]);
    const ambiguous = mixed.map(node => node.index === 4 ? { ...node, name: selected.title } : node);
    assert.equal(context.codexLinuxAppshotAccessibilityText(selected, ambiguous), null,
      "duplicate titles across supported window roles must suppress AX text");
  }
  assert.equal(context.codexLinuxAppshotAccessibilityText({ ...selected, title: "Missing" },
    nodes.slice(0, 4)), null, "a single unmatched window cannot supply AX text");
});

test("AppShots uses one protected native GNOME focus-capture-restore transaction", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const ownWindow = {
    app_id: "codex-desktop",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: true,
    pid: 101,
    window_id: 0x100,
    wm_class: "codex-desktop",
  };
  const selected = {
    app_id: "chromium",
    bounds: { height: 700, width: 1100, x: 50, y: 50 },
    focused: false,
    pid: 202,
    title: "Example - Chromium",
    window_id: 0x200,
    wm_class: "chromium",
  };
  const updates = [];
  const commands = [];
  let nativeResult = {
    backend: "gnome-shell-extension",
    focus_restored: true,
    screenshot: {
      data_url: "data:image/png;base64,GNOME",
      height: 700,
      source: "gnome-shell-extension",
      width: 1100,
    },
    window: { ...selected, focused: true, title: "Changed title" },
  };
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  context.codexLinuxAppshotFocusedWindow = async () => ({
    backend: "gnome-shell-extension",
    focusedWindow: selected,
    returnWindow: ownWindow,
    windows: [selected, ownWindow],
  });
  context.codexLinuxAppshotBackendJson = async (args, timeout) => {
    commands.push({ args: Array.from(args), timeout });
    return nativeResult;
  };
  let ambiguousAx = false;
  context.codexLinuxAppshotAccessibilityNodes = async () => ({ error: null, nodes: [
    { index: 0, depth: 0, role: "application" },
    { index: 1, parent_index: 0, depth: 1, role: "frame", name: selected.title },
    { index: 2, parent_index: 1, depth: 2, role: "label", name: "Selected content" },
    { index: 3, parent_index: 0, depth: 1, role: "frame", name: ambiguousAx ? selected.title : "Changed title" },
    { index: 4, parent_index: 3, depth: 2, role: "label", name: "Sibling content" },
  ] });
  context.codexLinuxAppshotPrepareWindowForCapture = async () => {
    throw new Error("GNOME must not use the unprotected JavaScript focus path");
  };
  context.codexLinuxAppshotScreenshot = async () => {
    throw new Error("GNOME must not use the JavaScript screenshot path");
  };
  context.codexLinuxAppshotRestoreWindow = async () => {
    throw new Error("GNOME restoration belongs to the native transaction");
  };
  context.codexLinuxAppshotSend = (_emit, update) => {
    updates.push(update);
  };

  await context.codexLinuxAppshotCapture({
    bundleIdentifier: "chromium",
    origin: "view",
    requestId: "success",
    emit: () => {},
  });
  assert.deepEqual(commands, [{ args: ["appshot-capture", "512", "256"], timeout: 130000 }]);
  assert.deepEqual(updates.map((update) => update.type), [
    "metadata", "axText", "screenshot", "completed",
  ]);
  assert.equal(updates.find(update => update.type === "metadata").app.windowTitle, "Changed title");
  const ax = updates.find(update => update.type === "axText").text;
  assert.ok(ax.includes("Selected content"), "AX must use the window identity observed with its snapshot");
  assert.ok(!ax.includes("Sibling content"), "a newer capture title must not select an older sibling frame");
  assert.equal(updates.find((update) => update.type === "screenshot").screenshotDataURL,
    "data:image/png;base64,GNOME");

  updates.length = 0;
  ambiguousAx = true;
  await context.codexLinuxAppshotCapture({ bundleIdentifier: "chromium", origin: "view",
    requestId: "duplicate-title", emit: () => {} });
  assert.deepEqual(updates.map(update => update.type), ["metadata", "screenshot", "completed"]);

  commands.length = 0;
  updates.length = 0;
  nativeResult = { ...nativeResult, focus_restored: false };
  await assert.rejects(
    context.codexLinuxAppshotCapture({
      bundleIdentifier: "chromium",
      origin: "view",
      requestId: "invalid-restoration",
      emit: () => {},
    }),
    /did not verify capture and focus restoration/,
  );
  assert.deepEqual(updates, []);
});

test("AppShots verifies an already focused X11 target without a focus handoff", async () => {
  const fixture = x11AppshotCaptureFixture({ initiallyFocused: true });
  await fixture.capture();
  assert.equal(fixture.updates.find((update) => update.type === "screenshot").screenshotDataURL,
    "data:image/png;base64,CHROMIUM");
  assert.deepEqual(fixture.activations, []);
  assert.equal(fixture.external.focused, true);

  const changed = x11AppshotCaptureFixture({ initiallyFocused: true, failure: "target-changed" });
  await assert.rejects(changed.capture(), /changed during capture/);
  assert.deepEqual(changed.updates, []);
});

test("AppShots restores ChatGPT after successful and failed Hyprland capture", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  const ownWindow = {
    app_id: "codex-desktop",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: true,
    pid: 101,
    window_id: 0x100,
    wm_class: "codex-desktop",
  };
  const selected = {
    app_id: "chromium",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: true,
    title: "Example - Chromium",
    window_id: 0x200,
    wm_class: "chromium",
  };
  const report = {
    backend: "hyprland",
    focusedWindow: selected,
    returnWindow: ownWindow,
    windows: [{ ...ownWindow, focused: false }, selected],
  };
  const restoreCalls = [];
  const updates = [];
  const trace = [];

  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  context.codexLinuxAppshotFocusedWindow = async () => report;
  context.codexLinuxAppshotPrepareWindowForCapture = async () => report;
  context.codexLinuxAppshotAccessibilityNodes = async () => ({
    error: null,
    nodes: [],
  });
  context.codexLinuxAppshotAccessibilityText = () => "accessibility text";
  context.codexLinuxAppshotVerifyCapturedWindow = async () => {
    trace.push("verify-captured-target");
    return selected;
  };
  context.codexLinuxAppshotScreenshot = async () => ({
    dataURL: "data:image/png;base64,AA==",
  });
  context.codexLinuxAppshotSend = (_emit, update) => {
    updates.push(update.type);
    trace.push(`send:${update.type}`);
  };
  context.codexLinuxAppshotRestoreWindow = async (window) => {
    restoreCalls.push(window.window_id);
    trace.push(`restore:${window.window_id}`);
    return true;
  };

  await context.codexLinuxAppshotCapture({
    bundleIdentifier: "chromium",
    origin: "view",
    requestId: "success",
    emit: () => {},
  });
  assert.deepEqual(updates, ["metadata", "axText", "screenshot", "completed"]);
  assert.deepEqual(restoreCalls, [0x100]);
  assert.deepEqual(trace, [
    "verify-captured-target",
    "restore:256",
    "send:metadata",
    "send:axText",
    "send:screenshot",
    "send:completed",
  ]);

  restoreCalls.length = 0;
  trace.length = 0;
  context.codexLinuxAppshotScreenshot = async () => {
    throw new Error("Expected capture failure");
  };
  await assert.rejects(
    context.codexLinuxAppshotCapture({
      bundleIdentifier: "chromium",
      origin: "view",
      requestId: "failure",
      emit: () => {},
    }),
    /Expected capture failure/,
  );
  assert.deepEqual(restoreCalls, [0x100]);
  assert.deepEqual(trace, ["restore:256"]);

  updates.length = 0;
  restoreCalls.length = 0;
  trace.length = 0;
  context.codexLinuxAppshotScreenshot = async () => ({
    dataURL: "data:image/png;base64,AA==",
  });
  context.codexLinuxAppshotRestoreWindow = async (window) => {
    restoreCalls.push(window.window_id);
    trace.push(`restore-failed:${window.window_id}`);
    return false;
  };
  await assert.rejects(
    context.codexLinuxAppshotCapture({
      bundleIdentifier: "chromium",
      origin: "view",
      requestId: "restore-failure",
      emit: () => {},
    }),
    /Could not verify ChatGPT focus restoration/,
  );
  assert.deepEqual(updates, []);
  assert.deepEqual(restoreCalls, [0x100]);
  assert.deepEqual(trace, ["verify-captured-target", "restore-failed:256"]);
});

test("AppShots prefers direct X11 window capture before root screenshot fallback", () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    process: { env: {}, pid: 101, platform: "linux" },
    require() {
      throw new Error("No module access expected");
    },
  });

  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });

  const directCapture = context.codexLinuxAppshotScreenshotCommands({
    backend: "x11",
    window_id: 0x200,
  })[0];
  assert.equal(directCapture.source, "imagemagick-window");
  assert.deepEqual(Array.from(directCapture.programs), ["import", "/usr/bin/import"]);
  assert.deepEqual(Array.from(directCapture.args), ["-window", "0x200"]);
  assert.equal(directCapture.output, "append");
  for (const window_id of [0, -1, NaN, 1.5, "invalid", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      context.codexLinuxAppshotScreenshotCommands({ backend: "x11", window_id })[0].source,
      "grim",
    );
  }
  assert.equal(
    context.codexLinuxAppshotScreenshotCommands({
      backend: "wayland",
      window_id: 0x200,
    })[0].source,
    "grim",
  );
  // An X11 window under i3 or Xwayland keeps the direct capture; a native
  // Wayland window on Sway (2^32 plus its container id) has no X11 id.
  for (const window_id of [0x200, 2 ** 32 - 1]) {
    assert.deepEqual(
      Array.from(context.codexLinuxAppshotScreenshotCommands({ backend: "i3", window_id })[0].args),
      ["-window", `0x${window_id.toString(16)}`],
    );
  }
  for (const window_id of [2 ** 32, 2 ** 32 + 7]) {
    assert.equal(
      context.codexLinuxAppshotScreenshotCommands({ backend: "i3", window_id })[0].source,
      "grim",
    );
  }
});

test("AppShots captures accessibility and pixels concurrently", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  const ownWindow = {
    app_id: "codex-desktop",
    focused: false,
    pid: 101,
    window_id: 0x100,
  };
  const selected = {
    app_id: "chromium",
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    focused: true,
    window_id: 0x200,
  };
  const report = {
    backend: "hyprland",
    focusedWindow: selected,
    returnWindow: ownWindow,
    windows: [ownWindow, selected],
  };
  let releaseAccessibility;
  let screenshotStarted = false;

  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  context.codexLinuxAppshotFocusedWindow = async () => report;
  context.codexLinuxAppshotPrepareWindowForCapture = async () => report;
  context.codexLinuxAppshotAccessibilityNodes = () =>
    new Promise((resolve) => {
      releaseAccessibility = () => resolve({ error: null, nodes: [] });
    });
  context.codexLinuxAppshotAccessibilityText = () => "";
  context.codexLinuxAppshotVerifyCapturedWindow = async () => selected;
  context.codexLinuxAppshotScreenshot = async () => {
    screenshotStarted = true;
    return { dataURL: "data:image/png;base64,AA==" };
  };
  context.codexLinuxAppshotRestoreWindow = async () => true;
  context.codexLinuxAppshotSend = () => {};

  const capture = context.codexLinuxAppshotCapture({
    bundleIdentifier: "chromium",
    origin: "view",
    requestId: "parallel",
    emit: () => {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(screenshotStarted, true);
  releaseAccessibility();
  await capture;
});

test("AppShots serializes capture transactions", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const scheduled = [];
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout(callback) {
      scheduled.push(callback);
      return scheduled.length;
    },
  });
  const started = [];
  const releases = [];
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  context.codexLinuxAppshotCapture = ({ requestId }) =>
    new Promise((resolve) => {
      started.push(requestId);
      releases.push(resolve);
    });
  context.codexLinuxAppshotSend = () => {};

  const disposed = [];
  const updateStub = (name) => ({
    dup() {
      const retained = (update) => Promise.resolve(update);
      retained[Symbol.dispose] = () => disposed.push(name);
      return retained;
    },
  });
  context.codexLinuxAppshotStartCapture({
    bundleIdentifier: "first",
    origin: "view",
    requestId: "first",
    onUpdate: updateStub("first"),
  });
  context.codexLinuxAppshotStartCapture({
    bundleIdentifier: "second",
    origin: "view",
    requestId: "second",
    onUpdate: updateStub("second"),
  });
  scheduled.splice(0).forEach((callback) => callback());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["first"]);

  releases.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["first", "second"]);
  releases.shift()();
  await context.codexLinuxAppshotCaptureQueue;
});

test("AppShots retains the RPC update callback until the capture settles or the service aborts", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
    // Electron exposes `Symbol.dispose` natively; share the host realm symbol here.
    Symbol,
  });
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
  const events = [];
  const stub = (name) => ({
    dup() {
      events.push(["dup", name]);
      const retained = (update) => {
        events.push(["update", name, update.type]);
        return Promise.resolve();
      };
      retained[Symbol.dispose] = () => events.push(["dispose", name]);
      return retained;
    },
  });

  const settled = context.codexLinuxAppshotUpdateSink(stub("settled"), new AbortController().signal);
  settled({ type: "metadata" });
  settled({ type: "completed" });
  settled({ type: "screenshot" });

  const aborts = new AbortController();
  const aborted = context.codexLinuxAppshotUpdateSink(stub("aborted"), aborts.signal);
  aborted({ type: "axText" });
  aborts.abort();
  aborted({ type: "failed" });

  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ["dup", "settled"],
    ["update", "settled", "metadata"],
    ["update", "settled", "completed"],
    ["dispose", "settled"],
    ["dup", "aborted"],
    ["update", "aborted", "axText"],
    ["dispose", "aborted"],
  ]);

  const done = new AbortController();
  done.abort();
  assert.equal(context.codexLinuxAppshotStartCapture({ origin: "view", requestId: "late", bundleIdentifier: "x", onUpdate: stub("late"), signal: done.signal }), null);
  assert.equal(context.codexLinuxAppshotStartCapture({ origin: "view", requestId: "none", bundleIdentifier: "x", onUpdate: null }), null);
  assert.equal(events.some(([, name]) => name === "late"), false);
});

test("AppShots preserves window captures and cleans private temporary directories", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "appshots-private-capture-"));
  const captureDirs = [];
  const chmodModes = [];
  let failCaptures = false;
  let failDirectCapture = false;
  const cropArgs = [];

  assert.ok(helperStart >= 0);

  const fakeFs = {
    ...fs,
    mkdtempSync(prefix) {
      const captureDir = fs.mkdtempSync(prefix);
      captureDirs.push(captureDir);
      return captureDir;
    },
    chmodSync(target, mode) {
      chmodModes.push(mode);
      fs.chmodSync(target, mode);
    },
  };
  const fakeChildProcess = {
    execFile(program, args, options, callback) {
      if (failCaptures) {
        callback(new Error("Expected capture failure"), "", "expected failure");
        return;
      }
      if (program.endsWith("import") && args[1] === "0x200") {
        if (failDirectCapture) callback(new Error("Direct capture unavailable"), "", "");
        else {
          fs.writeFileSync(args.at(-1), "window source");
          callback(null, "", "");
        }
        return;
      }
      if (program.endsWith("grim")) {
        fs.writeFileSync(args.at(-1), "source");
        callback(null, "", "");
        return;
      }
      if (program.endsWith("identify")) {
        callback(null, "100 100", "");
        return;
      }
      if (program.endsWith("convert")) {
        cropArgs.push(args[2]);
        fs.writeFileSync(args.at(-1), "crop");
        callback(null, "", "");
        return;
      }
      callback(new Error(`Unexpected program: ${program}`), "", "unexpected program");
    },
  };
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: process.pid, platform: "linux", resourcesPath: "" },
    require(moduleName) {
      if (moduleName === "node:fs") return fakeFs;
      if (moduleName === "node:os") return { tmpdir: () => tempRoot };
      if (moduleName === "node:path") return path;
      if (moduleName === "node:child_process") return fakeChildProcess;
      if (moduleName === "electron") {
        return {
          nativeImage: {
            createFromPath: () => ({
              getSize: () => ({ width: 0, height: 0 }),
            }),
          },
        };
      }
      throw new Error(`Unexpected module: ${moduleName}`);
    },
    setTimeout,
  });

  try {
    vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });
    const result = await context.codexLinuxAppshotScreenshot(
      { bounds: { height: 40, width: 50, x: 0, y: 0 } },
      [],
    );

    assert.equal(result?.width, 50);
    assert.equal(result?.height, 40);
    assert.match(result?.dataURL ?? "", /^data:image\/png;base64,/);
    assert.equal(captureDirs.length, 1);
    assert.equal(fs.existsSync(captureDirs[0]), false);

    for (const backend of ["x11", "i3"]) {
      const direct = await context.codexLinuxAppshotScreenshot(
        { backend, window_id: 0x200, bounds: { x: 20, y: 30, width: 50, height: 40 } },
        [],
      );
      assert.equal(direct.width, 100);
      assert.equal(direct.height, 100);
      assert.equal(cropArgs.at(-1), "100x100+0+0");
      assert.match(direct.source, /^imagemagick-window:/);
    }
    failDirectCapture = true;
    const fallback = await context.codexLinuxAppshotScreenshot(
      { backend: "x11", window_id: 0x200, bounds: { x: 20, y: 30, width: 50, height: 40 } },
      [],
    );
    assert.equal(fallback.width, 50);
    assert.equal(fallback.height, 40);
    assert.equal(cropArgs.at(-1), "50x40+20+30");
    assert.match(fallback.source, /^grim:/);

    const nativeCrops = [];
    const nativeImage = {
      createFromPath: () => ({
        getSize: () => ({ width: 100, height: 100 }),
        crop: (rect) => {
          nativeCrops.push({ ...rect });
          return { getSize: () => ({ width: rect.width, height: rect.height }) };
        },
      }),
    };
    const native = context.codexLinuxAppshotCropNativeImage(nativeImage, "source.png", null);
    assert.equal(native.width, 100);
    assert.equal(native.height, 100);
    assert.deepEqual(nativeCrops, [{ x: 0, y: 0, width: 100, height: 100 }]);
    assert.equal(context.codexLinuxAppshotCropNativeImage({
      createFromPath: () => ({ getSize: () => ({ width: NaN, height: NaN }) }),
    }, "invalid.png", null), null);

    failCaptures = true;
    const failedResult = await context.codexLinuxAppshotScreenshot(
      { bounds: { height: 40, width: 50, x: 0, y: 0 } },
      [],
    );

    assert.equal(failedResult, null);
    assert.ok(captureDirs.length > 1);
    assert.deepEqual(chmodModes, captureDirs.map(() => 0o700));
    assert.ok(captureDirs.every((captureDir) => !fs.existsSync(captureDir)));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("current AppShots hotkey owner supports Linux and registers a saved bare-modifier shortcut", () => {
  const pristine = currentAppshotHotkeyMainBundleFixture();
  const patched = applyPatchTwice(applyLinuxAppshotHotkeyPatch, pristine);

  assert.equal(matchesLinuxAppshotHotkeyContract(pristine), true);
  assert.equal(matchesLinuxAppshotHotkeyContract(patched), true);
  assert.match(patched, /process\.platform==="linux"\|\|"darwin"===process\.platform/);
  assert.match(patched, /process\.platform!=="darwin"&&\(process\.platform!=="linux"\|\|codexLinuxAppshotIsWayland\(\)\)/);
  assert.match(patched, /"super","meta","win"/);
  assert.match(patched, /process\.platform==="linux"\?null:"DoubleCommand"/);

  const context = vm.createContext({
    process: { env: { XDG_SESSION_TYPE: "x11" }, platform: "linux" },
  });
  vm.runInContext(patched, context);
  const noSavedShortcut = new context.AppshotHotkeys({ getStored() {} });
  assert.equal(noSavedShortcut.getState().supported, true);
  assert.equal(noSavedShortcut.getState().configuredHotkey, null);
  assert.equal(noSavedShortcut.getState().linuxWayland, false);
  assert.equal(noSavedShortcut.getState().isActive, false);

  const savedShortcut = new context.AppshotHotkeys({ getStored: () => "DoubleAlt" });
  assert.equal(savedShortcut.getState().supported, true);
  assert.equal(savedShortcut.getState().isActive, true);
  assert.equal(context.registered.hotkey, "DoubleOption");
  assert.equal(context.registered.trigger, "immediatePress");
  assert.equal(context.hotkeyEligible("DoubleAlt"), true);
  assert.deepEqual(new Set(context.modifiers), new Set(["cmdorctrl", "command", "cmd", "control", "ctrl",
    "alt", "option", "super", "meta", "win", "shift"]));
});

test("AppShots hotkey Linux eligibility remains disabled for Wayland bare modifiers", () => {
  const patched = applyLinuxAppshotHotkeyPatch(currentAppshotHotkeyMainBundleFixture());
  const context = vm.createContext({
    process: { env: { WAYLAND_DISPLAY: "wayland-0" }, platform: "linux" },
  });
  vm.runInContext(patched, context);
  assert.equal(context.hotkeyEligible("DoubleAlt"), false);
  assert.equal(new context.AppshotHotkeys({ getStored() {} }).getState().linuxWayland, true);
});

test("AppShots hotkey patch fails closed for missing, partial, duplicate, and ambiguous owners", () => {
  const pristine = currentAppshotHotkeyMainBundleFixture();
  const patched = applyLinuxAppshotHotkeyPatch(pristine);
  const partial = patched.replace('process.platform==="linux"||', "");
  const missing = "globalThis.appshotHotkeyState=`appshot-hotkey-state`";
  const retired = pristine.replace("let m=oe(e)??a7(e)", "let m=oe(e)");
  const mixedContracts = `${pristine}function duplicate(e,t=process.platform){return"darwin"===t&&null!=oe(e)}`;
  for (const source of [
    missing,
    retired,
    mixedContracts,
    partial,
    pristine + pristine,
    patched + patched,
    pristine + patched,
  ]) {
    assert.equal(matchesLinuxAppshotHotkeyContract(source), false);
    assert.deepEqual(captureWarnings(() => {
      assert.equal(applyLinuxAppshotHotkeyPatch(source), source);
    }), [
      "WARN: Could not find one complete current AppShots hotkey owner - skipping Linux AppShots hotkey patch",
    ]);
  }
});

test(
  "signed upstream main process exposes exactly one AppShots capture service chunk",
  { skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null },
  () => {
    const { findMainProcessChunks } = require("../../scripts/patches/lib/assets.js");
    const mainProcess = findMainProcessChunks(process.env.CODEX_SIGNED_EXTRACTED_APP);
    const changed = [];
    for (const name of mainProcess.chunks) {
      const source = fs.readFileSync(path.join(mainProcess.buildDir, name), "utf8");
      let patched;
      captureWarnings(() => {
        patched = applyLinuxAppshotMainProcessPatch(source);
      });
      if (patched === source) continue;
      changed.push(name);
      assert.equal(applyLinuxAppshotMainProcessPatch(patched), patched);
      assert.doesNotThrow(() => new vm.Script(patched));
    }
    assert.equal(changed.length, 1, changed.join(", "));
  },
);

test("AppShots refuses global electron fallback, desktop-origin crop fallback, and leaks of context markers", async () => {
  const patched = applyLinuxAppshotMainProcessPatch(appshotMainProcessBundleFixture());
  const helperStart = patched.lastIndexOf(";function codexLinuxAppshotRequire");
  const context = vm.createContext({
    Buffer,
    console: { warn() {} },
    process: { env: {}, pid: 101, platform: "linux", resourcesPath: "" },
    require() {
      throw new Error("No module access expected");
    },
    setTimeout,
  });
  vm.runInContext(patched.slice(helperStart), context, { timeout: 1_000 });

  const stateCalls = [];
  context.codexLinuxAppshotBackendJson = async (args) => {
    stateCalls.push(Array.from(args));
    return [];
  };
  const axResult = await context.codexLinuxAppshotAccessibilityNodes(
    { app_id: "org.example.App", wm_class: "ExampleApp", title: "Window" },
    "org.example.App",
  );
  assert.deepEqual(Array.from(axResult.nodes), []);
  assert.equal(stateCalls.some((args) => args.includes("electron")), false);

  const line = context.codexLinuxAppshotNodeLine({
    role: "panel",
    depth: 1,
    name: "codex-linux-desktop-context:v1:eyJzZWNyZXQiOiJ0b2tlbiJ9 extra",
  });
  assert.equal(line.includes("eyJzZWNyZXQiOiJ0b2tlbiJ9"), false);
  assert.match(line, /codex-linux-desktop-context:v1:<redacted>/);

  const rects = context.codexLinuxAppshotCropRects(
    { bounds: { x: 400, y: 300, width: 200, height: 150 } },
    [{ bounds: { x: 100, y: 50, width: 1000, height: 800 } }],
  );
  assert.deepEqual(
    Array.from(rects, ({ x, y, width, height }) => ({ x, y, width, height })),
    [
      { x: 400, y: 300, width: 200, height: 150 },
      { x: 300, y: 250, width: 200, height: 150 },
    ],
  );
  assert.equal(rects.some((rect) => rect.x === 0 && rect.y === 0), false);
});

test("Neon AppShots three-term shortcut registration patches and repeats", () => {
  const source = currentAppshotHotkeyMainBundleFixture().replace(
    "??a7(e);", '??a7(e)??fallbackShortcut(e);',
  );
  assert.notEqual(source, currentAppshotHotkeyMainBundleFixture());
  const patched = applyLinuxAppshotHotkeyPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /\?\?a7\(e\)\?\?fallbackShortcut\(e\)/);
  assert.equal(applyLinuxAppshotHotkeyPatch(patched), patched);
  const drifted = source.replace("fallbackShortcut(e)", "fallbackShortcut(other)");
  assert.equal(applyLinuxAppshotHotkeyPatch(drifted), drifted);
});

test("AppShots adds no implicit Dot shortcut on Linux and keeps a stored one", () => {
  const patched = applyPatchTwice(applyLinuxAppshotHotkeyPatch, currentAppshotHotkeyMainBundleFixture());
  const dotFor = (platform, stored) => {
    const context = vm.createContext({ process: { env: { XDG_SESSION_TYPE: "x11" }, platform } });
    vm.runInContext(patched, context);
    const hotkeys = new context.AppshotHotkeys({ getStored() {} });
    hotkeys.hotkeys.chat = "Ctrl+Shift+A";
    hotkeys.globalState = { getStored: () => stored };
    hotkeys.applyDotDefault();
    return hotkeys.hotkeys.dot;
  };

  assert.equal(dotFor("linux", undefined), null);
  assert.equal(dotFor("linux", "DoubleShift"), "DoubleShift");
  assert.equal(dotFor("darwin", undefined), "DoubleShift");
});

test("AppShots availability ports the module atom and query owners together", () => {
  const chunk = 'var __webpack_modules__={owner:(function(e,t,n){' +
    'let c=r.i(l.u,(e,{get:t})=>{let n=t(s.I);if(!y(n)||!t(u.J,"1304276663")||"windows"===n&&!t(u.J,"2124127696"))return!1;' +
    'let{data:r}=t(o.b,{hostId:e});return null!=r&&r.requirements?.allowAppshots!==!1});' +
    'function y(e){return"macOS"===e||"windows"===e}' +
    'n.d(t,{},{M:async function({scope:e,hostId:t,queryClient:n}){let r=e.get(s.I);' +
    'if(!y(r)||!u.i(e,"1304276663")||"windows"===r&&(!u.i(e,"2124127696")||!(await e.query.getOrFetch(a.J)).supported))return!1;' +
    'let i=await n.ensureQueryData({queryKey:o.U({hostId:t}),queryFn:()=>o.G(e,t)});return i.requirements?.allowAppshots!==!1}})})};';
  const patched = applyPatchTwice(applyLinuxAppshotAvailabilityPatch, chunk);

  assert.equal(patched.split('"linux"!==').length - 1, 0);
  assert.equal(patched.split('!=="linux"/*').length - 1, 2);
  assert.equal(patched.split("allowAppshots!==!1").length - 1, 2);
  for (const drifted of [
    chunk.replace('r.i(l.u,', '(0,r.i)(l.u,'),
    chunk.replace('!u.i(e,"1304276663")', '!u.i(e,"other")'),
  ]) {
    assert.equal(applyLinuxAppshotAvailabilityPatch(drifted), drifted);
  }
});

function appshotSharedPredicateBundleFixture() {
  return [
    'let l=["appshot-hotkey-state"],d=atom((e,{get:t})=>{let n=t(platform);',
    'if(!f(n)||!t(accountFlag)||"windows"===n&&!t(windowsFlag))return!1;',
    "let{data:r}=t(requirements,{hostId:e});return null!=r&&r.requirements?.allowAppshots!==!1}),",
    'c=atom(({get:e})=>{if("legacy"===e(mode))return!1;let t=e(state).data;return t?.supported===!0});',
    "atom(({get:e})=>e(state).data?.spotSupported===!0);let v=atom(({get:e})=>e(c)&&e(state).data?.dotHotkey!==void 0);",
    'function f(e){return"macOS"===e||"windows"===e}',
    "n.d(t,{},{FM:c,MX:async function({scope:e,hostId:t,queryClient:n}){let r=e.get(platform);",
    "if(!f(r)||!e.get(accountFlag))return!1;let i=await n.ensureQueryData({hostId:t});return i.requirements?.allowAppshots!==!1}})",
  ].join("");
}


test("enables AppShots for the shared account and host predicate on Linux", () => {
  const patched = applyPatchTwice(
    applyLinuxAppshotAvailabilityPatch,
    appshotSharedPredicateBundleFixture(),
  );

  assert.match(
    patched,
    /"linux"===e\/\*codexLinuxAppshotsPlatformAvailable\*\/\|\|"macOS"===e\|\|"windows"===e\}/,
  );
  assert.equal(matchesLinuxAppshotAvailabilityContract(patched), true);
  assert.doesNotThrow(() => new Function(patched));
  assert.equal(patched.replace('"linux"===e/*codexLinuxAppshotsPlatformAvailable*/||', ""),
    appshotSharedPredicateBundleFixture());
});

test("AppShots availability rejects unrelated, ambiguous, or drifted platform predicates", () => {
  const source = appshotSharedPredicateBundleFixture();
  for (const changed of [
    'const key=["appshot-hotkey-state"],allow=settings.requirements?.allowAppshots!==!1;function unrelated(p){return"macOS"===p||"windows"===p}',
    source + source,
    source + applyLinuxAppshotAvailabilityPatch(source),
    source.replace("if(!f(n)", "if(!other(n)"),
    source.replace("if(!f(r)", "if(!other(r)"),
    source.replace("if(!f(n)", "if(!f(other)"),
    source.replace("if(!f(r)", "if(!f(other)"),
    source.replace("r.requirements?.allowAppshots", "r.requirements?.other"),
    source.replace("i.requirements?.allowAppshots", "i.requirements?.other"),
    // Adjacent module factories can reuse the same minified function name.
    "({a:(function(){" + source.replace("function f(", "}),b:(function(){function f(") + "})})",
    source.replace('return"macOS"===e', 'return"linux"===e||"macOS"===e'),
  ]) {
    assert.equal(matchesLinuxAppshotAvailabilityContract(changed), false);
    const warnings = captureWarnings(() => assert.equal(applyLinuxAppshotAvailabilityPatch(changed), changed));
    assert.equal(warnings.length, 1);
  }
});

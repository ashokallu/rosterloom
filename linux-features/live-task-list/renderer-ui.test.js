"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { readInstalledAsarSubset } = require("./installed-asar.js");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {
  NOTIFY_TAP_MARKER,
  applyTaskListNotificationTapSource,
  applyTaskListWebviewUiPatch,
  applyTaskListDraftLauncherPatch,
  buildRendererRuntimeSource,
  descriptors: rendererDescriptors,
  findReactWebviewModuleId,
} = require("./renderer-ui.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const {
  transportModule, consumerModule, hostMessageEntry, transportChunk,
} = require("../../tests/fixtures/rspack-ipc-request.cjs");
// The renderer transport chunk that carries the host request bridge, and the
// entry chunk that defines the signed host-message singleton.
const transportAsset = () => transportChunk(897228, transportModule(), consumerModule());
const entryAsset = (assetsDir) => fs.writeFileSync(
  path.join(path.basename(assetsDir) === "async" ? path.dirname(assetsDir) : assetsDir, "entry.js"), hostMessageEntry());

// Chunks shaped like the upstream webview bundle: a request module that carries the notification
// tap, and a chat tool-renderer registry that the retired chat-card patch used to rewrite.
const wrapChunk = (id, modules) =>
  `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;
const REQUEST_CHUNK = wrapChunk(10,
  'Req(e,t,n){n.d(t,{post:()=>s});var i=n("fetch");async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}function x(n){if("mcp-notification"===n.type)return void(e=>{return e})(n)}var r=n("zd8w-react");r.useEffect(()=>{});r.useState(0);r.useRef(null);}');
const TOOL_REGISTRY_CHUNK = wrapChunk(30,
  'Acby(e,t,n){n.d(t,{rF:()=>eo,Q1:()=>el});var j=n("jsx"),o=n("ns");let g=[o.PD,null].map(e=>({namespace:e,render:v,persistentInCollapsedConversation:!0,standaloneInConversation:!0,tool:"sI"})),ea=[{namespace:o.PD,render:v,tool:"at"}];function v(){return(0,j.jsx)("div",{children:(0,j.jsxs)("span",{})})}let er=[...g,...ea];function eo(e){return er.find(t=>t.namespace===e.namespace&&t.tool===e.tool)}function el(e){return eo(e)?.persistentInCollapsedConversation===!0}}');

test("applyTaskListNotificationTapSource taps mcp-notification uniquely, executes safely, and fails closed", () => {
  const sample = 'function handle(n){if("mcp-notification"===n.type)return void(e=>{log.push(e);})(n.payload)}';
  const patched = applyTaskListNotificationTapSource(sample);
  assert.equal(patched.changed, 1);
  assert.equal(patched.matched, 1);
  assert.equal(applyTaskListNotificationTapSource(patched.source).changed, 0);

  const seen = [];
  const log = [];
  const ctx = {
    log,
    __codexLinuxLiveTaskListNotifyV1: (e) => seen.push(e),
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(`${patched.source}; handle({type:"mcp-notification",payload:{method:"turn/completed",params:{threadId:"t1"}}});`, ctx);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "turn/completed");
  assert.equal(log.length, 1);

  assert.equal(applyTaskListNotificationTapSource("function x(){}").matched, 0);
  const dup = sample + "\n" + sample;
  assert.equal(applyTaskListNotificationTapSource(dup).matched, 2);
});

test("applyTaskListWebviewUiPatch taps host notifications and leaves chat tool calls on their upstream renderer", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-ui-tap-"));
  try {
    const asyncDir = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(asyncDir, { recursive: true });
    fs.writeFileSync(path.join(asyncDir, "10.js"), REQUEST_CHUNK, "utf8");
    fs.writeFileSync(path.join(asyncDir, "30.js"), TOOL_REGISTRY_CHUNK, "utf8");
    fs.writeFileSync(path.join(asyncDir, "3.js"), transportAsset(), "utf8");
    entryAsset(asyncDir);

    const first = applyTaskListWebviewUiPatch(root);
    // The notification tap and the host request bridge on the transport chunk.
    assert.equal(first.changed, 2);
    assert.equal(first.tapChanged, 1);
    assert.equal(first.assetName, "async/10.js");
    assert.equal(fs.readFileSync(path.join(asyncDir, "30.js"), "utf8"), TOOL_REGISTRY_CHUNK,
      "the tool-renderer registry is untouched");
    const tapped = fs.readFileSync(path.join(asyncDir, "10.js"), "utf8");
    assert.equal(tapped.split(NOTIFY_TAP_MARKER).length - 1, 1);
    assert.equal(applyTaskListWebviewUiPatch(root).changed, 0);
    assert.equal(fs.readFileSync(path.join(asyncDir, "10.js"), "utf8"), tapped);
    assert.equal(findReactWebviewModuleId(root, ["async/10.js"]), "zd8w-react");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("applyTaskListWebviewUiPatch writes nothing when two webview chunks carry the notification tap", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-ui-tap-ambiguous-"));
  try {
    const asyncDir = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(asyncDir, { recursive: true });
    const duplicate = wrapChunk(40, 'Other(e){if("mcp-notification"===e.type)return void(t=>{return t})(e)}');
    fs.writeFileSync(path.join(asyncDir, "10.js"), REQUEST_CHUNK, "utf8");
    fs.writeFileSync(path.join(asyncDir, "40.js"), duplicate, "utf8");
    fs.writeFileSync(path.join(asyncDir, "3.js"), transportAsset());
    entryAsset(asyncDir);

    const refused = applyTaskListWebviewUiPatch(root);
    assert.equal(refused.changed, 0);
    assert.match(refused.reason, /not unique/);
    assert.equal(fs.readFileSync(path.join(asyncDir, "10.js"), "utf8"), REQUEST_CHUNK);
    assert.equal(fs.readFileSync(path.join(asyncDir, "40.js"), "utf8"), duplicate);

    fs.rmSync(path.join(asyncDir, "40.js"));
    assert.equal(applyTaskListWebviewUiPatch(root).changed, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("renderer-ui descriptors keep the notification tap and the Tasks-panel header control", () => {
  assert.equal(rendererDescriptors.length, 2);
  assert.equal(rendererDescriptors[0].id, "live-task-list-renderer-ui");
  assert.equal(rendererDescriptors[0].phase, "extracted-app:post-webview");
  assert.ok(rendererDescriptors[0].order > 20770);
  assert.match(rendererDescriptors[0].skipDescription, /notification tap/);
  assert.equal(rendererDescriptors[1].id, "live-task-list-toolbar");
  assert.equal(rendererDescriptors[1].phase, "extracted-app:post-webview");
  assert.ok(rendererDescriptors[1].order > rendererDescriptors[0].order);
});

// The current package keeps the conversation creation function and the submit
// handler in one module: the handler's startWithoutFirstTurn guard names the
// creation function, and the handler awaits it once with every argument.
const DRAFT_SUBMIT_CHUNK = [
  "export const __rspack_esm_ids=[11];export const __webpack_modules__={abc(e,t,n){",
  "let create=async(k,o,options,account,extra)=>{let target={threadCreationHostId:o.host},a=null,b=null,result;",
  "return open({artifactChatSubmitDiagnostics:o.artifactChatSubmitDiagnostics,",
  "afterConversationCreated:null==a||null==b?void 0:e=>{result=prepare(a,resolve(e,b,target.threadCreationHostId))},",
  "onMessageAdded:null});};",
  "globalThis.submit={handleSubmitLocal:async(o,l,signal,{backgroundSubmitTabs:c}={})=>{var h,g;let D={context:o,featureOverrides:null};",
  "if(D.context.startWithoutFirstTurn)return h=D.context,g=D.featureOverrides,create(client(h),h,g,o,void 0);",
  "let result;switch(o.kind){case void 0:result=await create(o.backgroundThread?.clientThreadId??null,o,null,void 0,{isCurrentAccount:current})}return result}};}};",
].join("");

test("the draft Reminders launcher loads beside the ACP composer without the chat toolbar", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-draft-reminders-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const composer = path.join(assets, "composer.js");
  const unrelated = path.join(assets, "unrelated.js");
  const submit = path.join(assets, "native-submit.js");
  fs.writeFileSync(path.join(assets, "10.js"), REQUEST_CHUNK);
  fs.writeFileSync(path.join(assets, "3.js"), transportAsset());
  entryAsset(assets);
  fs.writeFileSync(submit, DRAFT_SUBMIT_CHUNK);
  fs.writeFileSync(composer, "/*codexLinuxAcpTurnPickerV1*/void 0;");
  fs.writeFileSync(unrelated, "void 1;");
  assert.deepEqual(applyTaskListDraftLauncherPatch(root), { matched: 1, changed: 3 });
  assert.deepEqual(applyTaskListDraftLauncherPatch(root), { matched: 1, changed: 0 });
  const scope = {};
  vm.runInNewContext(fs.readFileSync(composer, "utf8"), scope);
  assert.equal(typeof scope.__codexLinuxLiveTaskListDraftV1.openPanel, "function");
  assert.equal(scope.__codexLinuxLiveTaskListDraftV1.openPanel("saved-chat"), false);
  assert.equal(scope.__codexLinuxLiveTaskListWorkbenchComponentV1, undefined);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "void 1;");
  assert.match(fs.readFileSync(submit, "utf8"), /codexLinuxDraftReminderFirstSendV1/);
});

test("the draft reminder handoff blocks first Send until the exact new chat is seeded", async t => {
  const { patchDraftReminderFirstSend } = require("./renderer-ui.js");
  const requestSpec = { chunkId: 10, moduleId: "request", exportName: "post" };
  const patched = patchDraftReminderFirstSend(DRAFT_SUBMIT_CHUNK, requestSpec);
  assert.equal(typeof patched, "string");
  assert.equal(patchDraftReminderFirstSend(patched, requestSpec), patched);
  assert.equal(patchDraftReminderFirstSend(patched, {}), null);
  // The transfer is positional: a submit arm that leaves any creation parameter
  // unfilled, or fills them differently, must not be guessed at.
  for (const drifted of [DRAFT_SUBMIT_CHUNK.replace(",null,void 0,{isCurrentAccount:current})}", ",null)}"),
    DRAFT_SUBMIT_CHUNK.replace("(k,o,options,account,extra)=>", "(k,o,options,account,extra,more)=>"),
    DRAFT_SUBMIT_CHUNK.replace("if(D.context.startWithoutFirstTurn)return h=D.context,g=D.featureOverrides,create(", "if(D.context.startWithoutFirstTurn)return h=D.context,g=D.featureOverrides,other("),
    DRAFT_SUBMIT_CHUNK.replace("target.threadCreationHostId))},", "target.otherHostId))},")]) {
    assert.notEqual(drifted, DRAFT_SUBMIT_CHUNK);
    assert.equal(patchDraftReminderFirstSend(drifted, requestSpec), null);
  }
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const { createDraftReminders } = require("./draft-reminders.js");
  const draft = createDraftReminders(["Retain this default", "Remove this default"]);
  draft.loadDefaults();
  draft.remove(draft.snapshot()[1].id);
  draft.add("Owner instruction");
  draft.pin(draft.snapshot().find(item => item.text === "Owner instruction").id, true);
  const { createTaskListStore } = require("./store.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-draft-reminders-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createTaskListStore(root, { kind: "reminders" });
  const rootScope = { profile: "test-profile", rootTask: "new-chat" };
  const live = () => {};
  const scope = {
    client: context => context.backgroundThread?.clientThreadId,
    current: () => true,
    __codexLinuxLiveTaskListDraftV1: draft,
    __codexLinuxLiveTaskListHostRequestV1: async (route, { params }) => {
      assert.equal(params.threadId, rootScope.rootTask);
      assert.equal(route, "linux-live-task-list-reminders-mutate");
      await gate;
      store.update(rootScope, live, params.input, "owner");
      return { ok: true };
    },
    open: async ({ afterConversationCreated }) => {
      await afterConversationCreated?.(rootScope.rootTask);
      return store.read(rootScope, live).items;
    },
  };
  vm.runInNewContext(patched.replaceAll("export const ", "const ") + "__webpack_modules__.abc();", scope);
  const firstRead = scope.submit.handleSubmitLocal({ host: "local" });
  let started = false;
  void firstRead.then(() => { started = true; });
  await Promise.resolve();
  assert.equal(started, false);
  unblock();
  const rows = await firstRead;
  assert.deepEqual(rows.map(row => row.text), ["Owner instruction", "Retain this default"]);
  assert.equal(rows[0].pinned, true);
  assert.equal(draft.capture(), null);
});

test("the Tasks-panel runtime keeps its controller and notification bus without the chat-card claim registry", () => {
  const runtime = buildRendererRuntimeSource({ jsxRuntimeExpr: "null", reactRequireExpr: "null",
    requestSpec: null, requireExpr: null, readRoute: "/unused" });
  for (const kept of ["function codexLinuxLiveTaskListAcquireController(", "function codexLinuxLiveTaskListEnsureNotifyBus("]) {
    assert.ok(runtime.includes(kept), `${kept} stays in the runtime`);
  }
  for (const removed of ["CodexLinuxLiveTaskListCard", "codexLinuxLiveTaskListClaimLatestCall",
    "codexLinuxLiveTaskListCallRegistry", "codexLinuxLiveTaskListToolRender"]) {
    assert.equal(runtime.includes(removed), false, `${removed} is gone`);
  }
});

// Runs the thread-controller registry from the Tasks-panel runtime against a stub view module, so
// the tests below can count listeners, starts and paints directly.
function threadControllerHarness(idleMs = 20) {
  const runtime = buildRendererRuntimeSource({ jsxRuntimeExpr: "null", reactRequireExpr: "null",
    requestSpec: null, requireExpr: null, readRoute: "/unused" });
  const from = runtime.indexOf("function codexLinuxLiveTaskListAcquireController(");
  assert.ok(from >= 0, "the acquire function is part of the runtime");
  const controllers = [];
  const sandbox = {
    window: { addEventListener() {}, removeEventListener() {} },
    __codexLinuxLiveTaskListIdleMsV1: idleMs,
    codexLinuxLiveTaskListGetViewMod: () => ({ createLiveTaskListController: (options) => {
      const controller = { options, starts: 0, disposed: 0, stops: 0, resumes: 0, refreshes: 0,
        start() { controller.starts += 1; },
        stop() { controller.stops += 1; },
        resume() { controller.resumes += 1; controller.refreshes += 1; },
        refresh() { controller.refreshes += 1; },
        dispose() { controller.disposed += 1; },
        getState: () => ({ status: "ready", items: [] }) };
      controllers.push(controller);
      return controller;
    } }),
    codexLinuxLiveTaskListFetchPage() {},
    codexLinuxLiveTaskListEnsureNotifyBus: () => null,
    setTimeout, clearTimeout,
  };
  // The acquire function is the last term of the runtime, so the slice runs to its end.
  vm.runInNewContext(`${runtime.slice(from)}\nglobalThis.acquire = codexLinuxLiveTaskListAcquireController;`, sandbox);
  return { controllers, acquire: sandbox.acquire, sandbox };
}

test("a second Tasks-panel listener on a live thread paints once from cached state and does not restart the controller", () => {
  const { controllers, acquire } = threadControllerHarness();
  const first = acquire("thread-a", () => {});
  const joined = [];
  const second = acquire("thread-a", (state) => joined.push(state));
  assert.equal(controllers.length, 1, "the thread keeps one controller");
  assert.equal(controllers[0].starts, 1, "joining does not start the controller again, so nothing is cleared and refetched");
  assert.equal(joined.length, 1, "the joining listener paints once");
  assert.deepEqual(joined[0], { status: "ready", items: [] });
  second.release();
  first.release();
});

test("each controller emission repaints every live Tasks-panel listener once and never a released one", () => {
  // Listeners are open views only. Per-tool-call listeners made each emission repaint every card in a
  // chat, so this test pins one paint per open view.
  const { controllers, acquire } = threadControllerHarness();
  const paints = { panel: 0, workbench: 0, released: 0 };
  const panel = acquire("thread-a", () => { paints.panel += 1; });
  const workbench = acquire("thread-a", () => { paints.workbench += 1; });
  const released = acquire("thread-a", () => { paints.released += 1; });
  released.release();
  paints.panel = 0;
  paints.workbench = 0;
  paints.released = 0;
  controllers[0].options.onStateChange({ status: "ready", items: [] });
  assert.deepEqual(paints, { panel: 1, workbench: 1, released: 0 });
  panel.release();
  workbench.release();
});

test("a released controller stays idle for its thread and is disposed after the idle window", async () => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const { controllers, acquire, sandbox } = threadControllerHarness(20);
  const first = acquire("thread-a", () => {});
  first.release();
  assert.equal(controllers[0].disposed, 0, "the released controller stays idle");
  assert.equal(controllers[0].stops, 1, "the released controller suspends traffic while idle");
  const second = acquire("thread-a", () => {});
  assert.equal(controllers.length, 1, "reopening the thread reuses its controller");
  assert.equal(controllers[0].starts, 1, "and does not start it again");
  assert.equal(controllers[0].resumes, 1, "reopening the idle controller resumes and refreshes it");
  assert.equal(second.uiState, first.uiState, "the thread keeps its groups and scroll state");
  second.release();
  const other = acquire("thread-b", () => {});
  assert.equal(controllers[0].disposed, 1, "another thread disposes the idle controller at once");
  assert.equal(controllers.length, 2);
  assert.equal(controllers[1].starts, 1);
  other.release();
  await wait(60);
  assert.equal(controllers[1].disposed, 1, "the last idle controller is disposed after its window");
  assert.equal(sandbox.__codexLinuxLiveTaskListIdleControllerV1.current, null);
});

const asarPath = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
const asarAvailable = Boolean(asarPath && fs.existsSync(asarPath));

test("the installed Codex Desktop webview changes only the notification-tap chunk", {
  skip: !asarAvailable && "set CODEX_TASK_LIST_INSTALLED_ASAR to an extracted signed app.asar path to run installed acceptance",
}, () => {
  const asarPath = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
  const targetNames = new Set([
    "webview/assets/async/907538.ce3dfb2b2a.js",
    "webview/assets/async/461952.bb4069593d.js",
    "webview/assets/async/246212.63d5327e56.js",
    "webview/assets/async/327325.2d3fae4251.js",
  ]);
  const extracted = readInstalledAsarSubset(asarPath, targetNames);
  assert.equal(extracted.size, targetNames.size);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-real-asar-ui-"));
  try {
    for (const [rel, contents] of extracted) {
      const dest = path.join(root, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, contents, "utf8");
    }
    const first = applyTaskListWebviewUiPatch(root);
    assert.equal(first.changed, 1);
    assert.equal(first.tapChanged, 1);
    assert.equal(applyTaskListWebviewUiPatch(root).changed, 0);

    const changedChunks = [];
    for (const [rel, original] of extracted) {
      const patched = fs.readFileSync(path.join(root, rel), "utf8");
      if (patched === original) continue;
      changedChunks.push(rel);
      assert.equal(patchBreaksJavaScriptSyntax(original, patched), false, `${rel} stays valid JavaScript`);
      assert.ok(patched.includes(NOTIFY_TAP_MARKER), `${rel} carries the notification tap`);
    }
    assert.equal(changedChunks.length, 1, "only the notification-tap chunk changes");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Neon failed notification tap leaves a staged IPC request chunk byte-identical", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-list-ipc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const request = path.join(assets, "ipc.js");
  fs.writeFileSync(request, transportAsset());
  entryAsset(assets);
  const result = applyTaskListWebviewUiPatch(root);
  assert.equal(result.changed, 0);
  assert.match(result.reason, /notification tap asset missing/);
  assert.equal(fs.readFileSync(request, "utf8"), transportAsset());
});

test("Terra F-001 counts an adapter-only task-list repair in the archive repack decision", t => {
  const { findCodexRequestWebviewAsset } = require("../../scripts/patches/lib/assets.js");
  const { applyExtractedAppPatchDescriptors } = require("../../scripts/patches/engine.js");
  const { createPatchReport, enabledFeatureFailuresFromReport, reportHasPatchChanges } =
    require("../../scripts/lib/patch-report.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-list-adapter-repair-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const request = path.join(assets, "ipc.js");
  fs.writeFileSync(request, transportAsset());
  entryAsset(assets);
  const descriptor = rendererDescriptors.find(item => item.id === "live-task-list-renderer-ui");
  let patch;
  const run = () => {
    const report = createPatchReport();
    report.enabledFeatures = ["live-task-list"];
    applyExtractedAppPatchDescriptors(root, [{
      ...descriptor, sourceKind: "feature", featureId: "live-task-list",
      apply: (...args) => (patch = descriptor.apply(...args)),
    }], {}, report, descriptor.phase);
    return report;
  };

  const refused = run();
  assert.equal(patch.changed, 0);
  assert.match(patch.reason, /notification tap asset missing/);
  assert.equal(refused.patches[0].status, "skipped-optional");
  assert.equal(enabledFeatureFailuresFromReport(refused).length, 1);
  assert.equal(reportHasPatchChanges(refused), false);
  assert.equal(fs.readFileSync(request, "utf8"), transportAsset());

  const notify = path.join(assets, "notify.js");
  const upstreamTap = 'function notify(e){if("mcp-notification"===e.type)return void(t=>{globalThis.fixture=t})(e)}';
  const tap = applyTaskListNotificationTapSource(upstreamTap);
  assert.equal(tap.changed, 1);
  fs.writeFileSync(notify, tap.source);
  const repaired = run();
  assert.equal(patch.changed, 1);
  assert.equal(patch.tapChanged, 0);
  assert.equal(repaired.patches[0].status, "applied");
  assert.equal(reportHasPatchChanges(repaired), true);
  assert.equal(findCodexRequestWebviewAsset(assets).ipcAdapter, true);
  assert.equal(fs.readFileSync(notify, "utf8"), tap.source);

  const installedAdapter = fs.readFileSync(request, "utf8");
  const repeat = run();
  assert.equal(patch.changed, 0);
  assert.equal(repeat.patches[0].status, "already-applied");
  assert.equal(enabledFeatureFailuresFromReport(repeat).length, 0);
  assert.equal(reportHasPatchChanges(repeat), false);
  assert.equal(fs.readFileSync(request, "utf8"), installedAdapter);
});

test("Neon guarded toolbar and draft handoff share one transaction and verify the repeat", t => {
  const { applyExtractedAppPatchDescriptors } = require("../../scripts/patches/engine.js");
  const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-list-transaction-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const toolbarSource = "function render(o){let r=o.id,ee=Y(va),g=Y(!1)," +
    "me=g?`full-bleed`:`thread-edge-scroll`,ve=g?null:(0,Q.jsx)(Jl,{});" +
    "return MainContentLayout({conversationId:o.id,onOpenSubagentsPanel:o.open," +
    "node:(r==null||ee||g?null:(0,Q.jsx)(On.HeaderAction,{" +
    "actionId:`codex-conversation-share`,align:`end`,order:100," +
    "children:(0,Q.jsx)(Ui,{conversationId:r,hostId:_})}),t[51]=r)})}";
  const header = "export const __rspack_esm_id=18;export const __webpack_modules__={Header(e,t,n){" +
    'const React=n("FixtureReact");function hooks(){React.useEffect();React.useState();React.useRef()}' +
    toolbarSource + "}};";
  const files = { "ipc.js": transportAsset(), "header.js": header,
    "composer.js": "/*codexLinuxAcpTurnPickerV1*/let composer=1;" };
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(assets, name), source);
  entryAsset(assets);
  const toolbar = rendererDescriptors.find(item => item.id === "live-task-list-toolbar");
  const run = () => {
    const report = createPatchReport();
    report.enabledFeatures = ["live-task-list"];
    applyExtractedAppPatchDescriptors(root, [{ ...toolbar, sourceKind: "feature", featureId: "live-task-list" }],
      {}, report, toolbar.phase);
    return report;
  };
  assert.equal(enabledFeatureFailuresFromReport(run()).length, 1);
  for (const [name, source] of Object.entries(files)) {
    assert.equal(fs.readFileSync(path.join(assets, name), "utf8"), source);
  }

  fs.writeFileSync(path.join(assets, "submit.js"), DRAFT_SUBMIT_CHUNK);
  assert.equal(run().patches[0].status, "applied");
  const repeat = run();
  assert.equal(repeat.patches[0].status, "already-applied");
  assert.equal(enabledFeatureFailuresFromReport(repeat).length, 0);
  for (const group of ["live-task-list-toolbar", "live-task-list-draft-launcher"]) {
    assert.ok(repeat.patches[0].strategies.some(item => item.group === group && item.strategy === "already-applied"));
  }
});

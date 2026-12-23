"use strict";

// Focused regressions for the signed 26.1218.51550 drift in the ACP task UI
// patches. Every anchor that drifted keeps a fail-closed guard: the synthetic
// cases below prove the current shape is still accepted and that a drifted
// shape is refused, and the signed cases prove the same against the official
// bundle.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const engine = require("../../scripts/patches/engine.js");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const acp = require("./patch.js");
const { descriptor: newChatDraft } = require("./patches/new-chat-draft.js");
const { applyRspackAcpHomeTaskUiPatch } = require("./patches/home-task-ui.js");
const { virtualizedTurnListSlots } = require("./patches/inline-activity.js");
const { patchComposerModule, projectSelectors } = require("./rspack-composer.js");
const { rspackModules } = require("./rspack-utils.js");
const agents = require("./host-agent-tools.js");
const origin = require("./host-native-origin.js");
const community = require("../community-features-in-gui-settings/patch.js");

// --- 26.1218 new-chat navigation -------------------------------------------

const currentNavigation = [
  'const route={E:path=>path};',
  'function start(store,t,events){const{onFreshChatDraftCreated:f,onNavigate:b}=t;',
  'const H=store.prepareNavigation("/",Q);(Y||null!=H)&&((b?.(),z.preferWorkMode&&store.set(E.i,!1),t?.codexAppMode!=null)?events.push("mode"):void 0,H())}',
  'globalThis.entry={startNewConversation:start};',
].join("");

test("26.1218 New chat navigation resets the ACP draft before it commits", () => {
  assert.ok(newChatDraft.assetMatch(currentNavigation));
  const patched = newChatDraft.apply(currentNavigation);
  assert.notEqual(patched, currentNavigation);
  assert.equal(newChatDraft.apply(patched), patched);
  assert.equal(patched.split("beginNewChatDraft").length - 1, 1);
});

test("26.1218 New chat draft refuses a navigation whose Codex app-mode branch drifted", () => {
  const drifted = currentNavigation.replace("t?.codexAppMode!=null", "t?.codexAppMode2!=null");
  assert.notEqual(drifted, currentNavigation);
  assert.equal(newChatDraft.assetMatch(drifted), false);
  assert.equal(newChatDraft.apply(drifted), drifted);
});

// --- 26.1218 Home component head -------------------------------------------

const home = [
  'function Home(e){"use forget";var t,n,s;let b,k,c=(0,o.c)(621),q=a.g(ek.P),',
  '{feedNavigation:nD,isCodexHome:nV,chatHomeState:nX,homeComposerController:nQ,homeComposerMode:nJ,showHomeUtilityBar:n5}=e,',
  'or=!1,ne=(0,l.jsx)(tN.J,{start:(0,l.jsx)(eO.T,{children:t7})});',
  'let az=ne;',
  'x=(0,l.jsx)(j.G.Header,{contentFade:!1,scrollUnder:or,children:az}),x}',
].join("");

test("26.1218 Home head with a use-forget directive still owns the ACP task entry", () => {
  const patched = applyRspackAcpHomeTaskUiPatch(home);
  assert.notEqual(patched, home);
  assert.equal(patched.split("codexLinuxAcpHomeTaskUiV1").length - 1, 1);
  assert.ok(patched.includes("globalThis.__codexLinuxAcpTaskUi.Entry"));
  assert.ok(patched.includes("nV?"));
});

test("26.1218 Home entry refuses a component whose Codex flag and task state drifted apart", () => {
  const drifted = home.replace("isCodexHome:nV,chatHomeState:nX,", "isCodexHome:nV,other:nX,");
  assert.notEqual(drifted, home);
  assert.equal(applyRspackAcpHomeTaskUiPatch(drifted), drifted);
});

// --- 26.1218 native turn-list slot -----------------------------------------

const turnList = [
  '(0,r.jsx)(rp.W,{status:g,waiting:R&&sP.length>0&&null==ta&&!j&&!tW,children:',
  't?(0,r.jsx)(t.Rows,{hostId:w,conversationId:p,entries:sP,viewport:tV,onBounds:rE,ready:sy,loadEarlier:n},p):',
  '(0,r.jsx)(rO,{ref:tK,entries:re,listRef:t_,scrollController:ne,usesNativeHistoryTimeline:tt,children:',
  'z?(0,r.jsx)(lI,{groupedChoice:e,conversationId:p,entries:sP,retainedTurnKeys:rs,initialScrollOffset:T,onApiChange:sx}):',
  '(0,r.jsx)(rh.N,{groupedChoice:e,mode:"virtualized",rows:sP,retainedTurnKeys:rs,onApiChange:sx})',
  '},p)})]})]}',
].join("");

test("26.1218 turn-list slot admits the row-renderer branch and the grouping prop", () => {
  const slots = virtualizedTurnListSlots(turnList);
  assert.equal(slots.length, 1);
  const { jsx, conversation, entries } = slots[0].groups;
  assert.deepEqual([jsx, conversation, entries], ["r", "p", "sP"]);
});

test("26.1218 turn-list slot refuses a history wrapper that dropped its native-timeline flag", () => {
  const drifted = turnList.replace("usesNativeHistoryTimeline:tt,", "");
  assert.notEqual(drifted, turnList);
  assert.equal(virtualizedTurnListSlots(drifted).length, 0);
});

// --- 26.1218 shared composer root ------------------------------------------

const chunk = (id, body) =>
  `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${body}};`;
const projectChunk = chunk(1, 'P(e,t,n){n.d(t,{sel:()=>p});var i=n("cwd"),r=n("atom"),d=n("state");' +
  'let p=r.Q(d.PR,(e,{selectedProject:t,useScopedProject:n},{get:o,scope:a})=>e.derived$(null,()=>{return{activeLocalProjectCwd:t}},{equals:l()}));' +
  'function f(T,t,o){return{localConversationCwd:T?.cwd??t(i.JN,o)}}}');
const workspaceKindChunk = chunk(8, 'cwd(e,t,n){n.d(t,{EL:()=>k});let k=A.mj(({summary:s})=>s.workspaceKind)}');
const selectors = projectSelectors([{ source: projectChunk }, { source: workspaceKindChunk }]);
const composerChunk = chunk(2, 'C(e,t,n){n.d(t,{CodexComposerAdapter:()=>Composer});var Q=n("jsx"),C=n("cache"),U=n("hook"),M=n("memo"),H=n("host");' +
  'function Composer(e){let n,display,result,cache=(0,C.c)(9),{selectedProject:project}=e,task=e.task,host=U.L(M.W(H.qX,task)),' +
  'pair={conversationId:task,hostId:host},cls="class",placement=e.placement,pending=e.pending,a=e.a,b=e.b,fn=e.fn;' +
  'let placementKind=placement.kind;let{createPendingWorktree:make}=makeWorktree();' +
  'return cache[0]!==fn?(display=(0,Q.jsx)(Content,{prepareLocalSubmit:fn,handleSubmitLocal:fn,onSubmitLocal:fn,after:!0}),cache[0]=fn,cache[1]=display):display=cache[1],' +
  'cache[2]!==placement.kind||cache[3]!==cls||cache[4]!==pending||cache[5]!==a||cache[6]!==b||cache[7]!==display?' +
  '(result=(0,Q.jsxs)("div",{className:cls,"data-codex-composer-root":"","data-model-picker-pending":pending,"data-composer-placement":placementKind,children:[a,b,display]}),' +
  'cache[2]=placement.kind,cache[3]=cls,cache[4]=pending,cache[5]=a,cache[6]=b,cache[7]=display,cache[8]=result):result=cache[8],result}}');

test("26.1218 shared composer root admits the model-picker attribute", () => {
  assert.ok(selectors);
  const patched = patchComposerModule(rspackModules(composerChunk)[0], selectors);
  assert.ok(patched);
  assert.ok(patched.includes("globalThis.__codexLinuxAcpTurnPicker.Entry"));
});

test("26.1218 shared composer root refuses a renamed root marker", () => {
  const drifted = composerChunk.replace('"data-codex-composer-root":""', '"data-codex-composer-root-v2":""');
  assert.notEqual(drifted, composerChunk);
  assert.equal(patchComposerModule(rspackModules(drifted)[0], selectors), null);
});

// --- order separation --------------------------------------------------------

test("ACP app-wide General settings does not share the community-features order", () => {
  const acpDescriptor = acp.descriptors.find((item) => item.id === "acp-task-appwide-general-settings");
  const communityDescriptor = community.descriptors.find((item) => item.id === "general-list");
  assert.equal(acpDescriptor.phase, communityDescriptor.phase);
  assert.notEqual(acpDescriptor.order, communityDescriptor.order);
  const normalized = [acpDescriptor, communityDescriptor].map((descriptor, index) =>
    engine.normalizeDescriptor({ ...descriptor, sourceKind: "feature" }, "order-check", index));
  assert.deepEqual(engine.patchOrderCollisions(normalized), []);
});

// --- current signed bundle ---------------------------------------------------

const signed = process.env.CODEX_SIGNED_EXTRACTED_APP;
const assetsDir = signed == null ? null : path.join(signed, "webview", "assets");
const buildDir = signed == null ? null : path.join(signed, ".vite", "build");

function signedSources() {
  return listWebviewScriptAssets(signed).map((name) => ({
    name,
    source: fs.readFileSync(path.join(assetsDir, name), "utf8"),
  }));
}

function webviewOwner(descriptor, assets) {
  const pattern = descriptor.assetPattern ?? descriptor.pattern ?? null;
  const needles = descriptor.assetNeedles ?? null;
  const owners = assets.filter(({ name, source }) => {
    const base = name.slice(name.lastIndexOf("/") + 1);
    if (pattern != null) {
      pattern.lastIndex = 0;
      if (!pattern.test(base)) return false;
    }
    if (needles != null && !needles.every((needle) => source.includes(needle))) return false;
    return descriptor.assetMatch(source, name);
  });
  return owners;
}

test("current signed bundle accepts every in-scope ACP webview patch once", { skip: !signed }, () => {
  const assets = signedSources();
  for (const id of ["acp-new-chat-draft", "acp-home-new-task-entry", "acp-task-inline-activity"]) {
    const descriptor = acp.descriptors.find((item) => item.id === id);
    const owners = webviewOwner(descriptor, assets);
    assert.equal(owners.length, 1, id + " must have exactly one signed owner");
    const patched = descriptor.apply(owners[0].source);
    assert.notEqual(patched, owners[0].source, id + " must patch the signed owner");
    assert.equal(descriptor.apply(patched), patched, id + " must be idempotent");
  }
});

test("current signed webview anchors refuse drift", { skip: !signed }, () => {
  const assets = signedSources();
  // An upstream rename drifts every occurrence, so mutate all of them: a
  // first-occurrence replace can leave the anchored occurrence intact and
  // would let a patch that no longer recognizes the shape still apply.
  const mutations = {
    "acp-new-chat-draft": (source) => source.replaceAll('.prepareNavigation("/"', '.prepareNavigation("/drift"'),
    "acp-home-new-task-entry": (source) => source.replaceAll("isCodexHome:", "isCodexHomeDrift:"),
    "acp-task-inline-activity": (source) => source.replaceAll("usesNativeHistoryTimeline:", "usesNativeHistoryTimelineDrift:"),
  };
  for (const [id, mutate] of Object.entries(mutations)) {
    const descriptor = acp.descriptors.find((item) => item.id === id);
    const owners = webviewOwner(descriptor, assets);
    assert.equal(owners.length, 1, id + " must have exactly one signed owner");
    const drifted = mutate(owners[0].source);
    assert.notEqual(drifted, owners[0].source, id + " drift fixture must change the asset");
    assert.equal(descriptor.apply(drifted), drifted, id + " must refuse a drifted anchor");
  }
});

test("current signed bundle accepts the composer, context and MCP ingress patches", { skip: !signed }, () => {
  const assets = signedSources();
  const composers = assets.filter(({ source }) =>
    source.includes("CodexComposerAdapter:") && source.includes("data-codex-composer-root"));
  assert.ok(composers.length > 0, "signed shared composer assets are required");
  const composerSelectors = projectSelectors(assets);
  assert.ok(composerSelectors, "signed project selectors are required");
  for (const asset of composers) {
    const [module] = rspackModules(asset.source)
      .filter((found) => found.body.includes("CodexComposerAdapter:") && found.body.includes("data-codex-composer-root"));
    assert.ok(module, asset.name + " must own one composer module");
    const patched = patchComposerModule(module, composerSelectors);
    assert.ok(patched, asset.name + " must accept the shared composer patch");
    const drifted = asset.source.replace('"data-codex-composer-root":""', '"data-codex-composer-root-drift":""');
    assert.notEqual(drifted, asset.source);
    const [driftedModule] = rspackModules(drifted)
      .filter((found) => found.body.includes("CodexComposerAdapter:") && found.body.includes("data-codex-composer-root"));
    assert.equal(patchComposerModule(driftedModule, composerSelectors), null,
      asset.name + " must refuse a renamed composer root marker");
  }

  const contextAssets = assets.filter(({ source }) => source.includes("agentActivityIcon:") &&
    source.includes("isLeadingSummaryPart:") && source.includes("hiddenInConversation") &&
    source.includes("?.render?.("));
  assert.equal(contextAssets.length, 1, "signed activity context asset must be unique");
  const opticsModule = rspackModules(contextAssets[0].source)
    .find((found) => found.body.includes(".find(t=>t.namespace===e.namespace&&t.tool===e.tool)"));
  assert.ok(opticsModule, "signed activity registry module is required");
  const opticsInner = opticsModule.body.slice(1, -1);
  const opticsPatched = agents.applyAcpNativeToolOpticsSource(opticsInner, true);
  assert.notEqual(opticsPatched, opticsInner, "signed activity optics must apply");
  const contextSource = contextAssets[0].source.slice(0, opticsModule.start) + "{" + opticsPatched + "}" +
    contextAssets[0].source.slice(opticsModule.end);
  const contextPatched = agents.applyAcpNativeToolContextSource(contextSource);
  assert.notEqual(contextPatched, contextSource, "signed activity context must apply");
  const contextDrift = contextSource.replaceAll("conversationId:", "conversationIdDrift:");
  assert.notEqual(contextDrift, contextSource);
  assert.equal(agents.applyAcpNativeToolContextSource(contextDrift), contextDrift,
    "a drifted turn identity must be refused");

  const mainAssets = fs.readdirSync(buildDir).filter((name) => /^[\w-]+\.js$/.test(name))
    .map((name) => ({ name, source: fs.readFileSync(path.join(buildDir, name), "utf8") }));
  const main = mainAssets.filter(({ source }) => source.includes("async callDynamicAppTool("));
  assert.equal(main.length, 1, "signed main dispatch asset must be unique");
  const mcpPatched = origin.applyMcpIngressSource(main[0].source, "app-server-host.js");
  assert.notEqual(mcpPatched, main[0].source, "signed MCP ingress must apply");
  const mcpDrift = main[0].source.replaceAll('"codex_app"===', '"codex_app_drift"===');
  assert.notEqual(mcpDrift, main[0].source);
  assert.equal(origin.applyMcpIngressSource(mcpDrift, "app-server-host.js"), mcpDrift,
    "a drifted MCP namespace guard must be refused");
});

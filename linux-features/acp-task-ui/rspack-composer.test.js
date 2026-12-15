"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { rspackModules } = require("./rspack-utils.js");
const { projectSelectors, patchComposerModule, patchRspackComposerAssets } = require("./rspack-composer.js");
const { rendererBridgeSource, applyAcpHostRendererBridgePatch } = require("./host-renderer-bridge.js");

const chunk = (id, body) => `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${body}};`;
const project = chunk(1, 'P(e,t,n){n.d(t,{sel:()=>p});var i=n("cwd"),r=n("atom"),d=n("state");' +
  'let p=r.Q(d.PR,(e,{selectedProject:t,useScopedProject:n},{get:o,scope:a})=>e.derived$(null,()=>{return{activeLocalProjectCwd:t}},{equals:l()}));' +
  'function f(T,t,o){return{localConversationCwd:T?.cwd??t(i.JN,o)}}}');
const workspaceKind = chunk(8, 'cwd(e,t,n){n.d(t,{EL:()=>k});let k=A.mj(({summary:s})=>s.workspaceKind)}');
const selectorAssets = [{ source: project }, { source: workspaceKind }];

const composer = chunk(2, 'C(e,t,n){n.d(t,{CodexComposerAdapter:()=>Composer});var Q=n("jsx"),C=n("cache"),U=n("hook"),M=n("memo"),H=n("host");' +
  'function Composer(e){let n,display,result,cache=(0,C.c)(8),{selectedProject:project}=e,task=e.task,host=U.L(M.W(H.qX,task)),' +
  'pair={conversationId:task,hostId:host},cls="class",placement=e.placement,a=e.a,b=e.b,fn=e.fn;' +
  'let{createPendingWorktree:make}=makeWorktree();' +
  'return cache[0]!==fn?(display=(0,Q.jsx)(Content,{prepareLocalSubmit:fn,handleSubmitLocal:fn,onSubmitLocal:fn,after:!0}),cache[0]=fn,cache[1]=display):display=cache[1],' +
  'cache[2]!==placement.kind||cache[3]!==cls||cache[4]!==a||cache[5]!==b||cache[6]!==display?' +
  '(result=(0,Q.jsxs)("div",{className:cls,"data-codex-composer-root":"","data-composer-placement":placement.kind,children:[a,b,display]}),' +
  'cache[2]=placement.kind,cache[3]=cls,cache[4]=a,cache[5]=b,cache[6]=display,cache[7]=result):result=cache[7],result}}');
const aliasedComposer = composer.replace('let{createPendingWorktree:', 'let placementKind=placement.kind;let{createPendingWorktree:')
  .replace('"data-composer-placement":placement.kind', '"data-composer-placement":placementKind');
// Upstream 26.1120 added a `ref` prop to the shared composer root and moved
// the placement value behind a local alias, so the root element carries one
// more memo slot than the earlier upstream did.
const refComposer = chunk(2, 'C(e,t,n){n.d(t,{CodexComposerAdapter:()=>Composer});var Q=n("jsx"),C=n("cache"),U=n("hook"),M=n("memo"),H=n("host");' +
  'function Composer(e){let n,display,result,cache=(0,C.c)(9),{selectedProject:project}=e,task=e.task,host=U.L(M.W(H.qX,task)),' +
  'pair={conversationId:task,hostId:host},cls="class",placement=e.placement,ref=e.ref,a=e.a,b=e.b,fn=e.fn;' +
  'let placementKind=placement.kind;let{createPendingWorktree:make}=makeWorktree();' +
  'return cache[0]!==fn?(display=(0,Q.jsx)(Content,{prepareLocalSubmit:fn,handleSubmitLocal:fn,onSubmitLocal:fn,after:!0}),cache[0]=fn,cache[1]=display):display=cache[1],' +
  'cache[2]!==placement.kind||cache[3]!==cls||cache[4]!==ref||cache[5]!==a||cache[6]!==b||cache[7]!==display?' +
  '(result=(0,Q.jsxs)("div",{className:cls,ref:ref,"data-codex-composer-root":"","data-composer-placement":placementKind,children:[a,b,display]}),' +
  'cache[2]=placement.kind,cache[3]=cls,cache[4]=ref,cache[5]=a,cache[6]=b,cache[7]=display,cache[8]=result):result=cache[8],result}}');
const { transportModule, consumerModule, hostMessageEntry, transportChunk } = require("../../tests/fixtures/rspack-ipc-request.cjs");
const request = transportChunk(897228, transportModule(), consumerModule());

for (const [variant, composerSource] of [["direct placement", composer], ["aliased placement", aliasedComposer],
  ["root ref prop", refComposer]]) test(`rspack composer tracks task and checkout across cached renders: ${variant}`, () => {
  const selectors = projectSelectors(selectorAssets);
  assert.deepEqual(selectors, { projectModule: "P", projectExport: "sel", cwdModule: "cwd", cwdExport: "JN", workspaceKindExport: "EL" });
  const module = rspackModules(composerSource)[0], patched = patchComposerModule(module, selectors);
  assert.ok(patched);
  const cache = [], state = { host: "local", selected: "/selected", cwd: { one: "/one", two: "/two" } };
  const ids = { host: {}, project: {}, cwd: {}, workspaceKind: {} }, exports = {};
  state.workspaceKind = { one: "project", two: "project" };
  const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  const dependencies = { jsx, cache: { c: () => cache }, host: { qX: ids.host },
    memo: { W: (selector, value) => ({ selector, value }) },
    hook: { L: ({ selector, value }) => selector === ids.host ? state.host : selector === ids.project
      ? { activeLocalProjectCwd: state.selected } : selector === ids.workspaceKind ? state.workspaceKind[value] : state.cwd[value] ?? null },
    P: { sel: ids.project }, cwd: { JN: ids.cwd, EL: ids.workspaceKind } };
  const requireModule = id => dependencies[id];
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, value]) => Object.defineProperty(target, key, { get: value }));
  const context = { Content: "content", makeWorktree: () => ({}),
    __codexLinuxAcpTurnPicker: { Entry: "picker", wrap: (fn, task) => () => [fn, task] } };
  const factory = vm.runInNewContext(`(function(e,t,n)${patched})`, context);
  factory({}, exports, requireModule);
  const fn = () => {}, render = (task, selectedProject = { type: "local" }) => exports.CodexComposerAdapter({ task, selectedProject, fn,
    placement: { kind: "thread" }, a: "a", b: "b" });
  let tree = render("one");
  assert.equal(tree.props.children[3].props.projectRoot, "/one");
  assert.equal(tree.props.children[2].props.onSubmitLocal()[1], "one");
  tree = render("two");
  assert.equal(tree.props.children[3].props.projectRoot, "/two");
  assert.equal(tree.props.children[2].props.onSubmitLocal()[1], "two");
  tree = render(null);
  assert.equal(tree.props.children[3].props.projectRoot, "/selected");
  tree = render(null, null);
  assert.equal(tree.props.children[3].props.projectRoot, null,
    "deselecting the project cannot reuse the stale global project directory");
  tree = render("one", null);
  assert.equal(tree.props.children[3].props.projectRoot, "/one",
    "an existing task keeps its own directory independently of the home selection");
  state.workspaceKind.one = undefined;
  tree = render("one", null);
  assert.equal(tree.props.children[3].props.projectRoot, null);
  assert.equal(tree.props.children[3].props.projectScope, "pending");
  state.workspaceKind.one = "projectless";
  tree = render("one", null);
  assert.equal(tree.props.children[3].props.projectRoot, null,
    "a conversation working directory does not make a projectless chat a project");
  assert.equal(tree.props.children[3].props.projectScope, "projectless",
    "workspace scope invalidates the cached picker even while the project root remains null");
  state.host = "remote";
  tree = render("two");
  assert.equal(tree.props.children[3].props.projectRoot, null);
});

test("aliased composer placement fails closed when its identity or memo guard is ambiguous", () => {
  const selectors = projectSelectors(selectorAssets);
  for (const source of [
    aliasedComposer.replace('placementKind=placement.kind', 'placementKind=other.kind'),
    aliasedComposer.replace('placementKind=placement.kind;', 'placementKind=placement.kind;placementKind=placement.kind;'),
    aliasedComposer.replace('cache[2]=placement.kind', 'cache[2]=other.kind'),
  ]) assert.equal(patchComposerModule(rspackModules(source)[0], selectors), null);
});

test("both rspack composer copies and their host bridge are patched together", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rspack-")), assets = path.join(root, "webview", "assets", "async");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.abc.js"), project);
  fs.writeFileSync(path.join(assets, "workspace-kind.js"), workspaceKind);
  fs.writeFileSync(path.join(assets, "2.abc.js"), composer);
  fs.writeFileSync(path.join(assets, "4.abc.js"), composer.replace("__rspack_esm_id=2", "__rspack_esm_id=4"));
  fs.writeFileSync(path.join(assets, "3.abc.js"), request);
  fs.writeFileSync(path.join(path.dirname(assets), "entry.js"), hostMessageEntry());
  fs.writeFileSync(path.join(assets, "5.abc.js"), 'const marker="codexLinuxAcpTaskUiV1";');
  const renderer = () => '\n;/*codexLinuxAcpTurnPickerV1*/;if(!globalThis.__codexLinuxAcpTurnPicker)globalThis.__codexLinuxAcpTurnPicker={};';
  assert.deepEqual(patchRspackComposerAssets(root, renderer), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackComposerAssets(root, renderer), { matched: 2, changed: 0 });
  // The two composer copies and the transport module carrying the host request bridge.
  assert.deepEqual(applyAcpHostRendererBridgePatch(root), { matched: 2, changed: 3 });
  assert.deepEqual(applyAcpHostRendererBridgePatch(root), { matched: 2, changed: 0 });
  for (const name of ["2.abc.js", "4.abc.js"]) {
    const source = fs.readFileSync(path.join(assets, name), "utf8");
    assert.match(source, /n\.e\(897228\)\.then\(function\(\)\{return n\("oOly"\);\}\)/);
  }
  assert.ok(fs.readFileSync(path.join(assets, "3.abc.js"), "utf8")
    .includes("codexDesktopLinuxRequest:()=>codexDesktopLinuxRequest"));
});

test("rspack bridge loads the request module through the chunk runtime", async () => {
  const calls = [], post = async route => { calls.push(route); return { ok: true, json: { eligibleAgents: [] } }; };
  const requireModule = id => { assert.equal(id, "M"); return { post }; };
  requireModule.e = async id => { assert.equal(id, 3); };
  const context = { n: requireModule, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {} };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requireName: "n", requestModuleId: "M", requestChunkId: 3, requestExportName: "post" }), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.some(route => route.endsWith("-agents")));
});

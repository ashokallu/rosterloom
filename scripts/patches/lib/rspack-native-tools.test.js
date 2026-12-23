"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { listWebviewScriptAssets } = require("./assets.js");
const { rspackModules } = require("./rspack-modules.js");
const { patchRspackNativeTools } = require("./rspack-native-tools.js");

const chunk = (id, modules) => `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;
const initial = chunk(1,
  'T(e,t,n){let z="read_thread_terminal";n.d(t,{},{handler:async function(){return{sensitive:{tool:z}}},def:{name:z,description:"Read the current app terminal output",inputSchema:{}},id:z,other:{name:"other_tool"}})},' +
  'I(e,t,n){var x=n("T");let g=new Set([x.other.name]);function getTools(){return{tools:[0,x.def,...[]],eagerToolNames:g}}n.d(t,{getTools:()=>getTools,eager:()=>g})},' +
  'Claim(e,t,n){async function run(e){if(y?.aborted||null!=p.appServices.dynamicToolCalls&&' +
  '!await p.appServices.dynamicToolCalls.tryClaimExecution({callId:p.callId,hostId:h,threadId:th,turnId:p.turnId})||y?.aborted)return null;' +
  'let k=async()=>{return!1};return await async function({isCancelled:r},i){return await i()}' +
  '({isCancelled:k},async(t,r)=>{let a;try{({executeDynamicToolCallRequest:a}=await ' +
  'Promise.all([n.e(5)]).then(()=>n("D")))}catch(e){return!1}' +
  'return await k()?null:a(e,{onToolResult:t,installedBundleVersion:r})})}},' +
  'Req(e,t,n){n.d(t,{post:()=>s});var i=n("fetch");async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}' +
  'async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}}');
const execution = chunk(5,
  'D(e,t,n){n.d(t,{executeDynamicToolCallRequest:()=>dispatch});var v=n("T"),req=n("Req"),i=n("normalize");let allowed=new Set([v.id]);' +
  'async function dispatch({scope:s,params:p,hostId:h,queryClient:j,signal:signal,transport:z,callerSource:c="codex"},{onToolResult:o}){' +
  'let result,{threadId:thread}=p,tool=p.tool;if(!allowed.has(tool))return "unavailable";' +
  'switch(tool){case v.id:{let x=i.f(thread);result=await Promise.resolve("terminal");break}default:result="unknown"}return result}}');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-registry-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^codex-native-registry-test-/);
    fs.rmSync(root, { recursive: true, force: false });
  });
  const assets = path.join(root, "webview", "assets", "async"); fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.js"), initial); fs.writeFileSync(path.join(assets, "5.js"), execution);
  return { root, assets };
}

function contribution(label, tool) {
  const marker = `codexLinuxFixture${label}Marker`, definitionsFn = `codexLinuxFixture${label}ToolDefinitions`,
    namesFn = `codexLinuxFixture${label}ToolNames`;
  return { PATCH_MARKER: marker, definitionsFn, namesFn, appendAfterExisting: true, TOOL_ACTIONS: [], ROUTES: {}, toolNames: [tool],
    toolRuntimeSource: ({ parts }) => parts === "definitions"
      ? `/*${marker}*/function ${definitionsFn}(){return[{name:"${tool}",description:"fixture",inputSchema:{}}]}`
      : `/*${marker}*/function ${namesFn}(){return["${tool}"]}`,
    injectedToolCases: (result, _params, context) => `case \`${tool}\`:${result}={success:true,origin:${context}};break;`,
  };
}

test("memory native tools compose with task-list tools and guard each contribution on repeat", t => {
  const { root, assets } = fixture(t);
  const { applyExtractedAppPatchDescriptors } = require("../engine.js");
  const { createPatchReport } = require("../../lib/patch-report.js");
  const taskList = require("../../../linux-features/live-task-list/native-tools.js");
  const memory = require("../../../linux-features/memory-access/native-tools.js");
  const descriptors = [...taskList.descriptors, ...memory.descriptors]
    .map(descriptor => ({ ...descriptor, sourceKind: "feature" }));
  const run = () => {
    const report = createPatchReport();
    applyExtractedAppPatchDescriptors(root, descriptors, {}, report, "extracted-app:post-webview");
    return report.patches;
  };

  assert.deepEqual(run().map(row => row.status), ["applied", "applied"]);
  const repeated = run();
  assert.deepEqual(repeated.map(row => row.status), ["already-applied", "already-applied"]);
  assert.ok(repeated.every(row => row.strategies?.some(({ strategy }) => strategy === "already-applied")));

  for (const [index, family] of ["LiveTaskList", "MemoryAccess"].entries()) {
    const spread = `,...codexLinux${family}ToolNames()`;
    const file = fs.readdirSync(assets).map(entry => path.join(assets, entry))
      .find(candidate => fs.readFileSync(candidate, "utf8").includes(spread));
    assert.ok(file);
    const source = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, source.replace(spread, ""));
    const damaged = run();
    assert.equal(damaged[index].status, "skipped-optional");
    assert.match(damaged[index].reason, /incomplete native agent tools patch/);
    assert.equal(damaged[1 - index].status, "already-applied");
    fs.writeFileSync(file, source);
  }
});

test("independent native-tool contributions compose and remain idempotent", async t => {
  const { root, assets } = fixture(t), a = contribution("Alpha", "fixture_alpha"), b = contribution("Beta", "fixture_beta");
  assert.deepEqual(patchRspackNativeTools(root, a), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, b), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, a), { matched: 2, changed: 0 });
  assert.deepEqual(patchRspackNativeTools(root, b), { matched: 2, changed: 0 });
  const initialModules = rspackModules(fs.readFileSync(path.join(assets, "1.js"), "utf8"));
  const executionModule = rspackModules(fs.readFileSync(path.join(assets, "5.js"), "utf8"))[0];
  const requireModule = id => ({ T: { def: { name: "read_thread_terminal" }, id: "read_thread_terminal",
    other: { name: "other_tool" } }, Req: { post() {} }, normalize: { f: value => value } })[id];
  requireModule.d = (target, getters, values) => {
    for (const [key, get] of Object.entries(getters ?? {})) Object.defineProperty(target, key, { get });
    Object.assign(target, values ?? {});
  };
  const run = module => { const exports = {}; vm.runInNewContext(`(function(e,t,n)${module.body})`)({}, exports, requireModule); return exports; };
  const advertised = run(initialModules.find(module => module.id === "I"));
  assert.deepEqual(Array.from(advertised.getTools().tools, value => value?.name).filter(Boolean),
    ["read_thread_terminal", "fixture_alpha", "fixture_beta"]);
  assert.equal(advertised.eager.has("fixture_alpha") && advertised.eager.has("fixture_beta"), true);
  const dispatch = run(executionModule).executeDynamicToolCallRequest;
  const signal = new AbortController().signal;
  for (const tool of ["fixture_alpha", "fixture_beta"]) {
    const result = await dispatch({ scope: {}, params: { threadId: "task", turnId: "turn",
      callId: "call", tool, arguments: {} }, hostId: "local", queryClient: {}, signal, transport: "dynamic" }, {});
    assert.equal(result.success, true);
    assert.equal(result.origin.threadId, "task");
    assert.equal(result.origin.turnId, "turn");
  }
});

test("native tool patch preserves dollar-bearing upstream identifiers", t => {
  const { root, assets } = fixture(t), api = contribution("Dollar$$", "fixture_dollar");
  const first = path.join(assets, "1.js"), second = path.join(assets, "5.js");
  fs.writeFileSync(first, initial.replace(/\bx\b/g, () => "$$"));
  fs.writeFileSync(second, execution.replace(/\bv\b/g, () => "$$"));
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 2 });
  const initialOutput = fs.readFileSync(first, "utf8");
  const executionOutput = fs.readFileSync(second, "utf8");
  assert.ok(initialOutput.includes(",$$.def,..."));
  assert.ok(initialOutput.includes("eagerToolNames:g") && initialOutput.includes("g=new Set([$$.other.name"));
  assert.ok(executionOutput.includes("case $$.id:"));
  assert.ok(executionOutput.includes("new Set([$$.id,"));
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 0 });
  assert.equal(fs.readFileSync(first, "utf8"), initialOutput);
  assert.equal(fs.readFileSync(second, "utf8"), executionOutput);
});

test("duplicate names and incomplete contributions are refused without changing assets", t => {
  const { root, assets } = fixture(t), first = contribution("Alpha", "fixture_alpha");
  assert.equal(patchRspackNativeTools(root, first).changed, 2);
  const firstFile = path.join(assets, "1.js"), secondFile = path.join(assets, "5.js"), before = [firstFile, secondFile].map(file => fs.readFileSync(file, "utf8"));
  const duplicate = patchRspackNativeTools(root, contribution("Beta", "fixture_alpha"));
  assert.equal(duplicate.changed, 0); assert.ok(duplicate.reason);
  assert.deepEqual([firstFile, secondFile].map(file => fs.readFileSync(file, "utf8")), before);
  fs.writeFileSync(secondFile, before[1].replace('case `fixture_alpha`:', 'case `missing`:'));
  const damaged = fs.readFileSync(secondFile, "utf8"), result = patchRspackNativeTools(root, first);
  assert.equal(result.changed, 0); assert.ok(result.reason);
  assert.equal(fs.readFileSync(secondFile, "utf8"), damaged);
});

test("readback rejects an intact contribution outside the actual dispatcher switch", t => {
  const { root, assets } = fixture(t), api = contribution("Alpha", "fixture_alpha");
  assert.equal(patchRspackNativeTools(root, api).changed, 2);
  const executionFile = path.join(assets, "5.js"), source = fs.readFileSync(executionFile, "utf8");
  const start = source.indexOf('case `fixture_alpha`:'), end = source.indexOf('case v.id:', start);
  assert.ok(start >= 0 && end > start);
  const inserted = source.slice(start, end);
  const variants = [
    source.replace(inserted, `/*${inserted}*/`),
    source.replace(inserted, "").replace("switch(tool){", `switch(tool){case 'shadow':{switch(tool){${inserted}default:break}break}`),
  ];
  for (const changed of variants) {
    fs.writeFileSync(executionFile, changed);
    const result = patchRspackNativeTools(root, api);
    assert.equal(result.changed, 0);
    assert.match(result.reason, /incomplete native agent tools patch/);
    assert.equal(fs.readFileSync(executionFile, "utf8"), changed);
  }
});

// Rewrite only the fixture's claim module, keeping its synthetic ids.
function rewriteClaim(assets, rewrite) {
  const loadPattern = /Promise\.all\(\[n\.e\((\d+)\)\]\)\.then\(\(\)=>n\(("[^"]*")\)\)/;
  const edits = fs.readdirSync(assets).flatMap(name => {
    const file = path.join(assets, name), source = fs.readFileSync(file, "utf8");
    const match = loadPattern.exec(source);
    return match && source.includes("tryClaimExecution") ? [{ file, source, match }] : [];
  });
  assert.equal(edits.length, 1);
  const [{ file, source, match: [load, chunkId, id] }] = edits;
  const next = rewrite({ source, load, chunkId, id });
  assert.notEqual(next, source);
  fs.writeFileSync(file, next);
}

const replaceOnce = (source, from, to) => {
  assert.equal(source.split(from).length, 2);
  return source.replace(from, () => to);
};
const withLoad = next => parts => replaceOnce(parts.source, parts.load, next(parts));
const withText = (from, to) => ({ source }) => replaceOnce(source, from, to);
// Place an unrelated function immediately before or after the claim handler.
const withSibling = (parts, source, sibling) => replaceOnce(source, "async function run(e){", `${sibling}async function run(e){`);
const siblingAfter = (source, sibling) => {
  const tail = "installedBundleVersion:r})})}";
  return replaceOnce(source, tail, tail + sibling);
};
const snapshotAssets = assets => fs.readdirSync(assets).sort()
  .map(name => [name, fs.readFileSync(path.join(assets, name), "utf8")]);

test("dispatcher claim accepts grouped chunk loads on its successful continuation", t => {
  const { root, assets } = fixture(t), api = contribution("Beta", "fixture_alpha");
  rewriteClaim(assets, withLoad(({ chunkId, id }) => `Promise.all([n.e(7),n.e(${chunkId})]).then(()=>n(${id}))`));
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 0 });
});

for (const [label, rewrite] of [
  ["a sibling function load while the handler loads another module", parts => siblingAfter(
    replaceOnce(parts.source, parts.load, parts.load.replace(parts.id, '"other"')),
    `async function sibling(){return ${parts.load}}`)],
  ["a load that only a later sibling function makes", parts => siblingAfter(
    replaceOnce(parts.source, parts.load, "Promise.resolve({})"),
    `async function sibling(){return ${parts.load}}`)],
  ["a load that only an earlier sibling function makes", parts => withSibling(parts,
    replaceOnce(parts.source, parts.load, "Promise.resolve({})"),
    `async function sibling(){return ${parts.load}}`)],
  ["a second dispatcher load in a sibling function", parts => siblingAfter(parts.source,
    `async function sibling(){return ${parts.load}}`)],
  ["the obsolete bound require", withLoad(({ chunkId, id }) => `Promise.all([n.e(${chunkId})]).then(n.bind(n,${id}))`)],
  ["an ungrouped load through a foreign chunk loader", withLoad(({ chunkId, id }) => `other.e(${chunkId}).then(()=>n(${id}))`)],
  ["an ungrouped load through a foreign module require", withLoad(({ chunkId, id }) => `n.e(${chunkId}).then(()=>other(${id}))`)],
  ["an ungrouped load of another module", withLoad(({ chunkId, id }) => `n.e(${chunkId}).then(()=>n("other"))`)],
  ["an ungrouped bound require", withLoad(({ chunkId, id }) => `n.e(${chunkId}).then(n.bind(n,${id}))`)],
  ["an ungrouped load that resolves another value", withLoad(({ chunkId }) => `n.e(${chunkId}).then(()=>({}))`)],
  ["an ungrouped load that only a later sibling function makes", parts => siblingAfter(
    replaceOnce(parts.source, parts.load, "Promise.resolve({})"),
    `async function sibling(){return n.e(${parts.chunkId}).then(()=>n(${parts.id}))}`)],
  ["another module", withLoad(({ chunkId }) => `Promise.all([n.e(${chunkId})]).then(()=>n("other"))`)],
  ["no owned chunk load", withLoad(({ id }) => `Promise.resolve().then(()=>n(${id}))`)],
  ["a foreign chunk loader", withLoad(({ chunkId, id }) => `Promise.all([other.e(${chunkId})]).then(()=>n(${id}))`)],
  ["a foreign module require", withLoad(({ chunkId, id }) => `Promise.all([n.e(${chunkId})]).then(()=>other(${id}))`)],
  ["a shadowed loader", withText("async(t,r)=>{let a;", "async(n,r)=>{let a;")],
  ["an unenforced claim result", withText("&&!await p.", "&&await p.")],
  ["a claim failure that continues", withText("||y?.aborted)return null;", "||y?.aborted)log();")],
  ["a wrapper that never awaits the callback", withText("return await i()", "return!0")],
  ["a callback detached from the cancel probe", withText("({isCancelled:k},async", "({isCancelled:other},async")],
  ["an executor called without the cancel check", withText("return await k()?null:a(e,", "return a(e,")],
]) {
  test(`dispatcher claim refuses ${label} without changing assets`, t => {
    const { root, assets } = fixture(t);
    rewriteClaim(assets, rewrite);
    const before = snapshotAssets(assets);
    assert.deepEqual(patchRspackNativeTools(root, contribution("Beta", "fixture_alpha")),
      { matched: 0, changed: 0, reason: "native dispatcher claim unavailable" });
    assert.deepEqual(snapshotAssets(assets), before);
  });
}

const directWrapper = "async function({isCancelled:r},i){return await i()}";
const telemetryWrapper = 'async function({scope:e,hostId:t,tool:n,isCancelled:r},i){if(null==n)return i(()=>{});' +
  'let a={tool:n,artifact_backing:"pages"},s=performance.now(),o="not_completed",l=!1,u=m.h(t);' +
  'm.q(e,u,"codex_artifacts","tool_call_started",a);' +
  'try{let v=await i(e=>{o=e.success?"succeeded":"failed"},u);return l=null!=v,v}catch(e){throw o="failed",e}' +
  'finally{try{!l&&await r()&&(o="canceled")}catch{}m.q(e,u,"codex_artifacts","tool_call_result",{...a,outcome:o})}}';
const withTelemetry = (from, to) => ({ source }) => {
  const wrapper = from ? replaceOnce(telemetryWrapper, from, to) : telemetryWrapper;
  return replaceOnce(source, directWrapper, wrapper);
};
const signedCall = 'try{let v=await i(e=>{o=e.success?"succeeded":"failed"},u);return l=null!=v,v}';

test("dispatcher wrapper accepts the signed awaited telemetry path", t => {
  const { root, assets } = fixture(t), api = contribution("Beta", "fixture_alpha");
  rewriteClaim(assets, withTelemetry());
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 0 });
});

for (const [label, rewrite] of [
  ["an unused nested function with a shadowed callback",
    withText("{return await i()}", "{async function unused(i){return await i()}return!0}")],
  ["an unused closure over the callback", withText("{return await i()}", "{let unused=async()=>await i();return!0}")],
  ["an await behind an earlier exit", withText("{return await i()}", "{return!0;return await i()}")],
  ["a conditional await", withText("{return await i()}", "{if(r)return await i();return!0}")],
  ["a hoisted override of the callback", withText("{return await i()}", "{return await i();function i(){}}")],
  ["a signed path replaced by a nested shadow",
    withTelemetry(signedCall, "try{async function unused(i){return await i()}return!0}")],
  ["a signed path that awaits another binding", withTelemetry("let v=await i(", "let v=await other(")],
  ["a signed path with an earlier exit", withTelemetry(signedCall, "if(r)return!0;" + signedCall)],
  ["a signed wrapper with a hoisted override",
    withTelemetry('{...a,outcome:o})}}', '{...a,outcome:o})}function i(){}}')],
  ["a signed wrapper that drops its forwarding exit", withTelemetry("return i(()=>{});", "return!0;")],
]) {
  test(`dispatcher wrapper refuses ${label} without changing assets`, t => {
    const { root, assets } = fixture(t);
    rewriteClaim(assets, rewrite);
    const before = snapshotAssets(assets);
    assert.deepEqual(patchRspackNativeTools(root, contribution("Beta", "fixture_alpha")),
      { matched: 0, changed: 0, reason: "native dispatcher claim unavailable" });
    assert.deepEqual(snapshotAssets(assets), before);
  });
}

test("dispatcher claim accepts a single owned chunk load on its successful continuation", t => {
  const { root, assets } = fixture(t), api = contribution("Beta", "fixture_alpha");
  rewriteClaim(assets, withLoad(({ chunkId, id }) => `n.e(${chunkId}).then(()=>n(${id}))`));
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 0 });
});

// --- current upstream shape --------------------------------------------------

// Official 26.1218 builds the terminal definition in a local binding, spreads
// that definition's `definition` member into the advertised tool list,
// destructures the request fields from the dispatcher's first parameter, and
// loads the dispatcher chunk as a single owned chunk request.
const currentInitial = chunk(1,
  'T(e,t,n){var r=n("ASxG"),i=n("qvbl");let a="read_thread_terminal",o=i.u({name:a,description:"Read the current app terminal output",inputSchema:{type:"object",properties:{},additionalProperties:!1}});n.d(t,{},{m:a,n:o})},' +
  'I(e,t,n){var x=n("T");let g=new Set([x.m]);function getTools(){return{tools:[0,x.n.definition,...[]],eagerToolNames:g}}n.d(t,{getTools:()=>getTools,eager:()=>g})},' +
  'Claim(e,t,n){async function run(e){if(y?.aborted||null!=p.appServices.dynamicToolCalls&&' +
  '!await p.appServices.dynamicToolCalls.tryClaimExecution({callId:p.callId,hostId:h,threadId:th,turnId:p.turnId})||y?.aborted)return null;' +
  'let k=async()=>{return!1};return await async function({isCancelled:r},i){return await i()}' +
  '({isCancelled:k},async(t,r)=>{let a;try{({executeDynamicToolCallRequest:a}=await ' +
  'n.e(5).then(()=>n("D")))}catch(e){return!1}' +
  'return await k()?null:a(e,{onToolResult:t,installedBundleVersion:r})})}},' +
  'Req(e,t,n){n.d(t,{post:()=>s});var i=n("fetch");async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}' +
  'async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}}');
const currentExecution = chunk(5,
  'D(e,t,n){n.d(t,{executeDynamicToolCallRequest:()=>dispatch});var v=n("T"),req=n("Req"),i=n("normalize");let allowed=new Set([v.m]);' +
  'async function dispatch(e,{onToolResult:o}){let result,{scope:s,params:p,hostId:h,queryClient:j,signal:signal,transport:z,callerSource:c="codex"}=e,' +
  '{threadId:thread}=p,tool=p.tool;if(!allowed.has(tool))return "unavailable";' +
  'switch(tool){case v.m:{let x=i.f(thread);result=await Promise.resolve("terminal");break}default:result="unknown"}return result}}');

function currentFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-registry-current-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: false });
  });
  const assets = path.join(root, "webview", "assets", "async"); fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.js"), currentInitial);
  fs.writeFileSync(path.join(assets, "5.js"), currentExecution);
  return { root, assets };
}

test("current upstream shape registers native tools and stays idempotent", t => {
  const { root, assets } = currentFixture(t), api = contribution("Current", "fixture_current");
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 0 });
  const initialSource = fs.readFileSync(path.join(assets, "1.js"), "utf8");
  const executionSource = fs.readFileSync(path.join(assets, "5.js"), "utf8");
  assert.ok(initialSource.includes(",x.n.definition,...codexLinuxFixtureCurrentToolDefinitions(),..."));
  assert.ok(initialSource.includes("g=new Set([x.m,...codexLinuxFixtureCurrentToolDefinitions().map(x=>x.name)])"));
  assert.ok(executionSource.includes("allowed=new Set([v.m,...codexLinuxFixtureCurrentToolNames()])"));
  assert.ok(executionSource.includes("case `fixture_current`:"));
});

for (const [label, file, from, to, reason] of [
  ["a definition that is no longer exported", "1.js", "n.d(t,{},{m:a,n:o})", "n.d(t,{},{m:a})", "native terminal exports unavailable"],
  ["a definition exported under two keys", "1.js", "n.d(t,{},{m:a,n:o})", "n.d(t,{},{m:a,n:o,n2:o})", "native terminal exports unavailable"],
  ["a tool list that no longer spreads the definition member", "1.js", "x.n.definition,...", "x.n.definitionDrift,...", "native terminal imports not unique"],
  ["a dispatcher that no longer destructures its request fields", "5.js", "{scope:s,params:p,", "{scopeDrift:s,params:p,", "native dispatcher anchors unavailable"],
  ["a dispatcher load that no longer requires the owned module", "1.js", 'n.e(5).then(()=>n("D"))', 'n.e(5).then(()=>n("other"))', "native dispatcher claim unavailable"],
]) {
  test(`current upstream shape refuses ${label} without changing assets`, t => {
    const { root, assets } = currentFixture(t);
    const target = path.join(assets, file), original = fs.readFileSync(target, "utf8");
    const mutated = original.replace(from, () => to);
    assert.notEqual(mutated, original, "the drift fixture must change the asset");
    fs.writeFileSync(target, mutated);
    const before = snapshotAssets(assets);
    assert.deepEqual(patchRspackNativeTools(root, contribution("Current", "fixture_current")),
      { matched: 0, changed: 0, reason });
    assert.deepEqual(snapshotAssets(assets), before);
  });
}

// --- current signed bundle ---------------------------------------------------

const signed = process.env.CODEX_SIGNED_EXTRACTED_APP;

function signedFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-registry-signed-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: false });
  });
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const names = [];
  for (const name of listWebviewScriptAssets(signed)) {
    const source = fs.readFileSync(path.join(signed, "webview", "assets", name), "utf8");
    if (!source.includes("Read the current app terminal output") && !source.includes("executeDynamicToolCallRequest:")) continue;
    const destination = path.join(assets, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, source);
    names.push(name);
  }
  assert.ok(names.length > 0, "signed terminal and dispatcher assets are required");
  return { root, assets, names };
}

test("current signed bundle registers native tools and stays idempotent", { skip: !signed }, t => {
  const { root, assets, names } = signedFixture(t), api = contribution("Signed", "fixture_signed");
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 2 });
  assert.deepEqual(patchRspackNativeTools(root, api), { matched: 2, changed: 0 });
  const patched = names.map(name => fs.readFileSync(path.join(assets, name), "utf8")).join("\n");
  assert.equal(patched.split("codexLinuxFixtureSignedMarker").length - 1, 2);
  assert.ok(patched.includes("codexLinuxFixtureSignedToolDefinitions()"));
  assert.ok(patched.includes("codexLinuxFixtureSignedToolNames()"));
  assert.ok(patched.includes("case `fixture_signed`:"));
});

test("current signed bundle refuses drifted terminal, list and dispatcher anchors", { skip: !signed }, t => {
  const { root, assets, names } = signedFixture(t), api = contribution("Signed", "fixture_signed");
  const originals = new Map(names.map(name => [name, fs.readFileSync(path.join(assets, name), "utf8")]));
  const executionModule = [...originals.values()].flatMap(source => rspackModules(source))
    .find(module => /executeDynamicToolCallRequest:\(\)=>/.test(module.body));
  assert.ok(executionModule, "signed dispatcher module is required");
  const drifts = [
    ["a renamed terminal description", source => source.replaceAll('description:"Read the current app terminal output',
      'description:"Read the drifted app terminal output'), null],
    ["a tool list that no longer spreads a definition member", source => source.replaceAll(".definition,", ".definitionDrift,"),
      "native terminal imports not unique"],
    ["a dispatcher load that no longer requires the owned module",
      source => source.replaceAll(JSON.stringify(executionModule.id), '"drifted_module"'), "native dispatcher claim unavailable"],
  ];
  for (const [label, mutate, reason] of drifts) {
    for (const [name, source] of originals) fs.writeFileSync(path.join(assets, name), mutate(source));
    const before = names.map(name => fs.readFileSync(path.join(assets, name), "utf8"));
    const result = patchRspackNativeTools(root, api);
    if (reason === null) assert.ok(result === null || (result.changed === 0 && result.reason), label);
    else assert.deepEqual(result, { matched: 0, changed: 0, reason }, label);
    assert.deepEqual(names.map(name => fs.readFileSync(path.join(assets, name), "utf8")), before,
      label + " must not change any asset");
  }
});

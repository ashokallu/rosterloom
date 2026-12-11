"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { rspackModules } = require("./rspack-utils.js");
const { applyAcpNativeAgentToolsPatch, applyAcpNativeToolContextSource } = require("./host-agent-tools.js");
const { applyNativeToolsPatch: applyTaskListToolsPatch } = require("../live-task-list/native-tools.js");

const chunk = (id, modules) => `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;
const {
  transportModule, consumerModule, hostMessageEntry, transportChunk,
} = require("../../tests/fixtures/rspack-ipc-request.cjs");
const initial = chunk(1,
  'T(e,t,n){let z="read_thread_terminal";n.d(t,{},{handler:async function(){return{sensitive:{tool:z}}},def:{name:z,description:"Read the current app terminal output",inputSchema:{}},id:z,other:{name:"other_tool"}})}' +
  ',I(e,t,n){var x=n("T");let g=new Set([x.other.name]);function getTools(){return{tools:[0,x.def,...[]],eagerToolNames:g}}n.d(t,{getTools:()=>getTools,eager:()=>g})}' +
  ',Claim(e,t,n){async function run(e){if(y?.aborted||null!=p.appServices.dynamicToolCalls&&' +
  '!await p.appServices.dynamicToolCalls.tryClaimExecution({callId:p.callId,hostId:h,threadId:th,turnId:p.turnId})||y?.aborted)return null;' +
  'let k=async()=>{return!1};return await async function({isCancelled:r},i){return await i()}' +
  '({isCancelled:k},async(t,r)=>{let a;try{({executeDynamicToolCallRequest:a}=await ' +
  'Promise.all([n.e(5)]).then(()=>n("D")))}catch(e){return!1}' +
  'return await k()?null:a(e,{onToolResult:t,installedBundleVersion:r})})}}');
const execution = chunk(5,
  'D(e,t,n){n.d(t,{executeDynamicToolCallRequest:()=>dispatch});var v=n("T"),i=n("normalize");let allowed=new Set([v.id]);' +
  'async function dispatch({scope:s,params:p,hostId:h,queryClient:j,signal:signal,transport:z,callerSource:c="codex"},{onToolResult:o}){' +
  'let result,{threadId:thread}=p,tool=p.tool;if(!allowed.has(tool))return "unavailable";' +
  'switch(tool){case v.id:{let x=(0,i.f)(thread);result=await Promise.resolve("terminal");break}default:result="unknown"}return result}}');
const request = transportChunk(897228, transportModule(), consumerModule());
// One tree with the host-message entry chunk and the renderer transport chunk
// that carries the host request bridge.
const tree = (assets, initialFile = path.join(assets, "1.js"), executionFile = path.join(assets, "5.js")) => {
  fs.writeFileSync(initialFile, initial);
  fs.writeFileSync(executionFile, execution);
  fs.writeFileSync(path.join(assets, "3.js"), request);
  fs.writeFileSync(path.join(path.dirname(assets), "entry.js"), hostMessageEntry());
};
const runModule = (module, requireModule, extra = {}) => {
  const exports = {};
  vm.runInNewContext(`(function(${module.params.join(",")})${module.body})({},exports,requireModule)`,
    { exports, requireModule, setTimeout, clearTimeout, Buffer, localStorage: { getItem: () => null, setItem() {} }, ...extra });
  return exports;
};

test("a second native-tool family composes with the existing ACP tools", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-compose-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets", "async"); fs.mkdirSync(assets, { recursive: true });
  tree(assets);
  // The ACP family installs the host request bridge with its own two modules.
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 3);
  assert.equal(applyTaskListToolsPatch(root).changed, 2);
  assert.deepEqual(applyAcpNativeAgentToolsPatch(root), { matched: 2, changed: 0 });
  assert.deepEqual(applyTaskListToolsPatch(root), { matched: 2, changed: 0 });
  const source = fs.readFileSync(path.join(assets, "5.js"), "utf8");
  assert.equal(source.split("case `acp_send_child_task`:").length, 2);
  assert.equal(source.split("case `desktop_task_list_read`:").length, 2);
  assert.equal(source.split("case `desktop_task_list_update`:").length, 2);
});

test("rspack activity context survives a request branch and updates cached task identities", () => {
  const row = 'function Cz(e){let spare,t=(0,wz.c)(16),{conversationId:n,enableTimelineTargets:r,agentActivityIcon:i,' +
    'isLeadingSummaryPart:a,item:o,variant:s}=e,c=a===void 0||a,l=s===void 0?"row":s;let u,d;' +
    'if(t[0]!==i||t[1]!==c||t[2]!==o||t[3]!==l){d=Symbol.for("react.early_return_sentinel");' +
    'bb0:{let e=Ih(o);if(e?.hiddenInConversation===!0){d=null;break bb0}u=e?.render?.(o,l,i,c)}' +
    't[0]=i,t[1]=c,t[2]=o,t[3]=l,t[4]=u,t[5]=d}else u=t[4],d=t[5];return d!==Symbol.for("react.early_return_sentinel")?d:u}';
  const turn = 'function NW(e){var spare;let x,t=(0,JW.c)(371),{item:n,conversationId:d,hostId:y,turnId:C,enableTimelineTargets:Se,agentActivityIcon:Y}=e;' +
    'switch(n.type){case"dynamic-tool-call":{let e,q;if(n.special){let e;return e="special",e}' +
    'return t[354]!==Y||t[355]!==d||t[356]!==Se||t[357]!==n?' +
    '(q=(0,$.jsx)(ns.w,{agentActivityIcon:Y,conversationId:d,enableTimelineTargets:Se,item:n}),' +
    't[354]=Y,t[355]=d,t[356]=Se,t[357]=n,t[358]=q):q=t[358],q}}}';
  const source = 'const __webpack_modules__={R(e,t,n){n.d(t,{w:()=>Cz});' + row +
    '},T(e,t,n){var ns=n("R");n.d(t,{run:()=>NW});' + turn + '}};';
  const patched = applyAcpNativeToolContextSource(source);
  assert.notEqual(patched, source);
  assert.equal(applyAcpNativeToolContextSource(patched), patched);
  const dollarRow = row.replace(/\bt\b/g, () => '$$');
  const dollarTurn = turn.replace(/\by\b/g, () => '$$');
  const dollarSource = source.replace(row, () => dollarRow).replace(turn, () => dollarTurn);
  const dollarPatched = applyAcpNativeToolContextSource(dollarSource);
  assert.notEqual(dollarPatched, dollarSource);
  assert.ok(dollarPatched.includes('$$[16]'));
  assert.ok(dollarPatched.includes('hostId:$$'));
  assert.doesNotThrow(() => new vm.Script(dollarPatched));
  const rowMemo = [], turnMemo = [];
  const context = { wz: { c: () => rowMemo }, JW: { c: () => turnMemo },
    Ih: item => item.hidden ? { hiddenInConversation: true } : { render: (item, variant, icon, leading, identity) => identity },
    $: { jsx: (component, props) => component(props) } };
  vm.runInNewContext(patched + 'globalThis.modules=__webpack_modules__;', context);
  const load = id => { const exports = {}; context.modules[id]({}, exports, load); return exports; };
  load.d = (target, entries) => { for (const [key, get] of Object.entries(entries)) Object.defineProperty(target, key, { get }); };
  const run = load("T").run, item = { type: "dynamic-tool-call" };
  const props = { item, conversationId: "thread-1", hostId: "host-1", turnId: "turn-1", enableTimelineTargets: true, agentActivityIcon: "icon" };
  for (const [change, expected] of [[{}, ["host-1", "thread-1", "turn-1"]],
    [{ hostId: "host-2" }, ["host-2", "thread-1", "turn-1"]],
    [{ conversationId: "thread-2" }, ["host-2", "thread-2", "turn-1"]],
    [{ turnId: "turn-2" }, ["host-2", "thread-2", "turn-2"]]]) {
    Object.assign(props, change);
    const result = run(props);
    assert.deepEqual([result.hostId, result.threadId, result.turnId], expected);
  }
  item.special = true;
  assert.equal(run(props), "special");
  assert.equal(run({ ...props, item: { type: "dynamic-tool-call", hidden: true } }), null);
  const outsideTurn = turn.replace('return t[354]', 'return "not-row"}let e,q;return t[354]')
    .replace(':q=t[358],q}}}', ':q=t[358],q}}');
  const outsideCase = source.replace(turn, outsideTurn);
  assert.doesNotThrow(() => new vm.Script(outsideCase));
  for (const drift of [source + source, source.replace('ns=n("R")', 'ns=n("other")'),
    source.replace('react.early_return_sentinel', 'different_sentinel'),
    source.replace('e?.hiddenInConversation===!0', 'other?.hiddenInConversation===!0'),
    source.replace('case"dynamic-tool-call":', 'case"dynamic-tool-call":{return "noop"}case"other-call":'), outsideCase]) {
    assert.equal(applyAcpNativeToolContextSource(drift), drift);
  }
});

test("rspack tools are advertised eagerly and dispatch through the current host request", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-rspack-")), assets = path.join(root, "webview", "assets", "async");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(assets, { recursive: true });
  tree(assets, path.join(assets, "1.abc.js"), path.join(assets, "5.abc.js"));
  assert.deepEqual(applyAcpNativeAgentToolsPatch(root), { matched: 2, changed: 3 });
  assert.deepEqual(applyAcpNativeAgentToolsPatch(root), { matched: 2, changed: 0 });
  const initialModules = rspackModules(fs.readFileSync(path.join(assets, "1.abc.js"), "utf8"));
  const execModule = rspackModules(fs.readFileSync(path.join(assets, "5.abc.js"), "utf8"))[0];
  const terminal = { def: { name: "read_thread_terminal" }, id: "read_thread_terminal",
    other: { name: "other_tool" } }, calls = [], loaded = [];
  const dependencies = { T: terminal, normalize: { f: value => value },
    oOly: { codexDesktopLinuxRequest: async (route, request) => {
      calls.push({ route, request }); return { ok: true, json: { eligibleAgents: [] } };
    } } };
  const requireModule = id => dependencies[id];
  requireModule.d = (target, entries, values) => {
    for (const [key, value] of Object.entries(entries ?? {})) Object.defineProperty(target, key, { get: value });
    Object.assign(target, values ?? {});
  };
  requireModule.e = async id => { loaded.push(id); };
  const advertised = runModule(initialModules.find(module => module.id === "I"), requireModule);
  assert.ok(advertised.getTools().tools.some(tool => tool.name === "acp_get_turn_grant"));
  assert.equal(advertised.eager.has("acp_get_turn_grant"), true);
  for (const name of ["acp_send_child_task", "acp_prepare_child_transfer", "acp_dispatch_child_transfer"]) {
    const scope = advertised.getTools().tools.find(tool => tool.name === name).inputSchema.properties.write_scope;
    assert.match(scope.properties.prefixes.description, /exact repository-relative file or directory/);
    assert.match(scope.properties.prefixes.description, /Filename stems and globs do not match/);
  }
  const dispatch = runModule(execModule, requireModule).executeDynamicToolCallRequest;
  const signal = new AbortController().signal;
  const result = await dispatch({ scope: {}, params: { threadId: "task", turnId: "turn",
    callId: "call", tool: "acp_get_turn_grant", arguments: {} }, hostId: "local", queryClient: {}, signal,
    transport: "dynamic" }, {});
  assert.equal(result.success, true);
  assert.deepEqual(loaded, [897228]);
  assert.ok(calls.some(call => call.route.endsWith("-codex-grant")));
});

test("native ACP distinguishes an in-flight caller abort from a transport rejection", async () => {
  const { toolRuntimeSource } = require("./host-agent-tools.js");
  const controller = new AbortController();
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const call = vm.runInNewContext(
    toolRuntimeSource({ parts: "dispatch", routes: { codexRead: "fixture" },
      requestBinding: "request", requestExportName: "post" }) + "\ncodexLinuxAcpToolCallWithAbort",
    { request: { post: (_route, { signal }) => {
      if (!signal) return Promise.reject(new Error("transport rejected"));
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        entered();
      });
    } } },
  );
  const source = { hostId: "local", threadId: "fixture-thread", turnId: "fixture-turn", callId: "fixture-call" };
  const args = { child_id: "fixture-child" };
  const pending = call("codexRead", args, { ...source, signal: controller.signal });
  await started;
  controller.abort("fixture abort");
  const cancelled = JSON.parse((await pending).contentItems[0].text);
  assert.equal(cancelled.code, "turn_cancelled");
  assert.equal(cancelled.hostOutcome, "uncertain");
  assert.equal(cancelled.childId, args.child_id);
  assert.equal(cancelled.sourceCallId, source.callId);
  assert.equal(cancelled.abortReason, "fixture abort");
  const failure = JSON.parse((await call("codexRead", args, source)).contentItems[0].text);
  assert.equal(failure.code, "host_request_failed");
  assert.equal(failure.hostOutcome, undefined);
});

test("native ACP sends and observations never opt in to host reply expiry", async () => {
  // Renderer grant preparation is the only reply-expiry caller; native tool
  // calls stay unbounded, so they carry no expiry option or classification.
  const { toolRuntimeSource } = require("./host-agent-tools.js");
  const { HOST_REPLY_EXPIRED_CODE } = require("../../scripts/patches/lib/rspack-ipc-request.js");
  const options = { routes: { codexRead: "fixture", codexSend: "fixture" },
    requestBinding: "request", requestExportName: "post" };
  const generated = toolRuntimeSource(options);
  assert.equal(generated.includes("replyTimeoutMs"), false);
  assert.equal(generated.includes(HOST_REPLY_EXPIRED_CODE), false);
  const posted = [];
  const call = vm.runInNewContext(
    toolRuntimeSource({ ...options, parts: "dispatch" }) + "\ncodexLinuxAcpToolCallWithAbort",
    { request: { post: (route, requestOptions) => {
      posted.push(requestOptions);
      return Promise.resolve({ ok: true, json: {} });
    } } },
  );
  const source = { hostId: "local", threadId: "fixture-thread", turnId: "fixture-turn", callId: "fixture-call" };
  await call("codexSend", { child_id: "fixture-child", message: "Inspect one file" }, source);
  await call("codexObserve", { child_id: "fixture-child", until_ready: true, wait_seconds: 3600 }, source);
  assert.equal(posted.length, 2);
  for (const requestOptions of posted) assert.equal(Object.hasOwn(requestOptions, "replyTimeoutMs"), false);
});

test("lazy ACP request loads the host request bridge from the transport chunk", async t => {
  const { findCodexRequestWebviewAsset } = require("../../scripts/patches/lib/assets.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-lazy-bridge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets", "async");
  fs.mkdirSync(assets, { recursive: true });
  tree(assets);
  // The execution module never imports the request module statically, so the
  // runtime has to load the transport chunk before it can call the bridge.
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 3);
  const contract = findCodexRequestWebviewAsset(path.dirname(assets));
  assert.equal(contract.ipcAdapter, true);
  assert.equal(contract.moduleId, "oOly");
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 0);

  const loaded = [], messages = [];
  const requireModule = id => {
    if (id === "T") return { def: { name: "read_thread_terminal" }, id: "read_thread_terminal", other: { name: "other_tool" } };
    if (id === "normalize") return { f: value => value };
    if (id === contract.moduleId) return { [contract.exportName]: async (route, options) => {
      messages.push([route, options]); return { ok: true, json: { items: [] } };
    } };
    return undefined;
  };
  requireModule.d = (target, values) => {
    for (const [key, get] of Object.entries(values ?? {})) Object.defineProperty(target, key, { get });
  };
  requireModule.e = async id => { loaded.push(id); };
  const execModule = rspackModules(fs.readFileSync(path.join(assets, "5.js"), "utf8"))[0];
  const dispatch = runModule(execModule, requireModule).executeDynamicToolCallRequest;
  const result = await dispatch({
    scope: {}, queryClient: {}, transport: {}, hostId: "local", signal: new AbortController().signal,
    params: { threadId: "fixture-thread", turnId: "fixture-turn", callId: "fixture-call", tool: "acp_list_child_tasks", arguments: {} },
  }, { onToolResult() {} });
  assert.equal(result.success, true);
  assert.deepEqual(loaded, [contract.chunkId]);
  assert.equal(messages.length, 1);
  assert.match(messages[0][0], /^linux-acp-child-task-/);
  assert.equal(messages[0][1].params.conversationId, "fixture-thread");
});

test("rspack tool readback rejects damaged definitions, dispatch cases, and task identities without writes", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-readback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets", "async"), initialFile = path.join(assets, "1.abc.js"),
    executionFile = path.join(assets, "5.abc.js");
  fs.mkdirSync(assets, { recursive: true });
  tree(assets, initialFile, executionFile);
  assert.equal(applyAcpNativeAgentToolsPatch(root).changed, 3);
  const patchedInitial = fs.readFileSync(initialFile, "utf8"), patchedExecution = fs.readFileSync(executionFile, "utf8");
  const label = 'case `acp_send_child_task`:';
  const variants = [
    ["renamed case", patchedInitial, patchedExecution.replace(label, 'case `missing_case`:') + `/*${label}*/`],
    ["duplicated case", patchedInitial, patchedExecution.replace(label, label + label)],
    ["wrong action", patchedInitial, patchedExecution.replace('codexLinuxAcpToolCallWithAbort("codexSend",', 'codexLinuxAcpToolCallWithAbort("codexRead",')],
    ["wrong task identity", patchedInitial, patchedExecution.replace('threadId:thread,turnId:p.turnId', 'threadId:other,turnId:p.turnId')],
    ["missing definition", patchedInitial.replace('name:"acp_send_child_task"', 'name:"missing_tool"') + '/*name:"acp_send_child_task"*/', patchedExecution],
    ["missing eager registration", patchedInitial.replace('...codexLinuxAcpToolDefinitions().map(x=>x.name)', ''), patchedExecution],
  ];
  for (const [name, alteredInitial, alteredExecution] of variants) {
    assert.ok(alteredInitial !== patchedInitial || alteredExecution !== patchedExecution, name);
    fs.writeFileSync(initialFile, alteredInitial);
    fs.writeFileSync(executionFile, alteredExecution);
    const result = applyAcpNativeAgentToolsPatch(root);
    assert.equal(result.changed, 0, name);
    assert.ok(result.reason, name);
    assert.equal(fs.readFileSync(initialFile, "utf8"), alteredInitial, name);
    assert.equal(fs.readFileSync(executionFile, "utf8"), alteredExecution, name);
  }
});

test("rspack tools reject missing or ambiguous top-level terminal exports", t => {
  for (const altered of [initial.replace(",id:z,other:", ",other:"), initial.replace(",id:z,other:", ",extra:z,id:z,other:"),
    initial.replace("n.d(t,{},{handler", "other.n.d(t,{},{handler")]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-exports-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const assets = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(assets, { recursive: true });
    tree(assets, path.join(assets, "1.abc.js"), path.join(assets, "5.abc.js"));
    fs.writeFileSync(path.join(assets, "1.abc.js"), altered);
    const result = applyAcpNativeAgentToolsPatch(root);
    assert.equal(result.changed, 0);
    assert.match(result.reason, /terminal exports unavailable/);
    assert.equal(fs.readFileSync(path.join(assets, "1.abc.js"), "utf8"), altered);
    assert.equal(fs.readFileSync(path.join(assets, "5.abc.js"), "utf8"), execution);
  }
});

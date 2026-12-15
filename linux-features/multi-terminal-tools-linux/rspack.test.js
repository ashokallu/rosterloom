"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { applyMultiTerminalToolsLinuxAssets, rspackReverseWriteProved } = require("./patch.js");
const {
  transportModule, consumerModule, hostMessageEntry, transportChunk,
} = require("../../tests/fixtures/rspack-ipc-request.cjs");
const { applyLinuxComputerUseDesktopContextMarkerPatch } = require("../../scripts/patches/impl/computer-use.js");
const { applyAcpNativeAgentToolsPatch } = require("../acp-task-ui/host-agent-tools.js");
const { applyNativeToolsPatch: applyTaskListToolsPatch } = require("../live-task-list/native-tools.js");

const base = `export const __webpack_modules__={
ugrQ(e,t,n){let i="read_thread_terminal";n.d(t,{},{QO:async function(){return{sensitive:{tool:i}}},kq:{name:i,description:"Read the current app terminal output",inputSchema:{}},mI:i,other:{name:"other_tool"}})},
DbKI(e,t,n){let eq=n("ugrQ");let eager=new Set([eq.other.name]);function tools(){return{tools:[0,eq.kq,...[]],eagerToolNames:eager}}},
V3rO(e,t,n){n.d(t,{oB:()=>z,Tl:()=>L});let z={},L={};function bind(e,n,t,i,D){let x=e.get(D).get(i),u=i??x?.z,p=F(x,u)?.clientThreadId===n||null==u&&x?.byHost!=null&&null!=H(e.get,t,n);if(e.get(L,n)===t&&p)return;let C={clientThreadId:n,hostId:u};(0,X.run)(e,()=>{!function(e,t,n){let{clientThreadId:r,hostId:i}=n,o=1;e.set(L,r,t)}(e,t,C)})}},
sa2M(e,t,n){n.d(t,{A:()=>g});function m(e,t){let n=o({},e.slice(0,-16e3)),r=o(n,e.slice(-16e3));return{start:n,end:r}}function o(e,t){return t?{mode:t.at(-1)}:e}function h(e){if(e.length<=16e3)return e;let t=e.slice(-16e3);return e.length<=32e3?t:structuredClone(t)}let g=new class{
sessionSnapshots;conversationSessions;activeSessionId;sessionIds;tabTitlesBySessionId;cwdBySessionId;attachedSessionIds;
getConversationSnapshot(){}getSnapshotForConversation(){}getSnapshot(){}addSessionForConversation(){}closeSessionForConversation(){}
subscribeToSessionSnapshot(){}isSessionStarted(){}hasUserInteraction(){}getWorkspaceBinding(){}getPreservedAlternateScreenMode(){}
setActiveSessionForConversation(){}getHostService(){}recordUserInteraction(){}method(){return "init-log attached"}
appendSnapshotBuffer(e,t){let n=this.pendingOutput.get(e),r=this.sessionSnapshots.get(e),i=Math.min(16e3,r.buffer.length+(n?.length??0)),a=this.sessionScreens(e),s=Math.max(0,i+t.length-16e3);if(s>0&&this.shiftClearOffsets(e,-s),t.length>=16e3){let n=h(t);a.start=o(a.end,t.slice(0,-16e3)),a.end=o(a.start,n),this.pendingOutput.delete(e),this.sessionSnapshots.set(e,{...r,buffer:n,truncated:s>0})}else a.end=o(a.end,t),null==n&&(n={chunks:[],length:0},this.pendingOutput.set(e,n)),n.chunks.push(t),n.length+=t.length,(n.length>=16e3||n.chunks.length>=64)&&this.readSessionSnapshot(e)}
readSessionSnapshot(e){let t=this.sessionSnapshots.get(e),n=this.pendingOutput.get(e);if(null==n)return t;this.pendingOutput.delete(e);let r=t.buffer+n.chunks.join(""),i=this.sessionScreens(e);i.start=o(i.start,r.slice(0,-16e3));let a={...t,buffer:h(r),truncated:r.length>16e3};return this.sessionSnapshots.set(e,a),a}
replaceSnapshotBuffer(e,t){this.screens.set(e,m(t)),this.sessionSnapshots.set(e,{buffer:h(t),truncated:t.length>16e3}),this.notifySessionSnapshotListeners(e)}}}
};`.replaceAll("\n", "");

const execution = `export const __webpack_modules__={
x8kQ(e,t,r){var n=r("host");function i(e,{sourceHostId:t,sourceThreadId:r}={}){let a=n.appServices.appActions;if(null==a)throw Error("App actions are unavailable in this host");return a.runInPrimaryWindow({action:e,sourceHostId:t,sourceThreadId:r})}r.d(t,{u:()=>i})},
rUmy(e,t,r){r.d(t,{executeDynamicToolCallRequest:()=>aW});var M=r("ugrQ"),rp=r("sa2M"),t7=r("V3rO"),em=r("x8kQ"),i=r("ids");let aH=new Set([M.mI]);async function aW({scope:e,serverRequest:t}){let ee,{params:er}=t,{threadId:en,tool:ea}=er;switch(ea){case M.mI:{var eI,eb;let t=i.JXB(en);ee=await (eI=er.arguments,eb=e.get(t7.oB,t)??t,(0,M.QO)(eI,async()=>{let t=rp.A.getSnapshotForConversation(i.JXB(eb));return t},null));break}case M.other:break}return ee}}
};`.replaceAll("\n", "");

const namedRunner = 'function i(e,{sourceHostId:t,sourceThreadId:r}={}){let a=n.appServices.appActions;' +
  'if(null==a)throw Error("App actions are unavailable in this host");' +
  'return a.runInPrimaryWindow({action:e,sourceHostId:t,sourceThreadId:r})}';
const inlineExecution = execution.replace(`${namedRunner}r.d(t,{u:()=>i})`,
  `r.d(t,{},{u:${namedRunner.replace("function i(", "function(")}})`);

test("terminal, ACP and task-list tool families compose without changing existing dispatch", t => {
  // Current signed claim: guarded tryClaimExecution, cancel closure, wrapper call, then the
  // callback whose head loads the dispatcher through its own chunk and id.
  const claim = 'Claim(e,t,n){async function run(e){if(y?.aborted||null!=d.appServices.dynamicToolCalls&&' +
    '!await d.appServices.dynamicToolCalls.tryClaimExecution({callId:p.callId,hostId:h,threadId:th,turnId:p.turnId})||y?.aborted)return null;' +
    'let k=async()=>{return!1};return await async function({isCancelled:r},i){return await i()}' +
    '({isCancelled:k},async(t,r)=>{let a;try{({executeDynamicToolCallRequest:a}=await ' +
    'Promise.all([n.e(2)]).then(()=>n("rUmy")))}catch(e){return!1}' +
    'return await k()?null:a(e,{onToolResult:t,installedBundleVersion:r})})}}';
  const combinedBase = 'export const __rspack_esm_id=1;export const __rspack_esm_ids=[1];' + base.slice(0, -2) + `,${claim}};`;
  const combinedExecution = execution
    .replace('async function aW({scope:e,serverRequest:t}){let ee,{params:er}=t,{threadId:en,tool:ea}=er;',
      'async function aW({scope:e,params:er,hostId:H,queryClient:Q,signal:S,transport:Z,callerSource:C="codex"},{onToolResult:O}){let ee,{threadId:en}=er,ea=er.tool;');
  const { root, dir } = fixture(t, combinedBase, combinedExecution);
  assert.equal(applyMultiTerminalToolsLinuxAssets(root).changed, 2);
  const acpResult = applyAcpNativeAgentToolsPatch(root);
  // The ACP family also installs the host request bridge on the transport chunk.
  assert.equal(acpResult.changed, 3, acpResult.reason);
  assert.equal(applyTaskListToolsPatch(root).changed, 2);
  assert.equal(applyMultiTerminalToolsLinuxAssets(root).changed, 0);
  assert.deepEqual(applyAcpNativeAgentToolsPatch(root), { matched: 2, changed: 0 });
  assert.deepEqual(applyTaskListToolsPatch(root), { matched: 2, changed: 0 });
  const source = fs.readFileSync(path.join(dir, "2.def.js"), "utf8");
  for (const name of ["create_thread_terminal", "acp_send_child_task", "desktop_task_list_update"])
    assert.equal(source.split(`case \`${name}\`:`).length, 2);
});

function fixture(t, source = base, executionSource = execution) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "multi-terminal-rspack-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "webview", "assets", "async");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "1.abc.js"), source);
  fs.writeFileSync(path.join(dir, "2.def.js"), executionSource);
  fs.writeFileSync(path.join(dir, "3.ghi.js"), transportChunk(897228, transportModule(), consumerModule()));
  fs.writeFileSync(path.join(root, "webview", "assets", "entry.js"), hostMessageEntry());
  return { root, dir };
}

test("Rspack terminal tools use the existing manager, mappings and dispatcher", async t => {
  const { root, dir } = fixture(t);
  const first = applyMultiTerminalToolsLinuxAssets(root);
  assert.equal(first.changed, 2);
  assert.equal(first.layout, "rspack");
  const initial = fs.readFileSync(path.join(dir, "1.abc.js"), "utf8");
  const dispatcher = fs.readFileSync(path.join(dir, "2.def.js"), "utf8");
  assert.match(initial, /131072\/\*codexLinuxMultiTerminalSnapshotCapacity\*\//);
  assert.match(initial, /\.\.\.codexLinuxTerminalToolDefinitions\(\)/);
  assert.match(dispatcher, /case `create_thread_terminal`/);
  assert.match(dispatcher, /e\.get\(t7\.Tl,codexLinuxTerminalCandidate\)===t/);
  assert.match(dispatcher, /rp\.A\.getConversationSnapshot/);
  assert.match(dispatcher, /\(0,em\.u\)\(\{type:"app\.get_summary"\}/);
  assert.deepEqual(applyMultiTerminalToolsLinuxAssets(root), { matched: 1, changed: 0, layout: "rspack" });

  const context = vm.createContext({});
  vm.runInContext(dispatcher.replace("export const __webpack_modules__=", "globalThis.modules="), context);
  const manager = {
    attachedSessionIds: new Set(["terminal"]),
    getConversationSnapshot: id => id === "client" ? { sessionIds: ["terminal"], activeSessionId: "terminal" } : null,
    getSnapshot: () => ({ buffer: "ready", cwd: "/work", shell: "zsh" }),
    isSessionStarted: () => true, hasUserInteraction: () => false,
    getWorkspaceBinding: () => null, getPreservedAlternateScreenMode: () => null,
  };
  const imports = { ugrQ: { mI: "read_thread_terminal" }, sa2M: { A: manager },
    V3rO: { oB: "forward", Tl: "reverse" }, x8kQ: { u: () => null }, ids: { JXB: value => value } };
  const requireModule = id => imports[id];
  requireModule.d = (target, getters) => Object.entries(getters).forEach(([key, getter]) =>
    Object.defineProperty(target, key, { get: getter }));
  const exported = {};
  context.modules.rUmy({}, exported, requireModule);
  const scope = { get: (key, value) => key === "forward" && value === "server" ? "client" :
    key === "reverse" && value === "client" ? "server" : null };
  const result = await exported.executeDynamicToolCallRequest({ scope,
    serverRequest: { params: { threadId: "server", tool: "list_thread_terminals", arguments: {} } } });
  const data = JSON.parse(result.contentItems[0].text);
  assert.equal(data.thread_id, "client");
  assert.equal(data.terminals[0].terminal_id, "terminal");
});

test("Rspack patch binds a directly exported primary-window runner", t => {
  assert.notEqual(inlineExecution, execution);
  const { root, dir } = fixture(t, base, inlineExecution);
  const result = applyMultiTerminalToolsLinuxAssets(root);
  assert.equal(result.changed, 2);
  assert.match(fs.readFileSync(path.join(dir, "2.def.js"), "utf8"), /\(0,em\.u\)\(\{type:"app\.get_summary"\}/);
  assert.deepEqual(applyMultiTerminalToolsLinuxAssets(root), { matched: 1, changed: 0, layout: "rspack" });

  for (const altered of [
    inlineExecution.replace("sourceHostId:t,sourceThreadId:r})", "sourceHostId:r,sourceThreadId:t})"),
    inlineExecution.replace("r.d(t,{},{u:function", "other.r.d(t,{},{u:function"),
  ]) {
    assert.notEqual(altered, inlineExecution);
    const bad = fixture(t, base, altered);
    const rejected = applyMultiTerminalToolsLinuxAssets(bad.root);
    assert.equal(rejected.changed, 0);
    assert.match(rejected.reason, /primary-window runner import unavailable/);
    assert.equal(fs.readFileSync(path.join(bad.dir, "2.def.js"), "utf8"), altered);
  }
});

test("Rspack patch composes with the earlier Computer Use desktop-context patch", t => {
  const upstream = inlineExecution.replace("__webpack_modules__={x8kQ(",
    "__webpack_modules__={unrelated(e,t,n){},x8kQ(");
  const computerPatched = applyLinuxComputerUseDesktopContextMarkerPatch(upstream);
  assert.ok(computerPatched !== upstream);
  assert.match(computerPatched, /u:codexLinuxRunAppSummary/);
  const { root, dir } = fixture(t, base, computerPatched);
  const result = applyMultiTerminalToolsLinuxAssets(root);
  assert.equal(result.changed, 2);
  const patched = fs.readFileSync(path.join(dir, "2.def.js"), "utf8");
  assert.match(patched, /u:codexLinuxRunAppSummary/);
  assert.match(patched, /\(0,em\.u\)\(\{type:"app\.get_summary"\}/);
  assert.deepEqual(applyMultiTerminalToolsLinuxAssets(root), { matched: 1, changed: 0, layout: "rspack" });

  for (const altered of [
    computerPatched.replace("u:codexLinuxRunAppSummary", "u:wrongRunner"),
    computerPatched.replace("u:codexLinuxRunAppSummary", "u:codexLinuxRunAppSummary,extra:codexLinuxRunAppSummary"),
    computerPatched.replace("r.d(t,{},{u:codexLinuxRunAppSummary", "other.r.d(t,{},{u:codexLinuxRunAppSummary"),
  ]) {
    assert.ok(altered !== computerPatched);
    const bad = fixture(t, base, altered);
    const rejected = applyMultiTerminalToolsLinuxAssets(bad.root);
    assert.equal(rejected.changed, 0);
    assert.match(rejected.reason, /primary-window runner import unavailable/);
    assert.equal(fs.readFileSync(path.join(bad.dir, "2.def.js"), "utf8"), altered);
  }
});

test("Rspack patch leaves the bundle unchanged when reverse mapping is missing", t => {
  const { root, dir } = fixture(t, base.replace("e.set(L,r,t)", "e.set(L,r,i)"));
  const before = fs.readFileSync(path.join(dir, "1.abc.js"), "utf8");
  const result = applyMultiTerminalToolsLinuxAssets(root);
  assert.equal(result.changed, 0);
  assert.match(result.reason, /reverse thread mapping/);
  assert.equal(fs.readFileSync(path.join(dir, "1.abc.js"), "utf8"), before);
  assert.equal(fs.readFileSync(path.join(dir, "2.def.js"), "utf8"), execution);
});

// 26.1201.41126 reverse-mapping write: the early return is followed by a nested
// request function that receives `{clientThreadId:client}` and destructures it.
test("Rspack patch leaves the bundle unchanged when any snapshot capacity owner changes", t => {
  const capacity = [...base.matchAll(/16e3/g)].map(match => match.index);
  assert.equal(capacity.length, 12);
  const refused = [
    // Each literal in turn drifts away from the shared limit.
    ...capacity.map(index => `${base.slice(0, index)}17e3${base.slice(index + 4)}`),
    // A new literal outside the known owners is not silently rewritten.
    base.replace("getHostService(){}", "getHostService(){return 16e3}"),
  ];
  for (const altered of refused) {
    const { root, dir } = fixture(t, altered);
    const result = applyMultiTerminalToolsLinuxAssets(root);
    assert.equal(result.changed, 0);
    assert.match(result.reason, /snapshot capacity changed/);
    assert.equal(fs.readFileSync(path.join(dir, "1.abc.js"), "utf8"), altered);
  }
});

const reverseChain = (writeClient = "r", holderClient = "n") =>
  `function bind(e,n,t,i,D){let C={clientThreadId:${holderClient},hostId:i};` +
  `if(e.get(L,n)===t)return;` +
  `(0,X.run)(e,()=>{!function(e,t,n){let{clientThreadId:r,hostId:i}=n,o=1;e.set(L,${writeClient},t)}(e,t,C)})}`;
const reverseGroups = { scope: "e", reverse: "L", client: "n", server: "t" };

test("Rspack reverse write proves the nested request function's client binding", () => {
  assert.equal(rspackReverseWriteProved(reverseChain(), reverseGroups), true);
});

test("Rspack reverse write refuses a nested client that is not the checked client", () => {
  assert.equal(rspackReverseWriteProved(reverseChain("q"), reverseGroups), false);
  assert.equal(rspackReverseWriteProved(reverseChain("r", "m"), reverseGroups), false);
  assert.equal(rspackReverseWriteProved(reverseChain().replace("}(e,t,C)", "}(e,t,{})"), reverseGroups), false);
});

test("Rspack reverse write rejects a write split away from the holder-invoked function", () => {
  // The header function closes before the write, so the write is a sibling
  // rather than part of the function that receives the checked holder.
  const siblingWrite = "function bind(e,n,t,i,D){let C={clientThreadId:n,hostId:i};" +
    "(0,X.run)(e,()=>{!function(e,t,n){let{clientThreadId:r,hostId:i}=n,o=1}(e,t,C),function(){e.set(L,r,t)}})}";
  assert.equal(rspackReverseWriteProved(siblingWrite, reverseGroups), false);
  // The write follows the holder call, so the call is not at the function's closing brace.
  const writeAfterCall = "function bind(e,n,t,i,D){let C={clientThreadId:n,hostId:i};" +
    "(0,X.run)(e,()=>{!function(e,t,n){let{clientThreadId:r,hostId:i}=n,o=1}(e,t,C),e.set(L,r,t)})}";
  assert.equal(rspackReverseWriteProved(writeAfterCall, reverseGroups), false);
});

test("Rspack patch rejects missing or ambiguous top-level terminal exports", t => {
  for (const altered of [base.replace(",mI:i,other:", ",other:"), base.replace(",mI:i,other:", ",extra:i,mI:i,other:"),
    base.replace("n.d(t,{},{QO", "other.n.d(t,{},{QO")]) {
    const { root, dir } = fixture(t, altered);
    const result = applyMultiTerminalToolsLinuxAssets(root);
    assert.equal(result.changed, 0);
    assert.match(result.reason, /terminal exports unavailable/);
    assert.equal(fs.readFileSync(path.join(dir, "1.abc.js"), "utf8"), altered);
    assert.equal(fs.readFileSync(path.join(dir, "2.def.js"), "utf8"), execution);
  }
});

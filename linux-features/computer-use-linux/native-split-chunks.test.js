"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const test = require("node:test"), vm = require("node:vm");
const parentChild = require("./native-parent-child-relationships.js");
const completion = require("./native-completion-result-readback.js");
const archive = require("./native-archive-convergence.js");
const { nativeChunkSupport } = parentChild;
const fixture = require("./fixtures/native-contracts-26.1021.json");
const { initial: INITIAL, shared: SHARED, execution: EXECUTION, tools: TOOLS, steer: STEER } = fixture.names;
function officialChunks() { return { ...fixture.chunks }; }
function extractedApp(files = officialChunks()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-split-"));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets"); fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "execution-policy-status-f1a2.js"), "export{};");
  for (const [name, source] of Object.entries(files)) {
    const destination = path.join(assets, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, source);
  }
  return { root, read: () => Object.fromEntries(Object.keys(files).map(name => [name, fs.readFileSync(path.join(assets, name), "utf8")])) };
}
const PATCHERS = { parentChild: parentChild.patchNativeParentChildRelationshipsAssets,
  completion: completion.patchNativeCompletionResultReadbackAssets, archive: archive.patchNativeArchiveConvergenceAssets };
const expectedWrites = { parentChild: 2, completion: 4, archive: 2 };

test("current independent signed excerpts remain in their owning fixture modules", () => {
  const roles = { "app-initial": INITIAL, "app-shared": SHARED, "execution": EXECUTION,
    "initialize-app-host-services": TOOLS, "send-follow-up-message": STEER };
  for (const { owner, text } of fixture.excerpts) {
    const role = Object.keys(roles).find(role => owner.startsWith(role + "-"));
    assert.equal(fixture.chunks[roles[role]].split(text).length - 1, 1);
  }
  for (const [name, source] of Object.entries(officialChunks())) nativeChunkSupport.validateModuleSyntax(source, name, "fixture");
});
for (const order of [["parentChild", "completion", "archive"], ["archive", "completion", "parentChild"]]) {
  test(`current split patches compose in ${order.join(" -> ")} order and are idempotent`, () => {
    const app = extractedApp();
    for (const name of order) assert.equal(PATCHERS[name](app.root).changed, expectedWrites[name]);
    const patched = app.read();
    for (const name of order) assert.equal(PATCHERS[name](app.root).changed, 0);
    assert.deepEqual(app.read(), patched);
    for (const [name, source] of Object.entries(patched)) nativeChunkSupport.validateModuleSyntax(source, name, "test");
    assert.equal(patched[TOOLS].includes(parentChild.MARKER), true);
    assert.equal(patched[INITIAL].includes(parentChild.MARKER), false);
    assert.equal(patched[STEER].includes(completion.SPLIT_MARKER), true);
    assert.match(patched[EXECUTION], /case `get_created_threads`:b=await codexLinuxGetNativeCreatedThreads/);
    assert.match(patched[EXECUTION], /R7n as codexLinuxPcStoreGet,J7n as codexLinuxPcStoreSet,c\$n as codexLinuxPcClientThreadAtom,o\$n as codexLinuxPcBindingListener/);
    assert.match(patched[EXECUTION], /codexLinuxRegisterThreadPollerFactory\(ap\)/);
  });
}
function assertNoWrites(role, needle, replacement, patcher) {
  const files = officialChunks(); assert.equal(files[role].includes(needle), true, "negative case must affect its owner");
  files[role] = files[role].replace(needle, replacement);
  const app = extractedApp(files), before = app.read();
  assert.throws(() => patcher(app.root), /drift/);
  assert.deepEqual(app.read(), before);
}
for (const [label, role, needle, patcher] of [
  ["tool-list owner", TOOLS, "function Dk(", PATCHERS.parentChild],
  ["dispatcher export", EXECUTION, "Om as executeDynamicToolCallRequest", PATCHERS.parentChild],
  ["poller identity", EXECUTION, "function ap(", PATCHERS.parentChild],
  ["store export", INITIAL, "vv as R7n", PATCHERS.parentChild],
  ["store semantics", INITIAL, "Sv.has(e)?Sv.get(e):t", PATCHERS.parentChild],
  ["atom binding", INITIAL, "jx=xt(Q,e=>null)", PATCHERS.parentChild],
  ["listener semantics", INITIAL, "lUt.add(e)", PATCHERS.parentChild],
  ["native loader", TOOLS, "()=>import(`./" + EXECUTION + "`)", PATCHERS.parentChild],
  ["archive mutation", INITIAL, "await n5a(", PATCHERS.archive],
  ["archived manager", INITIAL, "async listArchivedThreads()", PATCHERS.archive],
  ["steer result retention", STEER, "useUserMessageAdmission:o(e,r)", PATCHERS.completion],
  ["raw notification reducer", INITIAL, "non(this.notificationReductionContext", PATCHERS.completion],
]) test(`missing or changed ${label} rejects all writes`, () => assertNoWrites(role, needle, "missingNativeContract", patcher));
for (const [name, patcher] of Object.entries(PATCHERS)) {
  test(`${name} rejects duplicate and partially applied modules`, () => {
    for (const role of name === "parentChild" ? [TOOLS, EXECUTION] : name === "completion" ? [INITIAL, STEER, EXECUTION] : [INITIAL, EXECUTION]) {
      const files = officialChunks(); files[role] += files[role];
      const app = extractedApp(files), before = app.read(); assert.throws(() => patcher(app.root)); assert.deepEqual(app.read(), before);
    }
    const app = extractedApp(); patcher(app.root); const patched = app.read(), original = officialChunks();
    const changed = Object.keys(patched).find(role => patched[role] !== original[role]);
    fs.writeFileSync(path.join(app.root, "webview", "assets", changed), original[changed]);
    const partial = app.read(); assert.throws(() => patcher(app.root)); assert.deepEqual(app.read(), partial);
  });
}
test("missing execution and duplicate lazy owners are held", () => {
  const files = officialChunks(); delete files[EXECUTION]; const app = extractedApp(files);
  assert.throws(() => PATCHERS.parentChild(app.root), /expected one execution/);
  const duplicated = officialChunks(); duplicated["initialize-app-host-services-second.js"] = duplicated[TOOLS];
  const second = extractedApp(duplicated), before = second.read();
  assert.throws(() => PATCHERS.parentChild(second.root), /lazily import/); assert.deepEqual(second.read(), before);
});
test("Current execution runtime binds the imported store, atom, listener and poller", async () => {
  const app = extractedApp();
  PATCHERS.parentChild(app.root);
  const execution = app.read()[EXECUTION];
  const runtime = execution.slice(execution.indexOf(`/*${parentChild.MARKER}*/`), execution.indexOf(parentChild.CURRENT_HELPER_ANCHOR));
  const state = new Map();
  const bindings = new Map();
  const scope = { node: {}, get: (atom, id) => (assert.equal(atom, "client-thread-atom"), bindings.get(id)) };
  const context = vm.createContext({
    codexLinuxPcThreadId: (value) => value, H: (message) => ({ isError: true, message }), Q: (value) => value,
    codexLinuxPcStoreGet: (key, fallback) => state.get(key) ?? fallback,
    codexLinuxPcStoreSet: (key, value) => state.set(key, value),
    codexLinuxPcClientThreadAtom: "client-thread-atom",
    codexLinuxPcBindingListener: () => () => {},
    ap: (pollScope) => ({
      waitForThread: async ({ threadId, hostId, timeoutMs }) => {
        assert.equal(pollScope, scope);
        assert.equal(timeoutMs, 0);
        return { poll: { thread: { id: threadId, hostId }, latestTurn: { id: "turn-1" }, cursor: "cursor-1" } };
      },
    }),
    setTimeout, clearTimeout,
  });
  vm.runInContext(runtime, context);
  const receipt = await context.codexLinuxRecordNativeCreatedThread({
    scope, sourceHostId: "local", sourceThreadId: "parent", result: { threadId: "child", hostId: "local" },
  });
  assert.equal(receipt.createdThreadRelationship.status, "resolved", JSON.stringify(receipt));
  const read = await context.codexLinuxGetNativeCreatedThreads({ scope, sourceHostId: "local", sourceThreadId: "parent", argumentsValue: {} });
  assert.equal(read.relationships[0].cursor, "cursor-1");
  assert.equal(context.codexLinuxNativeCreatedThreadsToolDefinition().name, "get_created_threads");
  const initial = app.read()[TOOLS];
  const definition = initial.slice(initial.indexOf(`/*${parentChild.MARKER}*/`), initial.indexOf(parentChild.CURRENT_TOOL_FUNCTION_ANCHOR));
  const definitionContext = vm.createContext({});
  vm.runInContext(definition, definitionContext);
  assert.equal(JSON.stringify(definitionContext.codexLinuxNativeCreatedThreadsToolDefinition()),
    JSON.stringify(context.codexLinuxNativeCreatedThreadsToolDefinition()));
});

test("Current app-shared readback runtime commits through the registered execution poller", async () => {
  const app = extractedApp();
  PATCHERS.completion(app.root);
  const shared = app.read()[SHARED];
  const loader = `import(\`./${EXECUTION}\`)`;
  const runtime = shared.slice(shared.indexOf(`/*${completion.SPLIT_MARKER}*/`), shared.lastIndexOf("export{"));
  assert.equal(runtime.split(loader).length - 1, 1);
  const loads = [];
  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    WeakRef,
    globalThis: {
      setTimeout: (callback, delay) => (timers.set(++nextTimer, { callback, delay }), nextTimer),
      clearTimeout: (id) => timers.delete(id),
    },
    codexTestImport: () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
  });
  vm.runInContext(runtime.replace(loader, "codexTestImport()"), context);
  const commits = [];
  const scope = { node: {} };
  const poller = {
    getPreferredThreadHost: (hostId) => ({ manager: `manager:${hostId}` }),
    getCachedThreadPollResult: (value) => commits.push(value),
    getCachedThreadPollProjection: (hostId, threadId) => ({ hostId, threadId }),
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  // A cold renderer loads once. Failure retains the first result while later
  // results queue behind it; the retry drains them in original order.
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", threadId: "t", step: 1 });
  assert.equal(loads.length, 1);
  loads[0].reject(new Error("offline"));
  await settle();
  assert.equal(commits.length, 0);
  assert.equal(loads.length, 1);
  assert.deepEqual([...timers.values()].map(({ delay }) => delay), [1000]);
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", threadId: "t", step: 2 });
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", threadId: "t", step: 3 });
  assert.equal(loads.length, 1);
  const retry = timers.values().next().value.callback;
  timers.clear();
  retry();
  assert.equal(loads.length, 2);
  const created = [];
  context.codexLinuxRegisterThreadPollerFactory((value) => (created.push(value), poller));
  loads[1].resolve({});
  await settle();
  assert.deepEqual(commits.map(({ step }) => step), [1, 2, 3]);
  assert.deepEqual(created, [scope, scope, scope]);
  assert.equal(commits[0].manager, "manager:local");
  assert.equal(timers.size, 0);
  // Once registered, commits are synchronous and load nothing further.
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", threadId: "t", step: 4 });
  assert.deepEqual(commits.map(({ step }) => step), [1, 2, 3, 4]);
  assert.equal(loads.length, 2);
  context.codexLinuxRegisterThreadPoller(poller);
  assert.deepEqual({ ...context.codexLinuxReadThreadPollProjection("local", "t") }, { hostId: "local", threadId: "t" });
});

test("poller drain keeps an unavailable head until a later recovery trigger", () => {
  const app = extractedApp();
  PATCHERS.completion(app.root);
  const shared = app.read()[SHARED];
  const runtime = shared.slice(shared.indexOf(`/*${completion.SPLIT_MARKER}*/`), shared.lastIndexOf("export{"));
  const context = vm.createContext({
    codexTestImport: () => { throw new Error("unexpected import"); },
  });
  vm.runInContext(runtime.replace(`import(\`./${EXECUTION}\`)`, "codexTestImport()"), context);
  const scope = { node: {} };
  const delivered = [];
  let hostAvailable = false;
  let hostChecks = 0;
  let throwOnce = true;
  const poller = {
    getPreferredThreadHost: () => {
      hostChecks++;
      return hostAvailable ? { manager: "manager" } : null;
    },
    getCachedThreadPollResult: ({ step }) => {
      if (step === 3 && throwOnce) {
        throwOnce = false;
        throw new Error("cache unavailable");
      }
      return delivered.push(step);
    },
  };
  context.codexLinuxRegisterThreadPollerFactory(() => poller);
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", step: 1 });
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", step: 2 });
  assert.deepEqual(delivered, []);
  assert.equal(hostChecks, 2);
  hostAvailable = true;
  context.codexLinuxRegisterThreadPollerFactory(() => poller);
  assert.deepEqual(delivered, [1, 2]);
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", step: 3 });
  assert.deepEqual(delivered, [1, 2]);
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", step: 4 });
  assert.deepEqual(delivered, [1, 2, 3, 4]);
});

test("a lone terminal result survives a rejected import and bounded autonomous retry", async () => {
  const app = extractedApp();
  PATCHERS.completion(app.root);
  const shared = app.read()[SHARED];
  const runtime = shared.slice(shared.indexOf(`/*${completion.SPLIT_MARKER}*/`), shared.lastIndexOf("export{"));
  const timers = new Map();
  const loads = [];
  let nextTimer = 0;
  const context = vm.createContext({
    globalThis: {
      setTimeout: (callback, delay) => (timers.set(++nextTimer, { callback, delay }), nextTimer),
      clearTimeout: (id) => timers.delete(id),
    },
    codexTestImport: () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
  });
  vm.runInContext(runtime.replace(`import(\`./${EXECUTION}\`)`, "codexTestImport()"), context);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const received = [];
  const scope = { node: {} };
  context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", step: 1 });
  loads[0].reject(new Error("offline"));
  await settle();
  assert.equal(loads.length, 1);
  assert.deepEqual([...timers.values()].map(({ delay }) => delay), [1000]);
  const firstRetry = timers.values().next().value.callback;
  timers.clear();
  firstRetry();
  assert.equal(loads.length, 2);
  loads[1].reject(new Error("offline again"));
  await settle();
  assert.deepEqual([...timers.values()].map(({ delay }) => delay), [2000]);
  const secondRetry = timers.values().next().value.callback;
  timers.clear();
  secondRetry();
  assert.equal(loads.length, 3);
  context.codexLinuxRegisterThreadPollerFactory(() => ({
    getPreferredThreadHost: () => ({ manager: "local-manager" }),
    getCachedThreadPollResult: (result) => received.push(result),
  }));
  loads[2].resolve({});
  await settle();
  assert.deepEqual(received.map(({ step }) => step), [1]);
  assert.equal(received[0].manager, "local-manager");
  assert.equal(loads.length, 3);
  assert.equal(timers.size, 0);
});

test("failed poller imports stop retrying and retain at most sixteen ordered results", async () => {
  const app = extractedApp();
  PATCHERS.completion(app.root);
  const shared = app.read()[SHARED];
  const runtime = shared.slice(shared.indexOf(`/*${completion.SPLIT_MARKER}*/`), shared.lastIndexOf("export{"));
  const timers = new Map();
  const loads = [];
  let nextTimer = 0;
  const context = vm.createContext({
    globalThis: {
      setTimeout: (callback) => (timers.set(++nextTimer, callback), nextTimer),
      clearTimeout: (id) => timers.delete(id),
    },
    codexTestImport: () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
  });
  vm.runInContext(runtime.replace(`import(\`./${EXECUTION}\`)`, "codexTestImport()"), context);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const scope = { node: {} };
  for (let step = 1; step <= 20; step++) {
    context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", step });
  }
  assert.equal(loads.length, 1);
  for (let attempt = 0; attempt < 3; attempt++) {
    loads[attempt].reject(new Error("offline"));
    await settle();
    if (attempt < 2) {
      assert.equal(timers.size, 1);
      const retry = timers.values().next().value;
      timers.clear();
      retry();
    }
  }
  assert.equal(loads.length, 3);
  assert.equal(timers.size, 0);
  const received = [];
  context.codexLinuxRegisterThreadPollerFactory(() => ({
    getPreferredThreadHost: () => ({ manager: "local-manager" }),
    getCachedThreadPollResult: (result) => {
      if (result.step === 5) {
        // The full queue must retain its in-flight head while evicting the
        // next oldest result for this reentrant arrival.
        context.codexLinuxCommitDispatchedTurnResult(scope, { hostId: "local", step: 21 });
      }
      return received.push(result.step);
    },
  }));
  assert.deepEqual(received, [5, ...Array.from({ length: 15 }, (_, index) => index + 7)]);
  assert.equal(loads.length, 3);
});

function rspackApp({ extraLoader = false, duplicateLoader = false, singleLoaderChunk = null, renameActivityArgs = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-rspack-"));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets", "async");
  fs.mkdirSync(assets, { recursive: true });
  const archiveMutation =
    'let o=k??(await v.l({scope:e,preferredHostId:n,requestOptions:{priority:"background",source:"tail_history",timeoutMs:15e3},threadId:i})).hostId,l=r.JXB(i);return t?(await s.V(e,o).hydrateBackgroundThreads([l]),await s.V(e,o).archiveConversation(l,{useAppServerPins:m._(),source:"dynamic_tool"})):await s.V(e,o).unarchiveConversation(l,{useAppServerPins:m._()}),{threadId:i,archived:t}';
  const chatgptArchive =
    'if("chatgpt"===a){if(null!=n)throw Error("ChatGPT conversations do not have a Codex host.");let r=l.K(e),a=await f.R3({scope:e,threadId:i});r();let s=a.conversation_id;if(t){if(await d.tx({scope:e,conversationId:s}).promise!=="archived")throw Error("The chat archive was undone before it completed.")}else e.get(d.oi,s)?await d.tx({scope:e,conversationId:s}).undo():await d.iG({scope:e,conversationId:s});return r(),{threadId:s,archived:t}}';
  // The signed upstream keeps one module factory per entry of a single-line map.
  const initialModules = [
    'Store(e,t,n){let a="codex:persisted-atom:",b=null;n.d(t,{A2:()=>b,jx:()=>b})}',
    'Binding(e,t,n){function eu(e,t,n,r){}function et(e,{clientThreadId:t,conversationId:n,hostId:r}){eu(e,n,t,r)}function x(e){return()=>{}}n.d(t,{Bb:()=>et,nu:()=>x})}',
    'SYKY(e,t,n){let notificationReductionContext=null,c=null,m=null;class Manager{constructor(){this.threadStore={listAllThreads:async({modelProviders:e,archived:t=!1,sourceKinds:n,sectionId:r})=>[]}}async listAllThreads({modelProviders:e,archived:t=!1}){return this.threadStore.listAllThreads({modelProviders:e,archived:t})}getConcurrentArchivedThreadScans(e){return Promise.allSettled([])}reduce(e,l,u,i,r){(function(){return"Cannot send an empty follow-up message."})(this.notificationReductionContext,e,t,n,i,r),c&&this.savedHistory?.reset(!0)}onRequest(e){}}}',
    'RSLT(e,t,n){n.d(t,{},{X:function(e){let{thread:t,hostId:n,turns:r,turnLimit:i,nextCursor:a,hasMore:o,itemPages:l}=e,c=null==l?void 0:function(e,t){return null}(e,r);return{schemaVersion:1,thread:{id:t.id,kind:"codex",hostId:n,},page:{order:"newest_first",limit:i,nextCursor:a,hasMore:o},turns:r.map(e=>e)}}})}',
    'whfw(e,t,n){var r=n("SRbQ"),i=n("iRMi"),a=n("IV7t"),s=n("Dgwo"),o=n("dSuPU"),l=n("syw5");async function u(e,t,n,u){if(0===u.prompt.trim().length)throw Error("Cannot send an empty follow-up message.");let d=a.Ax(e),c=!1,p=null;try{let a={stack:[],error:void 0,hasError:!1};try{d.trackMessageEvent(t,i.CodexRemoteSshMessageResult.CODEX_REMOTE_SSH_MESSAGE_RESULT_ATTEMPTED,"steer",{threadId:n}),c=!0;let h=s.V(e,t),f=r.mS(a,await h.getFollowUpContext(n,!0),!1);return p=await h.sendFollowUpMessage(n,{...u,useUserMessageAdmission:o.S(e,t),writingBlockContextPrepared:null!=f,additionalContext:l.I(n,f?.writingBlocks,u.additionalContext)}),d.trackMessageEvent(t,i.CodexRemoteSshMessageResult.CODEX_REMOTE_SSH_MESSAGE_RESULT_SUCCEEDED,"steer",{threadId:n,turnId:p}),p}catch(e){a.error=e,a.hasError=!0}finally{r.hk(a)}}catch(e){throw c&&d.trackMessageEvent(t,i.CodexRemoteSshMessageResult.CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED,"steer",{threadId:n,turnId:p}),e}}n.d(t,{m:()=>u})}',
    `LELW(e,t,n){var r=n("DBCl"),i=n("t162"),a=n("Dgwo"),s=n("xrGx"),o=n("SPnB"),l=n("F4h0"),u=n("XtQP"),d=n("QmkR"),c=n("ay73"),p=n("UXmr"),h=n("WFY2"),f=n("TLjZ"),m=n("q7pe"),v=n("q7pe");async function g({scope:e,archived:t,hostId:n,knownHostId:k,threadId:i,source:a="codex"}){${chatgptArchive}${archiveMutation}}}`,
    'DbKI(e,t,n){function tools({availableHandoffHosts:t,availableModels:n=[],crossHostHandoffEnabled:r=!1,cloudEnvironmentsEnabled:i=!1,forkThreadEnabled:s=!0,pinThreadEnabled:a=!0}){return[j.K7,j.lO,j.By,j.Th,j.Sj(j.Ll,n),j.VV,...a?[j.O7]:[],j.KN,j.CJ,j.gJ,j.yv]}}',
    `ysE7(e,t,n){function load(){${extraLoader ? 'Promise.all([n.e(10),n.e(20)]).then(()=>n("other"));' : ''}${duplicateLoader ? 'Promise.all([n.e(133770),n.e(497066)]).then(()=>n("rUmy"));' : ''}${singleLoaderChunk == null ? 'return Promise.all([n.e(133770),n.e(497066)]).then(()=>n("rUmy"))' : `return n.e(${singleLoaderChunk}).then(()=>n("rUmy"))`}}}`,
  ];
  const initial = `export const __rspack_esm_id=24191;export const __rspack_esm_ids=[24191];export const __webpack_modules__={${initialModules.join(",")}};
//# sourceMappingURL=24191.mock.js.map`;
  let executionModule =
    'rUmy(e,t,r){r.d(t,{executeDynamicToolCallRequest:()=>nn});' +
    'var a=r("SRbQ"),n=r("iRMi"),i=r("DBCl"),o=r("iwl5"),s=r("OGL3"),l=r("aNWx"),d=r("UzaB"),u=r("Xuve"),c=r("n2eO"),U=r("mgr"),tA=r("hosts"),tb=r("hostKey"),ew=r("conn"),tl=r("local"),tC=r("filter"),nt=r("tools"),T=r("toolIds"),B=r("schema"),V=r("errors"),ab=r("ok"),aa=r("cursor"),ac=r("args"),rx=r("create"),an=r("src"),rT=r("threadSource"),ni=r("root"),fu=r("models"),r3=r("rpc"),rJ=r("managers");' +
    "let r4=new WeakMap;" +
    'async function nn(__request,{onToolResult:tE,installedBundleVersion:tN,conversation:tx,conversationId:tP,turn:tj}){let tM,{scope:e,params:t,hostId:p,queryClient:eo,signal:ef,transport:tO,callerSource:tC="codex"}=__request,{threadId:tU}=t,tG=nt.get(t.tool)??t.tool,tV=tG??t.tool;switch(tV){' +
    'case T.pS:tM=await async function({scope:e,argumentsValue:t}){let r=B.rej({cursor:B.YjP().min(1).optional()}).safeParse(t);if(!r.success)return V.Z("invalid "+T.pS);try{return ab(await aa.W6(e,r.data.cursor))}catch(e){return V.Z(e instanceof Error?e.message:String(e))}}({scope:e,argumentsValue:t.arguments});break;' +
    'case T.$P:case T.$W:{let g,h;g=void 0;h=void 0;let r={scope:e,verifyWorkMutation:tz,parentTurnId:g,rootTurnId:h,argumentsValue:t.arguments,sourceHostId:p,sourceThreadId:tU};tM=await function({scope:e,argumentsValue:t,parentTurnId:r,rootTurnId:a,getAvailableModels:n,signal:o,sourceHostId:s,sourceThreadId:l}){return nk(T.$P,nv,t,"brief",async t=>{let d=ac.safeParse(t);if(!d.success)throw Error("invalid "+T.$P);let c=await rx.Nw({scope:e,turnTrigger:"app_tool_create_thread",parentTurnId:r,rootTurnId:a,model:t.model,prompt:t.prompt,sourceHostId:s,sourceThreadId:l,target:t,thinking:t.thinking,threadSource:(_p=e,_f=s,null!=(_h=l)&&_p.get(an.K,{hostId:_f,threadId:i.JXB(_h)})?rT.BB:"agent_created_thread"),title:t.title});return"worktree-queued"===c.kind?rB.k(c.clientThreadId,u):("created"===c.result.status&&n?.(c.result.conversationId),rB.I({result:c.result,hostId:u,speed:t.speed,projectlessOutputDirectory:c.projectlessOutputDirectory}))})}({...r,getAvailableModels:t=>(async()=>t)});break}' +
    'case T.Dv:tM=await async function({scope:e,hostId:t,cursor:r,limit:a}){return tq({scope:e,hostId:t,cursor:r,limit:a,archived:!0})}({scope:e,hostId:t.hostId??r??tl.fI,cursor:t.cursor,limit:t.limit??10});break;}return tM}' +
    'var tq=async function({scope:e,hostId:t,cursor:r,limit:a,archived:n}){if(!tH(e).includes(t)||null==e.get(tb.M4,t).client)throw Error(`No connected Codex thread host found for hostId: ${t}`);let i=await tU(e,t,{archived:n,cursor:r??null,limit:a}),o=tW.d(e);return{threads:i.threads.map(r=>tG(e,t$(t,r),o,n)),nextCursor:i.nextCursor}};' +
    'async function tU(e,t,{archived:r,cursor:a,limit:n}){let i=[],o=a;for(;i.length<n;){let a=await U.V(e,t).sendRequest("thread/list",{archived:r,cursor:o,limit:n-i.length,modelProviders:null,sortKey:"updated_at",useStateDbOnly:!0},{priority:"background",source:"thread_list"});if(i.push(...a.data.filter(tC.l)),null==(o=a.nextCursor))break}return{threads:i,nextCursor:o}}' +
    'function tG(e,t){return{id:t.id,kind:"codex",hostId:t.hostId,status:t.status,cwd:t.cwd,updatedAt:t.updatedAt,title:t.title,summary:t.summary}}' +
    'function t$(e,t){return{id:t.id,hostId:e,status:t.status.type,cwd:t.cwd,updatedAt:t.updatedAt}}' +
    'function tH(e){return e.get(tA.D).filter(t=>t===tl.fI||"connected"===e.get(ew.y2,t))}' +
    'function rQ(e,t){return"inProgress"===e.latestTurn.status||t&&r0(e)?null:{reason:"turnCompleted",turnId:e.latestTurn.id}}' +
    'function r0(e){return!e.changed&&"idle"===e.thread.status.type&&null!=e.latestTurn&&"inProgress"!==e.latestTurn.status}' +
    'function rY(e,t){return e.id!==t.id&&(null!=e.startedAt&&null!=t.startedAt&&e.startedAt!==t.startedAt?e.startedAt>t.startedAt:!0)}' +
    'function resolveActivity(e,t,r,i,o,n){let l=s.latestTurn,d=rK.A(t??null),u=s;if(null!=t&&null!=d&&(null==l||d.id===l.id&&"inProgress"===d.status||rY(d,l))){let e=l?.id===d.id,r="full"===t.itemsView,a=!r&&e&&s.activityComplete?s:rK.Z(d.id,t.items,{formatAssistantText:rZ});u={...s,latestTurn:d,latestAssistantMessage:a.latestAssistantMessage??(!r&&e?s.latestAssistantMessage:null),latestToolMarker:a.latestToolMarker??(!r&&e?s.latestToolMarker:null),activityComplete:r||e&&s.activityComplete}}return u}' +
    'class Poller{threadPollStates=new Map;hosts={getManagers:()=>[]};getCachedThreadActivity(e,t){let r=JSON.stringify([e,t]),a=this.threadPollStates.get(r);if(null==a)return null;let n=a.manager.deref();return null!=n&&this.hosts.getManagers().includes(n)?a.projection:(this.threadPollStates.delete(r),null)}getCachedThreadPollResult({afterCursor:e,completedTurn:t,hostId:r,manager:n,signal:a,threadId:i,includeUnchangedActivity:o=!1}){return null}listen(u,n,c,b,q){let p,i;return u.manager.addNotificationCallback(["turn/completed","thread/status/changed"],r=>{if(r.params.threadId!==n||c)return;let o=null;if("turn/completed"===r.method){let e=o?.projection.latestTurn,{turn:t}=r.params;if(null!=e&&r6(e,t))return;p=t,v({reason:"turnCompleted",turnId:t.id});return}if(!(i?.reason==="actionableStatus")){if(null!=i)return void v(i);"idle"===r.params.status.type&&b()}},e=>q.abort(e))}}' +
    'async function waitThreads(t,e,r){return await async function({scope:e,argumentsValue:t,signal:r,sourceHostId:n,sourceThreadId:i}){let o=T._W.safeParse(t);if(!o.success)return aA(T.NK,o.error);let s=o.data.targets.map(e=>({...e,hostId:e.hostId??n}));if(s.some(e=>e.threadId===i))return V.Z(T.NK+" cannot wait on the calling thread.");let w=await function({scope:e,...t}){return(function(e){let t=r4.get(e.node);if(null==t){let r=new Map;t=new rJ({getManagers:()=>{let t=e.get(tA.D).filter(t=>t===tl.fI||"connected"===e.get(ew.y2,t));for(let e of r.keys())t.includes(e)||r.delete(e);return t.flatMap(t=>{let{client:n}=e.get(tb.M4,t);if(null==n)return[];let i=r.get(t);if(i?.client===n)return i.manager;let o=U.V(e,t),s={getHostId:()=>t,readThread:async(...e)=>await o.readThread(...e),readThreadActivity:async(e,t)=>await o.readThreadActivity(e),addNotificationCallback:(r,a,n)=>r3.jf(e,t,(e,t,a)=>e.rpc.subscribe({type:"notification",key:{hostId:t},methods:r,listener:a}),a,()=>{},n),addThreadDeletedListener:(r,a,n)=>r3.jf(e,t,(e,t,a)=>e.rpc.subscribe({type:"event",key:{hostId:t},event:"thread-deleted",listener:r}),a,()=>{},a)};return r.set(t,{client:n,manager:s}),s})},subscribe:(t,r)=>e.watch(({get:e})=>{e(tA.D),e(tb.M4,t),t!==tl.fI&&e(ew.y2,t),r()})}),r4.set(e.node,t)}return t})(e).waitForThreads(t)}({scope:e,targets:s,signal:r,timeoutMs:t.timeoutMs??12e4});return rB.Q(w)}}}';
  if (renameActivityArgs) {
    executionModule = executionModule.replace(
      /getCachedThreadActivity\(e,t\)\{let ([\w$]+)=JSON.stringify\(\[e,t\]\)/,
      "getCachedThreadActivity(host,thread){let $1=JSON.stringify([host,thread])",
    );
    assert.ok(executionModule.includes("getCachedThreadActivity(host,thread)"));
  }
  const execution = `export const __rspack_esm_id=497066;export const __rspack_esm_ids=[497066];export const __webpack_modules__={${executionModule}};
//# sourceMappingURL=497066.mock.js.map`;
  for (const [name, source] of [["24191.mock.js", initial], ["497066.mock.js", execution]]) {
    nativeChunkSupport.validateModuleSyntax(source, name, "fixture");
    fs.writeFileSync(path.join(assets, name), source);
  }
  return {
    root,
    read: () => Object.fromEntries(["24191.mock.js", "497066.mock.js"]
      .map(name => [name, fs.readFileSync(path.join(assets, name), "utf8")])),
  };
}

test("Rspack loader discovery ignores unrelated imports and refuses duplicate execution bindings", () => {
  const app = rspackApp({ extraLoader: true });
  const chunks = nativeChunkSupport.readNativeChunks(app.root, "test");
  assert.deepEqual(chunks.rspack.loadChunkIds, ["133770", "497066"]);
  assert.equal(chunks.rspack.executionModuleId, "rUmy");
  const single = rspackApp({ singleLoaderChunk: "497066" });
  const singleChunks = nativeChunkSupport.readNativeChunks(single.root, "test");
  assert.deepEqual(singleChunks.rspack.loadChunkIds, ["497066"]);
  assert.equal(singleChunks.rspack.executionModuleId, "rUmy");
  const wrongChunk = rspackApp({ singleLoaderChunk: "293131" });
  assert.throws(() => nativeChunkSupport.readNativeChunks(wrongChunk.root, "test"), /does not identify/);
  const ambiguous = rspackApp({ duplicateLoader: true });
  assert.throws(() => nativeChunkSupport.readNativeChunks(ambiguous.root, "test"), /does not identify/);
});

test("Rspack persistence owners accept inline exports only with the same store semantics", () => {
  const source = 'export const __webpack_modules__={Store(e,t,n){let a="codex:persisted-atom:";n.d(t,{},{TB:function(e,t){return"u"<typeof window?t:(E(),s.has(e)?s.get(e):t)},jx:function(e,t){E(),T(e),p.delete(e),C(e,t,!0)}})},Binding(e,t,n){n.d(t,{nu:()=>x});function et(e,{clientThreadId:t,conversationId:n,hostId:r}){eu(e,n,t,r)}function x(e){return D.add(e),()=>{D.delete(e)}}function eu(e,t,n,r){for(let i of(foo,D))i(e,{clientThreadId:n,conversationId:t,hostId:r})}}}';
  assert.deepEqual(nativeChunkSupport.rspackPersistenceOwners(source, "test"), { storeId: "Store", bindingId: "Binding", readKey: "TB", writeKey: "jx", listenerKey: "nu" });
  const renamed = source.replace('nu:()=>x', 'nu:()=>listener').replace('function x(e)', 'function listener(e)');
  assert.deepEqual(nativeChunkSupport.rspackPersistenceOwners(renamed, "test"), { storeId: "Store", bindingId: "Binding", readKey: "TB", writeKey: "jx", listenerKey: "nu" });
  const otherKeys = source.replace("TB:function", "Rd:function").replace("jx:function", "Wr:function").replace("nu:()=>x", "Ls:()=>x");
  assert.deepEqual(nativeChunkSupport.rspackPersistenceOwners(otherKeys, "test"), { storeId: "Store", bindingId: "Binding", readKey: "Rd", writeKey: "Wr", listenerKey: "Ls" });
  for (const changed of [
    // The right function under a key the module does not export.
    source.replace('n.d(t,{nu:()=>x});', 'n.d(t,{});let z={nu:()=>x};'),
    source.replace('n.d(t,{nu:()=>x});', 'n.d(t,{z:()=>({nu:()=>x})});'),
    source.replace('jx:function(e,t)', 'z:()=>({jx:function(e,t)').replace('C(e,t,!0)}})}', 'C(e,t,!0)}})})}'),
    source.replace('s.has(e)?s.get(e):t', 's.has(e)?other.get(e):t'),
    source.replace('C(e,t,!0)', 'C(e,t,!1)'),
    source.replace('nu:()=>x', 'nu:()=>other'),
    source.replace('nu:()=>x', 'nu:()=>x,nu:()=>x'),
    source.replace('D.delete(e)', 'other.delete(e)'),
    source.replace('of(foo,D)', 'of(foo,other)'),
    source.replace('conversationId:t,hostId:r})}}}', 'conversationId:t,hostId:other})}}}'),
  ]) assert.throws(() => nativeChunkSupport.rspackPersistenceOwners(changed, "test"), /drift/);
});

test("Rspack persistence owners accept named exported reader and writer only with shared initialization", () => {
  const source = 'export const __webpack_modules__={' +
    'Store(e,t,n){let a="codex:persisted-atom:";function init(){}function read(e,t){return"u"<typeof window?t:(init(),map.has(e)?map.get(e):t)}function write(e,t){init(),clear(e),map.delete(e),set(e,t,!0)}n.d(t,{},{T:()=>read,j:()=>write})},' +
    'Binding(e,t,n){n.d(t,{Bb:()=>et,nu:()=>x});function et(e,{clientThreadId:t,conversationId:n,hostId:r}){eu(e,n,t,r)}function x(e){return D.add(e),()=>{D.delete(e)}}function eu(e,t,n,r){for(let i of(foo,D))i(e,{clientThreadId:n,conversationId:t,hostId:r})}}' +
    '}';
  assert.deepEqual(nativeChunkSupport.rspackPersistenceOwners(source, "test"), {
    storeId: "Store", bindingId: "Binding", readKey: "T", writeKey: "j", listenerKey: "nu",
  });
  for (const changed of [
    source.replace("function write(e,t){init()", "function write(e,t){other()"),
    source.replace("map.has(e)?map.get(e):t", "map.has(e)?other.get(e):t"),
    source.replace("map.delete(e)", "map.remove(e)"),
    source.replace("set(e,t,!0)", "set(e,t,!1)"),
    source.replace("T:()=>read", "T:()=>other"),
    source.replace("T:()=>read,j:()=>write", "T:()=>read,j:()=>read"),
  ]) assert.throws(() => nativeChunkSupport.rspackPersistenceOwners(changed, "test"), /drift/);
});

for (const order of [["parentChild", "completion", "archive"], ["archive", "completion", "parentChild"]]) {
  test(`Rspack continuity patches compose in ${order.join(" -> ")} order and are idempotent`, () => {
    const app = rspackApp();
    for (const name of order) assert.equal(PATCHERS[name](app.root).changed, 2);
    const patched = app.read();
    for (const name of order) assert.equal(PATCHERS[name](app.root).changed, 0);
    assert.deepEqual(app.read(), patched);
    for (const [name, source] of Object.entries(patched)) {
      nativeChunkSupport.validateModuleSyntax(source, name, "fixture");
    }
    assert.match(patched["24191.mock.js"], /codexLinuxNativeCreatedThreadsToolDefinition\(\)\]/);
    assert.match(patched["24191.mock.js"], /export const __rspack_esm_runtime=/);
    assert.match(patched["497066.mock.js"], /case "get_created_threads":tM=await codexLinuxGetNativeCreatedThreads/);
    assert.match(patched["497066.mock.js"], /codexLinuxEnsureThreadPoller:\(\)=>codexLinuxEnsureThreadPoller/);
  });
}

test("Rspack parent runtime records and rereads a native child through the current wait helper", async () => {
  const app = rspackApp();
  PATCHERS.parentChild(app.root);
  const execution = app.read()["497066.mock.js"];
  const runtime = execution.slice(
    execution.indexOf("function codexLinuxNativeToolError("),
    execution.indexOf("/*codexLinuxNativeWaitHelperV1*/"),
  );
  const state = new Map();
  const bindings = [];
  const poll = {
    thread: { id: "child-thread", hostId: "local" },
    latestTurn: { id: "child-turn" },
    cursor: "cursor-1",
  };
  const context = vm.createContext({
    r: (id) => id === "Store"
      ? {
        TB: (key, fallback) => state.get(key) ?? fallback,
        jx: (key, value) => state.set(key, value),
      }
      : {
        nu: (listener) => {
          bindings.push(listener);
          return () => {};
        },
      },
    i: { JXB: (value) => value },
    codexLinuxNativeWaitThreads: async ({ targets, timeoutMs }) => {
      assert.equal(targets.length, 1);
      assert.equal(targets[0].threadId, "child-thread");
      assert.equal(targets[0].hostId, "local");
      assert.equal(timeoutMs, 0);
      return { polls: [poll] };
    },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(runtime, context);
  const scope = { get: () => null };
  const receipt = await context.codexLinuxRecordNativeCreatedThread({
    scope, sourceHostId: "local", sourceThreadId: "parent", result: { clientThreadId: "client-thread", hostId: "local" },
  });
  assert.equal(receipt.createdThreadRelationship.status, "pending");
  assert.equal(bindings.length, 1);

  // The signed tool answers with a serialized envelope; only a successful,
  // readable receipt gains the relationship.
  const envelope = (success, text) => ({ success, contentItems: [{ type: "inputText", text }] });
  const respond = (response) => context.codexLinuxRecordNativeCreatedThreadResponse(
    { scope: {}, sourceHostId: "local", sourceThreadId: "parent-envelope", response });
  const recorded = await respond(envelope(true, '{"clientThreadId":"queued-child","hostId":"local"}'));
  assert.equal(recorded.success, true);
  assert.equal(JSON.parse(recorded.contentItems[0].text).createdThreadRelationship.status, "pending");
  for (const untouched of [envelope(false, '{"clientThreadId":"failed-child"}'), envelope(true, "not json"),
    envelope(true, '{"conversationId":"unaccepted-child"}')]) {
    assert.equal(await respond(untouched), untouched);
  }
  bindings[0](scope, { clientThreadId: "client-thread", conversationId: "child-thread", hostId: "local" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const readback = await context.codexLinuxGetNativeCreatedThreads({
    scope, sourceHostId: "local", sourceThreadId: "parent", argumentsValue: { clientThreadId: "client-thread" },
  });
  const payload = JSON.parse(readback.contentItems[0].text);
  assert.equal(payload.status, "resolved");
  assert.equal(payload.relationships[0].threadId, "child-thread");
  assert.equal(payload.relationships[0].cursor, "cursor-1");
});

test("Rspack completion runtime loads the lazy poller and commits a retained terminal result", async () => {
  const app = rspackApp({ renameActivityArgs: true });
  PATCHERS.completion(app.root);
  const initial = app.read()["24191.mock.js"];
  const runtime = initial.slice(
    initial.indexOf(`/*${completion.SPLIT_MARKER}*/`),
    initial.indexOf("export const __webpack_modules__={"),
  );
  const committed = [];
  const poller = {
    getPreferredThreadHost: (hostId) => ({ manager: { hostId } }),
    getCachedThreadPollResult: (result) => (committed.push(result), result),
    getCachedThreadPollProjection: () => null,
  };
  const globals = {
    WeakRef,
    setTimeout: () => 1,
    clearTimeout: () => {},
    codexLinuxNativeLoadExecution: async () => ({
      codexLinuxEnsureThreadPoller: async () => globals.codexLinuxRegisterThreadPoller(poller),
    }),
  };
  const context = vm.createContext({ globalThis: globals });
  vm.runInContext(runtime, context);
  const retention = globals.codexLinuxBeginDispatchedTurnResultRetention({ node: {} }, "local", "thread-1");
  retention.bind("turn-1");
  globals.codexLinuxObserveDispatchedTurnNotification("local", "item/completed", {
    threadId: "thread-1",
    turnId: "turn-1",
    item: { type: "agentMessage", id: "message-1", text: "completed answer", phase: "final_answer" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(committed.length > 0, true);
  assert.match(JSON.stringify(committed.at(-1)), /completed answer/);
  retention.cancel();
});

// Rewrite the execution chunk of a fixture app before patching it.
function rewriteExecution(app, changes) {
  const file = path.join(app.root, "webview", "assets", "async", "497066.mock.js");
  let source = fs.readFileSync(file, "utf8");
  for (const [from, to] of changes) {
    assert.ok(source.includes(from), from);
    source = source.replaceAll(from, () => to);
  }
  fs.writeFileSync(file, source);
}

test("Rspack archived listing runs with any minified helper and runtime names", async () => {
  const app = rspackApp();
  // The projection helpers take short names that injected code must not shadow.
  rewriteExecution(app, [
    ['c=r("n2eO")', 'cc=r("n2eO")'], ['l=r("aNWx")', 'll=r("aNWx")'],
    ["tG(e,t$(t,r),o,n)", "c(e,l(t,r),o,n)"], ["function tG(e,t)", "function c(e,t)"], ["function t$(e,t)", "function l(e,t)"],
    ["rUmy(e,t,r){r.d(", "rUmy(e,t,q){q.d("], ['=r("', '=q("'],
  ]);
  assert.equal(PATCHERS.archive(app.root).changed, 2);
  assert.equal(PATCHERS.archive(app.root).changed, 0);
  const source = app.read()["497066.mock.js"];
  nativeChunkSupport.validateModuleSyntax(source, "497066.mock.js", "fixture");
  assert.match(source, /function codexLinuxArchiveStoreGet\(key,fallback\)\{return q\("Store"\)/);
  const begin = source.indexOf("var tq=async function"), end = source.indexOf("async function tU(", begin);
  const tasks = [3, 2, 1].map(id => ({ id: `t${id}`, updatedAt: id, status: { type: "idle" } }));
  const context = vm.createContext({
    tH: () => ["local"], tb: { M4: {} }, tW: { d: () => null },
    tU: async () => ({ threads: tasks, nextCursor: "upstream" }),
    U: { V: () => ({ listArchivedThreads: async () => tasks }) },
    codexLinuxNativeArchiveOverlayValidated: async () => [],
    c: (_scope, value) => value.id, l: (_host, value) => value,
  });
  vm.runInContext(`${source.slice(begin, end)};globalThis.list=tq;`, context);
  const list = async (archived, cursor) => JSON.parse(JSON.stringify(await context.list({
    scope: { get: () => ({ client: {} }) }, hostId: "local", cursor, limit: 2, archived,
  })));
  const first = await list(true);
  assert.deepEqual(first.threads, ["t3", "t2"]);
  assert.deepEqual(await list(true, first.nextCursor), { threads: ["t1"], nextCursor: null });
  assert.deepEqual(await list(false), { threads: ["t3", "t2", "t1"], nextCursor: "upstream" });
});

test("a damaged archived listing is drift, not an applied patch", () => {
  const app = rspackApp();
  PATCHERS.archive(app.root);
  rewriteExecution(app, [["codexLinuxArchiveNextOffset<codexLinuxArchiveTasks.length?", "codexLinuxArchiveNextOffset>codexLinuxArchiveTasks.length?"]]);
  const damaged = app.read();
  assert.throws(() => PATCHERS.archive(app.root), /drifted/);
  assert.deepEqual(app.read(), damaged);
});

test("Rspack archive mutation preserves ChatGPT and native unarchive paths", async () => {
  const app = rspackApp();
  PATCHERS.archive(app.root);
  const initial = app.read()["24191.mock.js"];
  const start = initial.indexOf("async function g({scope:e,archived:t");
  const end = initial.indexOf("},DbKI(", start);
  const source = initial.slice(start, end);
  const deleted = [];
  const unarchived = [];
  const context = vm.createContext({
    r: { JXB: (value) => value },
    s: {
      V: () => ({
        hydrateBackgroundThreads: async () => {},
        archiveConversation: async () => {},
        unarchiveConversation: async (threadId) => unarchived.push(threadId),
        listArchivedThreads: async () => [],
      }),
    },
    v: { l: async () => ({ hostId: "local" }) },
    m: { _: () => "pins" },
    l: { K: () => () => {} },
    f: { R3: async () => ({ conversation_id: "conversation-1", is_archived: false }) },
    d: {
      oi: "pending-archive",
      iG: async () => {},
      tx: () => ({ promise: Promise.resolve("archived"), undo: () => {} }),
    },
    codexLinuxNativeArchiveOverlayDelete: (hostId, threadId) => deleted.push([hostId, threadId]),
    codexLinuxNativeArchiveOverlayCapture: async () => null,
    setTimeout,
  });
  vm.runInContext(`${source};globalThis.archiveMutation=g;`, context);
  const chatgpt = await context.archiveMutation({
    scope: { get: () => false },
    archived: false,
    hostId: null,
    threadId: "chat-thread",
    source: "chatgpt",
  });
  assert.equal(chatgpt.threadId, "conversation-1");
  assert.equal(chatgpt.archived, false);
  const native = await context.archiveMutation({
    scope: { get: () => "pins" },
    archived: false,
    hostId: "local",
    threadId: "native-thread",
    source: "codex",
  });
  assert.equal(native.threadId, "native-thread");
  assert.equal(native.archived, false);
  assert.deepEqual(deleted, [["local", "native-thread"]]);
  assert.deepEqual(unarchived, ["native-thread"]);
});

// Later-ordered patches rewrite the same chunks: the legacy parent-pull bridge
// appends an execution export and an awaited app-shared import, the legacy
// turn-id patch appends `return o` to the steer function, and multi-terminal
// injects top-level declarations ahead of the export clause.

test("all native patches apply to the current signed module owners", { skip: !process.env.CODEX_SIGNED_EXTRACTED_APP }, () => {
  const extractedDir = process.env.CODEX_SIGNED_EXTRACTED_APP;
  const chunks = parentChild.readNativeChunks(extractedDir, "signed bundle");
  const names = chunks.layout === "rspack"
    ? [...new Set([chunks.initial.name, chunks.persistence?.name, chunks.execution.name].filter(Boolean))]
    : fs.readdirSync(path.join(extractedDir, "webview", "assets")).filter(name =>
      /^(?:app-initial|app-shared|execution|initialize-app-host-services|send-follow-up-message)-[a-z0-9]+\.js$/.test(name));
  const app = extractedApp(Object.fromEntries(names.map(name => [name, fs.readFileSync(path.join(extractedDir, "webview", "assets", name), "utf8")])));
  for (const [name, patcher] of Object.entries(PATCHERS)) {
    assert.equal(patcher(app.root).changed, chunks.layout === "rspack" ? 2 : expectedWrites[name]);
  }
  const patched = app.read();
  for (const patcher of Object.values(PATCHERS)) assert.equal(patcher(app.root).changed, 0);
  assert.deepEqual(app.read(), patched);
});

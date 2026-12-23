"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const descriptors = require("./patch.js");
const { findMainProcessChunks } = require("../../scripts/patches/lib/assets.js");

function signedChunks() {
  const mainProcess = findMainProcessChunks(process.env.CODEX_SIGNED_EXTRACTED_APP);
  assert(mainProcess, "Expected the verified main-process chunks");
  return mainProcess.chunks.map(name => {
    const file = path.join(mainProcess.buildDir, name);
    return { name, file, source: fs.readFileSync(file, "utf8") };
  });
}

function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
  }
}

test("native metadata stays feature-owned without retired core IPC helpers", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../scripts/patches/impl/computer-use.js"), "utf8");
  assert.doesNotMatch(source, /linuxNativeDesktopAppsHelper|applyLinuxNativeDesktopAppsHandlerPatch/);
  const descriptor = descriptors.find(({ id }) => id === "native-applications");
  assert(descriptor);
  assert.equal(descriptor.phase, "main-bundle");
});

test("current signed native metadata factory patches without changing the trusted input", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  // Locate the chunk holding the fetch handler semantically, not by chunk id.
  const owners = signedChunks().filter(({ source }) =>
    source.includes("nativeApplications:this.fetchHandler.nativeApplications") ||
    source.includes("nativeApplications:this.desktopServices.nativeApplications"));
  assert.equal(owners.length, 1, "Expected one chunk exposing native Applications metadata");
  const [{ file, source: actual }] = owners;
  const patch = descriptors.find(({ id }) => id === "native-applications").apply;
  const patched = patch(actual);
  assert.notEqual(patched, actual);
  assert.equal(patch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(fs.readFileSync(file, "utf8"), actual);
});

test("current signed unified runtime patches its synchronization owner", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const owners = signedChunks().filter(({ source }) => source.includes("cuaReplSurfaces:"));
  assert.equal(owners.length, 1);
  const [{ file, source }] = owners;
  const patch = descriptors.find(({ id }) => id === "unified-runtime").apply;
  const patched = patch(source);
  assert.notEqual(patched, source);
  assert.equal(patch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(fs.readFileSync(file, "utf8"), source);
});

test("current signed app actions and Settings navigation patch their owners", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");
  const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
  const root = process.env.CODEX_SIGNED_EXTRACTED_APP;
  const { settingsContextRendererContract } = require("./settings-context-binding.js");
  const { matchesLinuxComputerUseDesktopContextContract } = require("../../scripts/patches/impl/computer-use.js");
  for (const [id, needles, expected, accepts] of [
    ["desktop-context-marker", ["appServices.appActions", "runInPrimaryWindow("], 2,
      matchesLinuxComputerUseDesktopContextContract],
    ["settings-context-renderer", ["navigation.hostFlushSync", '"navigate-to-route"'], 1,
      source => settingsContextRendererContract(source) === "current"],
    ["native-settings-visibility", ['"built by openai"', '"chatgpt official"'], 1, () => true],
  ]) {
    const patch = descriptors.find(descriptor => descriptor.id === id).apply;
    const owners = findWebviewAssetsContaining(root, needles).map(name => {
      const file = path.join(root, "webview", "assets", name);
      return { file, source: fs.readFileSync(file, "utf8") };
    }).filter(({ source }) => accepts(source));
    assert.equal(owners.length, expected, id);
    for (const { file, source } of owners) {
      const patched = patch(source);
      assert.notEqual(patched, source, id);
      assert.equal(patch(patched), patched, id);
      assert.equal(patchBreaksJavaScriptSyntax(source, patched), false, id);
      assert.equal(fs.readFileSync(file, "utf8"), source, id);
    }
  }
});

test("current signed archived task adapter preserves active history and converges", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, async () => {
  const { nativeChunkSupport } = require("./native-parent-child-relationships.js");
  const { buildSplitArchivePatch } = require("./native-archive-convergence.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = nativeChunkSupport.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed archive");
  const patches = buildSplitArchivePatch(chunks);
  const initial = patches.get(chunks.initial.name);
  const execution = patches.get(chunks.execution.name);
  for (const [name, source] of patches) nativeChunkSupport.validateModuleSyntax(source, name, "signed archive");
  const patchedChunks = { ...chunks, initial: { ...chunks.initial, source: initial },
    execution: { ...chunks.execution, source: execution } };
  assert.equal(buildSplitArchivePatch(patchedChunks), null);
  const activeMatch = [...chunks.execution.source.matchAll(/async function\(\{scope:e,hostId:t,cursor:r,limit:([\w$]+),archived:([\w$]+)\}\)\{/gu)];
  assert.equal(activeMatch.length, 1);
  const [activeHeader, , archivedFlag] = activeMatch[0];
  const activeEnd = findMatchingBrace(chunks.execution.source, activeMatch[0].index + activeHeader.length - 1);
  const activeOwner = chunks.execution.source.slice(activeMatch[0].index, activeEnd + 1);
  // The unarchived branch keeps the signed query and projection verbatim.
  const activeTail = activeOwner.slice(activeOwner.indexOf(");let ") + 2, -1);
  assert.equal(execution.split(`if(!${archivedFlag}){${activeTail}}`).length, 2);

  const listStart = execution.indexOf(activeHeader);
  assert.ok(listStart >= 0);
  const listEnd = findMatchingBrace(execution, listStart + activeHeader.length - 1);
  const listed = [{ id: "one", recencyAt: 3 }, { id: "two", recencyAt: 1 }];
  const listSource = execution.slice(listStart, listEnd + 1);
  const guard = /if\(!([\w$]+)\(e\)\.includes\(t\)\|\|null==e\.get\(([\w$]+)\.([\w$]+),t\)\.client\)/u.exec(listSource);
  const query = /let i=await ([\w$]+)\(e,t,\{[^}]+\}\),s=i\.threads\.map\(e=>([\w$]+)\(t,e\)\),l=await ([\w$]+)\(e,s\);return\{threads:s\.map\(t=>([\w$]+)\(e,t,l,([\w$]+)\)\),nextCursor:i\.nextCursor\}/u.exec(listSource);
  const manager = /let codexLinuxArchiveManager=([\w$]+)\.([\w$]+)\(e,t\)/u.exec(listSource);
  assert.ok(guard && query && manager);
  const listContext = vm.createContext({
    [guard[1]]: () => ["local"], [guard[2]]: { [guard[3]]: "host" },
    [query[1]]: async () => ({ threads: [{ id: "active" }], nextCursor: null }),
    [query[3]]: async () => "projection",
    [manager[1]]: { [manager[2]]: () => ({ listArchivedThreads: async () => listed }) },
    codexLinuxNativeArchiveOverlayValidated: async () => [{ id: "three", recencyAt: 2 }],
    [query[2]]: (hostId, thread) => ({ ...thread, hostId }),
    [query[4]]: (_scope, thread, projection) => { assert.equal(projection, "projection"); return thread; },
  });
  vm.runInContext(`globalThis.list=(${listSource})`, listContext);
  const scope = { get: () => ({ client: {} }) };
  const active = await listContext.list({ scope, hostId: "local", limit: 2, archived: false });
  assert.deepEqual(Array.from(active.threads, thread => thread.id), ["active"]);
  const archivedPage = { scope, hostId: "local", limit: 2, archived: true };
  const first = await listContext.list(archivedPage);
  assert.deepEqual(Array.from(first.threads, thread => thread.id), ["one", "three"]);
  const next = await listContext.list({ ...archivedPage, cursor: first.nextCursor });
  assert.deepEqual(Array.from(next.threads, thread => thread.id), ["two"]);
  await assert.rejects(listContext.list({ ...archivedPage, cursor: "invalid" }), /Invalid archived task cursor/);

  const head = /let codexLinuxArchiveHostId=([\w$]+)\?\?\(await ([\w$]+)\.([\w$]+)\(\{scope:e,preferredHostId:([\w$]+),requestOptions:\{[^}]+\},threadId:([\w$]+)\}\)\)\.hostId,codexLinuxArchiveThreadId=([\w$]+)\.([\w$]+)\(\5\),codexLinuxArchiveManager=([\w$]+)\.([\w$]+)\(e,codexLinuxArchiveHostId\);([\w$]+)\?/u.exec(initial);
  assert.ok(head);
  const [, knownHost, resolveNs, resolveFn, preferred, thread, normalizeNs, normalizeFn, managerNs, managerFn, archivedName] = head;
  const pins = /useAppServerPins:([\w$]+)\.([\w$]+)\(\)/u.exec(initial.slice(head.index));
  assert.ok(pins);
  const archiveHelper = /await ([\w$]+)\.([\w$]+)\(e,\{conversationId:codexLinuxArchiveThreadId,hostId:codexLinuxArchiveHostId,source:"dynamic_tool"\}\)\.archive\(\)/u.exec(initial);
  assert.ok(archiveHelper);
  const mutationStart = head.index;
  const loopOpen = initial.indexOf("for(;;){", mutationStart) + "for(;;)".length;
  const mutationEnd = findMatchingBrace(initial, loopOpen);
  assert.ok(mutationEnd > mutationStart);
  const actions = [];
  let archived = false;
  const mutationManager = {
    hydrateBackgroundThreads: async ids => actions.push(["hydrate", ...ids]),
    archiveConversation: async id => { archived = true; actions.push(["archive", id]); },
    unarchiveConversation: async id => { archived = false; actions.push(["unarchive", id]); },
    listArchivedThreads: async () => archived ? [{ id: "child" }] : [],
  };
  const mutationContext = vm.createContext({
    [resolveNs]: { [resolveFn]: async () => ({ hostId: "local" }) },
    [normalizeNs]: { [normalizeFn]: value => value },
    [managerNs]: { [managerFn]: () => mutationManager },
    [pins[1]]: { [pins[2]]: () => "pins" },
    [archiveHelper[1]]: {
      [archiveHelper[2]]: (_scope, { conversationId }) => ({
        archive: async () => { archived = true; actions.push(["archive", conversationId]); },
      }),
    },
    codexLinuxNativeArchiveOverlayDelete: (host, id) => actions.push(["delete", host, id]),
    codexLinuxNativeArchiveOverlayCapture: async () => null, setTimeout,
  });
  vm.runInContext(`globalThis.mutate=async function(e,${archivedName},${preferred},${knownHost},${thread}){${initial.slice(mutationStart, mutationEnd + 1)}}`, mutationContext);
  assert.equal((await mutationContext.mutate(scope, true, "local", undefined, "child")).archived, true);
  assert.equal((await mutationContext.mutate(scope, false, "local", "local", "child")).archived, false);
  assert.deepEqual(actions, [["hydrate", "child"], ["archive", "child"], ["unarchive", "child"], ["delete", "local", "child"]]);
  const damaged = { ...patchedChunks, execution: { ...patchedChunks.execution,
    source: execution.replace('r.startsWith("codex-linux-archived-v3:")', 'r.startsWith("other:")') } };
  assert.throws(() => buildSplitArchivePatch(damaged), /drift/);
});

test("current signed parent-child owner records queued and completed creation receipts", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, async () => {
  const parent = require("./native-parent-child-relationships.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed parent-child");
  const patches = parent.buildSplitParentChildPatch(chunks);
  const initial = patches.get(chunks.tools.name);
  const execution = patches.get(chunks.execution.name);
  for (const [name, source] of patches) parent.nativeChunkSupport.validateModuleSyntax(source, name, "signed parent-child");
  const patchedChunks = { ...chunks, tools: { ...chunks.tools, source: initial },
    execution: { ...chunks.execution, source: execution } };
  assert.equal(parent.buildSplitParentChildPatch(patchedChunks), null);

  const helperStart = execution.indexOf("function codexLinuxNativeWaitThreads({scope:e,...t}){");
  const helperOpen = execution.indexOf("){", helperStart) + 1;
  const helperEnd = findMatchingBrace(execution, helperOpen);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const node = {};
  const map = new WeakMap();
  map.set(node, { waitForThreads: async request => ({ polls: [{ request }] }) });
  const waitMap = /let t=([\w$]+)\.get\(e\.node\)/u.exec(execution.slice(helperStart, helperEnd + 1))?.[1];
  assert.ok(waitMap);
  const waitContext = vm.createContext({ [waitMap]: map });
  vm.runInContext(`${execution.slice(helperStart, helperEnd + 1)};globalThis.wait=codexLinuxNativeWaitThreads`, waitContext);
  const request = { scope: { node }, targets: [{ threadId: "child", hostId: "local" }], timeoutMs: 0 };
  assert.equal((await waitContext.wait(request)).polls[0].request.targets[0].threadId, "child");

  const runtimeStart = execution.indexOf("function codexLinuxNativeToolError(");
  const runtimeEnd = execution.indexOf("/*codexLinuxNativeWaitHelperV1*/", runtimeStart);
  assert.ok(runtimeStart >= 0 && runtimeEnd > runtimeStart);
  const state = new Map();
  const listeners = [];
  const poll = { thread: { id: "child", hostId: "local" }, latestTurn: { id: "turn" }, cursor: "cursor" };
  const accessor = (name, args) => {
    const match = new RegExp(`function ${name}\\(${args}\\)\\{return r\\("([\\w$]+)"\\)\\.([\\w$]+)\\(${args}\\)\\}`, "u").exec(execution);
    assert.ok(match, name);
    return { id: match[1], key: match[2] };
  };
  const storeRead = accessor("codexLinuxPcStoreGet", "key,fallback");
  const storeWrite = accessor("codexLinuxPcStoreSet", "key,value");
  const bindingListen = accessor("codexLinuxPcBindingListener", "listener");
  const threadId = /function codexLinuxPcThreadId\(value\)\{return\(0,([\w$]+)\.([\w$]+)\)\(value\)\}/u.exec(execution);
  assert.ok(threadId);
  const context = vm.createContext({
    r: id => id === storeRead.id
      ? { [storeRead.key]: (key, fallback) => state.get(key) ?? fallback, [storeWrite.key]: (key, value) => state.set(key, value) }
      : { [bindingListen.key]: listener => { listeners.push(listener); return () => {}; } },
    [threadId[1]]: { [threadId[2]]: value => value }, codexLinuxNativeWaitThreads: async ({ targets }) => ({
      polls: [{ ...poll, thread: { id: targets[0].threadId, hostId: targets[0].hostId } }],
    }), setTimeout, clearTimeout,
  });
  vm.runInContext(execution.slice(runtimeStart, runtimeEnd), context);
  const scope = {};
  const receipt = await context.codexLinuxRecordNativeCreatedThread({ scope, sourceHostId: "local",
    sourceThreadId: "parent", result: { clientThreadId: "client", hostId: "local" } });
  assert.equal(receipt.createdThreadRelationship.status, "pending");
  listeners[0](scope, { clientThreadId: "client", conversationId: "wrong-host", hostId: "remote" });
  await new Promise(resolve => setImmediate(resolve));
  let result = await context.codexLinuxGetNativeCreatedThreads({ scope, sourceHostId: "local", sourceThreadId: "parent", argumentsValue: {} });
  assert.equal(JSON.parse(result.contentItems[0].text).relationships[0].threadId, null);
  listeners[0](scope, { clientThreadId: "client", conversationId: "child", hostId: "local" });
  await new Promise(resolve => setImmediate(resolve));
  result = await context.codexLinuxGetNativeCreatedThreads({ scope, sourceHostId: "local", sourceThreadId: "parent", argumentsValue: {} });
  const relationship = JSON.parse(result.contentItems[0].text).relationships[0];
  assert.equal(relationship.threadId, "child");
  assert.equal(relationship.cursor, "cursor");
  listeners[0](scope, { clientThreadId: "early-remote", conversationId: "remote-child", hostId: "remote" });
  await context.codexLinuxRecordNativeCreatedThread({ scope, sourceHostId: "local", sourceThreadId: "parent",
    result: { clientThreadId: "early-remote", hostId: "remote" } });
  const remote = await context.codexLinuxGetNativeCreatedThreads({ scope, sourceHostId: "local", sourceThreadId: "parent",
    argumentsValue: { clientThreadId: "early-remote" } });
  const remoteRelationship = JSON.parse(remote.contentItems[0].text).relationships[0];
  assert.equal(remoteRelationship.threadId, "remote-child");
  assert.equal(remoteRelationship.hostId, "remote");

  // Run the signed creation answer through the recorder in the patched runtime.
  const creation = /return await codexLinuxRecordNativeCreatedThreadResponse\(\{scope:e,sourceHostId:([\w$]+),sourceThreadId:([\w$]+),response:"worktree-queued"===([\w$]+)\.kind\?([\w$]+(?:\.[\w$]+)*)\.([\w$]+)\(\3\.clientThreadId,([\w$]+)\):\("created"===\3\.result\.status&&([\w$]+)\?\.\(\3\.result\.conversationId\),[\w$]+(?:\.[\w$]+)*\.([\w$]+)\(\{result:\3\.result,hostId:\6,speed:([\w$]+)\.speed,projectlessOutputDirectory:\3\.projectlessOutputDirectory\}\)\)\}\)/u.exec(execution);
  assert.ok(creation);
  const [statement, sourceHost, sourceThread, source, receipts, queuedKey, host, notify, createdKey, speedArgs] = creation;
  const envelope = (success, value) => ({ success, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] });
  const receiptParts = receipts.split(".");
  const receiptParent = receiptParts.slice(0, -1).reduce((target, part) => (target[part] ??= {}), context);
  receiptParent[receiptParts.at(-1)] = {
    [queuedKey]: (clientThreadId, hostId) => envelope(true, { status: "queued", clientThreadId, hostId }),
    [createdKey]: ({ result, hostId, speed, projectlessOutputDirectory }) => {
      if (speed != null && result.status === "created" &&
          (result.firstTurn.status === "not-started" || result.firstTurn.status === "rejected")) {
        return envelope(false, { ...result, hostId });
      }
      if (result.status !== "created" || result.firstTurn.status !== "accepted") {
        return envelope(true, { ...result, hostId });
      }
      return envelope(true, { threadId: result.conversationId, hostId, projectlessOutputDirectory });
    },
  };
  context[notify] = () => {};
  vm.runInContext(`globalThis.convert=async function(e,${sourceHost},${sourceThread},${host},${speedArgs},${source}){${statement}}`, context);
  const convert = async (value, args = {}) => {
    const response = await context.convert({}, "local", "creation-parent", "local", args, value);
    return { success: response.success, result: JSON.parse(response.contentItems[0].text) };
  };
  const queued = await convert({ kind: "worktree-queued", clientThreadId: "client" });
  assert.equal(queued.result.clientThreadId, "client");
  assert.equal(queued.result.createdThreadRelationship.status, "pending");
  const completed = { kind: "creation",
    result: { status: "created", conversationId: "child", firstTurn: { status: "accepted" } } };
  const created = await convert(completed);
  assert.equal(created.result.threadId, "child");
  assert.equal(created.result.createdThreadRelationship.status, "resolved");
  const failed = await convert({ kind: "creation",
    result: { status: "created", conversationId: "unaccepted", firstTurn: { status: "rejected" } } }, { speed: "fast" });
  assert.equal(failed.success, false);
  assert.equal(failed.result.createdThreadRelationship, undefined);
  const damaged = { ...patchedChunks, execution: { ...patchedChunks.execution,
    source: execution.replace(`sourceThreadId:${sourceThread},response:`, "sourceThreadId:other,response:") } };
  assert.throws(() => parent.buildSplitParentChildPatch(damaged), /drift/);
});

test("current signed completion readback retains final output and delays incomplete wakeups", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const parent = require("./native-parent-child-relationships.js");
  const completion = require("./native-completion-result-readback.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed completion");
  const patches = completion.buildSplitCompletionPatch(chunks);
  const initial = patches.get(chunks.initial.name);
  const execution = patches.get(chunks.execution.name);
  for (const [name, source] of patches) parent.nativeChunkSupport.validateModuleSyntax(source, name, "signed completion");
  const patchedChunks = { ...chunks, initial: { ...chunks.initial, source: initial },
    execution: { ...chunks.execution, source: execution } };
  assert.equal(completion.buildSplitCompletionPatch(patchedChunks), null);

  const terminal = execution.indexOf('e.latestTurn.status==="completed"&&e.latestAssistantMessage==null');
  const wakeStart = execution.lastIndexOf("function ", terminal);
  const wakeEnd = findMatchingBrace(execution, execution.indexOf("){", wakeStart) + 1);
  assert.ok(wakeStart >= 0 && wakeEnd > wakeStart);
  const wakeSource = execution.slice(wakeStart, wakeEnd + 1);
  const wakeBindings = /function (?<wake>[\w$]+)\(e,t\)\{let r=(?<status>[\w$]+)\(e\.thread\.status\).*?\|\|t&&(?<idle>[\w$]+)\(e\)\?null:/u.exec(wakeSource)?.groups;
  assert.ok(wakeBindings);
  const wakeContext = vm.createContext({ [wakeBindings.status]: () => null, [wakeBindings.idle]: () => false });
  vm.runInContext(`${wakeSource};globalThis.wake=${wakeBindings.wake}`, wakeContext);
  const poll = { thread: { status: { type: "idle" } }, latestTurn: { id: "turn", status: "completed" }, latestAssistantMessage: null };
  assert.equal(wakeContext.wake(poll, false), null);
  poll.latestAssistantMessage = { text: "final" };
  assert.equal(wakeContext.wake(poll, false).reason, "turnCompleted");
  poll.latestTurn.status = "failed";
  poll.latestAssistantMessage = null;
  assert.equal(wakeContext.wake(poll, false).reason, "turnCompleted");

  // The read answer keeps final output the signed terminal turn has not stored yet.
  const mergeSource = [initial, execution].map(source =>
    /let codexLinuxReadProjection=globalThis\.codexLinuxReadThreadPollProjection\(([\w$]+),([\w$]+)\.id\),.+?(?=return\{schemaVersion:1)/su.exec(source)).filter(Boolean);
  assert.equal(mergeSource.length, 1);
  const [merge, hostName, threadName] = mergeSource[0];
  const turnsName = /\(([\w$]+)=\1\.map\(/u.exec(merge)?.[1];
  assert.ok(turnsName);
  const mergeContext = vm.createContext({ codexLinuxReadThreadPollProjection: () => ({
    latestTurn: { id: "turn", status: "completed" },
    latestAssistantMessage: { id: "message", turnId: "turn", text: "final output", phase: "final_answer" },
  }) });
  vm.runInContext(`globalThis.merge=function(${hostName},${threadName},${turnsName}){${merge}return ${turnsName}}`, mergeContext);
  const merged = mergeContext.merge("local", { id: "child" }, [{ id: "turn", status: "completed", error: null, items: [] }]);
  assert.equal(merged[0].items[0].text, "final output");

  const notification = /if\("turn\/completed"===([\w$]+)\.method\)\{let ([\w$]+)=([\w$]+)\?\.projection\.latestTurn,\{turn:([\w$]+)\}=\1\.params;if\(null!=\2&&([\w$]+)\(\2,\4\)\)return;([\w$]+)=\4;if\(\4\.status==="completed"&&([\w$]+)\.([\w$]+)\(\4\.id,\4\.items,\{formatAssistantText:([\w$]+)\}\)\.latestAssistantMessage==null\)\{([\w$]+)\(\);return\}([\w$]+)\(\{reason:"turnCompleted",turnId:\4\.id\}\);return\}/u.exec(execution);
  assert.ok(notification);
  const [branch, method, , state, , guard, store, projectNs, projectFn, format, refresh, notify] = notification;
  const wakes = [];
  let repolls = 0;
  const notificationContext = vm.createContext({ [state]: undefined, [store]: null, [guard]: () => false,
    [format]: value => value, [refresh]: () => { repolls += 1; }, [notify]: value => wakes.push(value),
    [projectNs]: { [projectFn]: (_id, items) => ({ latestAssistantMessage: items.find(item => item.type === "agentMessage") ?? null }) } });
  vm.runInContext(`globalThis.handle=function(${method}){${branch}}`, notificationContext);
  const completedTurn = items => ({ method: "turn/completed", params: { turn: { id: "turn", status: "completed", items } } });
  notificationContext.handle(completedTurn([]));
  assert.equal(repolls, 1);
  assert.equal(wakes.length, 0);
  notificationContext.handle(completedTurn([{ type: "agentMessage", text: "final" }]));
  assert.equal(wakes[0].reason, "turnCompleted");
  const damaged = { ...patchedChunks, execution: { ...patchedChunks.execution,
    source: execution.replace('e.latestTurn.status==="completed"&&e.latestAssistantMessage==null', 'false') } };
  assert.throws(() => completion.buildSplitCompletionPatch(damaged), /drift/);
});

test("current signed native task patches compose in both orders", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const parent = require("./native-parent-child-relationships.js");
  const completion = require("./native-completion-result-readback.js");
  const archive = require("./native-archive-convergence.js");
  const original = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed composition");
  for (const order of [
    [parent.buildSplitParentChildPatch, completion.buildSplitCompletionPatch, archive.buildSplitArchivePatch],
    [archive.buildSplitArchivePatch, completion.buildSplitCompletionPatch, parent.buildSplitParentChildPatch],
  ]) {
    let chunks = original;
    for (const patch of order) {
      const changed = patch(chunks);
      assert.ok(changed);
      chunks = { ...chunks, initial: { ...chunks.initial, source: changed.get(chunks.initial.name) },
        tools: { ...chunks.tools, source: changed.get(chunks.tools.name) },
        execution: { ...chunks.execution, source: changed.get(chunks.execution.name) } };
    }
    for (const patch of order) assert.equal(patch(chunks), null);
    for (const role of ["initial", "execution"]) parent.nativeChunkSupport.validateModuleSyntax(chunks[role].source, chunks[role].name, "signed composition");
  }
});

test("current signed native task patches reject changed and duplicated bindings", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const parent = require("./native-parent-child-relationships.js");
  const completion = require("./native-completion-result-readback.js");
  const archive = require("./native-archive-convergence.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed conflicts");
  const change = (role, before, after) => {
    const source = chunks[role].source;
    assert.equal(source.split(before).length, 2, `negative case must change exactly one ${role} contract`);
    const changed = source.replace(before, after);
    return { ...chunks, [role]: { ...chunks[role], source: changed },
      ...(role === "initial" ? { tools: { ...chunks.tools, source: changed } } : {}) };
  };
  const persistence = chunks.persistence.source;
  const bindingAnchor = /function [\w$]+\(e,\{clientThreadId:t,conversationId:n,hostId:([\w$]+)\}\)\{[\w$]+\(e,n,t,\1\)\}/u.exec(persistence)?.[0];
  assert.ok(bindingAnchor);
  const binding = parent.nativeChunkSupport.rspackModuleAtAnchor(persistence, bindingAnchor, "signed conflicts");
  const end = findMatchingBrace(persistence, binding.bodyStart - 1);
  const bindingSource = persistence.slice(binding.bodyStart, end);
  const { listenerKey } = parent.nativeChunkSupport.rspackPersistenceOwners(persistence, "signed conflicts");
  const listener = new RegExp(`(?<![\\w$])${listenerKey}:\\(\\)=>[\\w$]+`, "u").exec(bindingSource)?.[0];
  assert.ok(listener);
  const changedBinding = replacement => ({ ...chunks, persistence: { ...chunks.persistence,
    source: persistence.slice(0, binding.bodyStart) + bindingSource.replace(listener, replacement) + persistence.slice(end) } });
  assert.throws(() => parent.buildSplitParentChildPatch(changedBinding(`${listenerKey}:()=>missingListener`)), /drift/);
  assert.throws(() => parent.buildSplitParentChildPatch(changedBinding(`${listener},${listener}`)), /drift/);

  const exported = /executeDynamicToolCallRequest:\(\)=>[\w$]+/u.exec(chunks.execution.source)?.[0];
  assert.ok(exported);
  const wrongExport = change("execution", exported, "executeDynamicToolCallRequest:()=>missingDispatcher");
  assert.throws(() => parent.buildSplitParentChildPatch(wrongExport), /drift/);
  assert.throws(() => completion.buildSplitCompletionPatch(wrongExport), /drift/);
  const target = /sourceHostId:([\w$]+),sourceThreadId:([\w$]+),target:/u.exec(chunks.execution.source);
  assert.ok(target);
  assert.throws(() => parent.buildSplitParentChildPatch(change("execution", target[0],
    `sourceHostId:${target[1]},sourceThreadId:other,target:`)), /drift/);
  const waitMap = /function\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=([\w$]+)\.get\(e\.node\);/u.exec(chunks.execution.source)?.[1];
  assert.ok(waitMap);
  const wrongMap = change("execution", `let ${waitMap}=new WeakMap`, `let ${waitMap}=new Map`);
  assert.throws(() => parent.buildSplitParentChildPatch(wrongMap), /drift/);
  assert.throws(() => completion.buildSplitCompletionPatch(wrongMap), /drift/);
  // These drift cases resolve their anchors semantically, so the next
  // minification rename cannot turn them into false failures.
  const dualCase = /case ([\w$]+\.[\w$]+):case ([\w$]+\.[\w$]+):\{let [\w$]+,[\w$]+;/u.exec(chunks.execution.source);
  assert.ok(dualCase);
  assert.throws(() => parent.buildSplitParentChildPatch(change("execution", dualCase[0],
    dualCase[0].replace(`case ${dualCase[2]}:`, ""))), /drift/);
  const creation = /[\w$]+\.[\w$]+\.responses\.creation\(\{result:[\w$]+\.result,hostId:[\w$]+,speed:([\w$]+)\.speed,projectlessOutputDirectory:[\w$]+\.projectlessOutputDirectory\}\)/u
    .exec(chunks.execution.source);
  assert.ok(creation);
  assert.throws(() => parent.buildSplitParentChildPatch(change("execution", creation[0],
    creation[0].replace(`speed:${creation[1]}.speed`, "speed:void 0"))), /drift/);
  const threadId = /threadId:([\w$]+)\.([\w$]+)\(([\w$]+)\)/u.exec(chunks.execution.source);
  assert.ok(threadId);
  assert.throws(() => parent.buildSplitParentChildPatch(change("execution", threadId[0],
    `threadId:${threadId[2]}(${threadId[3]})`)), /drift/);
  const activity = /([\w$]+)=![\w$]+&&([\w$]+)&&([\w$]+)\.activityComplete\?\3:/u.exec(chunks.execution.source);
  assert.ok(activity);
  assert.throws(() => completion.buildSplitCompletionPatch(change("execution", activity[0],
    activity[0].replace(`${activity[2]}&&`, ""))), /drift/);

  const listing = /async function\(\{scope:e,hostId:t,cursor:r,limit:[\w$]+,archived:[\w$]+\}\)\{/u.exec(chunks.execution.source);
  assert.ok(listing);
  const archived = chunks.execution.source.slice(listing.index,
    findMatchingBrace(chunks.execution.source, listing.index + listing[0].length - 1) + 1);
  assert.throws(() => archive.buildSplitArchivePatch(change("execution", archived,
    archived.replace("nextCursor:", "otherCursor:"))), /drift/);
  assert.throws(() => archive.buildSplitArchivePatch(change("execution", archived, `${archived},${archived}`)), /drift/);

  for (const [build, role, needle] of [
    [parent.buildSplitParentChildPatch, "execution", "function codexLinuxPcStoreGet(key,fallback){return r("],
    [archive.buildSplitArchivePatch, "execution", "function codexLinuxArchiveStoreGet(key,fallback){return r("],
  ]) {
    const patches = build(chunks);
    const patched = { ...chunks, initial: { ...chunks.initial, source: patches.get(chunks.initial.name) },
      tools: { ...chunks.tools, source: patches.get(chunks.tools.name) },
      execution: { ...chunks.execution, source: patches.get(chunks.execution.name) } };
    assert.equal(patched[role].source.split(needle).length, 2);
    patched[role] = { ...patched[role], source: patched[role].source.replace(needle, needle.replace("return r(", "return other(")) };
    assert.throws(() => build(patched), /drift/);
  }
});

test("every current signed main-process descriptor patches exactly one chunk idempotently", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const chunks = signedChunks();
  for (const descriptor of descriptors.filter(({ phase }) => phase === "main-bundle")) {
    const changed = [];
    for (const chunk of chunks) {
      let patched;
      try {
        patched = quietly(() => descriptor.apply(chunk.source));
      } catch {
        continue;
      }
      if (patched === chunk.source) continue;
      changed.push(chunk.name);
      assert.equal(quietly(() => descriptor.apply(patched)), patched, `${descriptor.id} is not idempotent`);
      assert.doesNotThrow(() => new vm.Script(patched), `${descriptor.id} produced invalid JavaScript`);
    }
    assert.equal(changed.length, 1, `${descriptor.id} changed ${changed.join(", ") || "no chunk"}`);
  }
});

test("every current signed webview descriptor patches its rspack owners idempotently", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const { listWebviewAssets } = require("../../scripts/patches/lib/assets.js");
  const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
  const { settingsEntryRoutingContract } = require("./settings-context-binding.js");
  const root = process.env.CODEX_SIGNED_EXTRACTED_APP;
  const expectedOwners = {
    "ui-availability": 1,
    "settings-entry-routing": 1,
    "desktop-context-marker": 2,
    "settings-context-renderer": 1,
    "host-platform": 1,
    // The Plugins presentation module may be duplicated into lazy chunks, and
    // the number of copies changes between releases: require at least one.
    "native-settings-visibility": null,
    "parent-pull-orchestration": 1,
  };
  const webviewDescriptors = descriptors.filter(({ phase }) => phase === "webview-asset");
  assert.deepEqual(webviewDescriptors.map(({ id }) => id).sort(), Object.keys(expectedOwners).sort());
  const ownersById = new Map(webviewDescriptors.map(({ id }) => [id, []]));
  for (const assetName of listWebviewAssets(root)) {
    const candidates = webviewDescriptors.filter(descriptor => {
      const pattern = descriptor.assetPattern ?? descriptor.pattern;
      if (descriptor.assetNeedles != null && !assetName.endsWith(".js")) return false;
      if (pattern == null) return true;
      pattern.lastIndex = 0;
      return pattern.test(path.basename(assetName));
    });
    if (candidates.length === 0) continue;
    const source = fs.readFileSync(path.join(root, "webview", "assets", assetName), "utf8");
    for (const descriptor of candidates) {
      if (descriptor.assetNeedles != null && !descriptor.assetNeedles.every(needle => source.includes(needle))) continue;
      if (descriptor.assetMatch != null && !descriptor.assetMatch(source, assetName)) continue;
      ownersById.get(descriptor.id).push({ assetName, source });
    }
  }
  for (const descriptor of webviewDescriptors) {
    const owners = ownersById.get(descriptor.id);
    const expected = expectedOwners[descriptor.id];
    if (expected == null) assert.ok(owners.length > 0, descriptor.id);
    else assert.equal(owners.length, expected, descriptor.id);
    for (const { assetName, source } of owners) {
      const patched = quietly(() => descriptor.apply(source));
      if (descriptor.id === "settings-entry-routing") {
        assert.equal(settingsEntryRoutingContract(source), "native", assetName);
        assert.equal(patched, source, `${descriptor.id} must preserve the native route`);
      } else {
        assert.notEqual(patched, source, `${descriptor.id} did not change ${assetName}`);
      }
      assert.equal(descriptor.apply(patched), patched, `${descriptor.id} is not idempotent`);
      assert.equal(
        patchBreaksJavaScriptSyntax(source, patched),
        false,
        `${descriptor.id} produced invalid JavaScript in ${assetName}`,
      );
      assert.equal(fs.readFileSync(path.join(root, "webview", "assets", assetName), "utf8"), source);
    }
  }
});

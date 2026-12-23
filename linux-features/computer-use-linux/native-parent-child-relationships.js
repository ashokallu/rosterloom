"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { braceDepthAt, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");

const MARKER = "codexLinuxNativeParentChildRelationshipsV1";

const RUNTIME_SOURCE = String.raw`/*${MARKER}*/
const codexLinuxNativeCreatedThreadsTool="get_created_threads";
const codexLinuxNativeCreatedThreadsStorageKey="codex-linux-native-created-threads-v1";
const codexLinuxNativeCreatedThreadsLimit=50;
let codexLinuxNativeCreatedThreadsObserver=null;
function codexLinuxNativeCreatedThreadsToolDefinition(){return{name:codexLinuxNativeCreatedThreadsTool,description:"Read or resolve only the native tasks created by this calling parent. Pass a clientThreadId from create_thread with one bounded waitMs to resolve an asynchronous worktree receipt. Omit clientThreadId to rehydrate this parent's durable child relationships after a turn boundary, compaction, or app restart. Never retry a relationship_unresolved result until a reported binding transition changes.",inputSchema:{type:"object",additionalProperties:!1,properties:{clientThreadId:{type:"string",minLength:1,description:"Optional provisional clientThreadId returned by create_thread."},waitMs:{type:"integer",minimum:0,maximum:120000,description:"One bounded client-to-canonical resolution window. Defaults to 0."}}}}}
function codexLinuxNativeCreatedThreadsParentKey(hostId,threadId){return JSON.stringify([hostId??"local",Pl(threadId)])}
function codexLinuxNativeCreatedThreadsLoad(){let value=xd(codexLinuxNativeCreatedThreadsStorageKey,null);return value!=null&&value.schemaVersion===1&&value.parents!=null&&typeof value.parents==="object"?value:{schemaVersion:1,parents:{}}}
function codexLinuxNativeCreatedThreadsSave(value){Sd(codexLinuxNativeCreatedThreadsStorageKey,value)}
function codexLinuxNativeCreatedThreadsUpdateParent(hostId,threadId,update){let state=codexLinuxNativeCreatedThreadsLoad(),parentKey=codexLinuxNativeCreatedThreadsParentKey(hostId,threadId),current=state.parents[parentKey]??{hostId:hostId??"local",threadId:Pl(threadId),entries:{},updatedAt:0},next=update(current);if(next===current)return current;let parents={...state.parents,[parentKey]:next},keys=Object.keys(parents);if(keys.length>100){let retained=new Set(keys.sort((left,right)=>(parents[right]?.updatedAt??0)-(parents[left]?.updatedAt??0)).slice(0,100));parents=Object.fromEntries(Object.entries(parents).filter(([key])=>retained.has(key)))}codexLinuxNativeCreatedThreadsSave({schemaVersion:1,parents});return next}
function codexLinuxNativeCreatedThreadsUpsert(hostId,threadId,entryKey,patch){return codexLinuxNativeCreatedThreadsUpdateParent(hostId,threadId,parent=>{let now=Date.now(),previous=parent.entries[entryKey]??null,entry={clientThreadId:null,threadId:null,hostId:"local",firstTurnId:null,cursor:null,status:"pending",reason:null,createdAt:now,updatedAt:now,...previous,...patch,updatedAt:now},entries={...parent.entries,[entryKey]:entry},ordered=Object.values(entries).sort((left,right)=>right.updatedAt-left.updatedAt).slice(0,codexLinuxNativeCreatedThreadsLimit);return{...parent,entries:Object.fromEntries(ordered.map(item=>[item.clientThreadId??item.threadId,item])),updatedAt:now}})}
function codexLinuxNativeCreatedThreadsProjection(entry){return{status:entry.status,reason:entry.reason,clientThreadId:entry.clientThreadId,threadId:entry.threadId,hostId:entry.hostId,firstTurnId:entry.firstTurnId,cursor:entry.cursor,createdAt:entry.createdAt,updatedAt:entry.updatedAt}}
function codexLinuxNativeCreatedThreadsReadParent(hostId,threadId){let parent=codexLinuxNativeCreatedThreadsLoad().parents[codexLinuxNativeCreatedThreadsParentKey(hostId,threadId)];return parent??{hostId:hostId??"local",threadId:Pl(threadId),entries:{},updatedAt:0}}
async function codexLinuxNativeCreatedThreadsCapture(scope,parentHostId,parentThreadId,entryKey){let parent=codexLinuxNativeCreatedThreadsReadParent(parentHostId,parentThreadId),entry=parent.entries[entryKey];if(entry?.threadId==null)return entry??null;try{let snapshot=await nYo({scope,threadId:entry.threadId,hostId:entry.hostId,timeoutMs:0}),poll=snapshot.poll;return codexLinuxNativeCreatedThreadsUpsert(parentHostId,parentThreadId,entryKey,{threadId:poll.thread.id,hostId:poll.thread.hostId,firstTurnId:entry.firstTurnId??poll.latestTurn?.id??null,cursor:poll.cursor,status:"resolved",reason:null}).entries[entryKey]??null}catch{return codexLinuxNativeCreatedThreadsUpsert(parentHostId,parentThreadId,entryKey,{status:"pending_metadata",reason:"metadata_unavailable"}).entries[entryKey]??null}}
function codexLinuxNativeCreatedThreadsObserveBinding(scope,{clientThreadId,conversationId}){let state=codexLinuxNativeCreatedThreadsLoad();for(let parent of Object.values(state.parents)){let entry=parent?.entries?.[clientThreadId];if(entry==null)continue;codexLinuxNativeCreatedThreadsUpsert(parent.hostId,parent.threadId,clientThreadId,{threadId:Pl(conversationId),status:"pending_metadata",reason:null});void codexLinuxNativeCreatedThreadsCapture(scope,parent.hostId,parent.threadId,clientThreadId)}}
function codexLinuxNativeCreatedThreadsEnsureObserver(){codexLinuxNativeCreatedThreadsObserver??=mWt((scope,binding)=>codexLinuxNativeCreatedThreadsObserveBinding(scope,binding))}
async function codexLinuxRecordNativeCreatedThreadUnsafe({scope,sourceHostId,sourceThreadId,result}){if(sourceThreadId==null)return result;let clientThreadId=typeof result.clientThreadId==="string"?result.clientThreadId:null,threadId=typeof result.threadId==="string"?Pl(result.threadId):null,entryKey=clientThreadId??threadId;if(entryKey==null)return result;let entry=codexLinuxNativeCreatedThreadsUpsert(sourceHostId,sourceThreadId,entryKey,{clientThreadId,threadId,hostId:result.hostId??sourceHostId??"local",status:threadId==null?"pending":"pending_metadata",reason:null}).entries[entryKey];codexLinuxNativeCreatedThreadsEnsureObserver();if(threadId!=null)entry=await codexLinuxNativeCreatedThreadsCapture(scope,sourceHostId,sourceThreadId,entryKey);return{...result,createdThreadRelationship:codexLinuxNativeCreatedThreadsProjection(entry)}}
// Creation has already happened. Never discard its receipt because optional relationship bookkeeping failed.
async function codexLinuxRecordNativeCreatedThread(args){try{return await codexLinuxRecordNativeCreatedThreadUnsafe(args)}catch{return{...args.result,createdThreadRelationship:{status:"relationship_unresolved",reason:"relationship_recording_failed",threadId:args.result.threadId??null,clientThreadId:args.result.clientThreadId??null,hostId:args.result.hostId??args.sourceHostId??"local"},recovery:"Task creation may have succeeded. Preserve this receipt and stop all task mutations, including retries and fork_thread. Reconcile read-only with get_created_threads; a missing listing is not proof of non-creation."}}}
function codexLinuxNativeCreatedThreadsWaitForBinding({scope,clientThreadId,signal,waitMs}){let existing=scope.get(dWt,clientThreadId);if(existing!=null||waitMs===0)return Promise.resolve(existing??null);return new Promise((resolve,reject)=>{let settled=!1,timer=null,unsubscribe=null,finish=value=>{if(settled)return;settled=!0,timer!=null&&clearTimeout(timer);unsubscribe?.();signal?.removeEventListener("abort",onAbort);resolve(value)},onAbort=()=>{if(settled)return;settled=!0;timer!=null&&clearTimeout(timer);unsubscribe?.();reject(signal.reason??new Error("Aborted"))};unsubscribe=mWt((unused,binding)=>{binding.clientThreadId===clientThreadId&&finish(binding.conversationId)});let rebound=scope.get(dWt,clientThreadId);if(rebound!=null){finish(rebound);return}timer=setTimeout(()=>finish(null),waitMs);signal?.addEventListener("abort",onAbort,{once:!0});signal?.aborted&&onAbort()})}
async function codexLinuxNativeCreatedThreadsRefreshOne({scope,parentHostId,parentThreadId,entry,signal,waitMs}){let entryKey=entry.clientThreadId??entry.threadId;if(entry.status==="relationship_unresolved"&&(entry.clientThreadId==null||scope.get(dWt,entry.clientThreadId)==null||entry.threadId!=null))return entry;if(entry.clientThreadId!=null&&entry.threadId==null){let mapped=scope.get(dWt,entry.clientThreadId)??await codexLinuxNativeCreatedThreadsWaitForBinding({scope,clientThreadId:entry.clientThreadId,signal,waitMs});if(mapped==null)return codexLinuxNativeCreatedThreadsUpsert(parentHostId,parentThreadId,entryKey,{status:"relationship_unresolved",reason:"binding_timeout"}).entries[entryKey];entry=codexLinuxNativeCreatedThreadsUpsert(parentHostId,parentThreadId,entryKey,{threadId:Pl(mapped),status:"pending_metadata",reason:null}).entries[entryKey]}if(entry.threadId==null)return entry;entry=await codexLinuxNativeCreatedThreadsCapture(scope,parentHostId,parentThreadId,entryKey);return waitMs>0&&entry?.status==="pending_metadata"?codexLinuxNativeCreatedThreadsUpsert(parentHostId,parentThreadId,entryKey,{status:"relationship_unresolved",reason:"metadata_unavailable"}).entries[entryKey]:entry}
async function codexLinuxGetNativeCreatedThreads({scope,argumentsValue,signal,sourceHostId,sourceThreadId}){if(sourceThreadId==null)return i_(codexLinuxNativeCreatedThreadsTool+" missing calling thread id.");let clientThreadId=argumentsValue?.clientThreadId,waitMs=argumentsValue?.waitMs??0;if(clientThreadId!=null&&(typeof clientThreadId!=="string"||clientThreadId.length===0)||!Number.isInteger(waitMs)||waitMs<0||waitMs>120000)return i_(codexLinuxNativeCreatedThreadsTool+" received invalid arguments.");if(clientThreadId==null&&waitMs!==0)return i_(codexLinuxNativeCreatedThreadsTool+" waitMs requires clientThreadId.");codexLinuxNativeCreatedThreadsEnsureObserver();let parent=codexLinuxNativeCreatedThreadsReadParent(sourceHostId,sourceThreadId),entries=Object.values(parent.entries);if(clientThreadId!=null){let entry=parent.entries[clientThreadId];if(entry==null)return cY({schemaVersion:1,status:"relationship_unresolved",reason:"unknown_client_thread",parent:{threadId:Pl(sourceThreadId),hostId:sourceHostId??"local"},relationships:[]});entries=[await codexLinuxNativeCreatedThreadsRefreshOne({scope,parentHostId:sourceHostId,parentThreadId:sourceThreadId,entry,signal,waitMs})]}else{let refreshed=[];for(let entry of entries)refreshed.push(await codexLinuxNativeCreatedThreadsRefreshOne({scope,parentHostId:sourceHostId,parentThreadId:sourceThreadId,entry,signal,waitMs:0}));entries=refreshed}let relationships=entries.filter(Boolean).sort((left,right)=>left.createdAt-right.createdAt).map(codexLinuxNativeCreatedThreadsProjection),status=relationships.some(entry=>entry.status==="relationship_unresolved")?"relationship_unresolved":relationships.some(entry=>entry.status!=="resolved")?"pending":"resolved";return cY({schemaVersion:1,status,parent:{threadId:Pl(sourceThreadId),hostId:sourceHostId??"local"},relationships})}
function codexLinuxUpdateNativeCreatedThreadCursors({sourceHostId,sourceThreadId,waitResult}){if(sourceThreadId==null)return;let parent=codexLinuxNativeCreatedThreadsReadParent(sourceHostId,sourceThreadId);for(let poll of waitResult?.polls??[]){let entry=Object.values(parent.entries).find(item=>item.threadId===poll.thread.id&&item.hostId===poll.thread.hostId);if(entry==null)continue;let entryKey=entry.clientThreadId??entry.threadId;codexLinuxNativeCreatedThreadsUpsert(sourceHostId,sourceThreadId,entryKey,{firstTurnId:entry.firstTurnId??poll.latestTurn?.id??null,cursor:poll.cursor,status:"resolved",reason:null})}}
`;


// The signed upstream splits dynamic app-tool execution into a lazily loaded
// `execution-*` chunk. Tool definitions and the tool list stay in `app-initial`,
// while persisted-store, client-thread and binding primitives live in
// `app-initial` and the thread-id primitive lives in `app-shared`.
// The patch therefore spans chunks: each patched
// source is built and validated in memory before any file is written, and
// cross-chunk references use only existing exports bound to new
// codexLinux-prefixed aliases on an existing import clause.
const NATIVE_CHUNK_PATTERNS = Object.freeze({
  initial: /^app-initial-[A-Za-z0-9_-]+\.js$/u,
  shared: /^app-shared-[A-Za-z0-9_-]+\.js$/u,
  execution: /^execution-[A-Za-z0-9_-]+\.js$/u,
});
const RSPACK_CHUNK_CACHE = new Map();

function nativeChunkError(feature, reason) {
  return new Error(`${feature} drift: ${reason}`);
}

function count(source, needle) { return source.split(needle).length - 1; }

function uniqueMatch(source, pattern, description, feature) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw nativeChunkError(feature, `${description} is missing or ambiguous`);
  return matches[0];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function readChunk(root, name) {
  const filePath = path.join(root, name);
  return { name, filePath, source: fs.readFileSync(filePath, "utf8") };
}

// Rspack emits one semantic application chunk and one lazy execution chunk
// among thousands of numeric assets. Cache their paths after the first
// contract-checked scan, but always reread their current source for composition.
function discoverRspackChunks(root, feature) {
  const cached = RSPACK_CHUNK_CACHE.get(root);
  if (cached != null) {
    return {
      initial: readChunk(root, cached.initial),
      execution: readChunk(root, cached.execution),
      persistence: readChunk(root, cached.persistence),
      loadChunkIds: cached.loadChunkIds,
      executionModuleId: cached.executionModuleId,
    };
  }
  const asyncRoot = path.join(root, "async");
  if (!fs.existsSync(asyncRoot)) return null;
  const names = fs.readdirSync(asyncRoot).filter((name) => /^[A-Za-z0-9_$.-]+\.js$/u.test(name)).sort();
  const initialNames = [];
  const executionNames = [];
  const persistenceNames = [];
  for (const name of names) {
    const source = fs.readFileSync(path.join(asyncRoot, name), "utf8");
    if (!source.includes("export const __webpack_modules__={")) continue;
    // Only the chunk that owns the persisted-atom store module counts. The
    // signed 26.1209 webview also ships a consumer that reads the same
    // localStorage prefix inline (`localStorage.getItem("codex:persisted-atom:"+key)`),
    // so the bare prefix is no longer unique; the store binds the prefix to a
    // local binding and owns the exports the patch rewrites.
    if (/(?:let|var|const)\s+[A-Za-z_$][\w$]*\s*=\s*"codex:persisted-atom:"/u.test(source)) persistenceNames.push(name);
    // The signed upstream removed the manager's `listArchivedThreads()`, so the
    // initial chunk is identified by the archived-thread scan it still owns.
    if (count(source, "Cannot send an empty follow-up message.") > 0 &&
        count(source, "notificationReductionContext") > 0 &&
        count(source, "getConcurrentArchivedThreadScans(") > 0) {
      initialNames.push(name);
    }
    if (count(source, "executeDynamicToolCallRequest:()=>") === 1 &&
        count(source, "getCachedThreadPollResult") > 0 &&
        (count(source, "getCachedThreadPollProjection") > 0 || count(source, "includeUnchangedActivity") > 0)) {
      executionNames.push(name);
    }
  }
  if (initialNames.length === 0 && executionNames.length === 0) return null;
  if (initialNames.length !== 1 || executionNames.length !== 1) {
    throw nativeChunkError(feature,
      `expected one Rspack initial and execution chunk, found ${initialNames.length} and ${executionNames.length}`);
  }
  const initialName = initialNames[0];
  const executionName = executionNames[0];
  const initialSource = fs.readFileSync(path.join(asyncRoot, initialName), "utf8");
  const executionSource = fs.readFileSync(path.join(asyncRoot, executionName), "utf8");
  const executionOwner = rspackModules(executionSource)
    .filter(module => module.body.includes("executeDynamicToolCallRequest:()=>"));
  const executionId = executionName.split(".", 1)[0];
  const loaderPatterns = [
    /(?<runtime>[A-Za-z_$][\w$]*)\.e\((?<chunk>\d+)\)\.then\(\(\)=>\k<runtime>\("(?<module>[A-Za-z0-9_$]+)"\)\)/gu,
    /Promise\.all\(\[(?<imports>(?<runtime>[A-Za-z_$][\w$]*)\.e\(\d+\)(?:,\k<runtime>\.e\(\d+\)){1,7})\]\)\.then\(\(\)=>\k<runtime>\("(?<module>[A-Za-z0-9_$]+)"\)\)/gu,
  ];
  const loaders = loaderPatterns.flatMap(pattern => [...initialSource.matchAll(pattern)].map(match => ({
    index: match.index,
    moduleId: match.groups.module,
    chunkIds: match.groups.imports == null ? [match.groups.chunk]
      : [...match.groups.imports.matchAll(/\.e\((\d+)\)/g)].map(chunk => chunk[1]),
  })))
    // The completion readback patch adds its own lazy execution loader through
    // `export const __rspack_esm_runtime=`. Discovery must keep resolving the
    // upstream loader, so an already-patched app still reads as patched
    // instead of reporting two owners.
    .filter((match) => !initialSource
      .slice(Math.max(0, match.index - 200), match.index)
      .includes("codexLinuxNativeLoadExecution"))
    .filter(loader => executionOwner.length === 1 && loader.moduleId === executionOwner[0].id &&
      loader.chunkIds.includes(executionId) && new Set(loader.chunkIds).size === loader.chunkIds.length);
  if (loaders.length !== 1) {
    throw nativeChunkError(feature, "Rspack execution loader does not identify the discovered execution chunk");
  }
  const [loader] = loaders;
  if (persistenceNames.length !== 1) {
    throw nativeChunkError(feature, "Rspack persisted-atom store chunk is missing or ambiguous");
  }
  const cachedEntry = {
    initial: path.join("async", initialName),
    execution: path.join("async", executionName),
    persistence: path.join("async", persistenceNames[0]),
    loadChunkIds: loader.chunkIds,
    executionModuleId: loader.moduleId,
  };
  RSPACK_CHUNK_CACHE.set(root, cachedEntry);
  return {
    initial: readChunk(root, cachedEntry.initial),
    execution: readChunk(root, cachedEntry.execution),
    persistence: readChunk(root, cachedEntry.persistence),
    loadChunkIds: cachedEntry.loadChunkIds,
    executionModuleId: cachedEntry.executionModuleId,
  };
}

// Resolves the signed split-chunk layout. It requires one of each chunk and
// the unique native lazy import that binds them. The execution chunk is found by
// its parsed export map and the lazy import by upstream's own arrow loader, so
// entries and awaited imports that sibling patches append keep the layout.
function readNativeChunks(extractedDir, feature) {
  const root = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(root)) throw nativeChunkError(feature, "webview assets directory missing");
  const names = fs.readdirSync(root).sort();
  const load = (pattern, contract) => names.filter((name) => pattern.test(name))
    .map((name) => {
      const filePath = path.join(root, name);
      return { name, filePath, source: fs.readFileSync(filePath, "utf8") };
    })
    .filter(({ source }) => contract == null || contract(source));
  const initial = load(NATIVE_CHUNK_PATTERNS.initial);
  if (initial.length === 0) {
    const rspack = discoverRspackChunks(root, feature);
    if (rspack != null) {
      return {
        layout: "rspack",
        initial: rspack.initial,
        execution: rspack.execution,
        persistence: rspack.persistence,
        tools: rspack.initial,
        steer: rspack.initial,
        rspack: {
          loadChunkIds: rspack.loadChunkIds,
          executionModuleId: rspack.executionModuleId,
        },
      };
    }
  }
  if (initial.length !== 1) throw nativeChunkError(feature, `expected one app-initial chunk, found ${initial.length}`);
  const execution = load(NATIVE_CHUNK_PATTERNS.execution,
    (source) => moduleExports(source)?.exported.has("executeDynamicToolCallRequest") === true);
  const shared = load(NATIVE_CHUNK_PATTERNS.shared);
  if (execution.length !== 1 || shared.length !== 1) {
    throw nativeChunkError(feature,
      `expected one execution and one app-shared chunk, found ${execution.length} and ${shared.length}`);
  }
  // The host service now owns the lazy dispatcher load. Resolve that owner by
  // the execution export and its exact native loader, rather than assuming the
  // loader remains in app-initial or app-shared.
  const hostChunks = load(/^[A-Za-z0-9_-]+\.js$/u,
    source => source.includes(`()=>import(\`./${execution[0].name}\`)`));
  if (hostChunks.reduce((total, chunk) =>
    total + count(chunk.source, `()=>import(\`./${execution[0].name}\`)`), 0) !== 1) {
    throw nativeChunkError(feature, "native host does not lazily import the execution chunk exactly once");
  }
  const steer = load(/^send-follow-up-message-[A-Za-z0-9_-]+\.js$/u);
  return { layout: "split", initial: initial[0], shared: shared[0], execution: execution[0], tools: hostChunks[0],
    ...(steer.length === 1 ? { steer: steer[0] } : {}) };
}

function rspackModuleAtAnchor(source, anchor, feature) {
  const matches = typeof anchor === "string"
    ? (count(source, anchor) === 1 ? [{ index: source.indexOf(anchor) }] : [])
    : [...source.matchAll(anchor)];
  if (matches.length !== 1) {
    throw nativeChunkError(feature, `Rspack anchor is not unique: ${String(anchor).slice(0, 80)}`);
  }
  const index = matches[0].index;
  const module = rspackModules(source).find(candidate => index > candidate.start && index < candidate.end);
  if (module?.params.length !== 3) throw nativeChunkError(feature, `Rspack module owner missing for ${String(anchor).slice(0, 80)}`);
  return {
    id: module.id,
    exports: module.params[1],
    runtime: module.params[2],
    bodyStart: module.start + 1,
  };
}

function addRspackModulePreamble(source, anchor, preamble, feature) {
  const owner = rspackModuleAtAnchor(source, anchor, feature);
  return source.slice(0, owner.bodyStart) + preamble + source.slice(owner.bodyStart);
}

const INLINE_WAIT_MARKER = "/*codexLinuxNativeWaitHelperV1*/";
// Upstream renames the minified holder of the wait timeout between releases,
// so the lifted call and its invocation are matched by shape, not by name.
const INLINE_WAIT_CALL_PATTERN =
  /codexLinuxNativeWaitThreads\(\{scope:e,targets:[\w$]+,signal:r,timeoutMs:[\w$]+\.timeoutMs\?\?12e4\}\)/gu;
const INLINE_WAIT_INVOCATION_PATTERN =
  /^\(\{scope:e,targets:[\w$]+,signal:r,timeoutMs:[\w$]+\.timeoutMs\?\?12e4\}\)/u;

function assertRspackWaitOwner(source, anchor, map, feature) {
  const owner = rspackModuleAtAnchor(source, anchor, feature);
  const exported = rspackModuleAtAnchor(source, "executeDynamicToolCallRequest:()=>", feature);
  const end = findMatchingBrace(source, owner.bodyStart - 1);
  if (owner.id !== exported.id || end < owner.bodyStart ||
      count(source.slice(owner.bodyStart, end), `let ${map}=new WeakMap`) !== 1) {
    throw nativeChunkError(feature, "inline wait manager binding changed");
  }
}

// The signed dispatcher inlines its wait manager. Lift that exact function to
// the same module scope so readback and relationship bookkeeping use the same
// manager without reimplementing its host subscriptions.
function ensureRspackInlineWait(source, feature) {
  const markerCount = count(source, INLINE_WAIT_MARKER);
  if (markerCount === 1) {
    const named = uniqueMatch(source, /function codexLinuxNativeWaitThreads\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=(?<map>[\w$]+)\.get\(e\.node\);/gu, "inline wait helper", feature);
    const call = uniqueMatch(source, INLINE_WAIT_CALL_PATTERN, "inline wait call", feature);
    const namedStart = named[0];
    const start = source.indexOf(namedStart);
    const open = source.indexOf("){", start) + 1;
    const close = findMatchingBrace(source, open);
    const fn = source.slice(start, close + 1);
    if (start < 0 || count(source, namedStart) !== 1 ||
        !fn.endsWith('})(e).waitForThreads(t)}') || !fn.includes(`${named.groups.map}.set(e.node,t)`) ||
        !fn.includes('addNotificationCallback:') ||
        /function\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=[\w$]+\.get\(e\.node\);/u.test(source) ||
        rspackModuleAtAnchor(source, INLINE_WAIT_MARKER, feature).id !== rspackModuleAtAnchor(source, call[0], feature).id) {
      throw nativeChunkError(feature, "inline wait helper is incomplete");
    }
    assertRspackWaitOwner(source, INLINE_WAIT_MARKER, named.groups.map, feature);
    return source;
  }
  if (markerCount !== 0 || count(source, "codexLinuxNativeWaitThreads") !== 0) {
    throw nativeChunkError(feature, "inline wait helper is missing or ambiguous");
  }
  const match = uniqueMatch(source, /function\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=(?<map>[\w$]+)\.get\(e\.node\);/gu, "inline wait helper", feature);
  const start = match.index;
  const open = source.indexOf("){", start) + 1;
  const close = findMatchingBrace(source, open);
  const fn = source.slice(start, close + 1);
  if (close < open || !fn.endsWith('})(e).waitForThreads(t)}') ||
      !fn.includes(`${match.groups.map}.set(e.node,t)`) || !fn.includes('addNotificationCallback:') ||
      !INLINE_WAIT_INVOCATION_PATTERN.test(source.slice(close + 1))) {
    throw nativeChunkError(feature, "inline wait helper contract changed");
  }
  assertRspackWaitOwner(source, match[0], match.groups.map, feature);
  const named = fn.replace("function(", "function codexLinuxNativeWaitThreads(");
  const withCall = source.slice(0, start) + "codexLinuxNativeWaitThreads" + source.slice(close + 1);
  return addRspackModulePreamble(withCall, 'executeDynamicToolCallRequest:()=>',
    `${INLINE_WAIT_MARKER}${named}\n`, feature);
}

// The entries of a module's one export map: its getters and, when present, the
// inline values after them. Only these keys are reachable by an importer.
function rspackExports(moduleSource, { exports, runtime }) {
  const calls = [...moduleSource.matchAll(new RegExp(
    `(?<![\\w$.])${escapeRegExp(runtime)}\\.d\\(${escapeRegExp(exports)},\\{`, "gu"))];
  if (calls.length !== 1) return () => [];
  const maps = [];
  for (let open = calls[0].index + calls[0][0].length - 1; moduleSource[open] === "{";) {
    const close = findMatchingBrace(moduleSource, open);
    if (close < 0) return () => [];
    maps.push(moduleSource.slice(open, close + 1));
    if (moduleSource[close + 1] !== ",") break;
    open = close + 2;
  }
  return (pattern) => maps.flatMap((map) => [...map.matchAll(pattern)]
    .filter((match) => "{,".includes(map[match.index - 1]) && braceDepthAt(map, 0, match.index) === 1));
}

// Resolve the existing persisted-atom and client-thread binding modules from
// their contracts. The minified module ids are derived rather than pinned.
function rspackPersistenceOwners(source, feature) {
  const store = rspackModuleAtAnchor(source, '"codex:persisted-atom:"', feature);
  const bindingMatch = uniqueMatch(source,
    /function (?<binding>[\w$]+)\(e,\{clientThreadId:t,conversationId:n,hostId:(?<host>[\w$]+)\}\)\{(?<producer>[\w$]+)\(e,n,t,\k<host>\)\}/gu,
    "client-thread binding", feature);
  const binding = rspackModuleAtAnchor(source, bindingMatch[0], feature);
  const moduleSource = (owner) => {
    const close = findMatchingBrace(source, owner.bodyStart - 1);
    return close < owner.bodyStart ? "" : source.slice(owner.bodyStart, close);
  };
  const storeSource = moduleSource(store);
  const bindingSource = moduleSource(binding);
  const legacyStore = count(storeSource, "n.d(t,{A2:()=>b,") === 1;
  const reader = /(?<![\w$])(?<key>[\w$]+):function\(e,t\)\{return"u"<typeof window\?t:\(([\w$]+)\(\),([\w$]+)\.has\(e\)\?\3\.get\(e\):t\)\}/g;
  const writer = /(?<![\w$])(?<key>[\w$]+):function\(e,t\)\{[\w$]+\(\),[\w$]+\(e\),[\w$]+\.delete\(e\),[\w$]+\(e,t,!0\)\}/g;
  const storeExports = rspackExports(storeSource, store);
  const readers = storeExports(reader);
  const writers = storeExports(writer);
  const inlineStoreVerified = count(storeSource, "n.d(t,{},") === 1 &&
    readers.length === 1 && writers.length === 1;
  // Signed 26.1218 keeps the reader and writer as named module functions and
  // exposes them through getter exports alongside the inline persistence API.
  const namedReaders = [...storeSource.matchAll(
    /function (?<name>[\w$]+)\(e,t\)\{return"u"<typeof window\?t:\((?<init>[\w$]+)\(\),(?<map>[\w$]+)\.has\(e\)\?\k<map>\.get\(e\):t\)\}/gu)]
    .filter((match) => braceDepthAt(source, store.bodyStart - 1, store.bodyStart + match.index) === 1);
  const namedWriters = [...storeSource.matchAll(
    /function (?<name>[\w$]+)\(e,t\)\{(?<init>[\w$]+)\(\),(?<clear>[\w$]+)\(e\),(?<map>[\w$]+)\.delete\(e\),(?<set>[\w$]+)\(e,t,!0\)\}/gu)]
    .filter((match) => braceDepthAt(source, store.bodyStart - 1, store.bodyStart + match.index) === 1);
  let namedStoreVerified = false;
  let namedReadKey = null;
  let namedWriteKey = null;
  if (namedReaders.length === 1 && namedWriters.length === 1 &&
      namedReaders[0].groups.init === namedWriters[0].groups.init) {
    const readerExport = storeExports(new RegExp(
      "(?<![\\w$])(?<key>[\\w$]+):\\(\\)=>" + escapeRegExp(namedReaders[0].groups.name) + "(?![\\w$])", "gu"));
    const writerExport = storeExports(new RegExp(
      "(?<![\\w$])(?<key>[\\w$]+):\\(\\)=>" + escapeRegExp(namedWriters[0].groups.name) + "(?![\\w$])", "gu"));
    if (readerExport.length === 1 && writerExport.length === 1 &&
        readerExport[0].groups.key !== writerExport[0].groups.key) {
      namedStoreVerified = true;
      namedReadKey = readerExport[0].groups.key;
      namedWriteKey = writerExport[0].groups.key;
    }
  }
  const listeners = [...bindingSource.matchAll(
    /function (?<name>[\w$]+)\(e\)\{return (?<set>[\w$]+)\.add\(e\),\(\)=>\{\k<set>\.delete\(e\)\}\}/gu)];
  const producerStart = `function ${bindingMatch.groups.producer}(e,t,n,${bindingMatch.groups.host}){`;
  const producerIndex = bindingSource.indexOf(producerStart);
  const producerEnd = findMatchingBrace(bindingSource, producerIndex + producerStart.length - 1);
  const producer = bindingSource.slice(producerIndex, producerEnd + 1);
  // The listener is the subscription whose set the producer publishes to.
  const published = listeners.flatMap((listener) => [...producer.matchAll(new RegExp(
    `for\\(let (?<callback>[\\w$]+) of\\([\\s\\S]*?,${escapeRegExp(listener.groups.set)}\\)\\)\\k<callback>\\(e,\\{clientThreadId:n,conversationId:t,hostId:(?<effectiveHost>[\\w$]+)\\}\\)`, "gu"))]
    .map((publish) => ({ name: listener.groups.name, effectiveHost: publish.groups.effectiveHost })));
  const effectiveHost = published[0]?.effectiveHost;
  const originalHost = bindingMatch.groups.host;
  const hostVerified = effectiveHost === originalHost || (effectiveHost != null && new RegExp(
    `(?<![\\w$])${escapeRegExp(effectiveHost)}=${escapeRegExp(originalHost)}\\?\\?[\\w$]+\\?\\.hostId`, "u",
  ).test(producer));
  const exportedBinding = rspackExports(bindingSource, binding);
  const listenerExport = legacyStore
    ? exportedBinding(/(?<![\w$])(?<key>nu):\(\)=>[\w$]+/gu)
    : published.length === 1
      ? exportedBinding(new RegExp(
        `(?<![\\w$])(?<key>[\\w$]+):\\(\\)=>${escapeRegExp(published[0].name)}(?![\\w$])`, "gu"))
      : [];
  if ((!legacyStore && !inlineStoreVerified && !namedStoreVerified) || listenerExport.length !== 1 ||
      (!legacyStore && (count(bindingSource, producerStart) !== 1 ||
        producerEnd < producerIndex || published.length !== 1 || !hostVerified))) {
    throw nativeChunkError(feature, "Rspack persistence or binding exports changed");
  }
  return {
    storeId: store.id,
    bindingId: binding.id,
    readKey: legacyStore ? "TB" : inlineStoreVerified ? readers[0].groups.key : namedReadKey,
    writeKey: legacyStore ? "jx" : inlineStoreVerified ? writers[0].groups.key : namedWriteKey,
    listenerKey: listenerExport[0].groups.key,
  };
}

// Replace a complete one-line function in a String.raw runtime template. This
// keeps the browser-compatible split and Rspack runtimes derived from one body.
function replaceRuntimeLine(source, name, replacement) {
  const lines = source.split("\n");
  const indexes = lines.map((line, index) => line.startsWith(`function ${name}(`) ? index : -1)
    .filter((index) => index >= 0);
  if (indexes.length !== 1) throw new Error(`runtime function ${name} is not unique`);
  lines[indexes[0]] = replacement;
  return lines.join("\n");
}

function moduleExports(source) {
  const match = /export\{(?<entries>[^{}]*)\};?\s*(?:\/\/# sourceMappingURL=[^\n]*\s*)?$/u.exec(source);
  if (match == null) return null;
  const exported = new Map();
  for (const entry of match.groups.entries.split(",")) {
    const parts = entry.trim().split(/\s+as\s+/u);
    exported.set(parts[1] ?? parts[0], parts[0]);
  }
  return { exported, index: match.index, entries: match.groups.entries };
}

// Returns the local binding behind one exported name, failing closed when the
// export is missing.
function exportedLocal(chunk, exportName, feature) {
  const local = moduleExports(chunk.source)?.exported.get(exportName);
  if (local == null) throw nativeChunkError(feature, `${chunk.name} does not export ${exportName}`);
  return local;
}

// Appends `exportName as alias` entries to the single import clause that
// `source` already has from `fromChunk`.
function addImportAliases(source, fromChunk, entries, feature) {
  const exported = moduleExports(fromChunk.source)?.exported;
  const clause = new RegExp(`import\\{(?<names>[^{}]*)\\}from"\\./${escapeRegExp(fromChunk.name)}"`, "gu");
  const found = [...source.matchAll(clause)];
  if (found.length !== 1) throw nativeChunkError(feature, `expected one import clause from ${fromChunk.name}`);
  for (const [exportName, alias] of entries) {
    if (exported?.has(exportName) !== true) throw nativeChunkError(feature, `${fromChunk.name} does not export ${exportName}`);
    if (count(source, alias) !== 0) throw nativeChunkError(feature, `import alias ${alias} already exists`);
  }
  const added = entries.map(([exportName, alias]) => `${exportName} as ${alias}`).join(",");
  return source.replace(found[0][0], () => `import{${found[0].groups.names},${added}}from"./${fromChunk.name}"`);
}

// Appends same-named exports for injected top-level declarations.
function addExports(source, names, feature) {
  const tail = moduleExports(source);
  if (tail == null) throw nativeChunkError(feature, "final export clause is missing");
  for (const name of names) {
    if (tail.exported.has(name)) throw nativeChunkError(feature, `export ${name} already exists`);
  }
  const clause = source.slice(tail.index);
  const patchedClause = clause.replace(`export{${tail.entries}}`, () => `export{${tail.entries},${names.join(",")}}`);
  return source.slice(0, tail.index) + patchedClause;
}

// Every anchor must occur exactly once and its replacement not at all.
function replaceUnique(source, edits, description, feature) {
  let patched = source;
  for (const [anchor, replacement] of edits) {
    if (count(patched, anchor) !== 1 || count(patched, replacement) !== 0) {
      throw nativeChunkError(feature, `${description} anchor is not unique: ${anchor.slice(0, 80)}`);
    }
    patched = patched.replace(anchor, () => replacement);
  }
  return patched;
}

function validateModuleSyntax(source, description, feature) {
  const result = childProcess.spawnSync(process.execPath, ["--input-type=module", "--check"],
    { encoding: "utf8", input: source, maxBuffer: 16 * 1024 * 1024 });
  if (result.error != null) throw result.error;
  if (result.status !== 0) {
    throw nativeChunkError(feature, `${description} syntax failed: ${String(result.stderr).trim().slice(0, 500)}`);
  }
}

// Writes every changed chunk or none: a failed write restores the originals.
function commitNativeChunks(chunks, patchedByName, feature) {
  const writes = [...new Map(chunks.map(chunk => [chunk.name, chunk])).values()].filter((chunk) => patchedByName.has(chunk.name) &&
    patchedByName.get(chunk.name) !== chunk.source);
  for (const chunk of writes) validateModuleSyntax(patchedByName.get(chunk.name), chunk.name, feature);
  const written = [];
  try {
    for (const chunk of writes) {
      fs.writeFileSync(chunk.filePath, patchedByName.get(chunk.name), "utf8");
      written.push(chunk);
    }
  } catch (error) {
    for (const chunk of written) fs.writeFileSync(chunk.filePath, chunk.source, "utf8");
    throw error;
  }
  return writes.map((chunk) => chunk.name);
}

const nativeChunkSupport = Object.freeze({
  addExports,
  addImportAliases,
  addRspackModulePreamble,
  commitNativeChunks,
  count,
  escapeRegExp,
  exportedLocal,
  moduleExports,
  nativeChunkError,
  readNativeChunks,
  replaceUnique,
  rspackPersistenceOwners,
  rspackModuleAtAnchor,
  rspackThreadIdHelper,
  requireRspackBinding,
  ensureRspackInlineWait,
  uniqueMatch,
  validateModuleSyntax,
});

const SPLIT_FEATURE = "Native parent-child relationships";

// Signed 26.1021.22027 identity map. The symbols are validated against their
// owning functions and shared-export shapes before any asset is written.
const CURRENT_TOOL_LIST_ANCHOR =
  ",...o?[]:[Qb],rx,Xb,ix].map(e=>i?{...e,deferLoading:!0}:e)";
const CURRENT_TOOL_FUNCTION_ANCHOR =
  "function Dk(e,{availableHandoffHosts:t,availableModels:n=[],crossHostHandoffEnabled:r=!1,deferLoading:i=!1,";
const CURRENT_HELPER_ANCHOR = "async function Cp(";
const CURRENT_CREATE_RESULT_ANCHOR = "let d=await ua({scope:e,turnTrigger:`app_tool_create_thread`,parentTurnId:n,rootTurnId:r,model:c.data.model,prompt:c.data.prompt,aeonSourceHostId:void 0,sourceThreadId:s,target:l,thinking:c.data.thinking,threadSource:s!=null&&e.get(Ii,{hostId:o,threadId:F(s)})?Ce:`agent_created_thread`,title:c.data.title});return d.kind===`worktree-queued`?Q({clientThreadId:d.clientThreadId,hostId:u}):Q({...d.result.status===`created`&&d.result.firstTurn.status===`accepted`?{threadId:d.result.conversationId,projectlessOutputDirectory:d.projectlessOutputDirectory}:d.result,hostId:u})";
const CURRENT_WAIT_RESULT_ANCHOR =
  "try{return Q(await ip({scope:e,targets:o,signal:n,timeoutMs:a.data.timeoutMs??12e4}))}";
const CURRENT_DISPATCH_ANCHOR =
  "case ul:b=await Cp({scope:e,parentTurnId:o===`codex`?h.turnId:void 0,rootTurnId:o===`codex`?await km(e,n,h,p,i):void 0,argumentsValue:h.arguments,getAvailableModels:t=>Am(e,r,t),signal:i,sourceHostId:n,sourceThreadId:g});break;case Rc:";
const CURRENT_POLLER_ANCHOR = "function ap(e){let t=op.get(e.node);";
const CURRENT_SHARED_IMPORTS = [
  ["R7n", "codexLinuxPcStoreGet", "reader", "initial"],
  ["J7n", "codexLinuxPcStoreSet", "writer", "initial"],
  ["c$n", "codexLinuxPcClientThreadAtom", "atom", "initial"],
  ["o$n", "codexLinuxPcBindingListener", "listener", "initial"],
  ["uSt", "codexLinuxPcThreadId", "identity", "shared"],
];
const CURRENT_RUNTIME_SOURCE = RUNTIME_SOURCE
  .replace(`/*${MARKER}*/\n`, `/*${MARKER}*/\nfunction codexLinuxNativeCreatedThreadsPoll({scope,...request}){return ap(scope).waitForThread(request)}\n`)
  .replaceAll("Pl(", "codexLinuxPcThreadId(")
  .replaceAll("xd(", "codexLinuxPcStoreGet(")
  .replaceAll("Sd(", "codexLinuxPcStoreSet(")
  .replaceAll("nYo(", "codexLinuxNativeCreatedThreadsPoll(")
  .replaceAll("scope.get(dWt,", "scope.get(codexLinuxPcClientThreadAtom,")
  .replaceAll("mWt(", "codexLinuxPcBindingListener(")
  .replaceAll("i_(", "H(")
  .replaceAll("cY(", "Q(");
// app-initial only advertises the tool, so it receives a standalone, pure copy
// of the definition that names the tool literally instead of through a binding.
const CURRENT_DEFINITION_SOURCE = `/*${MARKER}*/` + RUNTIME_SOURCE.split("\n")
  .find((line) => line.startsWith("function codexLinuxNativeCreatedThreadsToolDefinition(){"))
  .replace("name:codexLinuxNativeCreatedThreadsTool,", "name:\"get_created_threads\",");
const CURRENT_INITIAL_EDITS = [
  [CURRENT_TOOL_FUNCTION_ANCHOR, `${CURRENT_DEFINITION_SOURCE}${CURRENT_TOOL_FUNCTION_ANCHOR}`],
  [CURRENT_TOOL_LIST_ANCHOR,
    CURRENT_TOOL_LIST_ANCHOR.replace("].map(", ",codexLinuxNativeCreatedThreadsToolDefinition()].map(")],
];
const CURRENT_EXECUTION_EDITS = [
  [CURRENT_HELPER_ANCHOR, `${CURRENT_RUNTIME_SOURCE}${CURRENT_HELPER_ANCHOR}`],
  [CURRENT_CREATE_RESULT_ANCHOR, CURRENT_CREATE_RESULT_ANCHOR
    .replace(";return ", ",codexLinuxCreatedThread=")
    .replace("?Q({", "?{").replace("}):Q({", "}:{").replace(/\}\)$/u, "}") +
    ";return Q(await codexLinuxRecordNativeCreatedThread({scope:e,sourceHostId:u,sourceThreadId:s,result:codexLinuxCreatedThread}))"],
  [CURRENT_WAIT_RESULT_ANCHOR,
    "try{let codexLinuxWaitResult=await ip({scope:e,targets:o,signal:n,timeoutMs:a.data.timeoutMs??12e4});return codexLinuxUpdateNativeCreatedThreadCursors({sourceHostId:r,sourceThreadId:i,waitResult:codexLinuxWaitResult}),Q(codexLinuxWaitResult)}"],
  [CURRENT_DISPATCH_ANCHOR,
    CURRENT_DISPATCH_ANCHOR.replace("break;case Rc:", "break;case `get_created_threads`:b=await codexLinuxGetNativeCreatedThreads({scope:e,argumentsValue:h.arguments,signal:i,sourceHostId:n,sourceThreadId:g});break;case Rc:")],
];

const RSPACK_TOOL_LIST_ANCHOR =
  "eP.K7,eP.lO,eP.By,eP.Th,(0,eP.Sj)(eP.Ll,n),...o?[]:[eP.O7],eP.CJ,eP.gJ,eP.yv].map(e=>a?{...e,deferLoading:!0}:e)";
const RSPACK_CREATE_RESULT_ANCHOR =
  "if(\"worktree-queued\"===p.kind)return ao({clientThreadId:p.clientThreadId,hostId:u});let h=\"created\"===p.result.status&&\"accepted\"===p.result.firstTurn.status?{threadId:p.result.conversationId,projectlessOutputDirectory:p.projectlessOutputDirectory}:p.result;return ao({...h,hostId:u})";
const RSPACK_DISPATCH_ANCHOR =
  "case C.pS:ee=await n6({scope:e,argumentsValue:er.arguments});break;";
const RSPACK_WAIT_ANCHOR =
  "ee=await at({scope:e,argumentsValue:er.arguments,signal:r,sourceHostId:E,sourceThreadId:en})";
// Official 26.1204 returns the creation receipt from two statements: a queued
// worktree receipt, an optional speed guard that throws, then the created
// receipt. Both receipts carry follow-up instructions in template literals.
// The patch collects the receipt into one binding and records it exactly once.
// The signed app-tool list builder is found by its named availability options.
const RSPACK_INLINE_TOOL_LIST_SIGNATURE =
  /function(?: [\w$]+)?\(\{availableHandoffHosts:[\w$]+,availableModels:[\w$]+=\[\],crossHostHandoffEnabled:[\w$]+=!1,cloudEnvironmentsEnabled:[\w$]+=!1,forkThreadEnabled:[\w$]+=!0,pinThreadEnabled:[\w$]+=!0\}\)\{/u;
const RSPACK_CREATION_EXPRESSION =
  String.raw`"worktree-queued"===(?<source>[\w$]+)\.kind\?(?<receipts>[\w$]+(?:\.[\w$]+)*)\.(?<queued>[\w$]+)\(\k<source>\.clientThreadId,(?<host>[\w$]+)\):\(` +
  String.raw`"created"===\k<source>\.result\.status&&(?<notify>[\w$]+)\?\.\(\k<source>\.result\.conversationId\),` +
  String.raw`\k<receipts>\.(?<created>[\w$]+)\(\{result:\k<source>\.result,hostId:\k<host>,speed:(?<args>[\w$]+)\.speed,projectlessOutputDirectory:\k<source>\.projectlessOutputDirectory\}\)\)`;
const RSPACK_INLINE_CREATION = new RegExp(`return${RSPACK_CREATION_EXPRESSION}`, "gu");
const RSPACK_INLINE_PATCHED_CREATION = new RegExp(
  String.raw`return await codexLinuxRecordNativeCreatedThreadResponse\(\{scope:e,sourceHostId:[\w$]+,sourceThreadId:[\w$]+,response:` +
  RSPACK_CREATION_EXPRESSION + String.raw`\}\)`, "gu");
// The signed tool answers with a serialized envelope, so the relationship is
// recorded from its receipt and written back into the same envelope.
const RSPACK_INLINE_RECEIPT_SOURCE =
  'async function codexLinuxRecordNativeCreatedThreadResponse({scope,sourceHostId,sourceThreadId,response}){' +
  'if(response?.success!==true)return response;let item=response.contentItems?.[0],result;' +
  'try{result=JSON.parse(item.text)}catch{return response}' +
  'if(result==null||typeof result!=="object")return response;' +
  'let recorded=await codexLinuxRecordNativeCreatedThread({scope,sourceHostId,sourceThreadId,result});' +
  'return recorded===result?response:{...response,contentItems:[{...item,text:JSON.stringify(recorded)},...response.contentItems.slice(1)]}}\n';
function inlineCreationForms({ source, receipts, queued, host, notify, args, created }, caller) {
  const expression = `"worktree-queued"===${source}.kind?${receipts}.${queued}(${source}.clientThreadId,${host}):` +
    `("created"===${source}.result.status&&${notify}?.(${source}.result.conversationId),` +
    `${receipts}.${created}({result:${source}.result,hostId:${host},speed:${args}.speed,` +
    `projectlessOutputDirectory:${source}.projectlessOutputDirectory}))`;
  return {
    create: `return${expression}`,
    patchedCreate: `return await codexLinuxRecordNativeCreatedThreadResponse({scope:e,sourceHostId:${caller.host},` +
      `sourceThreadId:${caller.thread},response:${expression}})`,
  };
}
const RSPACK_INLINE_WAIT_RESULT =
  /let (?<result>[\w$]+)=await codexLinuxNativeWaitThreads\(\{scope:e,targets:(?<targets>[\w$]+),signal:r,timeoutMs:(?<holder>[\w$]+)\.timeoutMs\?\?12e4\}\);return (?<receipts>[\w$]+(?:\.[\w$]+)*)\.(?<key>[\w$]+)\(\k<result>\)/gu;
const RSPACK_INLINE_PATCHED_WAIT_RESULT =
  /let (?<result>[\w$]+)=await codexLinuxNativeWaitThreads\(\{scope:e,targets:(?<targets>[\w$]+),signal:r,timeoutMs:(?<holder>[\w$]+)\.timeoutMs\?\?12e4\}\);codexLinuxUpdateNativeCreatedThreadCursors\(\{sourceHostId:[\w$]+,sourceThreadId:[\w$]+,waitResult:\k<result>\}\);return (?<receipts>[\w$]+(?:\.[\w$]+)*)\.(?<key>[\w$]+)\(\k<result>\)/gu;
function inlineWaitForms({ result, targets, holder, receipts, key }, caller) {
  const call = `let ${result}=await codexLinuxNativeWaitThreads({scope:e,targets:${targets},signal:r,timeoutMs:${holder}.timeoutMs??12e4});`;
  const answer = `return ${receipts}.${key}(${result})`;
  return {
    wait: call + answer,
    patchedWait: `${call}codexLinuxUpdateNativeCreatedThreadCursors({sourceHostId:${caller.host},` +
      `sourceThreadId:${caller.thread},waitResult:${result}});${answer}`,
  };
}

const RSPACK_RUNTIME_SOURCE = replaceRuntimeLine(
  replaceRuntimeLine(
    RUNTIME_SOURCE
      .replace(`/*${MARKER}*/\n`, `/*${MARKER}*/\nvar codexLinuxNativeCreatedThreadsBindings=new Map;\n`)
      .replaceAll("scope.get(dWt,", "codexLinuxNativeCreatedThreadsBindingGet(entry.hostId??parentHostId,")
      .replaceAll("EnsureObserver();", "EnsureObserver(scope);")
      .replace("codexLinuxNativeCreatedThreadsWaitForBinding({scope,clientThreadId:entry.clientThreadId,signal,waitMs})",
        "codexLinuxNativeCreatedThreadsWaitForBinding({hostId:entry.hostId??parentHostId,clientThreadId:entry.clientThreadId,signal,waitMs})")
      .replaceAll("Pl(", "codexLinuxPcThreadId(")
      .replaceAll("xd(", "codexLinuxPcStoreGet(")
      .replaceAll("Sd(", "codexLinuxPcStoreSet(")
      .replaceAll("nYo(", "codexLinuxNativeCreatedThreadsPoll(")
      .replaceAll("i_(", "codexLinuxNativeToolError(")
      .replaceAll("cY(", "codexLinuxNativeToolJson("),
    "codexLinuxNativeCreatedThreadsObserveBinding",
    "function codexLinuxNativeCreatedThreadsBindingKey(hostId,threadId){return JSON.stringify([hostId??\"local\",threadId])}\n" +
      "function codexLinuxNativeCreatedThreadsBindingGet(hostId,threadId){return codexLinuxNativeCreatedThreadsBindings.get(codexLinuxNativeCreatedThreadsBindingKey(hostId,threadId))??null}\n" +
      "function codexLinuxNativeCreatedThreadsObserveBinding(scope,{clientThreadId,conversationId,hostId}){if(clientThreadId==null||conversationId==null)return;codexLinuxNativeCreatedThreadsBindings.set(codexLinuxNativeCreatedThreadsBindingKey(hostId,clientThreadId),conversationId);for(let parent of Object.values(codexLinuxNativeCreatedThreadsLoad().parents)){let entry=parent?.entries?.[clientThreadId];if(entry==null||(hostId??\"local\")!==(entry.hostId??\"local\"))continue;codexLinuxNativeCreatedThreadsUpsert(parent.hostId,parent.threadId,clientThreadId,{threadId:codexLinuxPcThreadId(conversationId),hostId:hostId??entry.hostId??\"local\",status:\"pending_metadata\",reason:null});void codexLinuxNativeCreatedThreadsCapture(scope,parent.hostId,parent.threadId,clientThreadId)}}",
  ),
  "codexLinuxNativeCreatedThreadsEnsureObserver",
  "function codexLinuxNativeCreatedThreadsEnsureObserver(scope){codexLinuxNativeCreatedThreadsObserver??=codexLinuxPcBindingListener((eventScope,binding)=>codexLinuxNativeCreatedThreadsObserveBinding(eventScope??scope,binding))}",
);

const RSPACK_WAIT_FOR_BINDING_SOURCE =
  "function codexLinuxNativeCreatedThreadsWaitForBinding({hostId,clientThreadId,signal,waitMs}){let existing=codexLinuxNativeCreatedThreadsBindingGet(hostId,clientThreadId);if(existing!=null||waitMs===0)return Promise.resolve(existing??null);return new Promise((resolve,reject)=>{let settled=!1,timer=null,unsubscribe=null,finish=value=>{if(settled)return;settled=!0,timer!=null&&clearTimeout(timer);unsubscribe?.();signal?.removeEventListener(\"abort\",onAbort);resolve(value)},onAbort=()=>{if(settled)return;settled=!0;timer!=null&&clearTimeout(timer);unsubscribe?.();reject(signal.reason??new Error(\"Aborted\"))};unsubscribe=codexLinuxPcBindingListener((_scope,binding)=>{if(binding.clientThreadId!==clientThreadId||(binding.hostId??\"local\")!==(hostId??\"local\"))return;codexLinuxNativeCreatedThreadsBindings.set(codexLinuxNativeCreatedThreadsBindingKey(binding.hostId,clientThreadId),binding.conversationId);finish(binding.conversationId)});let rebound=codexLinuxNativeCreatedThreadsBindingGet(hostId,clientThreadId);if(rebound!=null){finish(rebound);return}timer=setTimeout(()=>finish(null),waitMs);signal?.addEventListener(\"abort\",onAbort,{once:!0});signal?.aborted&&onAbort()})}";

const RSPACK_RUNTIME = RSPACK_RUNTIME_SOURCE.replace(
  /^function codexLinuxNativeCreatedThreadsWaitForBinding\(.*$/mu,
  RSPACK_WAIT_FOR_BINDING_SOURCE,
);

// Returns `alias.key` only when the module binds that alias exactly once.
function requireRspackBinding(source, requireName, expression, feature) {
  const [alias] = expression.split(".");
  const bindings = [...source.matchAll(new RegExp(
    `(?<![\\w$])${escapeRegExp(alias)}=${escapeRegExp(requireName)}\\("[^"]+"\\)`, "gu"))];
  if (bindings.length !== 1) {
    throw nativeChunkError(feature, "Rspack thread-id helper binding is missing or ambiguous");
  }
  return expression;
}

// The chunk imports the thread-id helper module under a minifier-owned alias and
// export name, so both are derived from the signed creation thread-source read.
function rspackThreadIdHelper(source, requireName, feature) {
  const read = uniqueMatch(source,
    /threadSource:\((?<client>[\w$]+)=[\w$]+,(?<host>[\w$]+)=[\w$]+,null!=\((?<thread>[\w$]+)=[\w$]+\)&&\k<client>\.get\([\w$]+\.[\w$]+,\{hostId:\k<host>,threadId:(?<alias>[\w$]+)\.(?<key>[\w$]+)\(\k<thread>\)\}\)\?/gu,
    "thread-id helper use", feature);
  return requireRspackBinding(source, requireName, `${read.groups.alias}.${read.groups.key}`, feature);
}

function rspackExecutionPreamble({ storeId, bindingId, readKey, writeKey, listenerKey }, inline = false,
  requireName = "r", threadIdHelper = "o.JXB") {
  return "function codexLinuxNativeToolError(message){return{contentItems:[{type:\"inputText\",text:message}],success:!1}}\n" +
    "function codexLinuxNativeToolJson(value){return{contentItems:[{type:\"inputText\",text:JSON.stringify(value)}],success:!0}}\n" +
    `function codexLinuxPcStoreGet(key,fallback){return ${requireName}("${storeId}").${readKey}(key,fallback)}\n` +
    `function codexLinuxPcStoreSet(key,value){return ${requireName}("${storeId}").${writeKey}(key,value)}\n` +
    `function codexLinuxPcThreadId(value){return(0,${threadIdHelper})(value)}\n` +
    `function codexLinuxPcBindingListener(listener){return ${requireName}("${bindingId}").${listenerKey}(listener)}\n` +
    RSPACK_RUNTIME +
    (inline
      ? '\nasync function codexLinuxNativeCreatedThreadsPoll({scope,threadId,hostId,timeoutMs=0}){let value=await codexLinuxNativeWaitThreads({scope,targets:[{threadId,hostId}],timeoutMs}),poll=Array.isArray(value?.polls)?value.polls[0]:null;if(poll==null)throw Error("Native child metadata is unavailable");return{poll}}\n' + RSPACK_INLINE_RECEIPT_SOURCE
      : "\nasync function codexLinuxNativeCreatedThreadsPoll({scope,threadId,hostId,timeoutMs=0}){let response=await at({scope,argumentsValue:{targets:[{threadId,hostId}],timeoutMs},sourceHostId:hostId,sourceThreadId:null});if(response?.success===false)throw Error(\"Native child metadata read failed\");let text=response?.contentItems?.find(item=>item.type===\"inputText\")?.text;if(typeof text!==\"string\")throw Error(\"Native child metadata response is missing\");let value=JSON.parse(text),poll=Array.isArray(value.polls)?value.polls[0]:null;if(poll==null)throw Error(\"Native child metadata is unavailable\");return{poll}}\n");
}

// The locals behind the imported exports must keep the persisted
// store, atom-family and listener shapes the runtime relies on.
function assertSharedPrimitive(shared, local, kind) {
  const name = escapeRegExp(local);
  const shapes = {
    reader: new RegExp(`function ${name}\\(e,t\\)\\{return typeof window>\`u\`\\?t:\\(([\\w$]+)\\(\\),([\\w$]+)\\.has\\(e\\)\\?\\2\\.get\\(e\\):t\\)\\}`, "gu"),
    writer: new RegExp(`function ${name}\\(e,t\\)\\{[\\w$]+\\(\\),[\\w$]+\\(e\\),[\\w$]+\\(e,t,!0\\)\\}`, "gu"),
    atom: new RegExp(`[,;]${name}=[\\w$]+\\([\\w$]+,e=>null\\)`, "gu"),
    listener: new RegExp(`function ${name}\\(e\\)\\{return ([\\w$]+)\\.add\\(e\\),\\(\\)=>\\{\\1\\.delete\\(e\\)\\}\\}`, "gu"),
    identity: new RegExp(`function ${name}\\(e\\)\\{return e\\}`, "gu"),
  };
  if ([...shared.source.matchAll(shapes[kind])].length !== 1) {
    throw nativeChunkError(SPLIT_FEATURE, `app-shared ${kind} ${local} changed shape`);
  }
}

function splitParentChildState(chunks) {
  const initialMarkers = count(chunks.tools.source, MARKER);
  const executionMarkers = count(chunks.execution.source, MARKER);
  if (initialMarkers === 0 && executionMarkers === 0) return "current";
  if (initialMarkers === 1 && executionMarkers === 1 &&
      count(chunks.tools.source, "codexLinuxNativeCreatedThreadsToolDefinition()].map") === 1 &&
      count(chunks.execution.source, "case `get_created_threads`:") === 1 &&
      count(chunks.execution.source, "codexLinuxRecordNativeCreatedThread({scope:e,sourceHostId:") === 1 &&
      count(chunks.execution.source, "codexLinuxUpdateNativeCreatedThreadCursors({sourceHostId:") === 1 &&
      CURRENT_SHARED_IMPORTS.every(([exportName, alias]) =>
        count(chunks.execution.source, `${exportName} as ${alias}}`) +
        count(chunks.execution.source, `${exportName} as ${alias},`) === 1)) return "patched";
  return "drifted";
}

// Resolve minifier-owned names from the tool list and dispatcher contracts.
// All generated edits still have to match exactly once in the same module.
function inlineParentContracts(chunks, patched = false) {
  const feature = SPLIT_FEATURE;
  const initial = chunks.tools.source;
  const execution = chunks.execution.source;
  // The app-tool list is the array returned by the signed list builder, found
  // through its named availability options rather than minified members.
  const list = uniqueMatch(initial, new RegExp(RSPACK_INLINE_TOOL_LIST_SIGNATURE, "gu"),
    "inline app-tool list", feature);
  const listClose = findMatchingBrace(initial, list.index + list[0].length - 1);
  const listBody = listClose < list.index ? "" : initial.slice(list.index, listClose + 1);
  const toolList = listBody.replace(",codexLinuxNativeCreatedThreadsToolDefinition()]}", "]}");
  if (!toolList.startsWith(`${list[0]}return[`) || !toolList.endsWith("]}")) {
    throw nativeChunkError(feature, "inline app-tool list shape changed");
  }
  const patchedToolList = `${toolList.slice(0, -2)},codexLinuxNativeCreatedThreadsToolDefinition()]}`;
  // Signed 26.1209 hands the dispatcher the tool params directly: the first
  // argument binds `params` instead of a `serverRequest` envelope, and the
  // thread id is destructured straight off that params binding.
  const dispatcher = uniqueMatch(execution, /async function (?<fn>[\w$]+)\((?<request>[\w$]+),\{onToolResult:[^}]+\}\)\{let (?<result>[\w$]+),\{scope:(?<scope>[\w$]+),params:(?<args>[\w$]+),hostId:(?<host>[\w$]+),queryClient:[\w$]+,signal:(?<signal>[\w$]+),transport:[\w$]+,callerSource:[^}]+\}=\k<request>,\{threadId:(?<thread>[\w$]+)\}=\k<args>/gu, "native dispatcher signature", feature);
  const exported = uniqueMatch(execution, /executeDynamicToolCallRequest:\(\)=>(?<fn>[\w$]+)/gu, "native dispatcher export", feature);
  if (exported.groups.fn !== dispatcher.groups.fn) throw nativeChunkError(feature, "native dispatcher export and signature disagree");
  const dispatch = uniqueMatch(execution, /case (?<ns>[\w$]+)\.(?<tool>[\w$]+):case \k<ns>\.(?<other>[\w$]+):\{let (?<parent>[\w$]+),(?<root>[\w$]+);[^]{0,2000}?;let (?<context>[\w$]+)=\{scope:(?<scope>[\w$]+),verifyWorkMutation:[\w$]+,parentTurnId:\k<parent>,rootTurnId:\k<root>,argumentsValue:(?<args>[\w$]+)\.arguments,sourceHostId:(?<host>[\w$]+),sourceThreadId:(?<thread>[\w$]+)\};(?<result>[\w$]+)=/gu, "native dispatcher case", feature);
  if (dispatch.groups.result !== dispatcher.groups.result) throw nativeChunkError(feature, "native dispatcher result binding changed");
  const createContext = uniqueMatch(execution, /(?:async )?function\(\{scope:e,argumentsValue:t,parentTurnId:r,rootTurnId:[\w$]+,getAvailableModels:[\w$]+,signal:[\w$]+,sourceHostId:(?<host>[\w$]+)(?:=[\w$.]+)?,sourceThreadId:(?<thread>[\w$]+)(?:,[^}]+)?\}\)\{/gu, "native creation context", feature);
  const creation = uniqueMatch(execution, patched ? RSPACK_INLINE_PATCHED_CREATION : RSPACK_INLINE_CREATION,
    "native creation result", feature);
  const { create, patchedCreate } = inlineCreationForms(creation.groups, createContext.groups);
  if (creation[0] !== (patched ? patchedCreate : create)) throw nativeChunkError(feature, "native creation result shape changed");
  const waitContext = uniqueMatch(execution, /(?:async )?function\(\{scope:e,argumentsValue:t,signal:r,sourceHostId:(?<host>[\w$]+),sourceThreadId:(?<thread>[\w$]+)\}\)\{/gu, "native wait context", feature);
  const waitResult = uniqueMatch(execution, patched ? RSPACK_INLINE_PATCHED_WAIT_RESULT : RSPACK_INLINE_WAIT_RESULT,
    "native wait call", feature);
  const { wait, patchedWait } = inlineWaitForms(waitResult.groups, waitContext.groups);
  const caseAnchor = dispatch[0];
  const { result, scope, args, signal, host, thread } = dispatcher.groups;
  const patchedCase = `case "get_created_threads":${result}=await codexLinuxGetNativeCreatedThreads({scope:${scope},argumentsValue:${args}.arguments,signal:${signal},sourceHostId:${host},sourceThreadId:${thread}});break;${caseAnchor}`;
  const createEnd = findMatchingBrace(execution, createContext.index + createContext[0].length - 1);
  const createBody = execution.slice(createContext.index, createEnd + 1);
  const waitEnd = findMatchingBrace(execution, waitContext.index + waitContext[0].length - 1);
  const waitBody = execution.slice(waitContext.index, waitEnd + 1);
  if (createEnd < createContext.index || count(createBody, patched ? patchedCreate : create) !== 1 ||
      count(createBody, `sourceHostId:${createContext.groups.host},sourceThreadId:${createContext.groups.thread},target:`) !== 1 ||
      waitEnd < waitContext.index || count(waitBody, patched ? patchedWait : wait) !== 1) {
    throw nativeChunkError(feature, "native creation or wait context changed");
  }
  return { toolList, patchedToolList, create, patchedCreate, wait, patchedWait, caseAnchor, patchedCase };
}

function rspackParentChildState(chunks) {
  const initialMarkers = count(chunks.tools.source, MARKER);
  const executionMarkers = count(chunks.execution.source, MARKER);
  if (initialMarkers === 0 && executionMarkers === 0) return "current";
  const old =
      count(chunks.tools.source, "codexLinuxNativeCreatedThreadsToolDefinition()].map") === 1 &&
      count(chunks.execution.source, "case \"get_created_threads\":ee=await codexLinuxGetNativeCreatedThreads") === 1 &&
      count(chunks.execution.source, "codexLinuxRecordNativeCreatedThread({scope:e,sourceHostId:s") === 1 &&
      count(chunks.execution.source, "codexLinuxUpdateNativeCreatedThreadCursors({sourceHostId:E") === 1 &&
      count(chunks.execution.source, "function codexLinuxPcStoreGet(") === 1 &&
      count(chunks.execution.source, "function codexLinuxPcBindingListener(") === 1;
  let contract;
  try { contract = inlineParentContracts(chunks, true); } catch { /* A partial patch is drifted. */ }
  let persistence;
  let requireName;
  try {
    persistence = rspackPersistenceOwners(chunks.persistence?.source ?? chunks.tools.source, SPLIT_FEATURE);
    requireName = rspackModuleAtAnchor(chunks.execution.source, "executeDynamicToolCallRequest:()=>", SPLIT_FEATURE).runtime;
  } catch { /* A changed binding is drifted. */ }
  const inline = contract != null && count(chunks.tools.source, contract.patchedToolList) === 1 &&
      count(chunks.execution.source, contract.patchedCase) === 1 &&
      count(chunks.execution.source, contract.patchedCreate) === 1 &&
      count(chunks.execution.source, contract.patchedWait) === 1 &&
      count(chunks.execution.source, INLINE_WAIT_MARKER) === 1 &&
      persistence != null &&
      count(chunks.execution.source, `function codexLinuxPcStoreGet(key,fallback){return ${requireName}("${persistence.storeId}").${persistence.readKey}(key,fallback)}`) === 1 &&
      count(chunks.execution.source, `function codexLinuxPcStoreSet(key,value){return ${requireName}("${persistence.storeId}").${persistence.writeKey}(key,value)}`) === 1 &&
      count(chunks.execution.source, `function codexLinuxPcBindingListener(listener){return ${requireName}("${persistence.bindingId}").${persistence.listenerKey}(listener)}`) === 1;
  if (initialMarkers === 1 && executionMarkers === 1 && Number(old) + Number(inline) === 1) return "patched";
  return "drifted";
}

function buildRspackParentChildPatch(chunks) {
  const state = rspackParentChildState(chunks);
  if (state === "patched") {
    if (count(chunks.execution.source, INLINE_WAIT_MARKER) === 1) ensureRspackInlineWait(chunks.execution.source, SPLIT_FEATURE);
    return null;
  }
  if (state !== "current") throw nativeChunkError(SPLIT_FEATURE, "partial or duplicated Rspack patch state");

  const persistenceOwners = rspackPersistenceOwners(chunks.persistence?.source ?? chunks.tools.source, SPLIT_FEATURE);
  const inline = RSPACK_INLINE_TOOL_LIST_SIGNATURE.test(chunks.tools.source);
  if (inline) return buildRspackInlineParentChildPatch(chunks, persistenceOwners);
  rspackModuleAtAnchor(chunks.tools.source, RSPACK_TOOL_LIST_ANCHOR, SPLIT_FEATURE);
  const executionOwners = [
    RSPACK_CREATE_RESULT_ANCHOR,
    RSPACK_WAIT_ANCHOR,
    RSPACK_DISPATCH_ANCHOR,
    "async function at({scope:e,argumentsValue:t,signal:r,sourceHostId:a,sourceThreadId:i}){",
  ].map((anchor) => rspackModuleAtAnchor(chunks.execution.source, anchor, SPLIT_FEATURE));
  if (executionOwners.some(({ id }) => id !== executionOwners[0].id) ||
      count(chunks.execution.source, RSPACK_CREATE_RESULT_ANCHOR) !== 1 ||
      count(chunks.execution.source, RSPACK_WAIT_ANCHOR) !== 1 ||
      count(chunks.execution.source, "async function at({scope:e,argumentsValue:t,signal:r,sourceHostId:a,sourceThreadId:i}){") !== 1) {
    throw nativeChunkError(SPLIT_FEATURE, "Rspack execution owner or native wait/read helper changed");
  }

  let initial = addRspackModulePreamble(
    chunks.tools.source,
    RSPACK_TOOL_LIST_ANCHOR,
    `${CURRENT_DEFINITION_SOURCE}\n`,
    SPLIT_FEATURE,
  );
  initial = replaceUnique(initial, [[
    RSPACK_TOOL_LIST_ANCHOR,
    RSPACK_TOOL_LIST_ANCHOR.replace(
      "eP.yv].map(",
      "eP.yv,codexLinuxNativeCreatedThreadsToolDefinition()].map(",
    ),
  ]], "Rspack app-tool list", SPLIT_FEATURE);

  let execution = addRspackModulePreamble(
    chunks.execution.source,
    RSPACK_DISPATCH_ANCHOR,
    rspackExecutionPreamble(persistenceOwners),
    SPLIT_FEATURE,
  );
  execution = replaceUnique(execution, [
    [RSPACK_CREATE_RESULT_ANCHOR,
      "let codexLinuxCreatedThread=\"worktree-queued\"===p.kind?{clientThreadId:p.clientThreadId,hostId:u}:{...(\"created\"===p.result.status&&\"accepted\"===p.result.firstTurn.status?{threadId:p.result.conversationId,projectlessOutputDirectory:p.projectlessOutputDirectory}:p.result),hostId:u};return ao(await codexLinuxRecordNativeCreatedThread({scope:e,sourceHostId:s,sourceThreadId:l,result:codexLinuxCreatedThread}))"],
    [RSPACK_WAIT_ANCHOR,
      `${RSPACK_WAIT_ANCHOR},codexLinuxUpdateNativeCreatedThreadCursors({sourceHostId:E,sourceThreadId:en,waitResult:ee})`],
    [RSPACK_DISPATCH_ANCHOR,
      `case "get_created_threads":ee=await codexLinuxGetNativeCreatedThreads({scope:e,argumentsValue:er.arguments,signal:V,sourceHostId:E,sourceThreadId:en});break;${RSPACK_DISPATCH_ANCHOR}`],
  ], "Rspack execution", SPLIT_FEATURE);

  const patched = new Map([[chunks.tools.name, initial], [chunks.execution.name, execution]]);
  const readback = {
    ...chunks,
    tools: { ...chunks.tools, source: initial },
    execution: { ...chunks.execution, source: execution },
  };
  if (rspackParentChildState(readback) !== "patched") {
    throw nativeChunkError(SPLIT_FEATURE, "patched Rspack chunks failed readback");
  }
  return patched;
}

function buildRspackInlineParentChildPatch(chunks, persistenceOwners) {
  const feature = SPLIT_FEATURE;
  const execution = ensureRspackInlineWait(chunks.execution.source, feature);
  const contract = inlineParentContracts({ ...chunks, execution: { ...chunks.execution, source: execution } });
  rspackModuleAtAnchor(chunks.tools.source, contract.toolList, feature);
  const owners = [contract.create, contract.caseAnchor, contract.wait, "executeDynamicToolCallRequest:()=>"]
    .map(anchor => rspackModuleAtAnchor(execution, anchor, feature));
  const ownerModules = rspackModules(execution).filter((module) => module.id === owners[0].id);
  if (ownerModules.length !== 1) throw nativeChunkError(feature, "inline native task module is missing or ambiguous");
  const ownerSource = ownerModules[0].body;
  const requireName = owners[0].runtime;
  const threadIdHelper = rspackThreadIdHelper(ownerSource, requireName, feature);
  if (owners.some(owner => owner.id !== owners[0].id)) {
    throw nativeChunkError(feature, "inline native task owners changed");
  }
  let initial = addRspackModulePreamble(chunks.tools.source, contract.toolList, `${CURRENT_DEFINITION_SOURCE}\n`, feature);
  initial = replaceUnique(initial, [[contract.toolList, contract.patchedToolList]],
  "inline app-tool list", feature);
  let patchedExecution = addRspackModulePreamble(execution, contract.caseAnchor,
    rspackExecutionPreamble(persistenceOwners, true, requireName, threadIdHelper), feature);
  patchedExecution = replaceUnique(patchedExecution, [
    [contract.create, contract.patchedCreate],
    [contract.wait, contract.patchedWait],
    [contract.caseAnchor, contract.patchedCase],
  ], "inline native task execution", feature);
  const readback = { ...chunks, tools: { ...chunks.tools, source: initial },
    execution: { ...chunks.execution, source: patchedExecution } };
  if (rspackParentChildState(readback) !== "patched") throw nativeChunkError(feature, "inline patched chunks failed readback");
  return new Map([[chunks.tools.name, initial], [chunks.execution.name, patchedExecution]]);
}

// Builds the patched app-initial and execution sources without writing them.
function buildSplitParentChildPatch(chunks) {
  if (chunks.layout === "rspack") return buildRspackParentChildPatch(chunks);
  const state = splitParentChildState(chunks);
  if (state === "patched") return null;
  if (state !== "current") throw nativeChunkError(SPLIT_FEATURE, "partial or duplicated patch state");
  const execution = chunks.execution.source;
  if (count(execution, CURRENT_POLLER_ANCHOR) !== 1 ||
      count(execution, "}from\"./app-shared-") !== 1 ||
      moduleExports(execution)?.exported.get("executeDynamicToolCallRequest") !== "Om" ||
      execution.indexOf(CURRENT_DISPATCH_ANCHOR) < execution.indexOf("async function Om(")) {
    throw nativeChunkError(SPLIT_FEATURE, "execution poller or dispatcher identity changed");
  }
  const toolFunction = chunks.tools.source.indexOf(CURRENT_TOOL_FUNCTION_ANCHOR);
  const toolList = chunks.tools.source.indexOf(CURRENT_TOOL_LIST_ANCHOR);
  if (toolFunction === -1 || toolList < toolFunction ||
      chunks.tools.source.indexOf("function ", toolFunction + 1) < toolList) {
    throw nativeChunkError(SPLIT_FEATURE, "app-tool list is not owned by its list builder");
  }
  for (const [exportName, , kind, role] of CURRENT_SHARED_IMPORTS) {
    assertSharedPrimitive(chunks[role], exportedLocal(chunks[role], exportName, SPLIT_FEATURE), kind);
  }
  const initial = replaceUnique(chunks.tools.source, CURRENT_INITIAL_EDITS, "app-initial", SPLIT_FEATURE);
  let aliased = execution;
  for (const role of ["initial", "shared"]) {
    aliased = addImportAliases(aliased, chunks[role], CURRENT_SHARED_IMPORTS
      .filter((entry) => entry[3] === role).map(([name, alias]) => [name, alias]), SPLIT_FEATURE);
  }
  const patchedExecution = replaceUnique(aliased, CURRENT_EXECUTION_EDITS, "execution", SPLIT_FEATURE);
  const patched = new Map([[chunks.tools.name, initial], [chunks.execution.name, patchedExecution]]);
  const readback = { ...chunks,
    tools: { ...chunks.tools, source: initial },
    execution: { ...chunks.execution, source: patchedExecution } };
  if (splitParentChildState(readback) !== "patched") {
    throw nativeChunkError(SPLIT_FEATURE, "patched chunks failed readback");
  }
  return patched;
}

// Extracted-app entry point for the signed split and Rspack layouts.
function patchNativeParentChildRelationshipsAssets(extractedDir) {
  let chunks;
  let patched;
  try {
    chunks = readNativeChunks(extractedDir, SPLIT_FEATURE);
    patched = buildSplitParentChildPatch(chunks);
  } catch (error) {
    recordStrategy("native-parent-child-relationships", "none");
    throw error;
  }
  if (patched == null) {
    // The split-chunk state function re-derived the patched layout, so this is
    // the patcher's own output rather than upstream drift.
    recordStrategy("native-parent-child-relationships", "already-applied");
    return { matched: 3, changed: 0 };
  }
  const written = commitNativeChunks([chunks.tools, chunks.execution], patched, SPLIT_FEATURE);
  recordStrategy("native-parent-child-relationships", "upstream");
  return { matched: 3, changed: written.length, assets: written };
}

module.exports = {
  CURRENT_CREATE_RESULT_ANCHOR,
  CURRENT_DISPATCH_ANCHOR,
  CURRENT_HELPER_ANCHOR,
  CURRENT_TOOL_FUNCTION_ANCHOR,
  CURRENT_TOOL_LIST_ANCHOR,
  CURRENT_WAIT_RESULT_ANCHOR,
  MARKER,
  buildSplitParentChildPatch,
  nativeChunkSupport,
  patchNativeParentChildRelationshipsAssets,
  readNativeChunks,
};

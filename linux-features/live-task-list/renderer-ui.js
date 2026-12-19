"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  createWebviewAssetEdits,
  stageCodexRequestWebviewAsset,
  listWebviewScriptAssets,
} = require("../../scripts/patches/lib/assets.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { buildTaskListViewModule } = require("./task-view.js");
const { taskListToolbarFactory } = require("./toolbar.js");
const { createDraftReminders } = require("./draft-reminders.js");
const defaultReminders = require("./default-reminders.json");
const { patchTaskHeader } = require("./toolbar-patch.js");
const { hasLocalPageAnchor } = require("../../scripts/patches/lib/rspack-local-toolbar.js");
const { ROUTES } = require("./main-bridge.js");

const NOTIFY_TAP_MARKER = "codexLinuxLiveTaskListNotifyTapV1";
const RENDERER_MARKER = "codexLinuxLiveTaskListViewV1";

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

function applyTaskListNotificationTapSource(source) {
  const existingCount = countOccurrences(source, NOTIFY_TAP_MARKER);
  if (existingCount === 1) return { source, changed: 0, matched: 1 };
  if (existingCount > 1) return { source, changed: 0, matched: 0, reason: "duplicate task-list notification tap marker" };

  const pattern = /if\(["'`]mcp-notification["'`]===([A-Za-z_$][\w$]*)\.type\)return void\(([A-Za-z_$][\w$]*)=>\s*\{/gu;
  const found = [...source.matchAll(pattern)];
  if (found.length === 0) {
    return { source, changed: 0, matched: 0, reason: "notification tap anchor unavailable" };
  }
  if (found.length !== 1) {
    return { source, changed: 0, matched: found.length, reason: "notification tap anchor is not unique" };
  }
  const match = found[0];
  const argName = match[2];
  const insertAt = match.index + match[0].length;
  const tap = `/*${NOTIFY_TAP_MARKER}*/try{globalThis.__codexLinuxLiveTaskListNotifyV1?.(${argName})}catch{};`;
  const patched = source.slice(0, insertAt) + tap + source.slice(insertAt);
  if (countOccurrences(patched, NOTIFY_TAP_MARKER) !== 1 || patchBreaksJavaScriptSyntax(source, patched)) {
    return { source, changed: 0, matched: 1, reason: "patched notification tap failed validation" };
  }
  return { source: patched, changed: 1, matched: 1 };
}

function collectReactImportsFromSource(source, found) {
  if (!source.includes(".useEffect") || !source.includes(".useState")) return;
  if (!source.includes("__webpack_modules__={")) return;
  for (const mod of rspackModules(source)) {
    if (!mod.body.includes(".useEffect") || !mod.body.includes(".useState")) continue;
    const reqParam = mod.params[2];
    if (!reqParam) continue;
    const importPattern = new RegExp(
      `\\b([A-Za-z_$][\\w$]*)=${escapeRegExp(reqParam)}\\("([^"]+)"\\)`,
      "g",
    );
    for (const match of mod.body.matchAll(importPattern)) {
      const alias = match[1];
      if (mod.body.includes(`${alias}.useEffect`) && mod.body.includes(`${alias}.useState`) &&
          (mod.body.includes(`${alias}.useRef`) || source.includes(`${alias}.useRef`))) {
        found.add(match[2]);
      }
    }
  }
}

function findReactWebviewModuleId(extractedDir, priorityAssets = []) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const allAssets = listWebviewScriptAssets(extractedDir);
  const prioritySet = new Set(priorityAssets);
  const found = new Set();
  for (const name of priorityAssets) {
    if (!allAssets.includes(name)) continue;
    collectReactImportsFromSource(fs.readFileSync(path.join(assetsDir, name), "utf8"), found);
    if (found.size === 1) return [...found][0];
  }
  const restSmallFirst = allAssets
    .filter((name) => !prioritySet.has(name))
    .sort((a, b) => fs.statSync(path.join(assetsDir, a)).size - fs.statSync(path.join(assetsDir, b)).size);
  for (const name of restSmallFirst) {
    collectReactImportsFromSource(fs.readFileSync(path.join(assetsDir, name), "utf8"), found);
    if (found.size === 1) return [...found][0];
  }
  return null;
}

function buildRendererRuntimeSource({
  jsxRuntimeExpr,
  reactRequireExpr,
  requestSpec,
  requireExpr,
  readRoute,
  remindersReadRoute,
  remindersMutateRoute,
}) {
  const reqExpr = requireExpr || "null";
  return `/*${RENDERER_MARKER}*/` +
    `function codexLinuxLiveTaskListGetJsxRuntime(){return ${jsxRuntimeExpr}}` +
    `function codexLinuxLiveTaskListGetReact(){` +
    `if(typeof globalThis.__codexLinuxLiveTaskListReactV1==="object"&&globalThis.__codexLinuxLiveTaskListReactV1)return globalThis.__codexLinuxLiveTaskListReactV1;` +
    `return ${reactRequireExpr}` +
    `}` +
    buildTaskListViewModule.toString() +
    `;var codexLinuxLiveTaskListViewMod=null;` +
    `function codexLinuxLiveTaskListGetViewMod(){return codexLinuxLiveTaskListViewMod||(codexLinuxLiveTaskListViewMod=buildTaskListViewModule())}` +
    `function codexLinuxLiveTaskListEnsureNotifyBus(){` +
    `const subs=(globalThis.__codexLinuxLiveTaskListSubscribersV1||=new Set);` +
    `globalThis.__codexLinuxLiveTaskListNotifyV1=function(n){for(const fn of[...subs]){try{fn(n)}catch{}}};` +
    `return fn=>{subs.add(fn);return()=>{subs.delete(fn)}}` +
    `}` +
    `function codexLinuxLiveTaskListPerfParams(){` +
    `const mod=codexLinuxLiveTaskListGetViewMod();` +
    `const p=mod&&typeof mod.liveTaskListPerf==="function"?mod.liveTaskListPerf():null;` +
    `return p&&typeof p==="object"?{...p}:null;` +
    `}` +
    `async function codexLinuxLiveTaskListFetchPage(params){` +
    `const route=${JSON.stringify(readRoute)};` +
    `if(typeof globalThis.__codexLinuxLiveTaskListHostRequestV1==="function"){` +
    `return globalThis.__codexLinuxLiveTaskListHostRequestV1(route,{params:{threadId:params.threadId,offset:params.offset,limit:params.limit,perf:codexLinuxLiveTaskListPerfParams()},signal:params.signal})` +
    `}` +
    `const spec=${JSON.stringify(requestSpec)};const req=${reqExpr};` +
    `if(!spec||typeof req!=="function"){const e=new Error("Desktop host task-list request bridge unavailable.");e.code="request_unavailable";throw e}` +
    `if(typeof req.e==="function")await req.e(spec.chunkId);` +
    `const mod=req(spec.moduleId);const post=mod&&mod[spec.exportName];` +
    `if(typeof post!=="function"){const e=new Error("Desktop host request export unavailable.");e.code="request_unavailable";throw e}` +
    `return post(route,{params:{threadId:params.threadId,offset:params.offset,limit:params.limit,perf:codexLinuxLiveTaskListPerfParams()},signal:params.signal})` +
    `}` +
    `async function codexLinuxLiveTaskListFetchReminders(params){` +
    `const route=${JSON.stringify(remindersReadRoute)};` +
    `if(typeof globalThis.__codexLinuxLiveTaskListHostRequestV1==="function"){` +
    `return globalThis.__codexLinuxLiveTaskListHostRequestV1(route,{params:{threadId:params.threadId,offset:params.offset,limit:params.limit},signal:params.signal})` +
    `}` +
    `const spec=${JSON.stringify(requestSpec)};const req=${reqExpr};` +
    `if(!spec||typeof req!=="function"){const e=new Error("Desktop host task-list request bridge unavailable.");e.code="request_unavailable";throw e}` +
    `if(typeof req.e==="function")await req.e(spec.chunkId);` +
    `const mod=req(spec.moduleId);const post=mod&&mod[spec.exportName];` +
    `if(typeof post!=="function"){const e=new Error("Desktop host request export unavailable.");e.code="request_unavailable";throw e}` +
    `return post(route,{params:{threadId:params.threadId,offset:params.offset,limit:params.limit},signal:params.signal})` +
    `}` +
    `async function codexLinuxLiveTaskListMutateReminders(params){` +
    `const route=${JSON.stringify(remindersMutateRoute)};` +
    `if(typeof globalThis.__codexLinuxLiveTaskListHostRequestV1==="function"){` +
    `return globalThis.__codexLinuxLiveTaskListHostRequestV1(route,{params:{threadId:params.threadId,input:params.input}})` +
    `}` +
    `const spec=${JSON.stringify(requestSpec)};const req=${reqExpr};` +
    `if(!spec||typeof req!=="function"){const e=new Error("Desktop host task-list request bridge unavailable.");e.code="request_unavailable";throw e}` +
    `if(typeof req.e==="function")await req.e(spec.chunkId);` +
    `const mod=req(spec.moduleId);const post=mod&&mod[spec.exportName];` +
    `if(typeof post!=="function"){const e=new Error("Desktop host request export unavailable.");e.code="request_unavailable";throw e}` +
    `return post(route,{params:{threadId:params.threadId,input:params.input}})` +
    `}` +
    // Every view of one chat shows the same current host snapshot. Share its
    // controller so a long chat does not reread the same list once per view on
    // every notification or window focus.
    `function codexLinuxLiveTaskListAcquireController(threadId,onState){` +
    `const registry=(globalThis.__codexLinuxLiveTaskListControllersV1||=new Map);` +
    `const idle=(globalThis.__codexLinuxLiveTaskListIdleControllerV1||={current:null});` +
    `const key=threadId||"";let entry=registry.get(key),fresh=!1;` +
    `if(!entry&&idle.current&&idle.current.key===key){` +
    `entry=idle.current.entry;clearTimeout(idle.current.timer);idle.current=null;registry.set(key,entry);` +
    `if(typeof window!=="undefined"&&typeof window.addEventListener==="function")window.addEventListener("focus",entry.onFocus);` +
    `if(entry.controller){if(typeof entry.controller.resume==="function")entry.controller.resume();else if(typeof entry.controller.refresh==="function")entry.controller.refresh({clearBeforeLoad:!1})}` +
    `}` +
    `if(!entry){` +
    `if(idle.current){clearTimeout(idle.current.timer);idle.current.entry.controller.dispose();idle.current=null}` +
    `fresh=!0;entry={listeners:new Set,controller:null,onFocus:null,uiState:{threadId:threadId,groups:{},scrollTop:0}};` +
    `const current=entry;const mod=codexLinuxLiveTaskListGetViewMod();` +
    `current.controller=mod.createLiveTaskListController({threadId,fetchPage:codexLinuxLiveTaskListFetchPage,` +
    `fetchReminders:typeof codexLinuxLiveTaskListFetchReminders==="function"?codexLinuxLiveTaskListFetchReminders:undefined,` +
    `mutateReminders:typeof codexLinuxLiveTaskListMutateReminders==="function"?codexLinuxLiveTaskListMutateReminders:undefined,` +
    `subscribeNotifications:codexLinuxLiveTaskListEnsureNotifyBus(),` +
    `onStateChange:next=>{for(const fn of[...current.listeners])try{fn(next)}catch{}}});` +
    `current.onFocus=()=>{if(typeof document!=="undefined"&&document.hidden)return;current.controller.refresh({})};` +
    `registry.set(key,current);` +
    `}` +
    `entry.listeners.add(onState);` +
    `if(fresh){` +
    `if(typeof window!=="undefined"&&typeof window.addEventListener==="function")window.addEventListener("focus",entry.onFocus);` +
    `entry.controller.start()` +
    `}else onState(entry.controller.getState());` +
    `let released=!1;return{controller:entry.controller,uiState:entry.uiState,release:()=>{` +
    `if(released)return;released=!0;entry.listeners.delete(onState);` +
    `if(entry.listeners.size===0&&registry.get(key)===entry){` +
    `registry.delete(key);` +
    `if(typeof window!=="undefined"&&typeof window.removeEventListener==="function")window.removeEventListener("focus",entry.onFocus);` +
    `if(entry.controller&&typeof entry.controller.stop==="function")entry.controller.stop();` +
    `const idleMs=typeof globalThis.__codexLinuxLiveTaskListIdleMsV1==="number"?globalThis.__codexLinuxLiveTaskListIdleMsV1:300000;` +
    `if(idle.current){clearTimeout(idle.current.timer);idle.current.entry.controller.dispose()}` +
    `const slot={key:key,entry:entry,timer:null};` +
    `slot.timer=setTimeout(()=>{if(idle.current===slot){idle.current=null;entry.controller.dispose()}},idleMs);` +
    `if(slot.timer&&typeof slot.timer.unref==="function")slot.timer.unref();` +
    `idle.current=slot;` +
    `}}}` +
    `}`;
}

function stageNotificationTap(extractedDir, pending) {
  const candidates = [];
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const source = pending.read(name);
    if (source.includes("mcp-notification") && (/["'`]mcp-notification["'`]===/.test(source) || source.includes(NOTIFY_TAP_MARKER))) {
      const result = applyTaskListNotificationTapSource(source);
      if (result.matched === 1) candidates.push({ name, source, result });
    }
  }
  if (candidates.length !== 1) {
    return { matched: candidates.length, changed: 0, reason: candidates.length ? "notification tap asset not unique" : "notification tap asset missing" };
  }
  const [{ name, source, result }] = candidates;
  if (result.reason) return { matched: 1, changed: 0, assetName: name, reason: result.reason };
  pending.stage(name, source, result.source);
  return { matched: 1, changed: result.changed, assetName: name };
}

function applyTaskListWebviewUiPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const pending = createWebviewAssetEdits(assetsDir);
  try {
    stageCodexRequestWebviewAsset(assetsDir, pending);
  } catch (error) {
    recordStrategy("live-task-list-renderer-ui", "none");
    return { matched: 0, changed: 0, reason: error instanceof Error ? error.message : String(error) };
  }

  const tap = stageNotificationTap(extractedDir, pending);
  if (tap.reason) {
    recordStrategy("live-task-list-renderer-ui", "none");
    return tap;
  }
  const changed = pending.commit();
  recordStrategy("live-task-list-renderer-ui", changed ? "upstream" : "already-applied");
  return { ...tap, changed, tapChanged: tap.changed };
}

function stageTaskListToolbarPatch(extractedDir, pending) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  let request;
  try { request = stageCodexRequestWebviewAsset(assetsDir, pending); }
  catch (error) { return { matched: 0, changed: 0, reason: error instanceof Error ? error.message : String(error) }; }
  const reactModuleId = findReactWebviewModuleId(extractedDir, [request.assetName]);
  if (!reactModuleId) return { matched: 0, changed: 0, reason: "React module id could not be uniquely resolved" };
  const requestSpec = { chunkId: request.chunkId, moduleId: request.moduleId, exportName: request.exportName };
  const candidates = [];
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const source = pending.read(name);
    if (!hasLocalPageAnchor(source) || !source.includes("onOpenSubagentsPanel") || !source.includes("__webpack_modules__={")) continue;
    for (const mod of rspackModules(source)) {
      if (hasLocalPageAnchor(mod.body) && mod.body.includes("onOpenSubagentsPanel")) candidates.push({ name, source, mod });
    }
  }
  // Several shell modules share the side-chat tab context and the subagents
  // callback. Only the page module renders the read-only preview with its
  // composer, so that proof selects the owner when several match.
  if (new Set(candidates.map(item => item.mod.id)).size > 1) {
    const pages = candidates.filter(item => /isReadOnly:[\w$]+,renderComposer:/.test(item.mod.body));
    if (pages.length) candidates.splice(0, candidates.length, ...pages);
  }
  if (!candidates.length || new Set(candidates.map(item => item.mod.id)).size !== 1)
    return { matched: candidates.length, changed: 0, reason: "task header module was not uniquely identified" };
  let changed = 0;
  for (const item of candidates) {
    const body = item.mod.body.slice(1, -1);
    const result = patchTaskHeader(body);
    if (!result) return { matched: candidates.length, changed: 0, reason: "task header anchor was not verified" };
    if (!result.changed) {
      if (!body.includes("codexLinuxTaskListHeaderRuntimeV1") ||
          !body.includes(`const spec=${JSON.stringify(requestSpec)};`) ||
          !body.includes("var CodexLinuxLiveTaskListToolbar=taskListToolbarFactory();"))
        return { matched: candidates.length, changed: 0, reason: "task header runtime was not verified" };
      continue;
    }
    const reqParam = item.mod.params[2];
    if (!reqParam || !result.jsx) return { matched: candidates.length, changed: 0, reason: "task header runtime was not identified" };
    const runtime = buildRendererRuntimeSource({ jsxRuntimeExpr: result.jsx,
      reactRequireExpr: `${reqParam}(${JSON.stringify(reactModuleId)})`, requestSpec,
      requireExpr: reqParam, readRoute: ROUTES.read,
      remindersReadRoute: ROUTES.remindersRead, remindersMutateRoute: ROUTES.remindersMutate }).replace(RENDERER_MARKER, "codexLinuxTaskListHeaderRuntimeV1");
    const toolbar = `;${taskListToolbarFactory.toString()};var CodexLinuxLiveTaskListToolbar=taskListToolbarFactory();`;
    const next = item.source.slice(0, item.mod.start) + "{" + result.source + ";" + runtime + toolbar + "}" + item.source.slice(item.mod.end);
    if (patchBreaksJavaScriptSyntax(item.source, next)) return { matched: candidates.length, changed: 0, reason: "task header patch failed syntax validation" };
    pending.stage(item.name, item.source, next);
    changed++;
  }
  return { matched: candidates.length, changed };
}

const DRAFT_HANDOFF_MARKER = "/*codexLinuxDraftReminderFirstSendV1*/";

// Index of the parenthesis closing the one at `openIndex`, or -1. Parameter
// lists contain no string literals, so only bracket nesting is tracked.
function matchingParenthesis(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") { depth--; if (depth === 0) return ch === ")" ? i : -1; }
  }
  return -1;
}

// Splits a parameter or argument list on the commas outside any brackets.
function splitTopLevel(text) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

// The current package keeps the conversation creation function and the submit
// handler in one module. The handler's startWithoutFirstTurn guard names the
// creation function, the handler awaits it once with every creation argument,
// and the creation function owns the afterConversationCreated callback. The
// draft transfer rides as one more creation argument and runs after the
// original callback only for a local conversation.
function patchDraftReminderFirstSend(source, requestSpec) {
  const candidates = rspackModules(source).filter(mod => mod.body.includes("handleSubmitLocal:async(") &&
    mod.body.includes("startWithoutFirstTurn") && mod.body.includes("artifactChatSubmitDiagnostics:"));
  if (candidates.length !== 1) return null;
  const { body, params, start, end } = candidates[0];
  const request = params[2];
  if (!request) return null;
  const hostRequest = "async({threadId,input})=>{" +
    "const override=globalThis.__codexLinuxLiveTaskListHostRequestV1;" +
    "const route=" + JSON.stringify(ROUTES.remindersMutate) + ";" +
    "if(typeof override==='function')return override(route,{params:{threadId,input}});" +
    "const spec=" + JSON.stringify(requestSpec) + ";" +
    "if(typeof " + request + ".e==='function')await " + request + ".e(spec.chunkId);" +
    "return " + request + "(spec.moduleId)[spec.exportName](route,{params:{threadId,input}})}";
  const capture = "const codexDraftReminderTransfer=globalThis.__codexLinuxLiveTaskListDraftV1?.capture?.();";
  if (body.includes(DRAFT_HANDOFF_MARKER)) {
    const complete = countOccurrences(body, DRAFT_HANDOFF_MARKER) === 1 &&
      body.includes("codexDraftReminderTransfer)=>{" + DRAFT_HANDOFF_MARKER) &&
      body.includes(capture) && body.includes(",codexDraftReminderTransfer)") &&
      body.includes(hostRequest);
    return complete ? source : null;
  }
  const entries = [...body.matchAll(/if\(([\w$]+)\.context\.startWithoutFirstTurn\)return ([\w$]+)=\1\.context,([\w$]+)=\1\.featureOverrides,([\w$]+)\(/g)]
    .map(match => match[4]);
  if (entries.length !== 1) return null;
  const entry = escapeRegExp(entries[0]);
  const headStarts = [...body.matchAll(new RegExp("(?<![\\w$])" + entry + "=async\\(", "g"))];
  if (headStarts.length !== 1) return null;
  const paramsOpen = headStarts[0].index + headStarts[0][0].length - 1;
  const paramsClose = matchingParenthesis(body, paramsOpen);
  if (paramsClose < 0 || body.slice(paramsClose, paramsClose + 4) !== ")=>{") return null;
  const creationParams = body.slice(paramsOpen + 1, paramsClose);
  const from = paramsClose + 4;
  const creationClose = findMatchingBrace(body, from - 1);
  if (creationClose < 0) return null;
  // The submit handler destructures an options object with a default, so its
  // parameter list is scanned to its closing parenthesis.
  const submitHeads = [...body.matchAll(/handleSubmitLocal:async\(/g)];
  if (submitHeads.length !== 1 || submitHeads[0].index < from) return null;
  const submitParamsOpen = submitHeads[0].index + submitHeads[0][0].length - 1;
  const submitParamsClose = matchingParenthesis(body, submitParamsOpen);
  if (submitParamsClose < 0 || body.slice(submitParamsClose, submitParamsClose + 4) !== ")=>{") return null;
  const submitStart = submitParamsClose + 4;
  // The arm must already fill every creation parameter and pass the account
  // assertion in its trailing options object.
  const arms = [...body.slice(submitStart).matchAll(new RegExp("(?<![\\w$])[\\w$]+=await " + entry + "\\(", "g"))];
  if (arms.length !== 1) return null;
  const armOpen = submitStart + arms[0].index + arms[0][0].length - 1;
  const armClose = matchingParenthesis(body, armOpen);
  if (armClose < 0) return null;
  const submitArgs = splitTopLevel(body.slice(armOpen + 1, armClose));
  if (submitArgs.length !== splitTopLevel(creationParams).length ||
      submitArgs[submitArgs.length - 2] !== "void 0" ||
      !/^\{isCurrentAccount:[\w$.]+(?:,[^{}]*)?\}$/.test(submitArgs[submitArgs.length - 1])) return null;
  const creation = body.slice(from, creationClose);
  const callbacks = [...creation.matchAll(/artifactChatSubmitDiagnostics:[\w$]+\.artifactChatSubmitDiagnostics,afterConversationCreated:(\(?null==[\w$]+\|\|null==[\w$]+\?void 0:[\w$]+=>\{[^{}]+,([\w$]+(?:\.threadCreationHostId)?)\)\)\}?\)?),onMessageAdded:/g)];
  if (callbacks.length !== 1) return null;
  const [anchor, callback, hostTarget] = callbacks[0];
  let hostExpr;
  if (hostTarget.endsWith(".threadCreationHostId")) {
    hostExpr = hostTarget;
  } else {
    const binding = new RegExp(`(?:^|[;,])\\{[^{}]{0,80}threadCreationHostId:${escapeRegExp(hostTarget)}(?=[,}])[^{}]{0,80}\\}=`, "g");
    if ([...creation.matchAll(binding)].length !== 1) return null;
    hostExpr = hostTarget;
  }
  const target = from + callbacks[0].index;
  const chained = "(codexDraftReminderTransfer&&" + hostExpr + "==='local'" +
    "?async threadId=>{await (" + callback + ")?.(threadId);" +
    "await codexDraftReminderTransfer(threadId," + hostRequest + ")}:(" + callback + "))";
  const patched = body.slice(0, from - 4) + ",codexDraftReminderTransfer)=>{" + DRAFT_HANDOFF_MARKER +
    body.slice(from, target) + anchor.replace(callback, chained) +
    body.slice(target + anchor.length, submitStart) + capture + body.slice(submitStart, armOpen) +
    body.slice(armOpen, armClose) + ",codexDraftReminderTransfer)" + body.slice(armClose + 1);
  return source.slice(0, start) + patched + source.slice(end);
}

function stageTaskListDraftLauncherPatch(extractedDir, pending) {
  // The shared ACP composer also runs before the saved-chat header loads.
  const composerMarker = "/*codexLinuxAcpTurnPickerV1*/";
  const launcherMarker = "/*codexLinuxLiveTaskListDraftLauncherV1*/";
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  const composers = [], submitAssets = [];
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const source = pending.read(name);
    if (source.includes(composerMarker)) composers.push(name);
    if (source.includes("handleSubmitLocal:async(") && source.includes("startWithoutFirstTurn") &&
        source.includes("artifactChatSubmitDiagnostics:")) submitAssets.push(name);
  }
  const matched = composers.length;
  if (!matched) return { matched: 0, changed: 0, reason: "ACP composer marker unavailable" };
  if (!submitAssets.length) return { matched, changed: 0, reason: "draft reminder first Send anchor unavailable" };
  let requestSpec;
  try {
    const { chunkId, moduleId, exportName } = stageCodexRequestWebviewAsset(assetsDir, pending);
    requestSpec = { chunkId, moduleId, exportName };
  } catch {
    return { matched, changed: 0, reason: "draft reminder host request bridge unavailable" };
  }
  const launcher = "\n;" + launcherMarker + "if(!globalThis.__codexLinuxLiveTaskListDraftV1)" +
    "globalThis.__codexLinuxLiveTaskListDraftV1=(" + taskListToolbarFactory.toString() + ")({" +
    "draftOnly:true,createViewModule:(" + buildTaskListViewModule.toString() + ")," +
    "draftReminders:(" + createDraftReminders.toString() + ")(" + JSON.stringify(defaultReminders) + ")});\n";
  let changed = 0;
  for (const name of composers) {
    const source = pending.read(name);
    if (source.includes(launcherMarker)) {
      if (!source.includes(launcher))
        return { matched, changed: 0, reason: "draft Tasks launcher readback failed" };
      continue;
    }
    pending.stage(name, source, source + launcher);
    changed++;
  }
  for (const name of submitAssets) {
    const source = pending.read(name);
    const next = patchDraftReminderFirstSend(source, requestSpec);
    if (next === null || patchBreaksJavaScriptSyntax(source, next))
      return { matched, changed: 0, reason: "draft reminder first Send handoff was not verified" };
    if (next !== source) changed++;
    pending.stage(name, source, next);
  }
  return { matched, changed };
}

function applyTaskListToolbarPatch(extractedDir) {
  const pending = createWebviewAssetEdits(path.join(extractedDir, "webview", "assets"));
  const result = stageTaskListToolbarPatch(extractedDir, pending);
  return result.reason ? result : { ...result, changed: pending.commit() };
}

function applyTaskListDraftLauncherPatch(extractedDir) {
  const pending = createWebviewAssetEdits(path.join(extractedDir, "webview", "assets"));
  const result = stageTaskListDraftLauncherPatch(extractedDir, pending);
  return result.reason ? result : { ...result, changed: pending.commit() };
}

const descriptors = [{
  id: "live-task-list-renderer-ui",
  phase: "extracted-app:post-webview",
  order: 20774,
  ciPolicy: "optional",
  skipDescription: "live Desktop task-list notification tap for the Tasks panel",
  apply: applyTaskListWebviewUiPatch,
  status: (result, warnings) => ({
    status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? warnings?.[0] ?? null,
  }),
}, {
  id: "live-task-list-toolbar",
  phase: "extracted-app:post-webview",
  order: 20775,
  ciPolicy: "optional",
  skipDescription: "current-chat task-list header control",
  apply(extractedDir) {
    const pending = createWebviewAssetEdits(path.join(extractedDir, "webview", "assets"));
    const toolbar = stageTaskListToolbarPatch(extractedDir, pending);
    if (toolbar.reason) return toolbar;
    const draft = stageTaskListDraftLauncherPatch(extractedDir, pending);
    if (draft.matched && draft.reason) throw Error(draft.reason);
    const changed = pending.commit();
    recordStrategy("live-task-list-toolbar", changed ? "upstream" : "already-applied");
    if (draft.matched) recordStrategy("live-task-list-draft-launcher", draft.changed ? "upstream" : "already-applied");
    return { ...toolbar, changed };
  },
  status: (result, warnings) => ({
    status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? warnings?.[0] ?? null,
  }),
}];

module.exports = {
  buildRendererRuntimeSource,
  NOTIFY_TAP_MARKER,
  RENDERER_MARKER,
  findReactWebviewModuleId,
  applyTaskListNotificationTapSource,
  applyTaskListWebviewUiPatch,
  applyTaskListToolbarPatch,
  applyTaskListDraftLauncherPatch,
  patchDraftReminderFirstSend,
  descriptors,
};

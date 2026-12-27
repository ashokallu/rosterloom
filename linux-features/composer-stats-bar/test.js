#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const {
  loadLinuxFeaturePatchDescriptors,
} = require("../../scripts/lib/linux-features.js");
const { patchAssetFiles } = require("../../scripts/patches/lib/assets.js");
const {
  ITEM_GLOBAL,
  ITEM_COMPLETED_EVENT,
  ITEM_STARTED_EVENT,
  NOTIFY_GLOBAL,
  RUNTIME_MARKER,
  STATE_GLOBAL,
  TOKEN_USAGE_EVENT,
  TURN_COMPLETED_EVENT,
  TURN_GLOBAL,
  TURN_STARTED_EVENT,
  TURN_START_GLOBAL,
  applyItemStartTapPatch,
  applyItemTapPatch,
  applyItemTimingPatch,
  codexLinuxStatsBarApplyTimings,
  applyTurnStartTapPatch,
  applyTurnTapPatch,
  applyUsageTapPatch,
  codexLinuxStatsBarApplyItem,
  codexLinuxStatsBarApplyItemStart,
  codexLinuxStatsBarApplyTurn,
  codexLinuxStatsBarApplyTurnStart,
  codexLinuxStatsBarApplyUsage,
  codexLinuxStatsBarCacheFraction,
  codexLinuxStatsBarCacheState,
  codexLinuxStatsBarFmtCount,
  codexLinuxStatsBarFmtPct,
  codexLinuxStatsBarFmtSecs,
  codexLinuxStatsBarEmptyTurnStats,
  codexLinuxStatsBarToolTiming,
  codexLinuxStatsBarFmtToks,
  codexLinuxStatsBarFinalizeToks,
  codexLinuxStatsBarLiveToks,
  codexLinuxStatsBarRuntimeSource,
  descriptors,
  findTapSite,
} = require("./patch.js");

// Aliases deliberately differ from upstream minification to prove the tap
// does not depend on exact upstream variable names.
const USAGE_CASE =
  "switch(m){case`thread/deleted`:t.drop(q);return;" +
  "case`thread/tokenUsage/updated`:{let{threadId:a,tokenUsage:b}=q.params;w.store(a,b);return;}}";
const USAGE_REORDERED =
  "switch(m){case`thread/tokenUsage/updated`:{let{tokenUsage:b,extra:x,threadId:a}=q.params;w.store(a,b);return;}}";
// Exact shape observed in the signed bundle (aliases as shipped).
const USAGE_OBSERVED =
  "case`thread/unarchived`:t.handleThreadUnarchived(Z(n.params.threadId));return;" +
  "case`thread/tokenUsage/updated`:{let{threadId:t,tokenUsage:r}=n.params;" +
  "e.updateConversationState(Z(t),e=>{e.latestTokenUsageInfo=r});return}";
const ITEM_CASE =
  "switch(m){case`item/started`:v.open(i);return;" +
  "case`item/completed`:{let{item:i,threadId:d,turnId:u,completedAtMs:m}=v.params;u.track(i);return;}}";
const ITEM_OBSERVED =
  "case`item/completed`:{let{item:o,threadId:s,turnId:c,completedAtMs:l}=t.params;" +
  "if(o.type===`agentMessage`)a.flush();}";
const TURN_CASE =
  "switch(m){case`turn/started`:v.open(n);return;" +
  "case`turn/completed`:{if(v.drain())return`x`;let{threadId:d,turn:r}=v.params;v.done(r);return;}}";
const TURN_OBSERVED =
  "case`turn/completed`:{if(o.drain(()=>{a.note(`turn/completed`,t.params)}))return`deferred`;" +
  "let{threadId:s,turn:c}=t.params,l=Z(s);if(!o.has(l)){o.discard(l,c.id);}}";
const RSPACK_NOTIFICATION_CASES =
  "function ordinary(e,t){let{manager:a,notificationContext:s}=e;switch(t.method){" +
  "case\"thread/tokenUsage/updated\":{let{threadId:n,tokenUsage:r}=t.params;" +
  "e.latestTokenUsageInfo=r;return;}" +
  "case\"item/started\":{let{item:n,turnId:r,startedAtMs:i}=t.params;return;}" +
  "case\"item/completed\":{let{item:i,threadId:a,turnId:l,completedAtMs:d}=t.params;return;}" +
  "case\"turn/started\":{let q,{turn:i}=t.params;return;}" +
  "case\"turn/completed\":{var c;let o,d,_,{turn:v}=t.params;return;}}}" +
  "function telemetry(r){switch(r.method){case\"item/completed\":" +
  "{let{item:i,threadId:id}=r.params;return}}}";

function captureWarns(fn) {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => {
    warnings.push(message);
  };
  try {
    return { value: fn(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

function withFeatureConfig(enabled, fn) {
  const originalConfig = process.env.CODEX_LINUX_FEATURES_CONFIG;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "composer-stats-bar-"));
  process.env.CODEX_LINUX_FEATURES_CONFIG = path.join(tempDir, "features.json");
  try {
    fs.writeFileSync(process.env.CODEX_LINUX_FEATURES_CONFIG, JSON.stringify({ enabled }));
    return fn();
  } finally {
    if (originalConfig == null) {
      delete process.env.CODEX_LINUX_FEATURES_CONFIG;
    } else {
      process.env.CODEX_LINUX_FEATURES_CONFIG = originalConfig;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function freshState() {
  return { threads: Object.create(null), activeThreadId: null, receipt: false };
}

function usageParams(overrides = {}) {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    tokenUsage: {
      last: { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 1050 },
      total: { inputTokens: 171836, cachedInputTokens: 169856, outputTokens: 496, reasoningOutputTokens: 241, totalTokens: 172332 },
      modelContextWindow: 258400,
    },
    ...overrides,
  };
}

test("feature is disabled until selected", () => {
  const featuresRoot = path.resolve(__dirname, "..");
  withFeatureConfig([], () => {
    const ids = loadLinuxFeaturePatchDescriptors({ featuresRoot }).map((d) => d.id);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-usage-tap"), false);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-tool-time-tap"), false);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-turn-span-tap"), false);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-turn-start-tap"), false);
  });
  withFeatureConfig(["composer-stats-bar"], () => {
    const ids = loadLinuxFeaturePatchDescriptors({ featuresRoot }).map((d) => d.id);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-usage-tap"), true);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-tool-time-tap"), true);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-turn-span-tap"), true);
    assert.equal(ids.includes("feature:composer-stats-bar:stats-bar-turn-start-tap"), true);
  });
});

test("findTapSite tolerates aliases and field order, rejects ambiguity", () => {
  const site = findTapSite(USAGE_CASE, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]);
  assert.deepEqual(site, {
    notifExpr: "q",
    insertAt: USAGE_CASE.indexOf("case`thread/tokenUsage/updated`:{") + "case`thread/tokenUsage/updated`:{" .length,
    matchLength: "case`thread/tokenUsage/updated`:{let{threadId:a,tokenUsage:b}=q.params;".length,
  });
  const reordered = findTapSite(USAGE_REORDERED, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]);
  assert.equal(reordered.notifExpr, "q");
  const observed = findTapSite(USAGE_OBSERVED, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]);
  assert.equal(observed.notifExpr, "n");
  assert.equal(findTapSite("no dispatcher here", TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]), null);
  assert.equal(findTapSite(USAGE_CASE + USAGE_CASE, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]), null);
  const missingField = USAGE_CASE.replace("tokenUsage:b", "other:b");
  assert.equal(findTapSite(missingField, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]), null);
  const turnFields = ["threadId", "turn"];
  assert.equal(findTapSite(TURN_CASE, TURN_COMPLETED_EVENT, turnFields).notifExpr, "v");
  assert.equal(findTapSite(TURN_OBSERVED, TURN_COMPLETED_EVENT, turnFields).notifExpr, "t");
});

test("Rspack notification cases use double-quoted ordinary-path contracts", () => {
  assert.equal(findTapSite(RSPACK_NOTIFICATION_CASES, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]).notifExpr, "t");
  assert.equal(findTapSite(RSPACK_NOTIFICATION_CASES, ITEM_STARTED_EVENT, ["item"]).notifExpr, "t");
  assert.equal(findTapSite(RSPACK_NOTIFICATION_CASES, ITEM_COMPLETED_EVENT, ["item", "threadId"]).notifExpr, "t");
  assert.equal(findTapSite(RSPACK_NOTIFICATION_CASES, TURN_STARTED_EVENT, ["turn"]).notifExpr, "t");
  assert.equal(findTapSite(RSPACK_NOTIFICATION_CASES, TURN_COMPLETED_EVENT, ["turn"]).notifExpr, "t");
  const longOrdinary = RSPACK_NOTIFICATION_CASES.replace(
    "switch(t.method){",
    "void 0;".repeat(3000) + "switch(t.method){",
  );
  assert.equal(findTapSite(longOrdinary, ITEM_COMPLETED_EVENT, ["item", "threadId"]).notifExpr, "t");

  let patched = applyUsageTapPatch(RSPACK_NOTIFICATION_CASES);
  patched = applyItemTapPatch(patched);
  patched = applyItemStartTapPatch(patched);
  patched = applyTurnStartTapPatch(patched);
  patched = applyTurnTapPatch(patched);
  assert.match(patched, /case"thread\/tokenUsage\/updated":\{try\{globalThis\.__codexLinuxStatsBarNotify\(t\.params\)\}catch\{\};let\{/);
  assert.match(patched, /case"item\/started":\{try\{globalThis\.__codexLinuxStatsBarItemStart\(t\.params\)\}catch\{\};let\{/);
  assert.match(patched, /case"item\/completed":\{try\{globalThis\.__codexLinuxStatsBarItem\(t\.params\)\}catch\{\};let\{/);
  assert.match(patched, /case"turn\/started":\{try\{globalThis\.__codexLinuxStatsBarTurnStart\(t\.params\)\}catch\{\};let q,/);
  assert.match(patched, /case"turn\/completed":\{try\{globalThis\.__codexLinuxStatsBarTurn\(t\.params\)\}catch\{\};var c;/);
  assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
});

test("usage tap inserts once and preserves upstream dispatch", () => {
  const patched = applyUsageTapPatch(USAGE_CASE);
  assert.match(patched, /case`thread\/tokenUsage\/updated`:\{try\{globalThis\.__codexLinuxStatsBarNotify\(q\.params\)\}catch\{\};let\{threadId:a,tokenUsage:b\}=q\.params;/);
  assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
  assert.equal(applyUsageTapPatch(patched), patched);

  const observed = applyUsageTapPatch(USAGE_OBSERVED);
  assert.match(observed, /try\{globalThis\.__codexLinuxStatsBarNotify\(n\.params\)\}catch\{\};let\{threadId:t,tokenUsage:r\}=n\.params;/);

  const { value, warnings } = captureWarns(() => applyUsageTapPatch("unrelated bundle"));
  assert.equal(value, "unrelated bundle");
  assert.deepEqual(warnings, [
    "WARN: Could not isolate the tokenUsage dispatch case - skipping stats bar usage patch",
  ]);
});

test("tapped usage dispatch calls the tap and upstream logic", () => {
  const source = "function dispatch(n){let out=[];switch(n.method){" +
    "case`thread/tokenUsage/updated`:{let{threadId:a,tokenUsage:b}=n.params;out.push(['up',a,b.inputTokens]);break;}" +
    "default:out.push(['other']);}return out;}";
  const patched = applyUsageTapPatch(source);
  assert.notEqual(patched, source);
  const context = { taps: [] };
  context.__codexLinuxStatsBarNotify = function (params) {
    context.taps.push(params);
  };
  vm.createContext(context);
  const fnSource = patched.slice(0, patched.indexOf("\n;("));
  assert.ok(fnSource.includes(NOTIFY_GLOBAL));
  const dispatch = vm.runInContext(`(${fnSource})`, context);
  assert.equal(typeof dispatch, "function");
  const params = { threadId: "t1", tokenUsage: { inputTokens: 10 } };
  const seen = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(seen(dispatch({ method: "thread/tokenUsage/updated", params })), [["up", "t1", 10]]);
  assert.deepEqual(context.taps, [params]);
  assert.deepEqual(seen(dispatch({ method: "other", params })), [["other"]]);
  assert.equal(context.taps.length, 1);
});

test("a bundled manager without a recognized router is reported instead of patched", () => {
  const source = `class Manager{onNotification(e,t,n=null,r,i=Date.now()){let q={method:e,params:t};switch(e){
    case"thread/tokenUsage/updated":{let{threadId:a,tokenUsage:b}=q.params;break;}
    case"item/started":{let{item:a}=q.params;break;}
    case"item/completed":{let{item:a,threadId:b}=q.params;break;}
    case"turn/started":{let{turn:a}=q.params;break;}
    case"turn/completed":{let{turn:a}=q.params;break;}
  }}}`;
  for (const apply of [applyUsageTapPatch, applyItemStartTapPatch, applyItemTapPatch,
    applyTurnStartTapPatch, applyTurnTapPatch]) {
    const { value, warnings } = captureWarns(() => apply(source));
    assert.equal(value, source);
    assert.equal(warnings.length, 1);
  }
});

// Signed shape: the router calls its filter directly and looks up a manager
// that the renderer never creates.
const SIGNED_ROUTER = `function tr(e,t){if(!a.jc(t.method))return;let n=e.get(e8,t.hostId);null!=n&&n.onNotification(t.method,t.params,null)}
function apply(e,t){let{manager:n,notificationContext:r}=e;switch(t.method){
  case"thread/tokenUsage/updated":{let{threadId:i,tokenUsage:s}=t.params;break;}
  case"item/started":{let{item:i}=t.params;break;}
  case"item/completed":{let{item:i,threadId:s}=t.params;break;}
  case"turn/started":{let{turn:i}=t.params;break;}
  case"turn/completed":{let{turn:i}=t.params;break;}
}}`;
// The renderer's existing lifecycle, completed-turn and transcript consumers.
const SIGNED_STREAMS = `function connect(rI,t,live){rI.subscribeToLifecycle({type:"notification",key:{hostId:t},methods:["turn/started","turn/completed","turn/moderationMetadata","item/started","item/completed"],includeHistoryAttached:null!=live,listener:(a,o,d,p)=>{if(!live)return;}}),rI.subscribeToCompletedTurn({type:"event",key:{hostId:t},event:"turn-completed",includeCompletedTurn:!0,listener:a=>{let{event:l,completedTurn:u}=a;if(live){}}})}
function transcript(X,c,e,t){X.set(c.key.entityKey,e),t?.finalAnswerSample!==e.finalAnswerSample&&X.delete("sample")}`;
const TAP_PATCHES = [applyUsageTapPatch, applyItemStartTapPatch, applyItemTapPatch,
  applyTurnStartTapPatch, applyTurnTapPatch, applyItemTimingPatch];

function signedRuntime(options) {
  const patched = TAP_PATCHES.reduce((source, apply) => apply(source), `${SIGNED_ROUTER}\n${SIGNED_STREAMS}`);
  const runtime = runRuntime(options);
  Object.assign(runtime.sandbox, { a: { jc: () => true }, e8: {} });
  const { route, connect, transcript } = vm.runInContext(
    `${patched.slice(0, patched.indexOf("\n;("))};({route:tr,connect,transcript})`, runtime.sandbox);
  const listeners = {};
  connect({ subscribeToLifecycle: (request) => { listeners.lifecycle = request.listener; },
    subscribeToCompletedTurn: (request) => { listeners.completed = request.listener; } }, "local", true);
  return { ...runtime,
    windowEvent: (method, params) => route({ get: () => null }, { hostId: "local", method, params }),
    lifecycle: (method, params) => listeners.lifecycle({ method, params }),
    completedTurn: (turn) => listeners.completed({ event: {}, completedTurn: { status: "ready", turn } }),
    transcript: (turn) => transcript(new Map(), { key: { entityKey: "entity" } }, turn) };
}

test("a live turn replaces a restored sample using streams the renderer already receives", () => {
  const now = Date.now();
  const { seedStorage } = completedTurnFixture(now - 60 * 60 * 1000);
  const { threadId, tokenUsage } = usageParams();
  const app = signedRuntime({ pathname: "/local/" + threadId, seedStorage });
  const bar = findBar(app.document);
  assert.equal(railState(bar), "stale");

  const turnId = "live-turn";
  app.windowEvent("turn/started", { threadId, turn: { id: turnId, startedAt: Math.floor(now / 1000) - 20 } });
  const command = { threadId, turnId, item: { id: "command", type: "commandExecution" }, startedAtMs: now - 9000 };
  const tool = { threadId, turnId, item: { id: "tool", type: "mcpToolCall" }, startedAtMs: now - 4000 };
  for (const started of [command, tool]) {
    app.windowEvent("item/started", started);
    app.lifecycle("item/started", started);
  }
  // Successful commands finish only in turn details; other tools use lifecycle.
  const itemTimingsById = { format: "grouped", groups: {
    7: { command: { startedAtMs: now - 9000, completedAtMs: now - 5000 } },
    9: { tool: { startedAtMs: now - 4000, completedAtMs: null, isInProgress: true } },
  } };
  app.transcript({ turnId, itemTimingsById });
  app.lifecycle("item/completed", { ...tool, completedAtMs: now - 3000,
    item: { ...tool.item, durationMs: 1000, result: { content: ["PRIVATE-TOOL-OUTPUT"] } } });
  app.windowEvent("thread/tokenUsage/updated", { threadId, turnId, tokenUsage });
  app.transcript({ turnId, itemTimingsById });
  app.sandbox[STATE_GLOBAL].render();

  assert.equal(railState(bar), "warm");
  assert.equal(bar.attrs["data-live"], "generating");
  assert.deepEqual(railVals(railCell(bar, "execution")), ["5.0s", "2", "1"]);
  app.windowEvent("turn/completed", { threadId, turn: { id: turnId, durationMs: 20_000 } });
  app.completedTurn({ turnId, itemTimingsById });
  assert.deepEqual(railVals(railCell(bar, "execution")), ["5.0s", "2", "1"], "repeat deliveries count once");

  // A thread that is not open has no transcript; its completed turn has the times.
  const hidden = { threadId: "hidden-thread", turnId: "hidden-turn" };
  app.windowEvent("turn/started", { threadId: hidden.threadId, turn: { id: hidden.turnId, startedAt: Math.floor(now / 1000) - 20 } });
  app.windowEvent("item/started", { ...hidden, item: { id: "command", type: "commandExecution" }, startedAtMs: now - 9000 });
  app.windowEvent("turn/completed", { threadId: hidden.threadId, turn: { id: hidden.turnId, durationMs: 20_000 } });
  app.completedTurn({ turnId: hidden.turnId, itemTimingsById });
  const stored = new Map(JSON.parse(app.localStorage.getItem("codex-linux-stats-bar-completed-v1")));
  assert.deepEqual(stored.get(hidden.threadId).toolTiming, { ms: 4000, timedCalls: 1 });
  assert.deepEqual(railVals(railCell(bar, "execution")), ["5.0s", "2", "1"], "another thread leaves this bar alone");
  assert.equal(JSON.stringify(app.sandbox[STATE_GLOBAL].state).includes("PRIVATE-TOOL-OUTPUT"), false);
  assert.equal(app.localStorage.getItem("codex-linux-stats-bar-completed-v1").includes("PRIVATE-TOOL-OUTPUT"), false);
});

test("item timings never add threads, turns or calls the renderer did not see start", () => {
  const state = { threads: Object.create(null), activeThreadId: null };
  const timed = (turnId) => ({ turnId, itemTimingsById: { other: { startedAtMs: 1000, completedAtMs: 2000 } } });
  assert.equal(codexLinuxStatsBarApplyTimings(state, timed("draft-turn")), null);
  assert.equal(codexLinuxStatsBarApplyTimings(state, undefined), null);
  assert.deepEqual(Object.keys(state.threads), []);
  for (const name of ["first", "second"]) {
    codexLinuxStatsBarApplyTurnStart(state, { threadId: name, turn: { id: `${name}-turn` } }, 500);
    codexLinuxStatsBarApplyItemStart(state, { threadId: name, turnId: `${name}-turn`, startedAtMs: 1000,
      item: { id: "call", type: "commandExecution" } }, 1000);
  }
  assert.equal(codexLinuxStatsBarApplyTimings(state, timed("first-turn")), null);
  // A call that ends in the same millisecond is timed as zero, not by arrival.
  assert.equal(codexLinuxStatsBarApplyTimings(state,
    { turnId: "first-turn", itemTimingsById: { call: { startedAtMs: 1000, completedAtMs: 1000 } } }), "first");
  const timing = (name) => codexLinuxStatsBarToolTiming(state.threads[name], `${name}-turn`, 9000);
  assert.deepEqual(timing("first"), { ms: 0, timedCalls: 1 });
  assert.deepEqual(state.threads.first.turnToolIntervals["first-turn"], [[1000, 1000]]);
  assert.equal(state.threads.first.turnStats["first-turn"].calls, 1);
  assert.equal(state.threads.second.turnStats["second-turn"].toolCalls, 0);
});

test("host timing replaces an arrival estimate, so delivery order does not change tool time", () => {
  const threadId = "thread-1", turnId = "turn-1";
  const at = { threadId, turnId };
  const complete = (state, id = "call") => codexLinuxStatsBarApplyItem(state,
    { ...at, item: { id, type: "dynamicToolCall" } }, 1500);
  const timings = { turnId, itemTimingsById: { call: { startedAtMs: 1000, completedAtMs: 1100 } } };
  const run = (steps, calls = ["call"]) => {
    const state = freshState();
    codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 500);
    for (const id of calls) codexLinuxStatsBarApplyItemStart(state, { ...at, item: { id, type: "dynamicToolCall" } }, 1000);
    for (const step of steps) step(state);
    const thread = state.threads[threadId];
    const { calls: started, toolCalls, toolMs } = thread.turnStats[turnId];
    return { timing: codexLinuxStatsBarToolTiming(thread, turnId, 9000), started, toolCalls, toolMs,
      threadMs: thread.toolMs, threadCalls: thread.toolCalls, turnMs: thread.turnToolMs[turnId] };
  };
  const apply = (state) => codexLinuxStatsBarApplyTimings(state, timings);
  const expected = { timing: { ms: 100, timedCalls: 1 }, started: 1, toolCalls: 1, toolMs: 100,
    threadMs: 100, threadCalls: 1, turnMs: 100 };
  assert.deepEqual(run([apply, complete]), expected);
  assert.deepEqual(run([complete, apply]), expected);
  assert.deepEqual(run([complete, complete, apply, apply, complete]), expected, "repeat deliveries add nothing");
  // An unreadable timing group does not hide the readable one.
  const grouped = { turnId, itemTimingsById: { format: "grouped", groups: { a: null, b: "bad", c: timings.itemTimingsById } } };
  assert.deepEqual(run([complete, (state) => codexLinuxStatsBarApplyTimings(state, grouped)]), expected);
  // Without host timing the estimate stands, and correcting one call keeps another's.
  assert.deepEqual(run([complete]).timing, { ms: 500, timedCalls: 1 });
  const other = (state) => complete(state, "other");
  assert.deepEqual(run([complete, other, apply], ["call", "other"]).timing, { ms: 500, timedCalls: 2 });
});

test("item timing is patched on all existing streams or none, without a new subscription", () => {
  const tapped = applyUsageTapPatch(`${SIGNED_ROUTER}\n${SIGNED_STREAMS}`);
  const patched = applyItemTimingPatch(tapped);
  assert.notEqual(patched, tapped);
  assert.equal(patched.match(/subscribe/g).length, tapped.match(/subscribe/g).length);
  assert.equal(applyItemTimingPatch(patched), patched);
  // Streams alone, without the runtime the notification taps carry, would call nothing.
  for (const source of ["unrelated bundle", SIGNED_STREAMS, `${SIGNED_STREAMS}${tapped}`,
    tapped.replace("finalAnswerSample!==", "other!=="),
    tapped.replace("let{event:l,completedTurn:u}=a;", "let{event:l,other:u}=a;")]) {
    const { value, warnings } = captureWarns(() => applyItemTimingPatch(source));
    assert.equal(value, source);
    assert.equal(warnings.length, 1);
  }
});

test("injected stream taps never stop the upstream listeners", () => {
  // A tap that fails, or an event it cannot read, must leave each listener's own body running.
  const streams = (kind) => `${kind}({type:${kind === "subscribeToLifecycle"
    ? '"notification",key:{hostId:t},methods:["item/started","item/completed"],listener:(a,o)=>{ran.push("lifecycle")}'
    : '"event",key:{hostId:t},event:"turn-completed",includeCompletedTurn:!0,listener:a=>{let{event:l,completedTurn:u}=a;ran.push("completed")}'}});`;
  const source = `const t="local";${streams("subscribeToLifecycle")}${streams("subscribeToCompletedTurn")}` +
    "function transcript(X,c,e,t){X.set(c.key.entityKey,e),t?.finalAnswerSample!==e.finalAnswerSample&&X.delete(1)}//codexLinuxStatsBarV1";
  const patched = applyItemTimingPatch(source);
  assert.notEqual(patched, source);
  const ran = [], listeners = {};
  const throws = () => { throw Error("tap failed"); };
  vm.runInNewContext(patched, { ran, __codexLinuxStatsBarItemStart: throws,
    [ITEM_GLOBAL]: throws, __codexLinuxStatsBarTimings: throws,
    subscribeToLifecycle: (request) => { listeners.lifecycle = request.listener; },
    subscribeToCompletedTurn: (request) => { listeners.completed = request.listener; } });
  for (const event of [null, { method: "item/started" }, { method: "item/completed" }]) listeners.lifecycle(event);
  for (const completedTurn of [null, { status: "missing" }, { status: "ready", turn: {} }])
    listeners.completed({ event: {}, completedTurn });
  assert.deepEqual(ran, ["lifecycle", "lifecycle", "lifecycle", "completed", "completed", "completed"]);
});

test("statistics observe renderer notifications when the thread manager is not attached", () => {
  const source = `function route(scope,event){if(!(0,filter.accepts)(event.method))return;
    let manager=scope.get(key,event.hostId);null!=manager&&manager.onNotification(event.method,event.params)}
    function ordinary(e,t){let{manager:a,notificationContext:s}=e;switch(t.method){
      case"thread/tokenUsage/updated":{let{threadId:n,tokenUsage:r}=t.params;return;}
    }}`;
  const patched = applyUsageTapPatch(source);
  const received = [];
  const context = { filter: { accepts: () => true }, key: {},
    __codexLinuxStatsBarNotify: params => received.push(params) };
  vm.createContext(context);
  const route = vm.runInContext(`${patched.slice(0, patched.indexOf("\n;("))};route`, context);
  const params = usageParams();
  route({ get: () => null }, { method: TOKEN_USAGE_EVENT, params });
  assert.deepEqual(received, [params]);
  const forwarded = [];
  route({ get: () => ({ onNotification: (...args) => forwarded.push(args) }) },
    { method: TOKEN_USAGE_EVENT, params });
  assert.equal(received.length, 2);
  assert.equal(forwarded.length, 1);
});

test("item tap still applies after the usage tap installed the runtime", () => {
  const both = ITEM_CASE.replace("switch(m){", "switch(m){case`thread/tokenUsage/updated`:{let{threadId:a,tokenUsage:b}=q.params;w.store(a,b);return;}");
  const afterUsage = applyUsageTapPatch(both);
  assert.match(afterUsage, new RegExp(`globalThis\\.${NOTIFY_GLOBAL}\\(q\\.params\\)`));
  const afterItem = applyItemTapPatch(afterUsage);
  assert.match(afterItem, new RegExp(`globalThis\\.${ITEM_GLOBAL}\\(v\\.params\\)`));
  assert.equal(afterItem.split(RUNTIME_MARKER).length - 1, 1);
  assert.equal(applyItemTapPatch(afterItem), afterItem);
  assert.equal(applyUsageTapPatch(afterItem), afterItem);
});

test("item tap inserts once on the params destructure", () => {
  const patched = applyItemTapPatch(ITEM_CASE);
  assert.match(patched, /case`item\/completed`:\{try\{globalThis\.__codexLinuxStatsBarItem\(v\.params\)\}catch\{\};let\{item:i,threadId:d,turnId:u,completedAtMs:m\}=v\.params;/);
  assert.equal(applyItemTapPatch(patched), patched);

  const observed = applyItemTapPatch(ITEM_OBSERVED);
  assert.match(observed, /try\{globalThis\.__codexLinuxStatsBarItem\(t\.params\)\}catch\{\};let\{item:o,threadId:s,turnId:c,completedAtMs:l\}=t\.params;/);

  const { value, warnings } = captureWarns(() => applyItemTapPatch("no items here"));
  assert.equal(value, "no items here");
  assert.deepEqual(warnings, [
    "WARN: Could not isolate the item/completed dispatch case - skipping stats bar tool-time patch",
  ]);
  const doubled = captureWarns(() => applyItemTapPatch(ITEM_CASE + ITEM_CASE));
  assert.equal(doubled.value, ITEM_CASE + ITEM_CASE);
  assert.deepEqual(doubled.warnings, warnings);
});

test("turn tap inserts once ahead of the case body", () => {
  const patched = applyTurnTapPatch(TURN_CASE);
  assert.match(patched, /case`turn\/completed`:\{try\{globalThis\.__codexLinuxStatsBarTurn\(v\.params\)\}catch\{\};if\(v\.drain\(\)\)/);
  assert.equal(applyTurnTapPatch(patched), patched);

  const observed = applyTurnTapPatch(TURN_OBSERVED);
  assert.match(observed, /try\{globalThis\.__codexLinuxStatsBarTurn\(t\.params\)\}catch\{\};if\(o\.drain\(/);

  const { value, warnings } = captureWarns(() => applyTurnTapPatch("no turns here"));
  assert.equal(value, "no turns here");
  assert.deepEqual(warnings, [
    "WARN: Could not isolate the turn/completed dispatch case - skipping stats bar turn-span patch",
  ]);
  const doubled = captureWarns(() => applyTurnTapPatch(TURN_CASE + TURN_CASE));
  assert.equal(doubled.value, TURN_CASE + TURN_CASE);
  assert.deepEqual(doubled.warnings, warnings);
});

test("formatters and cache fraction handle invalid input", () => {
  assert.equal(codexLinuxStatsBarFmtCount(171836), "171.8k");
  assert.equal(codexLinuxStatsBarFmtCount(496), "496");
  assert.equal(codexLinuxStatsBarFmtCount(2500000), "2.5M");
  assert.equal(codexLinuxStatsBarFmtCount(999_900_000), "999.9M");
  assert.equal(codexLinuxStatsBarFmtCount(1_000_000_000), "1B");
  assert.equal(codexLinuxStatsBarFmtCount(1_250_000_000), "1.3B");
  assert.equal(codexLinuxStatsBarFmtCount(10_076_200_000), "10.1B");
  assert.equal(codexLinuxStatsBarFmtCount(NaN), "—");
  assert.equal(codexLinuxStatsBarFmtCount(-1), "—");
  assert.equal(codexLinuxStatsBarFmtPct(0.98847), "98.8%");
  assert.equal(codexLinuxStatsBarFmtPct(null), "—");
  assert.equal(codexLinuxStatsBarFmtSecs(4200), "4.2s");
  assert.equal(codexLinuxStatsBarFmtSecs(120), "120ms");
  assert.equal(codexLinuxStatsBarFmtSecs(59_999), "59.9s");
  assert.equal(codexLinuxStatsBarFmtSecs(60_000), "1m");
  assert.equal(codexLinuxStatsBarFmtSecs(65_000), "1m");
  assert.equal(codexLinuxStatsBarFmtSecs(3_599_999), "59m");
  assert.equal(codexLinuxStatsBarFmtSecs(3_600_000), "1h 0m");
  assert.equal(codexLinuxStatsBarFmtSecs(7_559_000), "2h 5m");
  assert.equal(codexLinuxStatsBarFmtSecs(null), "—");
  assert.equal(codexLinuxStatsBarFmtToks(42.36), "42.4");
  assert.equal(codexLinuxStatsBarFmtToks(0), "0.0");
  assert.equal(codexLinuxStatsBarFmtToks(null), "—");
  assert.equal(codexLinuxStatsBarFmtToks(-1), "—");
  assert.equal(codexLinuxStatsBarFmtToks(NaN), "—");
  assert.equal(codexLinuxStatsBarCacheFraction(171836, 169856).toFixed(4), "0.9885");
  assert.equal(codexLinuxStatsBarCacheFraction(0, 0), null);
  assert.equal(codexLinuxStatsBarCacheFraction(100, -1), null);
  assert.equal(codexLinuxStatsBarCacheState(1000, 900, 0, true), "warm");
  assert.equal(codexLinuxStatsBarCacheState(1000, 800, 0, true), "warm");
  assert.equal(codexLinuxStatsBarCacheState(1000, 799, 0, true), "cold");
  assert.equal(codexLinuxStatsBarCacheState(1000, 0, 0, true), "cold");
  assert.equal(codexLinuxStatsBarCacheState(0, 0), null);
  assert.equal(codexLinuxStatsBarCacheState(1000, null), null);
  assert.equal(codexLinuxStatsBarCacheState(1000, 900, 60 * 1000, true), "warm");
  assert.equal(codexLinuxStatsBarCacheState(1000, 900, 31 * 60 * 1000, true), "stale");
  assert.equal(codexLinuxStatsBarCacheState(1000, 900, 25 * 3600 * 1000, true), "expired");
  assert.equal(codexLinuxStatsBarCacheState(1000, 100, 25 * 3600 * 1000, true), "expired");
  assert.equal(codexLinuxStatsBarCacheState(1000, 100, 31 * 60 * 1000, true), "stale");
  assert.equal(codexLinuxStatsBarCacheState(1000, 100, 0, false), "history");
  assert.equal(codexLinuxStatsBarCacheState(1000, 900, 0, false), "history");
  assert.equal(codexLinuxStatsBarCacheState(1000, 900), "history");
});

test("usage state tracks turns, ignores duplicates, caps history", () => {
  const state = freshState();
  assert.equal(codexLinuxStatsBarApplyUsage(state, usageParams(), 1000, 1000), true);
  assert.equal(codexLinuxStatsBarApplyUsage(state, usageParams(), 1001, 1000), true);
  assert.equal(state.threads["thread-1"].requests, 1);
  assert.equal(codexLinuxStatsBarApplyUsage(state, usageParams({ turnId: "turn-2" }), 2000, 1000), true);
  assert.equal(codexLinuxStatsBarApplyUsage(state, usageParams({ threadId: "thread-2", turnId: "t9" }), 3000, 1000), true);
  assert.equal(state.activeThreadId, "thread-2");
  assert.deepEqual(state.threads["thread-1"].turnIds, ["turn-1", "turn-2"]);
  assert.equal(state.threads["thread-1"].requests, 2);
  assert.equal(state.threads["thread-1"].contextWindow, 258400);

  const capped = freshState();
  codexLinuxStatsBarApplyUsage(capped, usageParams({ turnId: "a" }), 1, 1);
  codexLinuxStatsBarApplyUsage(capped, usageParams({ turnId: "b" }), 2, 1);
  assert.deepEqual(capped.threads["thread-1"].turnIds, ["b"]);

  assert.equal(codexLinuxStatsBarApplyUsage(freshState(), null, 0, 1), false);
  assert.equal(codexLinuxStatsBarApplyUsage(freshState(), usageParams({ threadId: "" }), 0, 1), false);
  assert.equal(codexLinuxStatsBarApplyUsage(freshState(), { threadId: "t" }, 0, 1), false);
  assert.equal(codexLinuxStatsBarApplyUsage(freshState(), usageParams({ tokenUsage: null }), 0, 1), false);
});

test("item state prefers dispatch threadId over the active thread", () => {
  const state = freshState();
  assert.equal(codexLinuxStatsBarApplyItem(state, { item: { durationMs: 100 } }), false);
  codexLinuxStatsBarApplyUsage(state, usageParams(), 1, 10);
  codexLinuxStatsBarApplyUsage(state, usageParams({ threadId: "thread-2", turnId: "t9" }), 2, 10);
  assert.equal(state.activeThreadId, "thread-2");
  assert.equal(codexLinuxStatsBarApplyItem(state, { threadId: "thread-1", item: { durationMs: 120 } }), true);
  assert.equal(state.threads["thread-1"].toolMs, 120);
  assert.equal(state.threads["thread-2"].toolMs, 0);
  assert.equal(codexLinuxStatsBarApplyItem(state, { item: { durationMs: 50 } }), true);
  assert.equal(state.threads["thread-2"].toolMs, 50);
  assert.equal(codexLinuxStatsBarApplyItem(state, { item: { id: "no-duration" } }), false);
  assert.equal(codexLinuxStatsBarApplyItem(state, { item: { durationMs: -5 } }), false);
  assert.equal(codexLinuxStatsBarApplyItem(state, null), false);
});

test("turn spans finalize tokens per second net of tool time", () => {
  const turn = (id, durationMs) => ({
    threadId: "thread-1", turn: { id, status: "completed", durationMs, startedAt: 1 },
  });
  const tool = (turnId, ms) => ({
    threadId: "thread-1", turnId, completedAtMs: turnId === "turn-1" ? 2200 : 3000,
    item: { id: `tool-${turnId}-${ms}`, type: "commandExecution", durationMs: ms },
  });
  const state = freshState();
  codexLinuxStatsBarApplyUsage(state, usageParams(), 1000, 1000);
  assert.equal(codexLinuxStatsBarApplyItem(state, tool("turn-1", 200)), true);
  assert.equal(codexLinuxStatsBarApplyTurn(state, turn("turn-1", 1200)), true);
  assert.equal(state.threads["thread-1"].toks, 50);

  // Turn first, usage second: finalizes when the usage lands.
  assert.equal(codexLinuxStatsBarApplyTurn(state, turn("turn-2", 2000)), true);
  assert.equal(state.threads["thread-1"].toks, null);
  codexLinuxStatsBarApplyUsage(state, usageParams({ turnId: "turn-2" }), 7000, 1000);
  assert.equal(state.threads["thread-1"].toks, 25);

  // A late tool event re-finalizes its own turn.
  assert.equal(codexLinuxStatsBarApplyItem(state, tool("turn-2", 1000)), true);
  assert.equal(state.threads["thread-1"].toks, 50);

  // A repeated completion cannot inflate tool time.
  assert.equal(codexLinuxStatsBarApplyItem(state, tool("turn-2", 1000)), false);
  assert.equal(state.threads["thread-1"].toks, 50);

  // Stale spans for other turns never finalize the current usage.
  state.threads["thread-1"].turnMs = { turnId: "turn-9", durationMs: 1000 };
  codexLinuxStatsBarApplyUsage(state, usageParams({ turnId: "turn-3" }), 8000, 1000);
  assert.equal(codexLinuxStatsBarLiveToks(state.threads["thread-1"], 8000), null);

  assert.equal(codexLinuxStatsBarApplyTurn(freshState(), null), false);
  assert.equal(codexLinuxStatsBarApplyTurn(freshState(), { threadId: "t" }), false);
  assert.equal(codexLinuxStatsBarApplyTurn(freshState(), turn("turn-1", 0)), false);
  assert.equal(codexLinuxStatsBarApplyTurn(freshState(), turn("turn-1", -5)), false);
});

test("agentMessage completions stay out of tool time", () => {
  const state = freshState();
  codexLinuxStatsBarApplyUsage(state, usageParams(), 1, 10);
  assert.equal(codexLinuxStatsBarApplyItem(state, {
    threadId: "thread-1", turnId: "turn-1",
    item: { id: "m1", type: "agentMessage", durationMs: 34207 }, completedAtMs: 2000,
  }), false);
  assert.equal(state.threads["thread-1"].toolMs, 0);
  assert.equal(state.threads["thread-1"].toolCalls, 0);
  assert.equal(state.threads["thread-1"].toks, null);
  assert.equal(codexLinuxStatsBarApplyItem(state, { item: { durationMs: 100 } }), true);
  assert.equal(state.threads["thread-1"].toolMs, 100);
});

test("tool timing prefers server lifecycle over process duration and deduplicates calls", () => {
  const state = freshState();
  const start = { threadId: "thread-1", turnId: "turn-1", startedAtMs: 1000,
    item: { id: "shell", type: "commandExecution" } };
  assert.equal(codexLinuxStatsBarApplyItemStart(state, start, 1500), true);
  assert.equal(codexLinuxStatsBarApplyItemStart(state, start, 1600), false);
  const end = { ...start, completedAtMs: 5000, item: { ...start.item, durationMs: 89 } };
  assert.equal(codexLinuxStatsBarApplyItem(state, end, 6000), true);
  assert.equal(codexLinuxStatsBarApplyItem(state, end, 6100), false);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 4000);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].calls, 1);
});

test("image views and sleeps use observed timing; untimed calls still count once", () => {
  const state = freshState();
  for (const [i, type] of ["imageView", "sleep"].entries()) {
    const start = { threadId: "thread-1", turnId: "turn-1", item: { id: String(i), type } };
    codexLinuxStatsBarApplyItemStart(state, start, 1000 + i * 1000);
    codexLinuxStatsBarApplyItem(state, start, 2000 + i * 1000);
  }
  const untimed = { threadId: "thread-1", turnId: "turn-1", item: { id: "untimed", type: "dynamicToolCall" } };
  assert.equal(codexLinuxStatsBarApplyItem(state, untimed, 4000), true);
  assert.equal(codexLinuxStatsBarApplyItem(state, untimed, 5000), false);
  const scope = state.threads["thread-1"].turnStats["turn-1"];
  assert.equal(scope.calls, 3);
  assert.equal(scope.toolMs, 2000);
});

test("live Pace excludes overlapping tool intervals once", () => {
  const state = freshState();
  codexLinuxStatsBarApplyTurnStart(state, { threadId: "thread-1", turn: { id: "turn-1" } }, 1000);
  for (const [id, start, end] of [["a", 2000, 5000], ["b", 3000, 6000]]) {
    const item = { id, type: "dynamicToolCall" };
    codexLinuxStatsBarApplyItemStart(state, { threadId: "thread-1", turnId: "turn-1", item, startedAtMs: start }, start);
    codexLinuxStatsBarApplyItem(state, { threadId: "thread-1", turnId: "turn-1", item, completedAtMs: end }, end);
  }
  codexLinuxStatsBarApplyUsage(state, usageParams(), 10000, 100);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 6000);
  assert.equal(codexLinuxStatsBarLiveToks(state.threads["thread-1"], 10000), 10);
});

test("Pace retains background tool time overlapping a usage-matched model window", () => {
  const state = freshState(), threadId = "thread-1", turnId = "turn-1";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId, startedAt: 1 } }, 5000);
  const tool = { id: "background", type: "mcpToolCall" };
  const model = { id: "thinking", type: "reasoning" };
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item: tool, startedAtMs: 2000 }, 2000);
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item: model, startedAtMs: 3000 }, 3000);
  assert.equal(codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item: model, startedAtMs: 3000 }, 4000), false);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId, item: model, completedAtMs: 8000 }, 8000);
  assert.equal(codexLinuxStatsBarApplyItem(state, { threadId, turnId, item: model, completedAtMs: 8000 }, 9000), false);
  codexLinuxStatsBarApplyUsage(state, usageParams(), 9000, 100);
  const thread = state.threads[threadId];
  // The active background call is not a model blocker, even after the response.
  assert.equal(codexLinuxStatsBarLiveToks(thread, 11000), 50 / 8);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId, item: tool, completedAtMs: 12000 }, 12000);
  assert.equal(codexLinuxStatsBarLiveToks(thread, 13000), 50 / 8);
  assert.equal(thread.turnStats[turnId].toolMs, 10000);
  assert.equal(thread.turnStats[turnId].calls, 1);
  assert.equal(thread.turnStats[turnId].reqs, 1);
  assert.deepEqual(thread.turnModelIntervals[turnId], [[3000, 9000]]);
});

test("tool totals separate timed calls and recover timestamps carried by completed items", () => {
  const state = freshState();
  const threadId = "tool-timing", turnId = "current";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 1000);
  const thread = state.threads[threadId];
  const complete = (id, timing, now = 7000) => codexLinuxStatsBarApplyItem(state, {
    threadId, turnId, item: { id, type: "dynamicToolCall", ...timing },
  }, now);

  for (let index = 0; index < 125; index++) complete("untimed-" + index, {});
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 7000), { ms: null, timedCalls: 0 });

  complete("timed", { startedAtMs: 1500, completedAtMs: 5700, durationMs: 100 });
  assert.equal(thread.turnStats[turnId].calls, 126);
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 7000), { ms: 4200, timedCalls: 1 });

  complete("timestamp-tie", { startedAtMs: 5700, completedAtMs: 5700, durationMs: 800 });
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 7000), { ms: 4200, timedCalls: 2 });

  const batched = { threadId, turnId, item: { id: "batched", type: "dynamicToolCall" } };
  codexLinuxStatsBarApplyItemStart(state, batched, 7000);
  codexLinuxStatsBarApplyItem(state, batched, 7000);
  assert.equal(codexLinuxStatsBarApplyItem(state, batched, 9000), false);
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 7000), { ms: 4200, timedCalls: 2 });

  complete("untimed-0", { startedAtMs: 6000, completedAtMs: 7000 });
  assert.equal(thread.turnStats[turnId].calls, 128);
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 7000), { ms: 5200, timedCalls: 3 });
  assert.equal(complete("untimed-0", { startedAtMs: 6000, completedAtMs: 7000 }), false);
});

test("an unfinished call from a replayed turn never accrues wall-clock time", () => {
  const state = freshState(), threadId = "replay", turnId = "old-turn";
  const H = 3600 * 1000, startedAtMs = 1_000_000;
  // Usage replay opens the turn without turn/started, so it is not live.
  codexLinuxStatsBarApplyUsage(state, usageParams({ threadId, turnId }), startedAtMs, 100);
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, startedAtMs,
    item: { id: "abandoned", type: "commandExecution" } }, startedAtMs);
  const thread = state.threads[threadId];
  assert.equal(thread.currentTurnId, turnId);
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, startedAtMs + 266 * H), { ms: null, timedCalls: 0 });
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, null, startedAtMs + 266 * H), { ms: null, timedCalls: 0 });
});

test("a live unfinished call ticks only until its turn completes", () => {
  const state = freshState(), threadId = "live", turnId = "live-turn";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 1000);
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, startedAtMs: 1000,
    item: { id: "open", type: "commandExecution" } }, 1000);
  const thread = state.threads[threadId];
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 4000), { ms: 3000, timedCalls: 1 });
  codexLinuxStatsBarApplyTurn(state, { threadId, turn: { id: turnId, durationMs: 4000 } }, 5000);
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 10_000_000_000), { ms: null, timedCalls: 0 });
});

test("Execution time counts overlapping call lifecycles once while the raw sum stays reported", () => {
  const state = freshState(), threadId = "overlap", turnId = "long-turn", H = 3600 * 1000;
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 1000);
  const run = (id, startedAtMs, completedAtMs, type = "collabAgentToolCall") => {
    codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, startedAtMs, item: { id, type } }, startedAtMs);
    codexLinuxStatsBarApplyItem(state, { threadId, turnId, completedAtMs, item: { id, type } }, completedAtMs);
  };
  // Twenty background calls run together for 5 hours inside a 6 hour turn.
  for (let index = 0; index < 20; index++) run("background-" + index, 1000 + index, 1000 + index + 5 * H);
  const thread = state.threads[threadId];
  assert.equal(thread.turnStats[turnId].toolMs, 100 * H, "the raw per-call sum is unchanged");
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, turnId, 6 * H), { ms: 5 * H + 19, timedCalls: 20 });
  assert.deepEqual(codexLinuxStatsBarToolTiming(thread, null, 6 * H), { ms: 5 * H + 19, timedCalls: 20 });
  // The distinct window contributes time, and an unlocated duration only supplies a lower bound.
  run("later", 5 * H + 5000, 5 * H + 9000, "commandExecution");
  codexLinuxStatsBarApplyItem(state, { threadId, turnId, item: { id: "reported", type: "dynamicToolCall", durationMs: 500 } }, 6 * H);
  run("later", 5 * H + 5000, 5 * H + 9000, "commandExecution");
  assert.equal(codexLinuxStatsBarToolTiming(thread, turnId, 6 * H).ms, 5 * H + 19 + 4000);
  assert.ok(codexLinuxStatsBarToolTiming(thread, turnId, 6 * H).ms <= 6 * H, "tool time never exceeds the turn's elapsed time");
});

test("Execution clips old and overhanging tool intervals to the observed turn", () => {
  const state = freshState(), threadId = "bounds", turnId = "bounded-turn", H = 3600 * 1000;
  const item = { id: "tool", type: "commandExecution" };
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId, startedAt: 128 * H / 1000 } }, 128 * H);
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, startedAtMs: H, item }, 128 * H);
  const thread = state.threads[threadId];
  assert.equal(codexLinuxStatsBarToolTiming(thread, turnId, 128 * H + 1000).ms, 1000);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId, completedAtMs: 129 * H, item }, 129 * H);
  codexLinuxStatsBarApplyTurn(state, { threadId, turn: {
    id: turnId, startedAt: 128 * H / 1000, durationMs: 5000,
  } }, 129 * H);
  assert.equal(codexLinuxStatsBarToolTiming(thread, turnId, 129 * H).ms, 5000);
});

test("restart drops tool time saved before it was a union but keeps tokens and pace", () => {
  const { seedStorage } = completedTurnFixture(Date.now() - 60 * 1000);
  const key = "codex-linux-stats-bar-completed-v1";
  const legacy = JSON.parse(seedStorage[key]);
  for (const entry of legacy) {
    delete entry[1].toolSpan;
    entry[1].toolTiming = { ms: 127 * 3600 * 1000, timedCalls: 497 };
  }
  const { threadId } = usageParams();
  const { document } = runRuntime({ pathname: "/local/" + threadId, seedStorage: { [key]: JSON.stringify(legacy) } });
  const bar = findBar(document);
  assert.equal(railVals(railCell(bar, "execution"))[0], "—", "the contaminated sample is not shown");
  const current = runRuntime({ pathname: "/local/" + threadId, seedStorage });
  const restored = findBar(current.document);
  for (const cell of ["tokens", "pace"]) assert.deepEqual(railVals(railCell(bar, cell)), railVals(railCell(restored, cell)));
  assert.equal(railVals(railCell(restored, "execution"))[0], "4.2s", "current samples restore their tool time");
});

test("a completion without a turn id closes the open call instead of counting a second one", () => {
  const state = freshState(), threadId = "no-turn-id";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: "first" } }, 1000);
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId: "first", startedAtMs: 1000,
    item: { id: "call", type: "commandExecution" } }, 1000);
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: "second" } }, 2000);
  codexLinuxStatsBarApplyItem(state, { threadId, item: { id: "call", type: "commandExecution",
    duration: { secs: 1, nanos: 0 } } }, 3000);
  const thread = state.threads[threadId];
  assert.equal(thread.turnStats.first.calls, 1);
  assert.equal(thread.turnStats.second?.calls ?? 0, 0);
  assert.equal(thread.toolItems["first\ncall"].completed, true);
  assert.equal(thread.toolCalls, 1);
});

test("Pace clips tools to the turn window and never subtracts unlocated durations", () => {
  const state = freshState(), threadId = "thread-1", turnId = "turn-1";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 11000);
  codexLinuxStatsBarApplyUsage(state, usageParams(), 21000, 100);
  const tool = { id: "earlier", type: "commandExecution" };
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item: tool, startedAtMs: 1000 }, 12000);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId, item: tool, completedAtMs: 6000 }, 13000);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId,
    item: { id: "unlocated", type: "commandExecution", durationMs: 4000 } }, 14000);
  const thread = state.threads[threadId];
  assert.equal(thread.turnStats[turnId].toolMs, 9000);
  assert.equal(codexLinuxStatsBarLiveToks(thread, 21000), 5);
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId,
    item: { id: "partial", type: "commandExecution" }, startedAtMs: 10000 }, 15000);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId,
    item: { id: "partial", type: "commandExecution" }, completedAtMs: 13000 }, 16000);
  assert.equal(codexLinuxStatsBarLiveToks(thread, 21000), 50 / 8);
});

test("Pace counts reasoning once and stays blank for a missing output sample", () => {
  const state = freshState(), threadId = "thread-1", turnId = "turn-1";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 1000);
  const first = usageParams();
  first.tokenUsage.last.reasoningOutputTokens = 30;
  codexLinuxStatsBarApplyUsage(state, first, 6000, 100);
  const thread = state.threads[threadId];
  assert.equal(codexLinuxStatsBarLiveToks(thread, 36000), 10);
  const missing = usageParams();
  delete missing.tokenUsage.last.outputTokens;
  codexLinuxStatsBarApplyUsage(state, missing, 37000, 100);
  assert.equal(codexLinuxStatsBarLiveToks(thread, 37000), null);
  codexLinuxStatsBarApplyTurn(state, { threadId, turn: { id: turnId, durationMs: 37000 } }, 38000);
  assert.equal(codexLinuxStatsBarLiveToks(thread, 38000), null);
});

test("completed Pace freezes its window even when a tool completion arrives late", () => {
  const state = freshState(), threadId = "thread-1", turnId = "turn-1";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId, startedAt: 1 } }, 4000);
  codexLinuxStatsBarApplyUsage(state, usageParams(), 9000, 100);
  const tool = { id: "late", type: "mcpToolCall" };
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item: tool, startedAtMs: 2000 }, 2000);
  codexLinuxStatsBarApplyTurn(state, { threadId,
    turn: { id: turnId, durationMs: 10000, startedAt: 1, completedAt: 11 } }, 50000);
  const thread = state.threads[threadId];
  assert.equal(thread.toks, 50);
  assert.equal(codexLinuxStatsBarFinalizeToks(thread), true);
  assert.equal(thread.toks, 50);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId, item: tool, completedAtMs: 60000 }, 60000);
  assert.equal(thread.toks, 50);
});

test("completed Pace incorporates late model evidence without extending the turn", () => {
  const state = freshState(), threadId = "thread-1", turnId = "turn-1";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId, startedAt: 1 } }, 1000);
  codexLinuxStatsBarApplyUsage(state, usageParams(), 9000, 100);
  const tool = { id: "background", type: "mcpToolCall" };
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item: tool, startedAtMs: 2000 }, 2000);
  codexLinuxStatsBarApplyTurn(state, { threadId,
    turn: { id: turnId, durationMs: 10000, startedAt: 1 } }, 11000);
  const thread = state.threads[threadId];
  assert.equal(thread.toks, 50);
  const model = { id: "late-thinking", type: "reasoning" };
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item: model, startedAtMs: 3000 }, 50000);
  assert.equal(thread.toks, 5);
  codexLinuxStatsBarApplyItem(state, { threadId, turnId, item: model, completedAtMs: 8000 }, 60000);
  assert.equal(thread.toks, 5);
  assert.equal(thread.turnMs.endedAt, 11000);
  assert.equal(thread.turnStats[turnId].calls, 1);
});

test("Pace model timing rejects missing starts and mismatched clocks without tool accounting", () => {
  const state = freshState(), threadId = "thread-1", turnId = "turn-1";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 1000);
  const item = { id: "reply", type: "agentMessage" };
  assert.equal(codexLinuxStatsBarApplyItem(state, { threadId, turnId, item, completedAtMs: 2000 }, 2000), false);
  codexLinuxStatsBarApplyItemStart(state, { threadId, turnId, item, startedAtMs: 2000 }, 2000);
  assert.equal(codexLinuxStatsBarApplyItem(state, { threadId, turnId, item, completedAtMs: 1500 }, 3000), false);
  assert.equal(codexLinuxStatsBarApplyItem(state, { threadId, turnId, item }, 3000), false);
  const thread = state.threads[threadId];
  assert.equal(thread.turnStats[turnId].toolMs, 0);
  assert.equal(thread.turnStats[turnId].calls, 0);
  codexLinuxStatsBarApplyUsage(state, usageParams(), 4000, 100);
  assert.equal(codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId } }, 5000), false);
  assert.equal(thread.turnStartedAt[turnId], 1000);
  assert.equal(thread.turnStats[turnId].out, 50);
});

function makeFakeDom(rect) {
  const inserted = [];
  const created = [];
  const box = rect || { width: 400, height: 100, top: 500, bottom: 600 };
  const body = {
    contains(el) { return inserted.includes(el); },
    appendChild(el) { inserted.push(el); el.parentNode = body; return el; },
    insertBefore(el) { inserted.push(el); el.parentNode = body; return el; },
  };
  const form = {
    tag: "form",
    parentNode: body,
    nextSibling: null,
    getBoundingClientRect() { return box; },
  };
  inserted.push(form);
  const textarea = {
    tag: "textarea",
    parentElement: form,
    closest() { return form; },
  };
  inserted.push(textarea);
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = {
        tag, className: "", textContent: "", attrs: {}, children: [], style: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
        getBoundingClientRect() { return { width: 400, height: 20 }; },
      };
      created.push(el);
      return el;
    },
    querySelectorAll() { return [textarea]; },
    contains(el) { return inserted.includes(el); },
    addEventListener() {},
  };
  return { document, inserted };
}

function runRuntime({ pathname = null, seedStorage = null } = {}) {
  const { document, inserted } = makeFakeDom();
  const infos = [];
  const timers = [];
  const history = { pushState() {}, replaceState() {} };
  const debugStore = { "codex-linux-show-composer-metrics": "true" };
  if (seedStorage) Object.assign(debugStore, seedStorage);
  const localStorage = {
    getItem(key) { return key in debugStore ? debugStore[key] : null; },
    setItem(key, value) { debugStore[key] = String(value); },
    removeItem(key) { delete debugStore[key]; },
  };
  const sandbox = {
    document,
    window: { innerHeight: 800, history, localStorage,
      ...(pathname === null ? {} : { location: { pathname } }) },
    console: { info(msg) { infos.push(msg); } },
    setTimeout() { return 999; },
    setInterval(fn, ms) { timers.push([fn, ms]); return timers.length; },
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  return { sandbox, document, infos, timers, history, inserted, localStorage };
}

function findBar(document) {
  return document.created.find((el) => el.className === "codex-linux-stats-bar");
}

test("composer statistics follow the active memory route without changing the browser path", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/example" });
  const bar = findBar(document);
  assert.ok(bar);
  let activePath = "/local/example";
  sandbox.__codexLinuxStatsBarActivePath = () => activePath;
  sandbox.__codexLinuxStatsBar.ensureBar();
  assert.equal(bar.hidden, false);
  activePath = "/dots/home";
  sandbox.__codexLinuxStatsBar.ensureBar();
  assert.equal(bar.hidden, true);
  activePath = "/local/example";
  sandbox.__codexLinuxStatsBar.ensureBar();
  assert.equal(bar.hidden, false);
  sandbox.window.location.pathname = "/dots/home";
  sandbox.__codexLinuxStatsBar.ensureBar();
  assert.equal(bar.hidden, false);
});

test("composer statistics stay out of Dot and return when navigating back to a chat", () => {
  for (const pathname of ["/dots", "/dots/home", "/dots/thread/example"]) {
    const { document } = runRuntime({ pathname });
    assert.equal(findBar(document), undefined, `no statistics rail on ${pathname}`);
  }
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  const bar = findBar(document);
  assert.ok(bar);
  sandbox.window.location.pathname = "/dots/home";
  sandbox[STATE_GLOBAL].ensureBar();
  assert.equal(bar.hidden, true, "an existing rail is hidden on the Dot route");
  sandbox.window.location.pathname = "/local/thread-1";
  sandbox[STATE_GLOBAL].ensureBar();
  assert.equal(bar.hidden, false, "the existing chat rail is restored on return");
  sandbox.window.location.pathname = "/dotsomething";
  sandbox[STATE_GLOBAL].ensureBar();
  assert.equal(bar.hidden, false, "unrelated route prefixes are not hidden");
});

function railWalk(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.children || []) {
    const hit = railWalk(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function railCell(bar, name) {
  const cell = railWalk(bar, (node) => node.attrs && node.attrs["data-cell"] === name);
  assert.ok(cell, "rail cell " + name + " exists");
  return cell;
}

function railVals(cell) {
  const vals = [];
  const walk = (node) => {
    if (node.className && node.className.split(" ").includes("rail-val")) vals.push(node.textContent);
    for (const child of node.children || []) walk(child);
  };
  walk(cell);
  return vals;
}

function railState(bar) {
  const node = railWalk(bar, (n) => n.className && n.className.split(" ").includes("rail-cache-state"));
  assert.ok(node, "rail cache state exists");
  return node.textContent;
}

test("Execution stays one row with Requests; observed Turns is hover-only", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  const bar = findBar(document);
  const execution = railCell(bar, "execution");
  const row = execution.children.find(n => n.className === "rail-row");
  assert.equal(execution.children.length, 2);
  assert.deepEqual(row.children.map(fig => fig.children[1].textContent), ["TOOLS", "CALLS", "REQUESTS"]);
  assert.equal(railWalk(execution, n => n.textContent === "LLM" || n.textContent === "TURNS" || n.textContent === "STEPS"), null);
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  const hover = railWalk(bar, n => n.className === "rail-hover");
  const turns = hover.children.find(n => n.children?.[0]?.textContent === "TURNS");
  assert.equal(turns.children[1].textContent, "1");
  assert.match(turns.title, /not the complete conversation history/);
});

test("active tools update time and calls before completion without changing Requests", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  const bar = findBar(document);
  const now = Date.now();
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  sandbox.__codexLinuxStatsBarItemStart({ threadId: "thread-1", turnId: "turn-1",
    startedAtMs: now - 3000, item: { id: "live", type: "dynamicToolCall" } });
  sandbox[STATE_GLOBAL].render();
  const values = railVals(railCell(bar, "execution"));
  assert.match(values[0], /^3\.\ds$/);
  assert.deepEqual(values.slice(1), ["1", "1"]);
});

test("Execution labels an incomplete tool-time subtotal and reports coverage", () => {
  const threadId = "timing-preview", turnId = "active-turn";
  const { sandbox, document } = runRuntime({ pathname: "/local/" + threadId });
  const bar = findBar(document);
  sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: turnId } });
  sandbox[NOTIFY_GLOBAL](usageParams({ threadId, turnId }));
  sandbox[ITEM_GLOBAL]({ threadId, turnId, item: {
    id: "missing-timing", type: "dynamicToolCall",
  } });
  sandbox[ITEM_GLOBAL]({ threadId, turnId, item: {
    id: "with-timing", type: "dynamicToolCall", durationMs: 4200,
  } });
  sandbox[STATE_GLOBAL].render();
  const tools = railWalk(railCell(bar, "execution"), node => node.children?.[1]?.textContent === "TIMED");
  assert.equal(tools.children[0].textContent, "4.2s");
  assert.match(tools.title, /1 of 2 observed tool calls/);
});

function railHover(bar) {
  const hover = railWalk(bar, (n) => n.className === "rail-hover");
  assert.ok(hover, "rail hover card exists");
  const figs = {};
  for (const fig of hover.children || []) {
    if (!fig.children || fig.children.length < 2) continue;
    figs[fig.children[0].textContent] = fig.children[1].textContent;
  }
  return figs;
}

test("execution distinguishes an observed turn with no calls from an untimed call", () => {
  const usage = usageParams();
  const { threadId, turnId } = usage;
  const { sandbox, document } = runRuntime({ pathname: "/local/" + threadId });
  const execution = railCell(findBar(document), "execution");
  assert.deepEqual(railVals(execution), ["—", "—", "—"]);
  sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: turnId } });
  sandbox[NOTIFY_GLOBAL](usage);
  assert.deepEqual(railVals(execution), ["0ms", "0", "1"]);
  sandbox[ITEM_GLOBAL]({ threadId, turnId, item: { id: "untimed", type: "commandExecution" } });
  sandbox[STATE_GLOBAL].render();
  assert.deepEqual(railVals(execution), ["—", "1", "1"]);
});

test("runtime renders placeholders then live metrics", () => {
  const source = codexLinuxStatsBarRuntimeSource();
  assert.equal(source.split(RUNTIME_MARKER).length - 1, 1);
  for (const name of [NOTIFY_GLOBAL, ITEM_GLOBAL, TURN_GLOBAL, STATE_GLOBAL]) {
    assert.match(source, new RegExp(`globalThis\\.${name}\\b`));
  }

  const { sandbox, document, infos } = runRuntime({ pathname: "/local/thread-1" });
  const bar = findBar(document);
  assert.ok(bar);
  assert.equal(bar.attrs.role, "status");
  assert.equal(bar.attrs["aria-live"], "polite");
  assert.equal(bar.attrs["data-empty"], "true");
  assert.deepEqual(railVals(railCell(bar, "cache")), ["—"]);
  assert.equal(railState(bar), "");
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["—", "—", "—"]);
  assert.deepEqual(railVals(railCell(bar, "execution")), ["—", "—", "—"]);
  assert.equal(railWalk(bar, n => n.attrs?.["data-cell"] === "context"), null);
  assert.deepEqual(railVals(railCell(bar, "pace")), ["—"]);
  assert.equal(bar.title, "");

  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  assert.ok(infos.some((line) => /receiving thread\/tokenUsage\/updated/.test(line)));
  assert.ok(infos.some((line) => /attached under composer/.test(line)));
  assert.equal(bar.attrs["data-empty"], "false");
  assert.deepEqual(railVals(railCell(bar, "cache")), ["90.0%"]);
  assert.equal(railState(bar), "warm");
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["100", "900", "50"]);
  assert.deepEqual(railVals(railCell(bar, "execution")), ["0ms", "0", "1"]);
  assert.equal(railWalk(bar, n => n.attrs?.["data-cell"] === "context"), null);
  assert.deepEqual(railVals(railCell(bar, "pace")), ["—"]);
  assert.equal(bar.title, "Thread total: In 171.8k · Out 496 · Cache 98.8%");

  sandbox[NOTIFY_GLOBAL](null);
  sandbox[NOTIFY_GLOBAL]({});
  assert.deepEqual(railVals(railCell(bar, "cache")), ["90.0%"]);
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["100", "900", "50"]);

  sandbox[ITEM_GLOBAL]({ item: { durationMs: 4200 } });
  sandbox[STATE_GLOBAL].render();
  assert.deepEqual(railVals(railCell(bar, "execution"))[0], "4.2s");

  sandbox[TURN_GLOBAL]({
    threadId: "thread-1", turn: { id: "turn-1", status: "completed", durationMs: 5000 },
  });
  sandbox[STATE_GLOBAL].render();
  assert.deepEqual(railVals(railCell(bar, "pace")), ["~10.0"]);
  assert.deepEqual(railVals(railCell(bar, "execution"))[0], "4.2s");
});

test("cold cache renders a cold label", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams({
    tokenUsage: {
      last: { inputTokens: 1000, cachedInputTokens: 100, outputTokens: 5 },
      total: null,
      modelContextWindow: 100000,
    },
  }));
  const bar = findBar(document);
  assert.deepEqual(railVals(railCell(bar, "cache")), ["10.0%"]);
  assert.equal(railState(bar), "cold");
});

test("replayed usage shows the thread total and historical cache hit rate", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  sandbox[NOTIFY_GLOBAL](usageParams());
  const bar = findBar(document);
  assert.deepEqual(railVals(railCell(bar, "cache")), ["90.0%"]);
  assert.equal(railState(bar), "history");
  assert.equal(railCell(bar, "tokens").children[0].textContent, "THREAD TOKENS");
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["1.98k", "169.9k", "496"]);
});

test("active cache keeps the measured hit rate beyond idle age thresholds", () => {
  for (const age of [31 * 60 * 1000, 25 * 3600 * 1000]) {
    for (const [cached, expected] of [[900, "warm"], [100, "cold"]]) {
      const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
      let now = Date.now() - age;
      sandbox.Date = { now: () => now };
      sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
      sandbox[NOTIFY_GLOBAL](usageParams({ tokenUsage: {
        last: { inputTokens: 1000, cachedInputTokens: cached, outputTokens: 5 }, total: null,
      } }));
      now += age;
      sandbox[STATE_GLOBAL].render();
      const bar = findBar(document);
      assert.equal(railState(bar), expected);
      assert.deepEqual(railVals(railCell(bar, "cache")), [cached === 900 ? "90.0%" : "10.0%"]);
      assert.equal(bar.attrs["data-live"], "generating");
    }
  }
});

test("completed cache ages from the latest request rather than the turn start", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  let now = Date.now() - 2 * 3600 * 1000;
  sandbox.Date = { now: () => now };
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  now += 2 * 3600 * 1000;
  sandbox[NOTIFY_GLOBAL](usageParams({ tokenUsage: {
    last: { inputTokens: 2000, cachedInputTokens: 1800, outputTokens: 10 }, total: null,
  } }));
  sandbox[TURN_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1", durationMs: 2 * 3600 * 1000 } });
  const bar = findBar(document);
  sandbox[STATE_GLOBAL].render();
  assert.equal(railState(bar), "warm");
  assert.deepEqual(railVals(railCell(bar, "cache")), ["90.0%"]);
  assert.equal(bar.attrs["data-live"], "frozen");
  now += 31 * 60 * 1000;
  sandbox[STATE_GLOBAL].render();
  assert.equal(railState(bar), "stale");
  assert.deepEqual(railVals(railCell(bar, "cache")), ["—"]);
});

test("completion without duration stops active cache without inventing Pace", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  let now = Date.now() - 31 * 60 * 1000;
  sandbox.Date = { now: () => now };
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  now += 31 * 60 * 1000;
  sandbox[TURN_GLOBAL]({ threadId: "thread-1", turn: { id: "other-turn" } });
  assert.equal(sandbox[STATE_GLOBAL].state.threads["thread-1"].currentTurnId, "turn-1");
  sandbox[TURN_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[STATE_GLOBAL].render();
  const bar = findBar(document);
  assert.equal(bar.attrs["data-live"], "frozen");
  assert.equal(railState(bar), "warm");
  assert.deepEqual(railVals(railCell(bar, "pace")), ["—"]);
});

test("expired usage decays cache display past retention", () => {
  const { document } = runRuntime({ pathname: "/local/thread-1",
    seedStorage: completedTurnFixture(Date.now() - 25 * 3600 * 1000).seedStorage });
  const bar = findBar(document);
  assert.deepEqual(railVals(railCell(bar, "cache")), ["—"]);
  assert.equal(railState(bar), "expired");
});

function enableComposerMetrics(sandbox) {
  sandbox.window.localStorage = {
    getItem(key) { return key === "codex-linux-show-composer-metrics" ? "true" : null; },
  };
}

test("runtime attaches a bar under every composer root", () => {
  const created = [];
  const insertedRefs = [];
  const firstRef = { marker: "first-ref" };
  const secondRef = { marker: "second-ref" };
  const body = { contains() { return true; } };
  body.insertBefore = function (el, ref) {
    insertedRefs.push(ref);
    el.parentNode = body;
    return el;
  };
  function form(ref, box) {
    return {
      parentNode: body, nextSibling: ref,
      getBoundingClientRect() { return { ...box }; },
    };
  }
  const firstForm = form(firstRef, { width: 400, height: 100, top: 500, bottom: 600 });
  const secondForm = form(secondRef, { width: 0, height: 0, top: 0, bottom: 0 });
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = { tag, className: "", textContent: "", title: "", attrs: {}, children: [], style: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); c.parentNode = this; return c; } };
      created.push(el);
      return el;
    },
    querySelectorAll() {
      return [
        { closest() { return firstForm; }, parentElement: firstForm },
        { closest() { return secondForm; }, parentElement: secondForm },
      ];
    },
    contains() { return true; },
    addEventListener() {},
  };
  const sandbox = {
    document,
    window: { innerHeight: 800, location: { pathname: "/local/thread-1" } },
    console: { info() {} },
    setTimeout() { return 999; },
    Date,
  };
  enableComposerMetrics(sandbox);
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  assert.deepEqual(insertedRefs, [firstRef, secondRef]);
  const bars = created.filter((el) => el.className === "codex-linux-stats-bar");
  assert.equal(bars.length, 2);
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  assert.deepEqual(railVals(railCell(bars[0], "cache")), ["90.0%"]);
  assert.deepEqual(railVals(railCell(bars[1], "cache")), ["90.0%"]);
});

test("runtime dedupes anchors resolving to the same root", () => {
  const created = [];
  const insertedRefs = [];
  const rootRef = { marker: "root-ref" };
  const body = { contains() { return true; } };
  body.insertBefore = function (el, ref) {
    insertedRefs.push(ref);
    el.parentNode = body;
    return el;
  };
  const root = {
    parentNode: body, nextSibling: rootRef,
    getBoundingClientRect() { return { width: 500, height: 160, top: 400, bottom: 560 }; },
  };
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = { tag, className: "", textContent: "", title: "", attrs: {}, children: [], style: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); c.parentNode = this; return c; } };
      created.push(el);
      return el;
    },
    querySelectorAll() {
      return [
        { closest() { return root; }, parentElement: root },
        { closest() { return root; }, parentElement: root },
        { closest() { return null; }, parentElement: root },
      ];
    },
    contains(el) { return el.parentNode === body; },
    addEventListener() {},
  };
  const sandbox = {
    document,
    window: { innerHeight: 800 },
    console: { info() {} },
    setTimeout() { return 999; },
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  assert.deepEqual(insertedRefs, [rootRef]);
  const bars = created.filter((el) => el.className === "codex-linux-stats-bar");
  assert.equal(bars.length, 1);
});

test("each bar shows its own root's conversation", () => {
  const created = [];
  const inserted = [];
  const body = { contains(el) { return inserted.includes(el); } };
  body.insertBefore = function (el, ref) {
    inserted.push(el);
    el.parentNode = body;
    return el;
  };
  body.appendChild = function (el) {
    inserted.push(el);
    el.parentNode = body;
    return el;
  };
  function root(id, conversationId) {
    return {
      id, parentNode: body, nextSibling: null,
      getBoundingClientRect() { return { width: 400, height: 100, top: 500, bottom: 600, left: 100, right: 500 }; },
      getAttribute(name) {
        return name === "data-conversation-id" ? conversationId : null;
      },
      querySelector() { return null; },
    };
  }
  function anchor(forRoot) {
    return { closest() { return forRoot; }, parentElement: forRoot };
  }
  const rootA = root("a", "thread-1");
  const rootB = root("b", "thread-2");
  inserted.push(rootA, rootB);
  const anchors = [anchor(rootA), anchor(rootB)];
  const location = { pathname: "/local/thread-2" };
  const localStorage = { getItem(key) {
    if (key === "codex-linux-show-composer-metrics") return "true";
    return key === "codex-linux-stats-bar-debug" ? "1" : null;
  } };
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = { tag, className: "", textContent: "", title: "", attrs: {}, children: [], style: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); c.parentNode = this; return c; } };
      created.push(el);
      return el;
    },
    querySelectorAll() { return anchors; },
    contains(el) { return inserted.includes(el); },
    addEventListener() {},
  };
  const sandbox = {
    document,
    window: { innerHeight: 800, innerWidth: 1200, location, localStorage },
    console: { info() {} },
    setTimeout() { return 999; },
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  const bars = () => created.filter((el) => el.className === "codex-linux-stats-bar");
  const thread2 = usageParams({
    threadId: "thread-2",
    turnId: "t9",
    tokenUsage: {
      last: { inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 20 },
      total: null,
      modelContextWindow: 100000,
    },
  });
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-2", turn: { id: "t9" } });
  sandbox[NOTIFY_GLOBAL](thread2);
  assert.equal(bars().length, 2);
  // Root attrs win over the route: A shows thread-1 though the URL names thread-2.
  assert.deepEqual(railVals(railCell(bars()[0], "cache")), ["90.0%"]);
  assert.deepEqual(railVals(railCell(bars()[1], "cache")), ["50.0%"]);
  const diags = created.filter((el) => el.attrs.id === "codex-linux-stats-bar-diag");
  assert.equal(diags.length, 1);
  assert.equal(diags[0].textContent, "stats roots=2 bars=2 vis=2 thr=thread-2 dom=read-1,read-2");
});

test("runtime attaches under the composer root", () => {
  const created = [];
  let insertedRef = null;
  const rootRef = { marker: "root-ref" };
  const body = { contains() { return true; } };
  body.insertBefore = function (el, ref) {
    insertedRef = ref;
    el.parentNode = body;
    return el;
  };
  const root = {
    parentNode: body, nextSibling: rootRef,
    getBoundingClientRect() { return { width: 500, height: 160, top: 400, bottom: 560 }; },
  };
  const anchor = { closest() { return root; }, parentElement: root };
  const seen = [];
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = { tag, className: "", textContent: "", title: "", attrs: {}, children: [], style: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); c.parentNode = this; return c; } };
      created.push(el);
      return el;
    },
    querySelectorAll(selector) {
      seen.push(selector);
      return [anchor];
    },
    contains(el) { return el.parentNode === body; },
    addEventListener() {},
  };
  const sandbox = {
    document,
    window: { innerHeight: 800 },
    console: { info() {} },
    setTimeout() { return 999; },
    Date,
  };
  enableComposerMetrics(sandbox);
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  assert.ok(seen.length > 0 && seen.every((s) => s === "[data-codex-composer-root]"));
  assert.equal(insertedRef, rootRef);
  assert.ok(findBar(document));
});

test("runtime falls back to broad anchors without roots", () => {
  const created = [];
  let insertedRef = null;
  const rootRef = { marker: "root-ref" };
  const body = { contains() { return true; } };
  body.insertBefore = function (el, ref) {
    insertedRef = ref;
    el.parentNode = body;
    return el;
  };
  const root = {
    parentNode: body, nextSibling: rootRef,
    getBoundingClientRect() { return { width: 500, height: 160, top: 400, bottom: 560 }; },
  };
  const anchor = { closest() { return root; }, parentElement: root };
  const seen = [];
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = { tag, className: "", textContent: "", title: "", attrs: {}, children: [], style: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); c.parentNode = this; return c; } };
      created.push(el);
      return el;
    },
    querySelectorAll(selector) {
      seen.push(selector);
      return selector === "[data-codex-composer-root]" ? [] : [anchor];
    },
    contains(el) { return el.parentNode === body; },
    addEventListener() {},
  };
  const sandbox = {
    document,
    window: { innerHeight: 800 },
    console: { info() {} },
    setTimeout() { return 999; },
    Date,
  };
  enableComposerMetrics(sandbox);
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  assert.equal(seen[0], "[data-codex-composer-root]");
  assert.ok(seen[1].includes("[contenteditable]:not([contenteditable='false'])"));
  assert.equal(insertedRef, rootRef);
  assert.ok(findBar(document));
});

test("composer discovery sleeps while disabled or hidden and resumes on relevant changes", (t) => {
  const { document, inserted } = makeFakeDom();
  const listeners = new Map(), timers = [];
  const listen = (name, fn) => listeners.set(name, fn);
  document.addEventListener = listen;
  let enabled = false, scans = 0, interval, notify, watching = false;
  const query = document.querySelectorAll;
  document.querySelectorAll = function (selector) {
    scans++;
    return query.call(this, selector);
  };
  class Observer {
    constructor(fn) { notify = fn; }
    observe() { watching = true; }
    disconnect() { watching = false; }
  }
  const window = {
    addEventListener: listen, MutationObserver: Observer, location: { pathname: "/" },
    localStorage: { getItem(key) { return key === "codex-linux-show-composer-metrics" ? String(enabled) : null; } },
  };
  vm.runInNewContext(codexLinuxStatsBarRuntimeSource(), {
    document, window, MutationObserver: Observer, console: { info() {} },
    setInterval(fn) { interval = fn; }, setTimeout(fn) { timers.push(fn); },
  });
  for (let i = 0; i < 30; i++) interval();
  assert.equal(scans, 0);
  assert.equal(watching, false);
  enabled = true;
  listeners.get("codex-linux-composer-stats-change")();
  assert.equal(scans, 1);
  assert.equal(watching, true);
  const rail = inserted.at(-1);
  assert.equal(rail.className, "codex-linux-stats-bar");
  const target = { closest() { return null; } };
  for (let i = 0; i < 30; i++) {
    notify([{ type: "attributes", attributeName: "style", target }]);
    notify([{ type: "childList", target, addedNodes: [{ nodeType: 3 }], removedNodes: [] }]);
  }
  assert.equal(timers.length, 0);
  notify([{ type: "attributes", attributeName: "data-conversation-id", target }]);
  notify([{ type: "attributes", attributeName: "contenteditable", target }]);
  assert.equal(timers.length, 1);
  timers.shift()();
  assert.equal(scans, 2);
  notify([{ type: "childList", target, addedNodes: [
    { nodeType: 1, matches: () => false, querySelector: selector => selector.includes("textarea") },
  ], removedNodes: [] }]);
  assert.equal(timers.length, 1);
  document.hidden = true;
  listeners.get("visibilitychange")();
  timers.shift()();
  interval();
  assert.equal(scans, 2);
  assert.equal(rail.hidden, true);
  document.hidden = false;
  listeners.get("visibilitychange")();
  assert.equal(scans, 3);
  assert.equal(rail.hidden, false);
  window.location.pathname = "/dots";
  listeners.get("popstate")();
  interval();
  assert.equal(scans, 3);
  window.location.pathname = "/";
  listeners.get("popstate")();
  assert.equal(scans, 4);
  enabled = false;
  listeners.get("storage")({ key: "codex-linux-show-composer-metrics" });
  assert.equal(watching, false);
  assert.equal(rail.hidden, true);
  enabled = true;
  listeners.get("storage")({ key: "codex-linux-show-composer-metrics" });
  assert.equal(scans, 5);
  assert.equal(rail.hidden, false);
  assert.equal(inserted.at(-1), rail);
  t.diagnostic("30 disabled intervals and 60 unrelated mutation batches triggered 0 discoveries");
});

test("mutation observer throttles attach scans", () => {
  const { document } = makeFakeDom();
  let observerCb = null;
  let observedOpts = null;
  const timers = [];
  const FakeObserver = function (cb) {
    observerCb = cb;
    this.observe = function (el, opts) { observedOpts = opts; };
    this.disconnect = function () {};
  };
  const sandbox = {
    document,
    window: { innerHeight: 800, MutationObserver: FakeObserver },
    MutationObserver: FakeObserver,
    console: { info() {} },
    setTimeout(fn, ms) { timers.push([fn, ms]); return timers.length; },
    Date,
  };
  enableComposerMetrics(sandbox);
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  assert.deepEqual(JSON.parse(JSON.stringify(observedOpts)), { childList: true, subtree: true, attributes: true });
  const outside = [{ target: { closest() { return null; } } }];
  const owned = [{ target: { closest() { return { className: "codex-linux-stats-bar" }; } } }];
  const before = timers.length;
  observerCb(owned);
  assert.equal(timers.length, before, "bar-owned mutations must not schedule an attach scan");
  let needlessLookups = 0;
  const later = { target: { closest() { needlessLookups++; return null; } } };
  observerCb([...owned, ...outside, later]);
  observerCb([later]);
  assert.equal(needlessLookups, 0, "stop inspecting records once a scan is scheduled");
  assert.equal(timers.length, before + 1);
  assert.equal(timers[0][1], 300);
  timers[0][0]();
  observerCb(outside);
  assert.equal(timers.length, before + 2);
});

test("runtime never measures a bar with getBoundingClientRect", () => {
  const { document } = makeFakeDom();
  let rectCalls = 0;
  const createElement = document.createElement;
  document.createElement = function (tag) {
    const el = createElement.call(document, tag);
    el.getBoundingClientRect = function () { rectCalls++; return { width: 400, height: 20 }; };
    return el;
  };
  let observerCb = null;
  const timers = [];
  const FakeObserver = function (cb) {
    observerCb = cb;
    this.observe = function () {};
    this.disconnect = function () {};
  };
  const sandbox = {
    document,
    window: {
      innerHeight: 800,
      MutationObserver: FakeObserver,
      localStorage: { getItem(key) { return key === "codex-linux-stats-bar-debug" ? "1" : null; } },
    },
    MutationObserver: FakeObserver,
    console: { info() {} },
    setTimeout(fn, ms) { timers.push([fn, ms]); return timers.length; },
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  const badge = document.created.find((el) => el.attrs.id === "codex-linux-stats-bar-diag");
  assert.ok(badge, "the test must exercise the enabled diagnostic path");
  const before = timers.length;
  observerCb([{ target: badge }]);
  assert.equal(timers.length, before, "the diagnostic badge must not schedule an attach scan");
  observerCb([{ target: { closest() { return null; } } }]);
  for (const [fn] of timers) fn();
  assert.equal(rectCalls, 0, "measuring a bar must not force a synchronous layout");
});

test("runtime leaves unchanged rail values untouched", () => {
  const { document } = makeFakeDom();
  let writes = 0;
  let queries = 0;
  const querySelectorAll = document.querySelectorAll;
  document.querySelectorAll = function (selector) {
    queries++;
    return querySelectorAll.call(document, selector);
  };
  const createElement = document.createElement;
  document.createElement = function (tag) {
    const el = createElement.call(document, tag);
    if (tag === "style") return el;
    const setAttribute = el.setAttribute;
    el.getAttribute = function (key) { return this.attrs[key] ?? null; };
    el.setAttribute = function (key, value) {
      writes++;
      setAttribute.call(this, key, value);
    };
    let value = "";
    Object.defineProperty(el, "textContent", {
      configurable: true,
      get() { return value; },
      set(v) { writes++; value = v; },
    });
    return el;
  };
  const params = usageParams();
  const sandbox = {
    document,
    window: { innerHeight: 800, location: { pathname: "/local/" + params.threadId } },
    console: { info() {} },
    Date: class extends Date { static now() { return 1000; } },
  };
  enableComposerMetrics(sandbox);
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  const beforeUsage = writes;
  sandbox[NOTIFY_GLOBAL](params);
  const afterFirstPaint = writes;
  assert.ok(afterFirstPaint > beforeUsage, "real usage must paint new rail values");
  const beforeRender = queries;
  sandbox[STATE_GLOBAL].render();
  const renderQueries = queries - beforeRender;
  assert.ok(renderQueries > 0, "the test must exercise composer discovery");
  const beforeEnsure = queries;
  sandbox[STATE_GLOBAL].ensureBar();
  assert.equal(queries - beforeEnsure, renderQueries, "a refresh needs only one discovery pass with diagnostics off");
  assert.equal(writes, afterFirstPaint, "repainting unchanged state must make no rail writes");
});

test("unknown conversation id blanks, id-less root without route blanks", () => {
  const created = [];
  const inserted = [];
  const body = { contains(el) { return inserted.includes(el); } };
  body.insertBefore = function (el, ref) {
    inserted.push(el);
    el.parentNode = body;
    return el;
  };
  function root(id, conversationId) {
    return {
      id, parentNode: body, nextSibling: null,
      getBoundingClientRect() { return { width: 400, height: 100, top: 500, bottom: 600, left: 100, right: 500 }; },
      getAttribute(name) {
        return name === "data-conversation-id" ? conversationId : null;
      },
      querySelector() { return null; },
    };
  }
  function anchor(forRoot) {
    return { closest() { return forRoot; }, parentElement: forRoot };
  }
  const rootC = root("c", "thread-9");
  const rootD = root("d", null);
  inserted.push(rootC, rootD);
  const anchors = [anchor(rootC), anchor(rootD)];
  const location = { pathname: "/" };
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = { tag, className: "", textContent: "", title: "", attrs: {}, children: [], style: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); c.parentNode = this; return c; } };
      created.push(el);
      return el;
    },
    querySelectorAll() { return anchors; },
    contains(el) { return inserted.includes(el); },
    addEventListener() {},
  };
  const sandbox = {
    document,
    window: { innerHeight: 800, innerWidth: 1200, location },
    console: { info() {} },
    setTimeout() { return 999; },
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  const bars = () => created.filter((el) => el.className === "codex-linux-stats-bar");
  sandbox[NOTIFY_GLOBAL](usageParams());
  assert.equal(bars().length, 2);
  assert.deepEqual(railVals(railCell(bars()[0], "cache")), ["—"]);
  assert.deepEqual(railVals(railCell(bars()[1], "cache")), ["—"]);
  assert.equal(sandbox[STATE_GLOBAL].state.threads["thread-1"].requests, 1);
});

test("falls back to the routed thread without a root id", () => {
  const created = [];
  const inserted = [];
  const body = { contains(el) { return inserted.includes(el); } };
  body.insertBefore = function (el, ref) {
    inserted.push(el);
    el.parentNode = body;
    return el;
  };
  function root(id) {
    return {
      id, parentNode: body, nextSibling: null,
      getBoundingClientRect() { return { width: 400, height: 100, top: 500, bottom: 600, left: 100, right: 500 }; },
      getAttribute() { return null; },
      querySelector() { return null; },
    };
  }
  function anchor(forRoot) {
    return { closest() { return forRoot; }, parentElement: forRoot };
  }
  const rootE = root("e");
  inserted.push(rootE);
  const anchors = [anchor(rootE)];
  const location = { pathname: "/local/thread-1" };
  const document = {
    readyState: "complete",
    body,
    head: { appendChild(el) { return el; } },
    documentElement: body,
    created,
    getElementById() { return null; },
    createElement(tag) {
      const el = { tag, className: "", textContent: "", title: "", attrs: {}, children: [], style: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); c.parentNode = this; return c; } };
      created.push(el);
      return el;
    },
    querySelectorAll() { return anchors; },
    contains(el) { return inserted.includes(el); },
    addEventListener() {},
  };
  const sandbox = {
    document,
    window: { innerHeight: 800, innerWidth: 1200, location },
    console: { info() {} },
    setTimeout() { return 999; },
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(codexLinuxStatsBarRuntimeSource(), sandbox);
  const bars = () => created.filter((el) => el.className === "codex-linux-stats-bar");
  const thread2 = usageParams({
    threadId: "thread-2",
    turnId: "t9",
    tokenUsage: {
      last: { inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 20 },
      total: null,
      modelContextWindow: 100000,
    },
  });
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  sandbox[NOTIFY_GLOBAL](thread2);
  assert.equal(bars().length, 1);
  assert.deepEqual(railVals(railCell(bars()[0], "cache")), ["90.0%"]);
});

test("diagnostic badge hides behind a debug flag", () => {
  const { document, timers, localStorage } = runRuntime();
  const diags = () => document.created.filter((el) => el.attrs.id === "codex-linux-stats-bar-diag");
  assert.equal(diags().length, 0);
  localStorage.setItem("codex-linux-stats-bar-debug", "1");
  timers[0][0]();
  assert.equal(diags().length, 1);
  assert.equal(diags()[0].textContent, "stats roots=1 bars=1 vis=1 thr=- dom=-");
  timers[0][0]();
  assert.equal(diags().length, 1);
});

test("render re-attaches a wiped bar", () => {
  const { sandbox, document, inserted } = runRuntime();
  const bars = () => document.created.filter((el) => el.className === "codex-linux-stats-bar");
  assert.equal(bars().length, 1);
  inserted.splice(inserted.indexOf(bars()[0]), 1);
  assert.equal(document.contains(bars()[0]), false);
  sandbox[STATE_GLOBAL].render();
  assert.equal(bars().length, 2);
  assert.equal(document.contains(bars()[1]), true);
});

test("boot wires a heartbeat and history hooks", () => {
  const { sandbox, document, timers, history } = runRuntime();
  assert.equal(timers.length, 1);
  assert.equal(timers[0][1], 2000);
  assert.equal(history.pushState.__codexLinuxStatsBarWrapped, true);
  assert.equal(history.replaceState.__codexLinuxStatsBarWrapped, true);
  timers[0][0]();
  history.pushState({}, "", "/thread/1");
  assert.ok(findBar(document));
});

test("descriptors target the current Rspack notification bundle", () => {
  const taps = descriptors.filter(({ phase }) => phase === "webview-asset");
  assert.equal(taps.length, 7);
  for (const descriptor of taps) {
    assert.equal(descriptor.ciPolicy, "optional");
    assert.equal(descriptor.pattern.test("24191.7b05d5cf83.js"), true);
    assert.equal(descriptor.pattern.test("app-shared-f3fd20bcd745.js"), false);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "composer-stats-bar-assets-"));
  try {
    const assetsDir = path.join(tempDir, "webview", "assets");
    const asyncDir = path.join(assetsDir, "async");
    fs.mkdirSync(asyncDir, { recursive: true });
    fs.writeFileSync(path.join(asyncDir, "24191.7b05d5cf83.js"), RSPACK_NOTIFICATION_CASES);
    const usageTap = descriptors.find((d) => d.id === "stats-bar-usage-tap");
    assert.equal(usageTap.assetMatch(RSPACK_NOTIFICATION_CASES), true);
    const result = patchAssetFiles(tempDir, usageTap.pattern, usageTap.apply, "missing");
    assert.deepEqual(result, {
      matched: 1,
      changed: 1,
      changedAssets: ["async/24191.7b05d5cf83.js"],
    });
    const patched = fs.readFileSync(path.join(asyncDir, "24191.7b05d5cf83.js"), "utf8");
    assert.match(patched, new RegExp(NOTIFY_GLOBAL));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runtime injection keeps the trailing export clause last", () => {
  const withExport = `${USAGE_CASE}\nconst a=1;export{a as WXt};`;
  const dispatch = withExport.replace("switch(m){",
    "switch(m){case`item/completed`:{let{item:i,threadId:d}=v.params;u.track(i);return;}" +
    "case`turn/completed`:{let{threadId:d,turn:r}=v.params;v.done(r);return;}");
  const patched = applyTurnTapPatch(applyItemTapPatch(applyUsageTapPatch(dispatch)));
  assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
  assert.match(patched, /export\{[^{}]*\};?\s*$/u);
  assert.ok(patched.lastIndexOf(RUNTIME_MARKER) < patched.lastIndexOf("export{"));

  const noExport = applyUsageTapPatch(USAGE_CASE);
  assert.ok(noExport.endsWith(codexLinuxStatsBarRuntimeSource()));

  const sourceMap = `${USAGE_CASE}\n//# sourceMappingURL=24191.7b05d5cf83.js.map`;
  const withSourceMap = applyUsageTapPatch(sourceMap);
  assert.match(withSourceMap, /\/\/# sourceMappingURL=24191\.7b05d5cf83\.js\.map$/u);
  assert.ok(withSourceMap.lastIndexOf(RUNTIME_MARKER) < withSourceMap.lastIndexOf("//# sourceMappingURL="));
});

test("a turn without a server start uses its own local clock after a server-timed turn", () => {
  const state = freshState();
  const { threadId, turnId } = usageParams();
  const next = turnId + "-next";
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: turnId, startedAt: 12 } }, 13000);
  codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: next } }, 15000);
  const thread = state.threads[threadId];
  assert.equal(thread.turnStats[turnId].serverStartedAt, 12000);
  assert.equal(thread.turnStartedAt[turnId], 12000);
  assert.equal(thread.turnStats[next].serverStartedAt, null);
  assert.equal(thread.turnStartedAt[next], 15000);
  assert.equal(codexLinuxStatsBarEmptyTurnStats().serverStartedAt, null);
});

test("turn scope accumulates per-turn totals and resets on turn start", () => {
  const state = freshState();
  assert.equal(codexLinuxStatsBarApplyTurnStart(state,
    { threadId: "thread-1", turn: { id: "turn-1" } }), true);
  codexLinuxStatsBarApplyUsage(state, usageParams(), 1000, 1000);
  codexLinuxStatsBarApplyUsage(state, usageParams({
    tokenUsage: { last: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 25 },
      total: null, modelContextWindow: 258400 },
  }), 2000, 1000);
  const entry = state.threads["thread-1"].turnStats["turn-1"];
  // IN/CACHED are the turn's latest single request, last-write-wins. They are
  // deliberately NOT sums: each request re-sends the entire conversation, so
  // 1000 + 500 would double-count the same context and grow quadratically.
  assert.equal(entry.in, 500);
  assert.equal(entry.out, 75);
  assert.equal(entry.cached, 100);
  assert.equal(entry.reqs, 2);
  assert.equal(state.threads["thread-1"].currentTurnId, "turn-1");
  assert.equal(codexLinuxStatsBarApplyTurnStart(state,
    { threadId: "thread-1", turn: { id: "turn-2" } }), true);
  assert.deepEqual(state.threads["thread-1"].turnStats["turn-2"],
    { ...codexLinuxStatsBarEmptyTurnStats(), seen: true });
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].reqs, 2);
  assert.equal(state.threads["thread-1"].currentTurnId, "turn-2");
});

test("usage adopts an unseen turn without resetting", () => {
  const state = freshState();
  codexLinuxStatsBarApplyUsage(state, usageParams({ turnId: "turn-9" }), 1000, 1000);
  assert.equal(state.threads["thread-1"].currentTurnId, "turn-9");
  assert.equal(state.threads["thread-1"].turnStats["turn-9"].reqs, 1);
  codexLinuxStatsBarApplyTurn(state, { threadId: "thread-1", turn: { id: "turn-9", durationMs: 500 } });
  assert.equal(state.threads["thread-1"].currentTurnId, null);
  assert.equal(state.threads["thread-1"].turnStats["turn-9"].reqs, 1);
});

test("item tool time lands on the turn scope", () => {
  const state = freshState();
  codexLinuxStatsBarApplyTurnStart(state, { threadId: "thread-1", turn: { id: "turn-1" } });
  codexLinuxStatsBarApplyUsage(state, usageParams(), 1000, 1000);
  assert.equal(codexLinuxStatsBarApplyItem(state,
    { threadId: "thread-1", turnId: "turn-1", item: { type: "command", durationMs: 250 } }), true);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 250);
  assert.equal(state.threads["thread-1"].toolMs, 250);
});

test("tool time reads the real duration struct, not a durationMs field", () => {
  const state = freshState();
  // The app-server reports item duration as a Rust struct. Reading a
  // `durationMs` field matches nothing on the wire, so tool time never
  // accumulated while fixtures that invented `durationMs` stayed green.
  codexLinuxStatsBarApplyTurnStart(state, { threadId: "thread-1", turn: { id: "turn-1" } });
  assert.equal(codexLinuxStatsBarApplyItem(state, {
    threadId: "thread-1", turnId: "turn-1",
    item: { type: "CommandExecution", duration: { secs: 0, nanos: 10_950_000 } },
  }), true);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 10.95);

  // Seconds component, and a whole-second value.
  assert.equal(codexLinuxStatsBarApplyItem(state, {
    threadId: "thread-1", turnId: "turn-1",
    item: { type: "CommandExecution", duration: { secs: 2, nanos: 500_000_000 } },
  }), true);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 2510.95);

  // An MCP call with a long real duration, as measured on a live thread.
  assert.equal(codexLinuxStatsBarApplyItem(state, {
    threadId: "thread-1", turnId: "turn-1",
    item: { type: "McpToolCall", duration: { secs: 8, nanos: 389_500_000 } },
  }), true);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 10900.45);

  // The legacy plain field still works for older fixtures, but is never
  // produced by the current wire format.
  assert.equal(codexLinuxStatsBarApplyItem(state, {
    threadId: "thread-1", turnId: "turn-1",
    item: { type: "CommandExecution", durationMs: 100 },
  }), true);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 11000.45);

  // An item carrying neither shape contributes nothing.
  assert.equal(codexLinuxStatsBarApplyItem(state, {
    threadId: "thread-1", turnId: "turn-1", item: { type: "Reasoning" },
  }), false);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 11000.45);

  // A malformed struct must not manufacture time from NaN.
  assert.equal(codexLinuxStatsBarApplyItem(state, {
    threadId: "thread-1", turnId: "turn-1",
    item: { type: "CommandExecution", duration: { secs: "x", nanos: 1 } },
  }), false);
  assert.equal(state.threads["thread-1"].turnStats["turn-1"].toolMs, 11000.45);
});

test("degrading states colour the value, and no meter or crown exists", () => {
  // A thin line across the pill that changes hue duplicates what the value's
  // own colour already says. The rail must carry no meter and no crown.
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  const bar = findBar(document);
  sandbox[NOTIFY_GLOBAL](usageParams({
    tokenUsage: {
      last: { inputTokens: 10, cachedInputTokens: 9, outputTokens: 50 },
      total: null, modelContextWindow: 258400,
    },
  }));
  const kinds = (n, acc = []) => {
    acc.push(n.className || "");
    for (const child of n.children || []) kinds(child, acc);
    return acc;
  };
  const classes = kinds(bar).join(" ");
  assert.equal(classes.includes("rail-crown"), false, "no crown line");
  assert.equal(classes.includes("rail-meter"), false, "no meter line");

  // Context pressure belongs to the upstream composer, not this rail.
  sandbox[NOTIFY_GLOBAL](usageParams({
    tokenUsage: {
      last: { inputTokens: 250_000, cachedInputTokens: 100_000, outputTokens: 50 },
      total: null, modelContextWindow: 258400,
    },
  }));
  assert.equal(bar.attrs["data-ctx"], undefined);
  const ctx = railWalk(bar, (n) => (n.className || "").split(" ").includes("rail-ctx-val"));
  assert.equal(ctx, null, "the duplicate context value is absent");
});

test("degrading cache colours the cache value itself", () => {
  const { seedStorage } = completedTurnFixture(Date.now() - 31 * 60 * 1000);
  const { document } = runRuntime({ pathname: "/local/thread-1", seedStorage });
  const bar = findBar(document);
  assert.equal(railState(bar), "stale");
  // Dead cache shows no live number, and the cache value carries the class the
  // stylesheet colours ochre.
  const cacheVal = railWalk(bar, (n) => n.className === "rail-val");
  assert.ok(cacheVal, "cache value node exists");
  assert.equal(bar.attrs["data-cache"], "stale");
});

test("bar tracks all requests in a live turn and clears them for its successor", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  const bar = findBar(document);
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["100", "900", "50"]);
  assert.deepEqual(railVals(railCell(bar, "execution"))[2], "1");
  sandbox[NOTIFY_GLOBAL](usageParams({
    tokenUsage: { last: { inputTokens: 500, cachedInputTokens: 500, outputTokens: 25 },
      total: null, modelContextWindow: 258400 },
  }));
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["100", "1.40k", "75"]);
  assert.deepEqual(railVals(railCell(bar, "execution"))[2], "2");
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-2" } });
  // With no requests, token usage is unavailable for the new turn.
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["—", "—", "—"]);
  assert.deepEqual(railVals(railCell(bar, "execution"))[2], "0");
  sandbox[TURN_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-2", durationMs: 400 } });
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["—", "—", "—"]);
  assert.deepEqual(railVals(railCell(bar, "execution"))[2], "0");
});

test("bar scopes Requests to the current turn across multi-turn threads", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  const bar = findBar(document);
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams());
  assert.deepEqual(railVals(railCell(bar, "execution"))[2], "1");
  assert.equal(railHover(bar).TURNS, "1");
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-2" } });
  sandbox[NOTIFY_GLOBAL](usageParams({ turnId: "turn-2" }));
  // The thread now holds two turns with usage; the rail still describes one
  // while the hover card carries the cumulative turns.
  assert.deepEqual(railVals(railCell(bar, "execution"))[2], "1");
  assert.equal(railHover(bar).TURNS, "2");
});

test("restoring an empty successor keeps prior thread totals out of the turn cells", () => {
  const usage = usageParams();
  const { threadId, turnId } = usage;
  const pathname = "/local/" + threadId;
  const { sandbox, localStorage } = runRuntime({ pathname });
  sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: turnId } });
  sandbox[NOTIFY_GLOBAL](usage);
  sandbox[TURN_GLOBAL]({ threadId, turn: { id: turnId, durationMs: 900 } });
  const next = turnId + "-next";
  sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: next } });
  sandbox[TURN_GLOBAL]({ threadId, turn: { id: next, durationMs: 300 } });
  const keys = ["codex-linux-stats-bar-completed-v1", "codex-linux-stats-bar-usage-v1"];
  const seedStorage = Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)]));
  assert.ok(keys.every(key => seedStorage[key]));
  const restored = runRuntime({ pathname, seedStorage });
  const bar = findBar(restored.document);
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["—", "—", "—"]);
  assert.deepEqual(railVals(railCell(bar, "execution")), ["0ms", "0", "0"]);
  assert.match(bar.title, /Thread total/);
});

test("known thread totals stay visible when idle and after a completed-turn snapshot is restored", () => {
  const params = usageParams();
  const pathname = "/local/" + params.threadId;
  const { sandbox, document, localStorage } = runRuntime({ pathname });
  sandbox[TURN_START_GLOBAL]({ threadId: params.threadId, turn: { id: params.turnId } });
  sandbox[NOTIFY_GLOBAL](params);
  const label = (doc) => railCell(findBar(doc), "tokens").children[0].textContent;
  assert.equal(label(document), "TOKENS");
  sandbox[TURN_GLOBAL]({ threadId: params.threadId, turn: { id: params.turnId } });
  assert.equal(label(document), "THREAD TOKENS");
  const keys = ["codex-linux-stats-bar-usage-v1", "codex-linux-stats-bar-completed-v1"];
  const seedStorage = Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)]));
  assert.ok(seedStorage[keys[1]], "the restart includes completed-turn data");
  const restored = runRuntime({ pathname, seedStorage });
  assert.equal(label(restored.document), "THREAD TOKENS");
  assert.deepEqual(railVals(railCell(findBar(restored.document), "tokens")), ["1.98k", "169.9k", "496"]);
});

test("restart restores reported usage before any notification without inventing execution or pace", () => {
  const { threadId } = usageParams();
  const pathname = "/local/" + threadId;
  const { sandbox: original, localStorage } = runRuntime({ pathname });
  original[NOTIFY_GLOBAL](usageParams());
  const key = "codex-linux-stats-bar-usage-v1";
  const seedStorage = { [key]: localStorage.getItem(key) };
  const { sandbox, document } = runRuntime({ pathname, seedStorage });
  const bar = findBar(document);
  assert.deepEqual(railVals(railCell(bar, "cache")), ["90.0%"]);
  assert.equal(railState(bar), "history");
  assert.equal(railCell(bar, "tokens").children[0].textContent, "THREAD TOKENS");
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["1.98k", "169.9k", "496"]);
  assert.deepEqual(railVals(railCell(bar, "execution")), ["—", "—", "—"]);
  assert.deepEqual(railVals(railCell(bar, "pace")), ["—"]);

  const other = runRuntime({ pathname: "/local/unseen-thread", seedStorage });
  assert.deepEqual(railVals(railCell(findBar(other.document), "tokens")), ["—", "—", "—"]);
  sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: "next-turn" } });
  assert.equal(railCell(bar, "tokens").children[0].textContent, "TOKENS");
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["—", "—", "—"]);
});

test("historic usage without a thread total is labeled last request", () => {
  const params = usageParams();
  params.tokenUsage.total = null;
  const { sandbox, document } = runRuntime({ pathname: "/local/" + params.threadId });
  sandbox[NOTIFY_GLOBAL](params);
  const tokens = railCell(findBar(document), "tokens");
  assert.equal(tokens.children[0].textContent, "LAST REQUEST");
  assert.deepEqual(railVals(tokens), ["100", "900", "50"]);
});

function completedTurnFixture(completedAt) {
  const { threadId, turnId, tokenUsage } = usageParams();
  const { sandbox, document, localStorage } = runRuntime({ pathname: "/local/" + threadId });
  const durationMs = 65 * 60 * 1000;
  let now = completedAt - durationMs;
  sandbox.Date = { now: () => now };
  sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: turnId } });
  now += 5000;
  sandbox[NOTIFY_GLOBAL](usageParams());
  sandbox[ITEM_GLOBAL]({ threadId, turnId, item: { id: "tool", type: "dynamicToolCall", durationMs: 4200 } });
  now = completedAt - 1000;
  sandbox[NOTIFY_GLOBAL](usageParams({ tokenUsage: { ...tokenUsage, last: { ...tokenUsage.last, outputTokens: 55 } } }));
  now = completedAt;
  sandbox[TURN_GLOBAL]({ threadId, turn: { id: turnId, durationMs } });
  const key = "codex-linux-stats-bar-completed-v1";
  return { bar: findBar(document), seedStorage: { [key]: localStorage.getItem(key) } };
}

test("restart restores whole-turn metrics and ages cache from completion", () => {
  for (const [ageMs, expected, cacheText] of [
    [60 * 1000, "warm", "90.0%"],
    [31 * 60 * 1000, "stale", "—"],
    [25 * 3600 * 1000, "expired", "—"],
  ]) {
    const { bar: original, seedStorage } = completedTurnFixture(Date.now() - ageMs);
    const { threadId } = usageParams();
    const { sandbox, document } = runRuntime({ pathname: "/local/" + threadId, seedStorage });
    const bar = findBar(document);
    assert.deepEqual(railVals(railCell(bar, "execution")), ["4.2s", "1", "2"]);
    sandbox[NOTIFY_GLOBAL](usageParams());
    assert.deepEqual(railVals(railCell(bar, "cache")), [cacheText]);
    assert.equal(railState(bar), expected);
    for (const cell of ["tokens", "execution", "pace"]) {
      assert.deepEqual(railVals(railCell(bar, cell)), railVals(railCell(original, cell)));
    }
    sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: "next-turn" } });
    assert.deepEqual(railVals(railCell(bar, "tokens")), ["—", "—", "—"]);
  }
});

test("turn-start tap finds the real case shape and skips drift", () => {
  const site = findTapSite("switch(m){case`turn/started`:{let{threadId:t,turn:u}=v.params;v.open(u);return;}}",
    TURN_STARTED_EVENT, ["threadId", "turn"]);
  assert.ok(site);
  const patched = applyTurnStartTapPatch("switch(m){case`turn/started`:{let{threadId:t,turn:u}=v.params;v.open(u);return;}}");
  assert.ok(patched.includes(`${TURN_START_GLOBAL}(v.params)`));
  assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
  assert.equal(applyTurnStartTapPatch(USAGE_CASE), USAGE_CASE);
});

test("event taps isolate the conversation reducer from telemetry and grouped cases", () => {
  const source = 'function reducer(e,t){let{manager:m,notificationContext:c}=e;switch(t.method){' +
    'case`item/completed`:{let{item:i,threadId:id}=t.params;m.updateConversationState(id);break}}}' +
    'function telemetry(r){switch(r.method){case`item/completed`:{let{item:i,threadId:id}=r.params;return}}}' +
    'function routing(x){switch(x.method){case`item/completed`:case`other`:{let{item:i,threadId:id}=x.params;break}}}';
  const patched = applyItemTapPatch(source);
  assert.notEqual(patched, source);
  assert.equal(patched.split(ITEM_GLOBAL + "(t.params)").length - 1, 1);
  assert.equal(patched.includes(ITEM_GLOBAL + "(r.params)"), false);
  assert.equal(patched.includes(ITEM_GLOBAL + "(x.params)"), false);
  assert.equal(findTapSite(source + source, ITEM_COMPLETED_EVENT, ["item", "threadId"]), null);
  assert.equal(findTapSite('case`item/completed`:{noop();}case`other`:{let{item:i,threadId:id}=x.params;',
    ITEM_COMPLETED_EVENT, ["item", "threadId"]), null);
});

test("four-cell rail sums token usage within the visible turn", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams({
    tokenUsage: {
      last: { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50 },
      total: { inputTokens: 484028, cachedInputTokens: 435000, outputTokens: 3210 },
      modelContextWindow: 258400,
    },
  }));
  sandbox[NOTIFY_GLOBAL](usageParams({
    turnId: "turn-1",
    tokenUsage: {
      last: { inputTokens: 50000, cachedInputTokens: 45000, outputTokens: 100 },
      total: { inputTokens: 534028, cachedInputTokens: 480000, outputTokens: 3310 },
      modelContextWindow: 258400,
    },
  }));
  const bar = findBar(document);
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["5.10k", "45.9k", "150"]);
  assert.equal(railWalk(bar, n => n.attrs?.["data-cell"] === "context"), null);
  assert.equal(bar.attrs["data-ctx"], undefined);
});

test("full context windows do not restore the removed context column", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  sandbox[TURN_START_GLOBAL]({ threadId: "thread-1", turn: { id: "turn-1" } });
  sandbox[NOTIFY_GLOBAL](usageParams({
    tokenUsage: {
      last: { inputTokens: 300000, cachedInputTokens: 270000, outputTokens: 100 },
      total: { inputTokens: 300000, cachedInputTokens: 270000, outputTokens: 100 },
      modelContextWindow: 258400,
    },
  }));
  const bar = findBar(document);
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["30.0k", "270.0k", "100"]);
  assert.equal(railWalk(bar, n => n.attrs?.["data-cell"] === "context"), null);
  assert.equal(bar.attrs["data-ctx"], undefined);
  assert.equal(railWalk(bar, (n) => n.className && n.className.includes("rail-crown-fill")), null);
});

test("queued turns reset tokens and late usage stays on its original turn", () => {
  const threadId = "token-scope";
  const { sandbox, document } = runRuntime({ pathname: "/local/" + threadId });
  const tokens = () => railVals(railCell(findBar(document), "tokens"));
  const start = id => sandbox[TURN_START_GLOBAL]({ threadId, turn: { id } });
  const finish = id => sandbox[TURN_GLOBAL]({ threadId, turn: { id } });
  const record = (turnId, inputTokens, outputTokens) => sandbox[NOTIFY_GLOBAL]({
    threadId, turnId, tokenUsage: { last: { inputTokens, outputTokens } },
  });

  start("first");
  record("first", 100, 10);
  record("first", 300, 40);
  finish("first");
  assert.deepEqual(tokens(), ["—", "—", "50"]);

  start("queued");
  assert.deepEqual(tokens(), ["—", "—", "—"]);
  record("first", 500, 80);
  assert.deepEqual(tokens(), ["—", "—", "—"]);
  record("queued", 200, 30);
  finish("queued");
  record("first", 350, 60);
  assert.deepEqual(tokens(), ["—", "—", "30"]);

  record("queued", 150, 5);
  assert.deepEqual(tokens(), ["—", "—", "35"]);
  assert.equal(findBar(document).attrs["data-live"], "frozen");
});

test("history-only usage keeps context absent", () => {
  const { sandbox, document } = runRuntime({ pathname: "/local/thread-1" });
  sandbox[NOTIFY_GLOBAL](usageParams({
    tokenUsage: {
      last: null,
      total: { inputTokens: 534028, cachedInputTokens: 480000, outputTokens: 3310 },
      modelContextWindow: 258400,
    },
  }));
  const bar = findBar(document);
  assert.match(bar.title, /Thread total/);
  assert.deepEqual(railVals(railCell(bar, "execution")), ["—", "—", "—"]);
  assert.deepEqual(railVals(railCell(bar, "tokens")), ["—", "—", "—"]);
  assert.equal(railWalk(bar, n => n.attrs?.["data-cell"] === "context"), null);
});

test("a turnless completion closes the earlier open call even when the current turn already completed the same item id", () => {
  const state = freshState();
  const threadId = "thread-1";
  assert.equal(codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: "turn-1" } }, 1000), true);
  assert.equal(codexLinuxStatsBarApplyItemStart(state, { threadId, turnId: "turn-1", startedAtMs: 1000,
    item: { id: "call", type: "commandExecution" } }, 1100), true);
  assert.equal(codexLinuxStatsBarApplyTurnStart(state, { threadId, turn: { id: "turn-2" } }, 2000), true);
  assert.equal(codexLinuxStatsBarApplyItemStart(state, { threadId, turnId: "turn-2", startedAtMs: 2000,
    item: { id: "call", type: "commandExecution" } }, 2100), true);
  assert.equal(codexLinuxStatsBarApplyItem(state, { threadId, turnId: "turn-2", completedAtMs: 2500,
    item: { id: "call", type: "commandExecution", durationMs: 400 } }, 2600), true);
  assert.equal(state.threads[threadId].toolItems["turn-2\ncall"].completed, true);
  assert.equal(state.threads[threadId].toolItems["turn-1\ncall"].completed, false, "turn 1's call is still open");
  assert.equal(codexLinuxStatsBarApplyItem(state, { threadId, completedAtMs: 3000,
    item: { id: "call", type: "commandExecution", durationMs: 1800 } }, 3100), true);
  assert.ok(state.threads[threadId].toolItems["turn-1\ncall"].completed, "the turnless completion lands on the open call");
});

test("a tool completion without a thread id still persists the completed turn's tool timing", () => {
  const { threadId, turnId } = usageParams();
  const { sandbox, localStorage } = runRuntime({ pathname: "/local/" + threadId });
  const key = "codex-linux-stats-bar-completed-v1";
  let now = Date.now() - 100000;
  sandbox.Date = { now: () => now };
  sandbox[TURN_START_GLOBAL]({ threadId, turn: { id: turnId } });
  now += 5000;
  sandbox[NOTIFY_GLOBAL](usageParams());
  now += 5000;
  sandbox[TURN_GLOBAL]({ threadId, turn: { id: turnId, durationMs: 10000 } });
  const before = localStorage.getItem(key);
  assert.ok(before, "the completed turn was persisted");
  sandbox[ITEM_GLOBAL]({ turnId, completedAtMs: now - 2000,
    item: { id: "late-tool", type: "dynamicToolCall", durationMs: 1500 } });
  assert.notEqual(localStorage.getItem(key), before, "the late tool changed the persisted tool timing");
});

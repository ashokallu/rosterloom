"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { settingsDescriptor } = require("./settings.js");

// Composer stats bar (per-turn scope).
//
// Taps the shared bundle's app-server notification dispatcher: the
// `thread/tokenUsage/updated` case feeds usage state, item start/completion
// cases feed tool timing, `turn/started` opens a per-turn scope, and
// `turn/completed` closes it. An injected runtime renders a persistent
// bar under every composer root showing the current (or most recent)
// turn's live totals; thread totals stay in the tooltip.
// All descriptors are optional and fail soft: any
// upstream drift leaves the bundle unchanged with a warning, and the bar
// degrades to placeholders when no data has arrived.

const RUNTIME_MARKER = "codexLinuxStatsBarV1";
const NOTIFY_GLOBAL = "__codexLinuxStatsBarNotify";
const ITEM_GLOBAL = "__codexLinuxStatsBarItem";
const ITEM_START_GLOBAL = "__codexLinuxStatsBarItemStart";
const TURN_GLOBAL = "__codexLinuxStatsBarTurn";
const TURN_START_GLOBAL = "__codexLinuxStatsBarTurnStart";
const TIMINGS_GLOBAL = "__codexLinuxStatsBarTimings";
const STATE_GLOBAL = "__codexLinuxStatsBar";
const ACTIVE_PATH_GLOBAL = "__codexLinuxStatsBarActivePath";
const TOKEN_USAGE_EVENT = "thread/tokenUsage/updated";
const ITEM_COMPLETED_EVENT = "item/completed";
const ITEM_STARTED_EVENT = "item/started";
const TURN_COMPLETED_EVENT = "turn/completed";
const TURN_STARTED_EVENT = "turn/started";
const MAX_TRACKED_TURNS = 1000;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Pure formatting/state helpers. Serialized into the bundle runtime via
// toString(), so they must stay dependency-free.
function codexLinuxStatsBarFmtCount(value) {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(2)}k`;
  return String(Math.floor(value));
}

function codexLinuxStatsBarFmtPct(fraction) {
  if (!Number.isFinite(fraction) || fraction < 0) return "—";
  return `${(fraction * 100).toFixed(1)}%`;
}

function codexLinuxStatsBarFmtSecs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(Math.min(ms, 59_900) / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function codexLinuxStatsBarFmtToks(value) {
  if (!Number.isFinite(value) || value < 0) return "—";
  return value.toFixed(1);
}

// The app-server reports an item's duration as a Rust struct, `duration:
// {secs, nanos}`, not as a millisecond field. Reading `durationMs` silently
// matches nothing on the wire, so tool time never accumulated while the tests
// that fixture `durationMs` stayed green. Accept the struct first, keep the
// plain field for older fixtures, and return null for anything else.
function codexLinuxStatsBarItemMs(item) {
  const duration = item && typeof item === "object" ? item.duration : null;
  if (duration && typeof duration === "object" &&
      Number.isFinite(duration.secs) && Number.isFinite(duration.nanos)) {
    const ms = duration.secs * 1000 + duration.nanos / 1e6;
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  if (item && typeof item === "object" && Number.isFinite(item.durationMs) && item.durationMs >= 0) {
    return item.durationMs;
  }
  return null;
}

function codexLinuxStatsBarCacheFraction(inputTokens, cachedInputTokens) {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return null;
  if (!Number.isFinite(cachedInputTokens) || cachedInputTokens < 0) return null;
  return Math.min(1, cachedInputTokens / inputTokens);
}

// The percentage is a measured request hit rate, not provider cache residency.
// Active observed turns keep that measurement regardless of turn length.
// Idle measurements age locally; replay without a known anchor is history.
// Thresholds are literals: this helper is serialized via toString().
function codexLinuxStatsBarCacheState(inputTokens, cachedInputTokens, ageMs, known, active = false) {
  const frac = codexLinuxStatsBarCacheFraction(inputTokens, cachedInputTokens);
  if (frac == null) return null;
  if (!known) return "history";
  if (!active && Number.isFinite(ageMs) && ageMs > 24 * 3600 * 1000) return "expired";
  if (!active && Number.isFinite(ageMs) && ageMs > 30 * 60 * 1000) return "stale";
  if (frac < 0.8) return "cold";
  return "warm";
}

function codexLinuxStatsBarEmptyTurnStats() {
  // Cache uses the latest request's context. Tokens IN and OUT measure all
  // requests in the turn, including input context repeated across requests.
  return { in: null, cached: null, inputTotal: 0, cachedTotal: 0, out: 0, reasoning: 0, reqs: 0, calls: 0, toolCalls: 0, toolMs: 0,
    seen: false, completed: false, serverStartedAt: null, inputIncomplete: false, cacheIncomplete: false, paceIncomplete: false, lastUsageSig: null };
}

function codexLinuxStatsBarEmptyThread() {
  return {
    turnIds: [], requests: 0, toolMs: 0, toolCalls: 0, lastSig: null,
    last: null, total: null, contextWindow: null, updatedAt: 0,
    lastTurnId: null, turnMs: null, turnToolMs: Object.create(null), toks: null,
    turnStats: Object.create(null), currentTurnId: null, latestStartedTurnId: null,
    toolItems: Object.create(null), turnToolIntervals: Object.create(null), turnToolSpans: Object.create(null),
    modelItems: Object.create(null), turnModelIntervals: Object.create(null),
    modelWindow: Object.create(null),
    turnStartedAt: Object.create(null),
  };
}

// Opens a per-turn scope. An explicit turn start selects that turn for display.
// Earlier usage for the same turn survives if its notification arrived first.
function codexLinuxStatsBarOpenTurn(state, threadId, turnId, reset) {
  if (typeof threadId !== "string" || !threadId) return null;
  if (typeof turnId !== "string" || !turnId) return null;
  let thread = state.threads[threadId];
  if (!thread) {
    thread = state.threads[threadId] = codexLinuxStatsBarEmptyThread();
  }
  if (!thread.turnStats || typeof thread.turnStats !== "object") {
    thread.turnStats = Object.create(null);
  }
  if (!thread.turnStats[turnId]) {
    thread.turnStats[turnId] = codexLinuxStatsBarEmptyTurnStats();
    const keys = Object.keys(thread.turnStats);
    while (keys.length > 50) delete thread.turnStats[keys.shift()];
  }
  // reset=true arrives only via turn/started, which fires for live turns and
  // never for replayed history: it marks the scope's warmth age as known.
  const scope = thread.turnStats[turnId];
  if (reset) {
    scope.seen = true;
    thread.latestStartedTurnId = turnId;
  }
  if (!scope.completed && thread.turnMs?.turnId !== turnId &&
      (!thread.latestStartedTurnId || thread.latestStartedTurnId === turnId))
    thread.currentTurnId = turnId;
  return scope;
}

function codexLinuxStatsBarUsageSig(turnId, last, total) {
  const part = (u) => (u ? `${u.inputTokens ?? ""}/${u.outputTokens ?? ""}` : "");
  return `${turnId ?? ""}|${part(last)}|${part(total)}`;
}

// Applies one `thread/tokenUsage/updated` payload. Recording is
// last-write-wins per thread. Each bar's display is bound per root (DOM
// conversation id, then the `/local/` route); bars with no resolvable
// thread stay blank. Exact duplicate deliveries (retries, dual bundles)
// are ignored. (state.activeThreadId only feeds item ingestion.)
function codexLinuxStatsBarApplyUsage(state, params, now, maxTurns) {
  if (!params || typeof params !== "object") return false;
  const threadId = params.threadId;
  const turnId = params.turnId;
  const usage = params.tokenUsage;
  if (typeof threadId !== "string" || !threadId) return false;
  if (!usage || typeof usage !== "object") return false;
  const last = usage.last != null && typeof usage.last === "object" ? usage.last : null;
  const total = usage.total != null && typeof usage.total === "object" ? usage.total : null;
  if (!last && !total) return false;
  let thread = state.threads[threadId];
  if (!thread) {
    thread = state.threads[threadId] = codexLinuxStatsBarEmptyThread();
  }
  const scopeId = typeof turnId === "string" && turnId ? turnId : null;
  const sig = codexLinuxStatsBarUsageSig(turnId, last, total);
  if (thread.lastSig === sig || (scopeId && thread.turnStats[scopeId]?.lastUsageSig === sig)) return true;
  thread.lastSig = sig;
  if (typeof turnId === "string" && turnId && thread.turnIds.indexOf(turnId) === -1) {
    thread.turnIds.push(turnId);
    if (thread.turnIds.length > maxTurns) {
      thread.turnIds.splice(0, thread.turnIds.length - maxTurns);
    }
  }
  thread.requests += 1;
  if (last) thread.last = last;
  if (total) thread.total = total;
  if (Number.isFinite(usage.modelContextWindow) && usage.modelContextWindow > 0) {
    thread.contextWindow = usage.modelContextWindow;
  }
  thread.updatedAt = now;
  if (scopeId && (!thread.latestStartedTurnId || thread.latestStartedTurnId === scopeId)) thread.lastTurnId = scopeId;
  if (scopeId && last) {
    const scope = codexLinuxStatsBarOpenTurn(state, threadId, scopeId, false);
    if (scope) {
      scope.lastUsageSig = sig;
      if (Number.isFinite(last.inputTokens) && last.inputTokens >= 0) {
        scope.in = last.inputTokens;
        scope.inputTotal += last.inputTokens;
      } else scope.inputIncomplete = true;
      if (Number.isFinite(last.outputTokens) && last.outputTokens >= 0) scope.out += last.outputTokens;
      else scope.paceIncomplete = true;
      if (Number.isFinite(last.cachedInputTokens) && last.cachedInputTokens >= 0) {
        scope.cached = last.cachedInputTokens;
        if (Number.isFinite(last.inputTokens) && last.cachedInputTokens <= last.inputTokens)
          scope.cachedTotal += last.cachedInputTokens;
        else scope.cacheIncomplete = true;
      } else {
        scope.cacheIncomplete = true;
      }
      if (Number.isFinite(last.reasoningOutputTokens) && last.reasoningOutputTokens >= 0) {
        scope.reasoning += last.reasoningOutputTokens;
      }
      scope.reqs += 1;
      scope.updatedAt = now;
      const window = thread.modelWindow[scopeId];
      if (window && now >= window[0]) {
        codexLinuxStatsBarAddInterval(thread.turnModelIntervals, scopeId, [window[0], now]);
        delete thread.modelWindow[scopeId];
      }
    }
  }
  codexLinuxStatsBarFinalizeToks(thread);
  state.activeThreadId = threadId;
  return true;
}

// Observe tool starts so calls without an embedded duration are timed too.
function codexLinuxStatsBarIsTool(item) {
  return item && ["commandExecution", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall",
    "fileChange", "webSearch", "imageGeneration", "imageView", "sleep"].includes(item.type);
}

function codexLinuxStatsBarMergeIntervals(intervals) {
  intervals.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const current of intervals) {
    const last = merged[merged.length - 1];
    if (last && current[0] <= last[1]) last[1] = Math.max(last[1], current[1]);
    else merged.push(current.slice());
  }
  return merged;
}

function codexLinuxStatsBarAddInterval(map, turnId, interval) {
  map[turnId] = codexLinuxStatsBarMergeIntervals([...(map[turnId] || []), interval]);
}

// Associate observed model activity with its usage boundary. These are not
// provider request durations: missing TTFT/hidden activity remains unknown.
function codexLinuxStatsBarApplyModelItem(state, params, now, completed) {
  const item = params?.item;
  if (!item || !["agentMessage", "reasoning", "plan"].includes(item.type) ||
      typeof item.id !== "string" || !item.id ||
      typeof params.threadId !== "string" || !params.threadId ||
      typeof params.turnId !== "string" || !params.turnId) return false;
  const thread = state.threads[params.threadId] ||= codexLinuxStatsBarEmptyThread();
  const key = params.turnId + "\n" + item.id;
  const prior = thread.modelItems[key];
  if (prior?.completed || (prior && !completed)) return false;
  if (completed && !prior) return false;
  const stamp = completed ? params.completedAtMs : params.startedAtMs;
  const at = Number.isFinite(stamp) && stamp > 0 ? stamp : now;
  if (completed && (prior.serverClock !== (Number.isFinite(stamp) && stamp > 0) || at < prior.startedAt)) return false;
  thread.modelItems[key] = completed ? { ...prior, completed: true } : {
    startedAt: at, serverClock: Number.isFinite(stamp) && stamp > 0, completed: false,
  };
  const window = thread.modelWindow[params.turnId];
  thread.modelWindow[params.turnId] = [Math.min(window?.[0] ?? at, prior?.startedAt ?? at),
    Math.max(window?.[1] ?? at, at)];
  const keys = Object.keys(thread.modelItems);
  while (keys.length > 2000) {
    const old = keys.shift();
    if (thread.modelItems[old].completed) delete thread.modelItems[old];
  }
  codexLinuxStatsBarFinalizeToks(thread);
  return true;
}

function codexLinuxStatsBarApplyItemStart(state, params, now = Date.now()) {
  if (codexLinuxStatsBarApplyModelItem(state, params, now, false)) return true;
  const item = params && params.item;
  if (!item || typeof item.id !== "string" || !item.id ||
      !codexLinuxStatsBarIsTool(item) ||
      typeof params.threadId !== "string" || !params.threadId ||
      typeof params.turnId !== "string" || !params.turnId) return false;
  const thread = state.threads[params.threadId] ||= codexLinuxStatsBarEmptyThread();
  thread.turnStats[params.turnId] ||= codexLinuxStatsBarEmptyTurnStats();
  const key = params.turnId + "\n" + item.id;
  if (thread.toolItems[key]) return false;
  thread.turnStats[params.turnId].calls += 1;
  const serverClock = Number.isFinite(params.startedAtMs) && params.startedAtMs > 0;
  thread.toolItems[key] = { turnId: params.turnId, startedAt: serverClock ? params.startedAtMs : now,
    observedAt: now, serverClock, completed: false };
  return true;
}

// Tool time is the union of measured call lifecycles, so parallel or background
// calls count once. A duration without a usable endpoint is a lower bound.
function codexLinuxStatsBarToolUnionMs(thread, turnId, now) {
  const scope = thread.turnStats?.[turnId];
  const turnSpan = thread.turnMs?.turnId === turnId ? thread.turnMs : null;
  const from = turnSpan?.startedAt ?? scope?.serverStartedAt;
  const to = turnSpan?.endedAt ?? scope?.completedAt ?? now;
  const bounded = Number.isFinite(from) && Number.isFinite(to) && to >= from;
  const maximum = turnSpan?.durationMs ?? (bounded ? to - from : Infinity);
  if (scope?.retainedToolSpanMs != null)
    return Math.min(maximum, Math.max(scope.retainedToolSpanMs, scope.unplacedToolMs || 0));
  const intervals = (thread.turnToolSpans?.[turnId] || []).slice();
  for (const item of Object.values(thread.toolItems || {})) {
    if (!item.completed && item.turnId === turnId && turnId === thread.currentTurnId &&
        scope?.seen && now > item.startedAt) intervals.push([item.startedAt, now]);
    if (item.estimate && item.turnId === turnId) intervals.push(item.estimate.slice());
  }
  let ms = 0;
  for (const [a, b] of codexLinuxStatsBarMergeIntervals(intervals)) {
    ms += bounded ? Math.max(0, Math.min(to, b) - Math.max(from, a)) : b - a;
  }
  return Math.min(maximum, Math.max(ms, scope?.unplacedToolMs || 0));
}

function codexLinuxStatsBarToolTiming(thread, turnId, now) {
  let timedCalls = (turnId ? thread.turnStats?.[turnId] : thread)?.toolCalls || 0;
  for (const item of Object.values(thread.toolItems || {})) {
    // An unfinished call ticks only inside a turn this renderer saw start.
    // A replayed or abandoned call has no known end, so its open interval
    // would otherwise grow with wall-clock time and never stop.
    if (!item.completed && item.turnId === thread.currentTurnId &&
        thread.turnStats?.[item.turnId]?.seen &&
        (!turnId || item.turnId === turnId) && now > item.startedAt) timedCalls += 1;
  }
  let ms = 0;
  if (turnId) ms = codexLinuxStatsBarToolUnionMs(thread, turnId, now);
  else {
    for (const id of Object.keys(thread.turnStats || {})) {
      ms += codexLinuxStatsBarToolUnionMs(thread, id, now);
    }
    ms = Math.max(ms, thread.unplacedToolMs || 0);
  }
  return { ms: timedCalls ? ms : null, timedCalls };
}

function codexLinuxStatsBarToolSpanMs(thread, turnId, now, startedAt = thread.turnStartedAt?.[turnId]) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now) || now <= startedAt) return 0;
  const intervals = (thread.turnToolIntervals?.[turnId] || []).slice();
  for (const item of Object.values(thread.toolItems || {})) {
    if (item.turnId === turnId && !item.completed && now >= item.startedAt)
      intervals.push([item.startedAt, now]);
    if (item.estimate && item.turnId === turnId) intervals.push(item.estimate.slice());
  }
  const model = (thread.turnModelIntervals?.[turnId] || []).slice();
  const window = thread.modelWindow?.[turnId];
  if (window) model.push([window[0], now]);
  const bounded = intervals.map(([a, b]) => [Math.max(startedAt, a), Math.min(now, b)])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a);
  let ms = 0;
  for (const [a, b] of codexLinuxStatsBarMergeIntervals(bounded)) {
    // A background call can run while the model generates. Retain the whole
    // connected interval in the denominator rather than guessing its blocked portion.
    if (!model.some(([c, d]) => c < b && d > a)) ms += b - a;
  }
  return ms;
}

function codexLinuxStatsBarLiveToks(thread, now) {
  const turnId = thread.currentTurnId;
  if (!turnId) return thread.turnMs?.turnId === thread.lastTurnId ? thread.toks : null;
  const scope = thread.turnStats?.[turnId];
  const startedAt = thread.turnStartedAt?.[turnId];
  const sampledAt = scope?.updatedAt;
  if (!scope?.reqs || scope.paceIncomplete || !Number.isFinite(startedAt) || startedAt <= 0 ||
      !Number.isFinite(sampledAt) || sampledAt > now || sampledAt <= startedAt) return null;
  // The renderer receives output counts only when usage arrives. Time after
  // that notification would dilute the rate with work whose output is unknown.
  const elapsed = sampledAt - startedAt - codexLinuxStatsBarToolSpanMs(thread, turnId, sampledAt, startedAt);
  return elapsed >= 1000 ? scope.out / (elapsed / 1000) : null;
}

function codexLinuxStatsBarApplyItem(state, params, now = Date.now()) {
  if (!params || typeof params !== "object") return false;
  if (codexLinuxStatsBarApplyModelItem(state, params, now, true)) return true;
  const item = params.item != null && typeof params.item === "object" ? params.item : params;
  const directId = typeof params.threadId === "string" && params.threadId ? params.threadId : null;
  const threadId = directId ??
    (typeof state.activeThreadId === "string" ? state.activeThreadId : null);
  if (!threadId || !state.threads[threadId]) return false;
  const thread = state.threads[threadId];
  // A completion without a turn id belongs to the open call with that id,
  // wherever it started; otherwise it would count as a second call and leave
  // the original open.
  const openMatch = !(typeof params.turnId === "string" && params.turnId) &&
    typeof item.id === "string" && item.id &&
    (!thread.toolItems[thread.currentTurnId + "\n" + item.id] || thread.toolItems[thread.currentTurnId + "\n" + item.id].completed)
    ? Object.entries(thread.toolItems).filter(([k, v]) => !v.completed && k.slice(v.turnId.length + 1) === item.id)
    : [];
  const itemScopeId = (typeof params.turnId === "string" && params.turnId)
    ? params.turnId : openMatch.length === 1 ? openMatch[0][1].turnId : thread.currentTurnId;
  const key = itemScopeId && typeof item.id === "string" ? itemScopeId + "\n" + item.id : null;
  const observed = key && thread.toolItems[key];
  // A call timed only by arrival keeps that estimate until host timing lands.
  const prior = observed?.estimate ?? null;
  if (observed?.completed && observed.timed && !prior) return false;
  if (["agentMessage", "userMessage", "reasoning", "contextCompaction"].includes(item.type)) return false;
  const serverStart = observed?.serverClock ? observed.startedAt
    : item.startedAtMs;
  const serverEnd = params.completedAtMs ?? item.completedAtMs;
  const serverPair = Number.isFinite(serverStart) && serverStart > 0 &&
    Number.isFinite(serverEnd) && serverEnd > serverStart;
  const observedPair = !observed?.completed && Number.isFinite(observed?.observedAt) && now > observed.observedAt;
  const reportedMs = codexLinuxStatsBarItemMs(item);
  const reportedInterval = reportedMs != null && Number.isFinite(serverEnd) && serverEnd > reportedMs
    ? [serverEnd - reportedMs, serverEnd] : null;
  const interval = serverPair ? [serverStart, serverEnd]
    : observedPair ? [observed.observedAt, now] : reportedInterval;
  // Lifecycle timestamps cover the whole call, not just the process runtime.
  // Replayed notifications without a server pair retain their reported time.
  const ms = serverPair && interval ? interval[1] - interval[0]
    : reportedMs ?? (interval ? interval[1] - interval[0] : null);
  if (observed?.completed && ms === null) return false;
  if (ms === null && !codexLinuxStatsBarIsTool(item)) return false;
  if (!observed && itemScopeId) {
    const scope = thread.turnStats[itemScopeId] ||= codexLinuxStatsBarEmptyTurnStats();
    scope.calls += 1;
  }
  const spanScope = typeof itemScopeId === "string" && itemScopeId ? thread.turnStats?.[itemScopeId] : null;
  // Kept on the call, not merged into the turn's intervals, so it can be replaced.
  const estimate = key && observedPair && !serverPair && reportedMs == null &&
    spanScope && spanScope.retainedToolSpanMs == null ? interval : null;
  if (key) thread.toolItems[key] = { ...observed, turnId: itemScopeId, completed: true, timed: ms !== null, estimate };
  const keys = Object.keys(thread.toolItems);
  while (keys.length > 2000) {
    const old = keys.shift();
    const call = thread.toolItems[old];
    if (!call.completed) continue;
    if (call.estimate) {
      codexLinuxStatsBarAddInterval(thread.turnToolIntervals, call.turnId, call.estimate);
      codexLinuxStatsBarAddInterval(thread.turnToolSpans, call.turnId, call.estimate);
    }
    delete thread.toolItems[old];
  }
  if (ms === null) return true;
  if (interval && !estimate) {
    codexLinuxStatsBarAddInterval(thread.turnToolIntervals, itemScopeId, interval);
  }
  const toolSpan = serverPair ? interval : reportedInterval ?? (observedPair && reportedMs == null ? interval : null);
  if (estimate) {
    // The union readers take it from the call.
  } else if (spanScope && toolSpan) {
    if (spanScope.retainedToolSpanMs == null) codexLinuxStatsBarAddInterval(thread.turnToolSpans, itemScopeId, toolSpan);
    else spanScope.retainedToolSpanMs = Math.max(spanScope.retainedToolSpanMs, toolSpan[1] - toolSpan[0]);
  } else {
    const unplaced = spanScope ?? thread;
    unplaced.unplacedToolMs = Math.max(unplaced.unplacedToolMs || 0, ms);
  }
  const addedMs = prior ? ms - (prior[1] - prior[0]) : ms;
  const addedCalls = prior ? 0 : 1;
  thread.toolMs += addedMs;
  thread.toolCalls += addedCalls;
  if (typeof itemScopeId === "string" && itemScopeId &&
      thread.turnStats && thread.turnStats[itemScopeId]) {
    thread.turnStats[itemScopeId].toolCalls += addedCalls;
    thread.turnStats[itemScopeId].toolMs += addedMs;
  }
  if (typeof itemScopeId === "string" && itemScopeId) {
    if (!thread.turnToolMs || typeof thread.turnToolMs !== "object") thread.turnToolMs = {};
    thread.turnToolMs[itemScopeId] = (thread.turnToolMs[itemScopeId] || 0) + addedMs;
    const tkeys = Object.keys(thread.turnToolMs);
    while (tkeys.length > 50) delete thread.turnToolMs[tkeys.shift()];
  }
  codexLinuxStatsBarFinalizeToks(thread);
  return true;
}

// Closes calls this renderer saw start, using the host's per-item timings, and
// corrects calls it could only time by arrival. Only those calls are read, so
// another thread, a draft or replayed history adds nothing. The host stores
// timings flat or in hashed groups.
function codexLinuxStatsBarApplyTimings(state, turn) {
  const turnId = turn?.turnId;
  const timings = turn?.itemTimingsById;
  if (typeof turnId !== "string" || !turnId || !timings || typeof timings !== "object") return null;
  const threadId = Object.keys(state.threads).find((id) => state.threads[id].turnStats?.[turnId]);
  if (!threadId) return null;
  const groups = (timings.format === "grouped" ? Object.values(timings.groups || {}) : [timings])
    .filter((entries) => entries && typeof entries === "object");
  let closed = false;
  for (const [key, call] of Object.entries(state.threads[threadId].toolItems)) {
    if ((call.completed && !call.estimate) || call.turnId !== turnId) continue;
    const id = key.slice(turnId.length + 1);
    const group = groups.find((entries) => Object.hasOwn(entries, id) || Object.hasOwn(entries, ":" + id));
    const timing = group?.[id] ?? group?.[":" + id];
    const start = call.serverClock ? call.startedAt : timing?.startedAtMs;
    const end = timing?.completedAtMs;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    // Delivery can lag completion, so never time the call by arrival.
    closed = codexLinuxStatsBarApplyItem(state, { threadId, turnId, completedAtMs: end,
      item: { id, type: "dynamicToolCall", startedAtMs: start, durationMs: end - start } }, call.observedAt) || closed;
  }
  return closed ? threadId : null;
}

// Taps `turn/started`. Opens a fresh per-turn scope so the bar tracks the
// current message in progress instead of cumulative session totals.
function codexLinuxStatsBarApplyTurnStart(state, params, now = Date.now()) {
  if (!params || typeof params !== "object") return false;
  const threadId = params.threadId;
  const turn = params.turn;
  if (typeof threadId !== "string" || !threadId) return false;
  if (!turn || typeof turn !== "object") return false;
  if (typeof turn.id !== "string" || !turn.id) return false;
  if (state.threads[threadId]?.turnStartedAt[turn.id] != null) return false;
  const opened = codexLinuxStatsBarOpenTurn(state, threadId, turn.id, true);
  if (!opened) return false;
  const thread = state.threads[threadId];
  const serverStartedAt = Number.isFinite(turn.startedAt) && turn.startedAt > 0 ? turn.startedAt * 1000 : null;
  thread.turnStats[turn.id].serverStartedAt = serverStartedAt;
  thread.turnStartedAt[turn.id] = serverStartedAt ?? now;
  thread.toks = null;
  const spanTurns = Object.keys(thread.turnToolSpans);
  while (spanTurns.length > 50) {
    const id = spanTurns.shift();
    const scope = thread.turnStats[id];
    if (scope) scope.retainedToolSpanMs = codexLinuxStatsBarToolUnionMs(thread, id, now);
    delete thread.turnToolSpans[id];
  }
  for (const map of [thread.turnStartedAt, thread.turnToolIntervals, thread.turnModelIntervals, thread.modelWindow]) {
    const keys = Object.keys(map);
    while (keys.length > 50) delete map[keys.shift()];
  }
  return true;
}

// Taps `turn/completed`. Freezes the server-measured whole-turn window;
// only located, non-overlapping tool intervals are excluded from Pace.
function codexLinuxStatsBarApplyTurn(state, params, now = Date.now()) {
  if (!params || typeof params !== "object") return false;
  const threadId = params.threadId;
  const turn = params.turn;
  if (typeof threadId !== "string" || !threadId) return false;
  if (!turn || typeof turn !== "object") return false;
  const turnId = turn.id;
  const ms = turn.durationMs;
  if (typeof turnId !== "string" || !turnId) return false;
  let thread = state.threads[threadId];
  const scope = thread?.turnStats?.[turnId];
  if (scope) {
    scope.completed = true;
    scope.completedAt ??= Number.isFinite(turn.completedAt) && turn.completedAt > 0
      ? turn.completedAt * 1000 : now;
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    if (thread?.currentTurnId !== turnId) return false;
    thread.currentTurnId = null;
    return true;
  }
  if (!thread) {
    thread = state.threads[threadId] = codexLinuxStatsBarEmptyThread();
  }
  thread.toks = null;
  const serverStart = Number.isFinite(turn.startedAt) && turn.startedAt > 0 ? turn.startedAt * 1000 : null;
  const serverEnd = Number.isFinite(turn.completedAt) && turn.completedAt > 0 ? turn.completedAt * 1000 : null;
  const endedAt = serverStart != null ? serverStart + ms : serverEnd ?? now;
  thread.turnMs = { turnId, durationMs: ms, endedAt, startedAt: endedAt - ms };
  if (thread.currentTurnId === turnId) thread.currentTurnId = null;
  codexLinuxStatsBarFinalizeToks(thread);
  return true;
}

// Finalizes tokens/second once a turn span and its turn's usage meet, in
// either arrival order. Only the span's own turn finalizes, and its own
// tools are netted out of the span first.
function codexLinuxStatsBarFinalizeToks(thread) {
  if (!thread || typeof thread !== "object") return false;
  const span = thread.turnMs;
  if (!span || typeof span !== "object") return false;
  if (typeof span.turnId !== "string" || !span.turnId) return false;
  if (span.turnId !== thread.lastTurnId) return false;
  // PACE numerator is the turn's generated output, not the final request's.
  // A turn that makes several requests generates on each of them, so using
  // `last.outputTokens` understates the numerator while the denominator stays
  // the whole turn span.
  const turnScope = thread.turnStats && typeof thread.turnStats === "object"
    ? thread.turnStats[span.turnId] : null;
  if (!turnScope?.reqs || turnScope.paceIncomplete) return false;
  const out = turnScope.out;
  if (!Number.isFinite(out) || out < 0) return false;
  if (!Number.isFinite(span.durationMs) || span.durationMs <= 0) return false;
  const tools = codexLinuxStatsBarToolSpanMs(thread, span.turnId, span.endedAt, span.startedAt);
  const genMs = span.durationMs - (Number.isFinite(tools) && tools > 0 ? tools : 0);
  if (!(genMs > 0)) { thread.toks = null; return false; }
  thread.toks = out / (genMs / 1000);
  return true;
}

function codexLinuxStatsBarHelpersSource() {
  return [
    codexLinuxStatsBarFmtCount,
    codexLinuxStatsBarFmtPct,
    codexLinuxStatsBarFmtSecs,
    codexLinuxStatsBarFmtToks,
    codexLinuxStatsBarCacheFraction,
    codexLinuxStatsBarCacheState,
    codexLinuxStatsBarItemMs,
    codexLinuxStatsBarEmptyThread,
    codexLinuxStatsBarEmptyTurnStats,
    codexLinuxStatsBarOpenTurn,
    codexLinuxStatsBarUsageSig,
    codexLinuxStatsBarApplyUsage,
    codexLinuxStatsBarApplyItem,
    codexLinuxStatsBarApplyTimings,
    codexLinuxStatsBarIsTool,
    codexLinuxStatsBarAddInterval,
    codexLinuxStatsBarMergeIntervals,
    codexLinuxStatsBarApplyModelItem,
    codexLinuxStatsBarApplyItemStart,
    codexLinuxStatsBarToolUnionMs,
    codexLinuxStatsBarToolTiming,
    codexLinuxStatsBarToolSpanMs,
    codexLinuxStatsBarLiveToks,
    codexLinuxStatsBarApplyTurnStart,
    codexLinuxStatsBarApplyTurn,
    codexLinuxStatsBarFinalizeToks,
  ].map((fn) => fn.toString()).join("\n");
}

// Self-contained renderer runtime, injected once into the shared bundle
// (ahead of the trailing export clause when present). No require(), no
// network, no storage; reads only notification payloads.
function codexLinuxStatsBarRuntimeSource() {
  return (
    "\n;(function " + RUNTIME_MARKER + "(){\n" +
    '"use strict";\n' +
    "if(globalThis." + STATE_GLOBAL + "!=null)return;\n" +
    codexLinuxStatsBarHelpersSource() + "\n" +
    'var state={threads:Object.create(null),activeThreadId:null,receipt:false};\n' +
    'var bars=[],lastRenderMs=0,pendingTimer=null,attachedLogged=false,diagEl=null;\n' +
    "var COMPLETED_KEY='codex-linux-stats-bar-completed-v1';\n" +
    "var USAGE_KEY='codex-linux-stats-bar-usage-v1';\n" +
    "var completedTurns=new Map();\n" +
    "var usageHistory=new Map();\n" +
    "try{var usage=JSON.parse(window.localStorage.getItem(USAGE_KEY)||'[]');\n" +
    "if(Array.isArray(usage))usage.slice(-100).forEach(function(entry){\n" +
    "if(Array.isArray(entry)&&typeof entry[0]==='string'&&entry[1]&&(entry[1].total||entry[1].last))\n" +
    "usageHistory.set(entry[0],entry[1]);});}catch(e){}\n" +
    "function usageCounts(sample){if(!sample)return null;\n" +
    "return {inputTokens:sample.inputTokens,cachedInputTokens:sample.cachedInputTokens,outputTokens:sample.outputTokens};}\n" +
    "function recordThreadUsage(threadId){var thread=state.threads[threadId];if(!thread)return;\n" +
    "var prior=usageHistory.get(threadId);\n" +
    "var total=usageCounts(thread.total)||prior?.total,last=usageCounts(thread.last)||prior?.last;\n" +
    "if(!total&&!last)return;\n" +
    "usageHistory.delete(threadId);usageHistory.set(threadId,{total:total,last:last});\n" +
    "while(usageHistory.size>100)usageHistory.delete(usageHistory.keys().next().value);\n" +
    "try{window.localStorage.setItem(USAGE_KEY,JSON.stringify(Array.from(usageHistory)));}catch(e){}}\n" +
    "try{var stored=JSON.parse(window.localStorage.getItem(COMPLETED_KEY)||'[]');\n" +
    "if(Array.isArray(stored))stored.slice(-100).forEach(function(entry){\n" +
    "var saved=Array.isArray(entry)&&entry[1];\n" +
    "if(saved&&typeof entry[0]==='string'&&typeof saved.turnId==='string'&&saved.scope&&saved.toolTiming&&\n" +
    "Number.isFinite(saved.completedAt)&&saved.completedAt>0&&saved.completedAt>Date.now()-30*24*3600*1000){\n" +
    "// Samples saved before tool time became a union summed overlapping calls; keep their tokens and pace, drop the unverifiable time.\n" +
    "if(saved.toolSpan!==2)saved.toolTiming={ms:null,timedCalls:0};\n" +
    "completedTurns.set(entry[0],saved);}});}catch(e){}\n" +
    "function recordCompletedTurn(threadId){\n" +
    "var thread=state.threads[threadId],turnId=thread?.latestStartedTurnId,scope=thread?.turnStats?.[turnId];\n" +
    "if(!scope?.seen||!scope.completed||!Number.isFinite(scope.completedAt))return;\n" +
    "var previous=completedTurns.get(threadId);if(previous&&previous.completedAt>scope.completedAt)return;\n" +
    "var saved={turnId:turnId,completedAt:scope.completedAt,scope:{in:scope.in,cached:scope.cached,\n" +
    "inputTotal:scope.inputTotal,cachedTotal:scope.cachedTotal,out:scope.out,reqs:scope.reqs,calls:scope.calls,unplacedToolMs:scope.unplacedToolMs,\n" +
    "inputIncomplete:scope.inputIncomplete,cacheIncomplete:scope.cacheIncomplete,paceIncomplete:scope.paceIncomplete},\n" +
    "toolSpan:2,toolTiming:codexLinuxStatsBarToolTiming(thread,turnId,scope.completedAt),\n" +
    "pace:thread.turnMs?.turnId===turnId?thread.toks:null};\n" +
    "if(previous&&JSON.stringify(previous)===JSON.stringify(saved))return;\n" +
    "completedTurns.delete(threadId);completedTurns.set(threadId,saved);\n" +
    "while(completedTurns.size>100)completedTurns.delete(completedTurns.keys().next().value);\n" +
    "try{window.localStorage.setItem(COMPLETED_KEY,JSON.stringify(Array.from(completedTurns)));}catch(e){}}\n" +
    "function diagEnabled(){try{return !!(window.localStorage&&window.localStorage.getItem('codex-linux-stats-bar-debug')!=null);}catch(e){return false;}}\n" +
    "function diagUpdate(text){try{\n" +
    "if(!diagEnabled())return;\n" +
    "if(!diagEl||!document.contains(diagEl)){diagEl=document.createElement('div');diagEl.setAttribute('id','codex-linux-stats-bar-diag');\n" +
    "try{diagEl.setAttribute('style','position:fixed;right:8px;bottom:8px;z-index:2147483647;pointer-events:none;'+'font:12px/1.4 monospace;color:#fff;background:rgba(200,0,0,.78);padding:3px 8px;border-radius:4px;');}catch(e){}\n" +
    "try{(document.body||document.documentElement).appendChild(diagEl);}catch(e){return;}}\n" +
    "setText(diagEl,text);}catch(e){}}\n" +
    "function routeThreadId(){try{var loc=window.location;var p=loc&&loc.pathname;\n" +
    "if(typeof p!=='string')return null;var seg=p.split('/');\n" +
    "if(seg.length<3||seg[1]!=='local'||!seg[2])return null;\n" +
    "return seg[2].split(/[?#]/)[0]||null;}catch(e){return null;}}\n" +
    "function isDotRoute(){var p=null;try{var route=globalThis." + ACTIVE_PATH_GLOBAL + ";if(typeof route==='function')p=route();}catch(e){}\n" +
    "try{if(typeof p!=='string')p=window.location&&window.location.pathname;}catch(e){}\n" +
    "return typeof p==='string'&&(p==='/dots'||p.indexOf('/dots/')===0);}\n" +
    "function domThreadId(root){try{\n" +
    "if(root.getAttribute){var self=root.getAttribute('data-conversation-id')||root.getAttribute('data-above-composer-conversation-id');\n" +
    "if(self)return self;}\n" +
    "if(root.querySelector){var q=root.querySelector('[data-conversation-id],[data-above-composer-conversation-id]');\n" +
    "if(q&&q.getAttribute){var qid=q.getAttribute('data-conversation-id')||q.getAttribute('data-above-composer-conversation-id');\n" +
    "if(qid)return qid;}}\n" +
    "var hops=0;for(var s=root.previousElementSibling;s&&hops<3;s=s.previousElementSibling){hops++;\n" +
    "if(s.getAttribute){var sid=s.getAttribute('data-conversation-id')||s.getAttribute('data-above-composer-conversation-id');\n" +
    "if(sid)return sid;}\n" +
    "if(s.querySelector){var sq=s.querySelector('[data-conversation-id],[data-above-composer-conversation-id]');\n" +
    "if(sq&&sq.getAttribute){var sqid=sq.getAttribute('data-conversation-id')||sq.getAttribute('data-above-composer-conversation-id');\n" +
    "if(sqid)return sqid;}}}\n" +
    "return null;}catch(e){return null;}}\n" +
    "function displayThreadIdFor(root){var id=domThreadId(root);\n" +
    "if(id==null)id=routeThreadId();return id;}\n" +
    "function diagTick(roots){if(!diagEnabled())return;\n" +
    "var live=0,vis=0;for(var i=0;i<bars.length;i++){var b=bars[i].bar;if(!b)continue;\n" +
    "var inDoc=false;try{inDoc=document.contains(b);}catch(e){}\n" +
    "if(!inDoc)continue;live++;\n" +
    "try{var shown=!b.hidden;if(shown)vis++;}catch(e){}}\n" +
    "var rt=null;try{rt=routeThreadId();}catch(e){}\n" +
    "var rts=rt==null?'-':String(rt).slice(-8);\n" +
    "var doms=[];try{for(var di=0;di<roots.length&&di<4;di++){var dro=domThreadId(roots[di]);doms.push(dro==null?'-':String(dro).slice(-6));}}catch(e){doms=[];}\n" +
    "diagUpdate('stats roots='+roots.length+' bars='+live+' vis='+vis+' thr='+rts+' dom='+(doms.length?doms.join(','):'-'));}\n" +
    'var STYLE_ID="codex-linux-stats-bar-style";\n' +
    'var BAR_CLASS="codex-linux-stats-bar";\n' +
    "function installStyle(){if(document.getElementById(STYLE_ID))return;var s=document.createElement('style');s.id=STYLE_ID;" +
    "s.textContent='." + "codex-linux-stats-bar{" +
    "position:relative;display:flex;flex-wrap:nowrap;align-items:stretch;gap:14px;" +
    "margin:0 0 4px;padding:7px 18px;font:500 11px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;" +
    "font-variant-numeric:tabular-nums;color:inherit;" +
    "border:1px solid var(--token-border,rgba(128,128,128,.18));border-radius:999px;" +
    "background:color-mix(in srgb,CanvasText 4%,Canvas);}" +
    "." + "codex-linux-stats-bar .rail-cell{flex:1 1 0;display:flex;flex-direction:column;justify-content:flex-start;gap:3px;min-width:0;}" +
    ".codex-linux-stats-bar [data-cell=cache]{flex:.75 1 0;}" +
    ".codex-linux-stats-bar [data-cell=tokens]{flex:2.55 1 0;}" +
    ".codex-linux-stats-bar [data-cell=execution]{flex:2.1 1 0;}" +
    ".codex-linux-stats-bar [data-cell=pace]{flex:.8 1 0;}" +
    "." + "codex-linux-stats-bar .rail-row{display:flex;flex-wrap:wrap;align-items:baseline;row-gap:2px;}" +
    "." + "codex-linux-stats-bar .rail-fig{display:inline-flex;flex-wrap:nowrap;align-items:baseline;max-width:100%;}" +
    "." + "codex-linux-stats-bar .rail-div{width:1px;align-self:stretch;" +
    "background:color-mix(in srgb,CanvasText 18%,transparent);}" +
    "." + "codex-linux-stats-bar .rail-label{font:600 8px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;" +
    "letter-spacing:0;color:inherit;opacity:.62;display:flex;align-items:center;gap:6px;}" +
    "." + "codex-linux-stats-bar .rail-val{font-size:12px;font-weight:600;white-space:nowrap;" +
    "color:inherit;letter-spacing:0;}" +
    "." + "codex-linux-stats-bar .rail-unit{font:600 8px/1 ui-monospace,SFMono-Regular,Menlo,monospace;" +
    "letter-spacing:0;color:inherit;opacity:.55;margin:0 6px 0 3px;}" +
    "." + "codex-linux-stats-bar .rail-state{font-size:10px;font-weight:500;margin-left:6px;" +
    "color:inherit;opacity:.7;}" +
    // Degrading states colour the VALUE itself. There is no meter or bar: a
    // line that changes hue across the pill reads as decoration, and the same
    // information was already carried by the value's own colour.
    "." + "codex-linux-stats-bar[data-cache=stale] .rail-cache-state," +
    "." + "codex-linux-stats-bar[data-cache=expired] .rail-cache-state{color:#e09a2f;opacity:1;}" +
    "." + "codex-linux-stats-bar[data-cache=stale] .rail-cache-val," +
    "." + "codex-linux-stats-bar[data-cache=expired] .rail-cache-val{color:#e09a2f;}" +
    "." + "codex-linux-stats-bar .rail-dot{width:6px;height:6px;border-radius:50%;flex:none;" +
    "background:#65a477;}" +
    "." + "codex-linux-stats-bar[data-live=frozen] .rail-dot{opacity:.4;}" +
    "." + "codex-linux-stats-bar[hidden]{display:none!important;}" +
    "." + "codex-linux-stats-bar .rail-hover{display:none;position:absolute;top:calc(100% + 6px);right:8px;z-index:50;" +
    "padding:10px 14px;border-radius:10px;background:color-mix(in srgb,Canvas 92%,CanvasText);" +
    "border:1px solid var(--token-border,rgba(128,128,128,.18));}" +
    "." + "codex-linux-stats-bar:hover .rail-hover{display:block;}" +
    "@media(max-width:760px){.codex-linux-stats-bar{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr);border-radius:8px;gap:8px;padding:7px 10px;}" +
    ".codex-linux-stats-bar .rail-div{display:none;}}' ;\n" +
    "if(document.head)document.head.appendChild(s);}\n" +
    "var directSelector='[data-codex-composer-root]',anchorSelector=" +
    "\"[data-codex-composer-request-navigation],[data-composer-attachments-row]," +
    "textarea,[contenteditable]:not([contenteditable='false']),[data-above-composer-portal],[data-above-composer-queue-portal]\";\n" +
    "var relevantSelector=directSelector+','+anchorSelector+',[data-conversation-id],[data-above-composer-conversation-id]';\n" +
    "function findComposers(){var anchors=[];\n" +
    "try{var direct=document.querySelectorAll(directSelector);if(direct&&direct.length)anchors=direct;}catch(e){}\n" +
    "try{if(!anchors.length)anchors=document.querySelectorAll(anchorSelector);" +
    "}catch(e){return [];}\n" +
    "var roots=[];\n" +
    "for(var i=0;i<anchors.length;i++){var a=anchors[i];var t=null;\n" +
    "try{t=a.closest?a.closest(\"[data-codex-composer-root],form,[data-composer-overlay-floating-ui],[class*='composer']\"):null;}catch(e){t=null;}\n" +
    "t=t||a.parentElement;if(!t||!document.body||!document.body.contains(t)||!t.getBoundingClientRect)continue;\n" +
    "if(roots.indexOf(t)===-1)roots.push(t);}\n" +
    "return roots;}\n" +
    "function railEl(tag,cls,text){var el=document.createElement(tag);if(cls)el.className=cls;" +
    "if(text!=null)el.textContent=text;return el;}\n" +
    "function buildRail(bar){var cells={};\n" +
    "function cell(name,label){var c=railEl('div','rail-cell');c.setAttribute('data-cell',name);\n" +
    "var lab=railEl('div','rail-label',label);c.appendChild(lab);\n" +
    "var row=railEl('div','rail-row');c.appendChild(row);bar.appendChild(c);return {box:c,label:lab,row:row};}\n" +
    "function divider(){bar.appendChild(railEl('div','rail-div'));}\n" +
    "var cache=cell('cache','CACHE');\n" +
    "cells.cacheVal=railEl('span','rail-val','—');cells.cacheState=railEl('span','rail-state rail-cache-state');\n" +
    "cache.row.appendChild(cells.cacheVal);cache.row.appendChild(cells.cacheState);\n" +
    "divider();\n" +
    "var tok=cell('tokens','TOKENS');\n" +
    "cells.tokenLabel=tok.label;\n" +
    "function figure(row,unit){var fig=railEl('span','rail-fig');var val=railEl('span','rail-val','—');fig.appendChild(val);fig.appendChild(railEl('span','rail-unit',unit));row.appendChild(fig);return val;}\n" +
    "cells.tokUncached=figure(tok.row,'UNCACHED');cells.tokCached=figure(tok.row,'CACHED');cells.tokOut=figure(tok.row,'OUT');\n" +
    "divider();\n" +
    "var exe=cell('execution','EXECUTION');\n" +
    "cells.execTools=figure(exe.row,'TOOLS');cells.execCalls=figure(exe.row,'CALLS');\n" +
    "cells.execToolsUnit=cells.execTools.parentNode.children[1];\n" +
    "cells.execReq=figure(exe.row,'REQUESTS');\n" +
    "cells.execReq.parentNode.title='Current turn: observed model requests with usage, not reasoning items or internal chain-of-thought steps.';\n" +
    "cells.execCalls.parentNode.title='Current turn: observed tool calls, including active calls. A code-mode call may contain multiple nested operations.';\n" +
    "divider();\n" +
    "var pace=cell('pace','PACE');\n" +
    "pace.box.title='Estimated turn output tokens/sec, including reasoning. Live Pace ends at the latest usage sample. Completed Pace uses the measured turn duration. Timed tool-only intervals are excluded. Provider decode speed is unavailable.';\n" +
    "pace.label.appendChild(railEl('span','rail-dot'));\n" +
    "cells.paceVal=railEl('span','rail-val','—');pace.row.appendChild(cells.paceVal);\n" +
    "pace.row.appendChild(railEl('span','rail-unit','TOK/S'));\n" +
    "var hover=railEl('div','rail-hover');\n" +
    "hover.appendChild(railEl('div','rail-label','OBSERVED THREAD TOTALS'));\n" +
    "cells.hover={};\n" +
    "var figs=[['inT','IN'],['outT','OUT'],['cacheT','CACHE'],['toolsT','TOOLS'],['turnsT','TURNS'],['reqT','REQUESTS']];\n" +
    "for(var f=0;f<figs.length;f++){var fig=railEl('div','rail-hover-fig');\n" +
    "fig.appendChild(railEl('span','rail-unit',figs[f][1]));\n" +
    "cells.hover[figs[f][0]]=railEl('span','rail-val','—');fig.appendChild(cells.hover[figs[f][0]]);\n" +
    "if(figs[f][0]==='turnsT')fig.title='Turn IDs observed through usage notifications in this renderer, not the complete conversation history.';\n" +
    "hover.appendChild(fig);}\n" +
    "bar.appendChild(hover);\n" +
    "return cells;}\n" +
    "function metricText(threadId,thread){var saved=completedTurns.get(threadId),history=usageHistory.get(threadId);\n" +
    "if(!thread&&!saved&&!history)return null;\n" +
    "thread=thread||codexLinuxStatsBarEmptyThread();\n" +
    "var scopeId=thread.latestStartedTurnId||thread.currentTurnId||thread.lastTurnId||saved?.turnId;\n" +
    "var sample=thread.turnStats?.[scopeId];var observed=!!sample?.seen;\n" +
    "var restored=!observed&&saved?.turnId===scopeId?saved:null;\n" +
    "var scope=observed?sample:restored?.scope;\n" +
    "var uncachedTokens,cachedTokens,outputTokens,cachedInputTokens,reqs=null,toolTiming=null;\n" +
    "var total=thread.total||history?.total,last=thread.last||history?.last;\n" +
    "var active=observed&&thread.currentTurnId===scopeId;\n" +
    // Show idle totals alongside a measured request. With only an aggregate
    // or an empty successor turn, keep thread totals in the hover details.
    "var historicalUsage=null;\n" +
    "if(!scope&&last)historicalUsage=total||last;\n" +
    "else if(!active&&scope?.reqs>0)historicalUsage=total;\n" +
    "var live=scope?((scope.in!=null)?{inputTokens:scope.in,cachedInputTokens:scope.cached}:null):last;\n" +
    "if(live)cachedInputTokens=live.cachedInputTokens;\n" +
    "if(scope){reqs=scope.reqs;toolTiming=restored?restored.toolTiming:codexLinuxStatsBarToolTiming(thread,scopeId,Date.now());\n" +
    "if(reqs>0&&!scope.inputIncomplete&&!scope.cacheIncomplete){cachedTokens=scope.cachedTotal;uncachedTokens=scope.inputTotal-cachedTokens;}\n" +
    "if(reqs>0&&!scope.paceIncomplete)outputTokens=scope.out;}\n" +
    "if(historicalUsage){cachedTokens=historicalUsage.cachedInputTokens;outputTokens=historicalUsage.outputTokens;\n" +
    "if(Number.isFinite(historicalUsage.inputTokens)&&Number.isFinite(cachedTokens)&&cachedTokens>=0)\n" +
    "uncachedTokens=historicalUsage.inputTokens-cachedTokens;}\n" +
    "if(!scope&&!historicalUsage&&!total)return null;\n" +
    "var cache=codexLinuxStatsBarCacheFraction(live?.inputTokens,cachedInputTokens);\n" +
    "var anchorMs=restored?.completedAt??scope?.completedAt??scope?.updatedAt;\n" +
    "var cstate=codexLinuxStatsBarCacheState(live?.inputTokens,cachedInputTokens,Date.now()-anchorMs,observed||!!restored,active);\n" +
    "var title='';\n" +
    "if(total){var tc=codexLinuxStatsBarCacheFraction(total.inputTokens,total.cachedInputTokens);\n" +
    "title='Thread total: In '+codexLinuxStatsBarFmtCount(total.inputTokens)" +
    "+' · Out '+codexLinuxStatsBarFmtCount(total.outputTokens)+' · Cache '+codexLinuxStatsBarFmtPct(tc);}\n" +
    "var hover={inT:'—',outT:'—',cacheT:'—',toolsT:'—',turnsT:'—',reqT:'—'};\n" +
    "if(total){hover.inT=codexLinuxStatsBarFmtCount(total.inputTokens);\n" +
    "hover.outT=codexLinuxStatsBarFmtCount(total.outputTokens);\n" +
    "hover.cacheT=codexLinuxStatsBarFmtPct(codexLinuxStatsBarCacheFraction(total.inputTokens,total.cachedInputTokens));}\n" +
    "hover.toolsT=codexLinuxStatsBarFmtSecs(codexLinuxStatsBarToolTiming(thread,null,Date.now()).ms);\n" +
    "hover.turnsT=String((thread.turnIds||[]).length);\n" +
    "hover.reqT=codexLinuxStatsBarFmtCount(thread.requests);\n" +
    "var deadCache=(cstate==='expired'||cstate==='stale');\n" +
    "var pace=restored?restored.pace:observed?codexLinuxStatsBarLiveToks(thread,Date.now()):null;\n" +
    "return {cache:(deadCache?'—':codexLinuxStatsBarFmtPct(cache)),cstate:cstate||'',\n" +
    "tokenLabel:historicalUsage?(total?'THREAD TOKENS':'LAST REQUEST'):'TOKENS',\n" +
    "uncachedT:codexLinuxStatsBarFmtCount(uncachedTokens),cachedT:codexLinuxStatsBarFmtCount(cachedTokens),outT:codexLinuxStatsBarFmtCount(outputTokens),\n" +
    // A measured turn with no calls spent zero time in tools. Missing timing
    // for an observed call (or a missing turn) must still show as unknown.
    "reqT:codexLinuxStatsBarFmtCount(reqs),toolT:codexLinuxStatsBarFmtSecs(scope?.calls===0?0:toolTiming?.ms),\n" +
    "toolPartial:toolTiming!=null&&(toolTiming.timedCalls<scope.calls||scope.unplacedToolMs>0),\n" +
    "toolTitle:toolTiming&&scope.calls>0?'Timing recorded for '+toolTiming.timedCalls+' of '+scope.calls+' observed tool calls. Overlapping calls count once. Calls without a time window contribute a lower bound.':'Elapsed tool activity.',\n" +
    "callsT:codexLinuxStatsBarFmtCount(scope?scope.calls:null),\n" +
    "toks:(pace!=null?'~':'')+codexLinuxStatsBarFmtToks(pace),live:active,\n" +
    "title:title,hover:hover};}\n" +
    "function setText(el,v){try{if(!el)return;var s=v==null?'':String(v);if(el.textContent!==s)el.textContent=s;}catch(e){}}\n" +
    "function setAttr(el,k,v){try{if(!el)return;var s=v==null?'':String(v);if(typeof el.getAttribute==='function'&&el.getAttribute(k)===s)return;el.setAttribute(k,s);}catch(e){}}\n" +
    "function setTitle(el,v){try{if(!el)return;if(el.title===v)return;el.title=v;}catch(e){}}\n" +
    "function paintRail(rec,m){var bar=rec.bar,c=rec.cells;if(!c)return;\n" +
    "if(m==null){setAttr(bar,'data-empty','true');setTitle(bar,'');\n" +
    "setText(c.tokenLabel,'TOKENS');\n" +
    "setAttr(bar,'data-cache','');setAttr(bar,'data-live','frozen');\n" +
    "setText(c.cacheVal,'—');setText(c.cacheState,'');\n" +
    "setText(c.tokUncached,'—');setText(c.tokCached,'—');setText(c.tokOut,'—');setText(c.execTools,'—');setText(c.execReq,'—');\n" +
    "setText(c.execCalls,'—');\n" +
    "setText(c.execToolsUnit,'TOOLS');setTitle(c.execTools.parentNode,'');\n" +
    "setText(c.paceVal,'—');\n" +
    "setText(c.hover.inT,'—');setText(c.hover.outT,'—');setText(c.hover.cacheT,'—');\n" +
    "setText(c.hover.toolsT,'—');setText(c.hover.turnsT,'—');setText(c.hover.reqT,'—');return;}\n" +
    "setAttr(bar,'data-empty','false');setTitle(bar,m.title);\n" +
    "setAttr(bar,'data-cache',m.cstate);\n" +
    "setAttr(bar,'data-live',m.live?'generating':'frozen');\n" +
    "setText(c.cacheVal,m.cache);setText(c.cacheState,m.cstate);\n" +
    "setText(c.tokenLabel,m.tokenLabel);\n" +
    "setText(c.tokUncached,m.uncachedT);setText(c.tokCached,m.cachedT);setText(c.tokOut,m.outT);\n" +
    "setText(c.execTools,m.toolT);setText(c.execReq,m.reqT);\n" +
    "setText(c.execToolsUnit,m.toolPartial?'TIMED':'TOOLS');setTitle(c.execTools.parentNode,m.toolTitle);\n" +
    "setText(c.execCalls,m.callsT);\n" +
    "setText(c.paceVal,m.toks);\n" +
    "setText(c.hover.inT,m.hover.inT);setText(c.hover.outT,m.hover.outT);\n" +
    "setText(c.hover.cacheT,m.hover.cacheT);setText(c.hover.toolsT,m.hover.toolsT);\n" +
    "setText(c.hover.turnsT,m.hover.turnsT);setText(c.hover.reqT,m.hover.reqT);}\n" +
    "function render(){var roots=ensureBars();\n" +
    "for(var i=0;i<bars.length;i++){var bar=bars[i].bar;if(!bar||bar.hidden)continue;\n" +
    "var inDoc=false;try{inDoc=document.contains(bar);}catch(e){}\n" +
    "if(!inDoc)continue;\n" +
    "var tid=displayThreadIdFor(bars[i].root);var thread=tid==null?null:state.threads[tid]||null;\n" +
    "paintRail(bars[i],metricText(tid,thread));}return roots;}\n" +
    "function schedule(){var now=Date.now();if(now-lastRenderMs>=500){lastRenderMs=now;render();return;}\n" +
    "if(pendingTimer!=null)return;pendingTimer=setTimeout(function(){pendingTimer=null;lastRenderMs=Date.now();render();},500);}\n" +
    "function syncAcpStrip(){var enabled=false;\n" +
    "try{enabled=window.localStorage.getItem('codex-linux-show-composer-acp')==='true';}catch(e){}\n" +
    "document.documentElement?.toggleAttribute?.('data-acp-hide-composer-strip',!enabled);}\n" +
    "function composerStatsChanged(){syncAcpStrip();ensureBar();}\n" +
    "syncAcpStrip();\n" +
    "var observer=null,watching=false;\n" +
    "function watchComposers(on){if(!observer||watching===on)return;\n" +
    "if(on)observer.observe(document.documentElement||document.body,{childList:true,subtree:true,attributes:true});\n" +
    "else if(observer.disconnect)observer.disconnect();watching=on;}\n" +
    "function ensureBars(){\n" +
    "var kept=[];\n" +
    "for(var i=0;i<bars.length;i++){var inDoc=false;\n" +
    "try{inDoc=document.contains(bars[i].bar);}catch(e){}\n" +
    "if(inDoc&&bars[i].root.isConnected===false){bars[i].bar.remove();continue;}\n" +
    "if(inDoc)kept.push(bars[i]);}\n" +
    "bars=kept;var enabled=false;\n" +
    "try{enabled=window.localStorage.getItem('codex-linux-show-composer-metrics')==='true';}catch(e){}\n" +
    "var hidden=!enabled||document.hidden||isDotRoute();\n" +
    "try{watchComposers(!hidden);}catch(e){observer=null;}\n" +
    "for(var h=0;h<bars.length;h++){var rail=bars[h].bar;if(rail.hidden!==hidden)rail.hidden=hidden;}\n" +
    "if(hidden)return [];\n" +
    "installStyle();var roots=[];try{roots=findComposers();}catch(e){roots=[];}\n" +
    "for(var j=0;j<roots.length;j++){var root=roots[j];var found=null;\n" +
    "for(var k=0;k<bars.length;k++){if(bars[k].root===root){found=bars[k].bar;break;}}\n" +
    "if(found||!root.parentNode)continue;\n" +
    "var el=document.createElement('div');el.className=BAR_CLASS;el.setAttribute('role','status');el.setAttribute('aria-live','polite');\n" +
    "try{root.parentNode.insertBefore(el,root.nextSibling);}catch(e){continue;}\n" +
    "var cells=null;try{cells=buildRail(el);}catch(e){cells=null;}\n" +
    "bars.push({root:root,bar:el,cells:cells});}\n" +
    "return roots;}\n" +
    "function ensureBar(){diagTick(render());\n" +
    "if(!attachedLogged&&bars.length){attachedLogged=true;try{console.info('[codex-linux-stats-bar] attached under composer');}catch(e){}}}\n" +
    "globalThis." + NOTIFY_GLOBAL + "=function(params){try{\n" +
    "if(codexLinuxStatsBarApplyUsage(state,params||{},Date.now()," + MAX_TRACKED_TURNS + ")){\n" +
    "if(!state.receipt){state.receipt=true;try{console.info('[codex-linux-stats-bar] receiving " + TOKEN_USAGE_EVENT + "');}catch(e){}}\n" +
    "recordThreadUsage(params?.threadId);recordCompletedTurn(params?.threadId);ensureBar();schedule();}}catch(e){}};\n" +
    "globalThis." + ITEM_GLOBAL + "=function(params){try{\n" +
    "if(codexLinuxStatsBarApplyItem(state,params||{})){recordCompletedTurn((typeof params?.threadId==='string'&&params.threadId)?params.threadId:state.activeThreadId);schedule();}}catch(e){}};\n" +
    "globalThis." + ITEM_START_GLOBAL + "=function(params){try{\n" +
    "if(codexLinuxStatsBarApplyItemStart(state,params||{}))schedule();}catch(e){}};\n" +
    "globalThis." + TIMINGS_GLOBAL + "=function(turn){try{\n" +
    "var timed=codexLinuxStatsBarApplyTimings(state,turn);if(timed){recordCompletedTurn(timed);schedule();}}catch(e){}};\n" +
    "globalThis." + TURN_GLOBAL + "=function(params){try{\n" +
    "if(codexLinuxStatsBarApplyTurn(state,params||{})){recordCompletedTurn(params?.threadId);ensureBar();schedule();}}catch(e){}};\n" +
    "globalThis." + TURN_START_GLOBAL + "=function(params){try{\n" +
    "var sp=params||{};if(codexLinuxStatsBarApplyTurnStart(state,sp)){\n" +
    "ensureBar();schedule();}}catch(e){}};\n" +
    "globalThis." + STATE_GLOBAL + "={state:state,ensureBar:ensureBar,render:render};\n" +
    "function hookHistory(){try{if(!window.history)return;var hp=window.history;\n" +
    "['pushState','replaceState'].forEach(function(k){if(typeof hp[k]!=='function'||hp[k].__codexLinuxStatsBarWrapped)return;\n" +
    "var orig=hp[k];var wrapped=function(){var r=orig.apply(this,arguments);try{ensureBar();}catch(e){}return r;};\n" +
    "wrapped.__codexLinuxStatsBarWrapped=true;try{hp[k]=wrapped;}catch(e){}});}catch(e){}}\n" +
    // Inspect only changed subtrees. Siblings can supply the conversation ID.
    "function affectsComposer(m){var t=m.target;\n" +
    "if(m.type==='attributes'){\n" +
    "if(m.attributeName==='class')return bars.some(function(b){return b.root===t;})||\n" +
    "t.matches(\"[class*='composer']\")&&!!(t.matches(anchorSelector)||t.querySelector(anchorSelector));\n" +
    "return m.attributeName==='data-composer-overlay-floating-ui'||relevantSelector.includes('['+m.attributeName+']');}\n" +
    "if(m.type!=='childList')return true;\n" +
    "for(var i=0;i<bars.length;i++)if(t===bars[i].root.parentNode||bars[i].bar.isConnected===false||bars[i].root.isConnected===false)return true;\n" +
    "for(var list of [m.addedNodes,m.removedNodes])for(var n of list){\n" +
    "if(n.nodeType===1&&(n.matches(relevantSelector)||n.querySelector(relevantSelector)))return true;}return false;}\n" +
    "function boot(){try{\n" +
    "try{if('MutationObserver' in window){var obsThrottle=null;observer=new MutationObserver(function(muts){\n" +
    "if(obsThrottle!=null)return;muts=muts||[];\n" +
    "var outside=false;for(var mi=0;mi<muts.length;mi++){var tg=muts[mi].target;var mine=false;\n" +
    "if(tg===diagEl||!affectsComposer(muts[mi]))continue;\n" +
    "try{mine=!!(tg&&tg.closest&&tg.closest('.'+BAR_CLASS));}catch(e){mine=false;}\n" +
    "if(!mine){outside=true;break;}}\n" +
    "if(!outside)return;obsThrottle=true;\n" +
    "try{if(typeof setTimeout==='function'){setTimeout(function(){obsThrottle=null;try{ensureBar();}catch(e){}},300);}\n" +
    "else{obsThrottle=null;try{ensureBar();}catch(e){}}}catch(e){obsThrottle=null;}\n" +
    "});}}catch(e){observer=null;}\n" +
    "ensureBar();\n" +
    "try{document.addEventListener('visibilitychange',ensureBar);}catch(e){}\n" +
    "try{if(typeof setInterval==='function'){setInterval(ensureBar,2000);}}catch(e){}\n" +
    "try{hookHistory();}catch(e){}\n" +
    "try{if(window.addEventListener)window.addEventListener('popstate',function(){try{ensureBar();}catch(e){}});}catch(e){}\n" +
    "try{window.addEventListener('codex-linux-composer-stats-change',composerStatsChanged);window.addEventListener('storage',function(e){if(e.key==null||e.key==='codex-linux-show-composer-metrics'||e.key==='codex-linux-show-composer-acp')composerStatsChanged();});}catch(e){}\n" +
    "}catch(e){try{console.info('[codex-linux-stats-bar] boot failed',e);diagUpdate('stats BOOTERR '+String(e&&e.message||e).slice(0,80));}catch(_){}}}\n" +
    "if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',boot,{once:true});}else{boot();}\n" +
    "})();\n"
  );
}

// Rspack webview chunks may end in either an export clause or a source-map
// footer. Inject the runtime ahead of that trailer so bundle metadata stays
// last; append only when neither trailer is present.
const TRAILING_EXPORT_CLAUSE = /export\{[^{}]*\};?\s*(?:\/\/# sourceMappingURL=[^\n]*\s*)?$/u;
const TRAILING_SOURCE_MAP = /\/\/# sourceMappingURL=[^\n]*\s*$/u;

function withStatsBarRuntime(source) {
  if (source.includes(RUNTIME_MARKER)) return source;
  const runtime = codexLinuxStatsBarRuntimeSource();
  const tail = TRAILING_EXPORT_CLAUSE.exec(source) ?? TRAILING_SOURCE_MAP.exec(source);
  if (tail == null) return source + runtime;
  return source.slice(0, tail.index) + runtime + source.slice(tail.index);
}

// Exactly-one dispatcher case whose params destructure has the form
//   case`EVENT`:{<leading statements>let{...FIELDS}=NOTIF.params[;,]
// tolerating leading statements, quoted case labels, bindings before the
// object pattern, destructure field order, minified aliases, and a params
// terminator of `;` (statement end) or `,`
// (continued declaration). Returns the notification expression plus the
// tap insertion point (ahead of the case body), or null.
function findTapSite(source, event, requiredFields) {
  const escapedEvent = escapeRegExp(event);
  const eventLiteral = "(?:`" + escapedEvent + "`|\"" + escapedEvent + "\"|'" + escapedEvent + "')";
  const pattern = new RegExp(
    "case" + eventLiteral + ":\\{(?:(?!case(?:`|\"|'))[\\s\\S]){0,500}?" +
    "let\\s*(?:[A-Za-z_$][\\w$]*\\s*,\\s*){0,5}\\{([^}]{1,200})\\}=([A-Za-z_$][\\w$]*)\\.params[,;]",
    "g",
  );
  let matches = [...source.matchAll(pattern)].filter((match) =>
    requiredFields.every((field) => match[1].includes(`${field}:`)),
  );
  if (matches.length > 1) {
    matches = matches.filter((match) => {
      const owner = source.lastIndexOf("function ", match.index);
      return owner >= 0 && source.slice(owner, match.index).includes("notificationContext:");
    });
  }
  if (matches.length !== 1) return null;
  const match = matches[0];
  const head = match[0].slice(0, match[0].indexOf(":") + 2);
  return {
    notifExpr: match[2],
    insertAt: match.index + head.length,
    matchLength: match[0].length,
  };
}

// The renderer routes notifications through an optional host manager. Signed
// builds keep managers in the app-server host, so that lookup is always null
// and the bundled manager class never runs. Observe the routed event first.
function findRendererNotificationSite(source) {
  const pattern = /function\s+[A-Za-z_$][\w$]*\(\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*if\(!(?:\(0,[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\)|[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*)\(\2\.method\)\)return;/g;
  const matches = [...source.matchAll(pattern)].filter((match) => {
    const rest = source.slice(match.index + match[0].length, match.index + match[0].length + 1000);
    const notification = match[2].replace(/\$/g, "\\$");
    return new RegExp(`\\.onNotification\\(${notification}\\.method,${notification}\\.params[,)]`).test(rest);
  });
  if (matches.length !== 1) return null;
  const match = matches[0];
  return { notification: match[2], insertAt: match.index + match[0].length };
}

// A bundled manager without a recognizable router means the router drifted.
// Its notification cases are unreachable, so patching them would report
// success while the bar never receives an event.
function withNotificationTap(source, site, event, globalName) {
  const renderer = findRendererNotificationSite(source);
  if (!renderer && /\bonNotification\([^)]*\)/.test(source)) return null;
  const insertAt = renderer?.insertAt ?? site.insertAt;
  const tap = renderer
    ? `if(${renderer.notification}.method===${JSON.stringify(event)})try{globalThis.${globalName}(${renderer.notification}.params)}catch{};`
    : `try{globalThis.${globalName}(${site.notifExpr}.params)}catch{};`;
  return withStatsBarRuntime(source.slice(0, insertAt) + tap + source.slice(insertAt));
}

// The host withholds `item/completed` from window notifications. Read the same
// facts from streams the renderer already receives, without subscribing again:
// lifecycle events (which omit successful commands), the open transcript's turn
// details, and the completed turn (which omits tool output).
const ITEM_TIMING_MARKER = "/*codex-linux-stats-bar-item-timing*/";
const LIFECYCLE_ANCHOR = /subscribeToLifecycle\(\{type:"notification",key:\{hostId:[\w$]+\},methods:\[[^\]]*"item\/started","item\/completed"\],[^{}]{0,80}listener:\(([\w$]+)(?:,[\w$]+)*\)=>\{/g;
const COMPLETED_TURN_ANCHOR = /subscribeToCompletedTurn\(\{type:"event",key:\{hostId:[\w$]+\},event:"turn-completed",includeCompletedTurn:!0,listener:[\w$]+=>\{let\{event:[\w$]+,completedTurn:([\w$]+)\}=[\w$]+;/g;
const TRANSCRIPT_TURN_ANCHOR = /[\w$]+\.set\([\w$]+\.key\.entityKey,([\w$]+)\),(?=[\w$]+\?\.finalAnswerSample!==\1\.finalAnswerSample)/g;

function applyItemTimingPatch(source) {
  if (source.includes(ITEM_TIMING_MARKER)) {
    recordStrategy("stats-bar-item-timing", "already-applied");
    return source;
  }
  // The notification taps carry the runtime. Without it these streams would
  // call nothing while the report claimed success.
  if (!source.includes(RUNTIME_MARKER)) {
    recordStrategy("stats-bar-item-timing", "none");
    console.warn("WARN: Stats bar runtime is absent - skipping stats bar item timing patch");
    return source;
  }
  const taps = [
    [LIFECYCLE_ANCHOR, (event) => `${ITEM_TIMING_MARKER}try{if(${event}.method===${JSON.stringify(ITEM_STARTED_EVENT)})` +
      `globalThis.${ITEM_START_GLOBAL}?.(${event}.params);else if(${event}.method===${JSON.stringify(ITEM_COMPLETED_EVENT)})` +
      `globalThis.${ITEM_GLOBAL}?.(${event}.params)}catch{};`],
    [COMPLETED_TURN_ANCHOR, (completed) => `try{globalThis.${TIMINGS_GLOBAL}?.(${completed}.turn)}catch{};`],
    [TRANSCRIPT_TURN_ANCHOR, (turn) => `globalThis.${TIMINGS_GLOBAL}?.(${turn}),`],
  ];
  if (taps.some(([anchor]) => [...source.matchAll(anchor)].length !== 1)) {
    recordStrategy("stats-bar-item-timing", "none");
    console.warn("WARN: Could not isolate the item timing streams - skipping stats bar item timing patch");
    return source;
  }
  recordStrategy("stats-bar-item-timing", "upstream");
  return taps.reduce((text, [anchor, tap]) =>
    text.replace(anchor, (match, name) => match + tap(name)), source);
}

function applyUsageTapPatch(source) {
  if (source.includes(`${NOTIFY_GLOBAL}(`)) {
    recordStrategy("stats-bar-usage-tap", "already-applied");
    return source;
  }
  const site = findTapSite(source, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]);
  if (site == null) {
    recordStrategy("stats-bar-usage-tap", "none");
    console.warn("WARN: Could not isolate the tokenUsage dispatch case - skipping stats bar usage patch");
    return source;
  }
  const patched = withNotificationTap(source, site, TOKEN_USAGE_EVENT, NOTIFY_GLOBAL);
  if (patched == null) {
    recordStrategy("stats-bar-usage-tap", "none");
    console.warn("WARN: Could not isolate the renderer notification router - skipping stats-bar-usage-tap");
    return source;
  }
  recordStrategy("stats-bar-usage-tap", "upstream");
  return patched;
}

function applyItemTapPatch(source) {
  if (source.includes(`${ITEM_GLOBAL}(`)) {
    recordStrategy("stats-bar-tool-time-tap", "already-applied");
    return source;
  }
  const site = findTapSite(source, ITEM_COMPLETED_EVENT, ["item", "threadId"]);
  if (site == null) {
    recordStrategy("stats-bar-tool-time-tap", "none");
    console.warn("WARN: Could not isolate the item/completed dispatch case - skipping stats bar tool-time patch");
    return source;
  }
  const patched = withNotificationTap(source, site, ITEM_COMPLETED_EVENT, ITEM_GLOBAL);
  if (patched == null) {
    recordStrategy("stats-bar-tool-time-tap", "none");
    console.warn("WARN: Could not isolate the renderer notification router - skipping stats-bar-tool-time-tap");
    return source;
  }
  recordStrategy("stats-bar-tool-time-tap", "upstream");
  return patched;
}

function applyItemStartTapPatch(source) {
  if (source.includes(`${ITEM_START_GLOBAL}(`)) {
    recordStrategy("stats-bar-tool-start-tap", "already-applied");
    return source;
  }
  const site = findTapSite(source, ITEM_STARTED_EVENT, ["item"]);
  if (site == null) {
    recordStrategy("stats-bar-tool-start-tap", "none");
    console.warn("WARN: Could not isolate item/started - skipping stats bar tool-start patch");
    return source;
  }
  const patched = withNotificationTap(source, site, ITEM_STARTED_EVENT, ITEM_START_GLOBAL);
  if (patched == null) {
    recordStrategy("stats-bar-tool-start-tap", "none");
    console.warn("WARN: Could not isolate the renderer notification router - skipping stats-bar-tool-start-tap");
    return source;
  }
  recordStrategy("stats-bar-tool-start-tap", "upstream");
  return patched;
}

function applyTurnTapPatch(source) {
  if (source.includes(`${TURN_GLOBAL}(`)) {
    recordStrategy("stats-bar-turn-span-tap", "already-applied");
    return source;
  }
  const site = findTapSite(source, TURN_COMPLETED_EVENT, ["turn"]);
  if (site == null) {
    recordStrategy("stats-bar-turn-span-tap", "none");
    console.warn("WARN: Could not isolate the turn/completed dispatch case - skipping stats bar turn-span patch");
    return source;
  }
  const patched = withNotificationTap(source, site, TURN_COMPLETED_EVENT, TURN_GLOBAL);
  if (patched == null) {
    recordStrategy("stats-bar-turn-span-tap", "none");
    console.warn("WARN: Could not isolate the renderer notification router - skipping stats-bar-turn-span-tap");
    return source;
  }
  recordStrategy("stats-bar-turn-span-tap", "upstream");
  return patched;
}

function applyTurnStartTapPatch(source) {
  if (source.includes(`${TURN_START_GLOBAL}(`)) {
    recordStrategy("stats-bar-turn-start-tap", "already-applied");
    return source;
  }
  const site = findTapSite(source, TURN_STARTED_EVENT, ["turn"]);
  if (site == null) {
    recordStrategy("stats-bar-turn-start-tap", "none");
    console.warn("WARN: Could not isolate the turn/started dispatch case - skipping stats bar turn-start patch");
    return source;
  }
  const patched = withNotificationTap(source, site, TURN_STARTED_EVENT, TURN_START_GLOBAL);
  if (patched == null) {
    recordStrategy("stats-bar-turn-start-tap", "none");
    console.warn("WARN: Could not isolate the renderer notification router - skipping stats-bar-turn-start-tap");
    return source;
  }
  recordStrategy("stats-bar-turn-start-tap", "upstream");
  return patched;
}

function notificationDispatchAsset(source) {
  return source.includes(TOKEN_USAGE_EVENT) &&
    /latestTokenUsageInfo\s*=/u.test(source) &&
    findTapSite(source, TOKEN_USAGE_EVENT, ["threadId", "tokenUsage"]) != null;
}

// The desktop shell keeps its active tab's route in a memory history. The
// browser address does not change when the user opens Dot from another tab.
const ACTIVE_LOCATION_GETTER = "get location(){return this.active.history.entries[this.active.history.index]}";
// publish(next) installs the new active tab before notifying listeners.
const ACTIVE_HISTORY_PUBLISH =
  /publish\(([A-Za-z_$][\w$]*)\)\{this\.previous=this\.active,this\.active=\1,(?=this\.listeners\.(?:forEach|emit)\()/g;
const ACTIVE_ROUTE_MARKER = `globalThis.${ACTIVE_PATH_GLOBAL}=()=>`;

function activeRouteAsset(source) {
  return source.includes(ACTIVE_ROUTE_MARKER) ||
    (source.includes(ACTIVE_LOCATION_GETTER) && source.match(ACTIVE_HISTORY_PUBLISH) != null);
}

function applyActiveRoutePatch(source) {
  if (source.includes(ACTIVE_ROUTE_MARKER)) {
    recordStrategy("stats-bar-active-route", "already-applied");
    return source;
  }
  const getter = source.indexOf(ACTIVE_LOCATION_GETTER);
  const publishes = [...source.matchAll(ACTIVE_HISTORY_PUBLISH)];
  if (getter < 0 || getter !== source.lastIndexOf(ACTIVE_LOCATION_GETTER) || publishes.length !== 1) {
    recordStrategy("stats-bar-active-route", "none");
    return source;
  }
  const capture = `${ACTIVE_ROUTE_MARKER}this.active.history.entries[this.active.history.index]?.pathname??null`;
  const patchedGetter = `get location(){try{${capture}}catch{}return this.active.history.entries[this.active.history.index]}`;
  // Capture after the assignment so the first read already sees the new tab.
  const patchedPublish = (_match, next) => `publish(${next}){this.previous=this.active,this.active=${next};` +
    `try{${capture};globalThis.${STATE_GLOBAL}?.ensureBar()}catch{}`;
  recordStrategy("stats-bar-active-route", "upstream");
  return source.replace(ACTIVE_LOCATION_GETTER, patchedGetter)
    .replace(ACTIVE_HISTORY_PUBLISH, patchedPublish);
}

const descriptors = [
  settingsDescriptor,
  {
    id: "stats-bar-active-route", phase: "webview-asset", order: 20_877,
    ciPolicy: "optional", pattern: /^\d+\.[^.]+\.js$/,
    assetMatch: activeRouteAsset,
    missingDescription: "desktop memory-history router", skipDescription: "stats bar active-route patch",
    apply: applyActiveRoutePatch,
  },
  {
    id: "stats-bar-item-timing", phase: "webview-asset", order: 20_883,
    ciPolicy: "optional", pattern: /^\d+\.[^.]+\.js$/,
    assetMatch: notificationDispatchAsset,
    missingDescription: "Rspack notification bundle", skipDescription: "stats bar item timing patch",
    apply: applyItemTimingPatch,
  },
  {
    id: "stats-bar-tool-start-tap", phase: "webview-asset", order: 20_882,
    ciPolicy: "optional", pattern: /^\d+\.[^.]+\.js$/,
    assetMatch: notificationDispatchAsset,
    missingDescription: "Rspack notification bundle", skipDescription: "stats bar tool-start patch",
    apply: applyItemStartTapPatch,
  },
  {
    id: "stats-bar-turn-start-tap",
    phase: "webview-asset",
    order: 20_878,
    ciPolicy: "optional",
    pattern: /^\d+\.[^.]+\.js$/,
    assetMatch: notificationDispatchAsset,
    missingDescription: "Rspack notification bundle",
    skipDescription: "stats bar turn-start patch",
    apply: applyTurnStartTapPatch,
  },
  {
    id: "stats-bar-usage-tap",
    phase: "webview-asset",
    order: 20_880,
    ciPolicy: "optional",
    pattern: /^\d+\.[^.]+\.js$/,
    assetMatch: notificationDispatchAsset,
    missingDescription: "Rspack notification bundle",
    skipDescription: "stats bar usage tap patch",
    apply: applyUsageTapPatch,
  },
  {
    id: "stats-bar-tool-time-tap",
    phase: "webview-asset",
    order: 20_881,
    ciPolicy: "optional",
    pattern: /^\d+\.[^.]+\.js$/,
    assetMatch: notificationDispatchAsset,
    missingDescription: "Rspack notification bundle",
    skipDescription: "stats bar tool-time patch",
    apply: applyItemTapPatch,
  },
  {
    id: "stats-bar-turn-span-tap",
    phase: "webview-asset",
    order: 20_879,
    ciPolicy: "optional",
    pattern: /^\d+\.[^.]+\.js$/,
    assetMatch: notificationDispatchAsset,
    missingDescription: "Rspack notification bundle",
    skipDescription: "stats bar turn-span patch",
    apply: applyTurnTapPatch,
  },
];

module.exports = {
  ITEM_STARTED_EVENT,
  ITEM_START_GLOBAL,
  applyActiveRoutePatch,
  applyItemStartTapPatch,
  applyItemTimingPatch,
  codexLinuxStatsBarApplyTimings,
  TIMINGS_GLOBAL,
  codexLinuxStatsBarApplyItemStart,
  codexLinuxStatsBarToolSpanMs,
  codexLinuxStatsBarLiveToks,
  ITEM_COMPLETED_EVENT,
  MAX_TRACKED_TURNS,
  NOTIFY_GLOBAL,
  ITEM_GLOBAL,
  RUNTIME_MARKER,
  STATE_GLOBAL,
  TOKEN_USAGE_EVENT,
  TURN_COMPLETED_EVENT,
  TURN_GLOBAL,
  TURN_STARTED_EVENT,
  TURN_START_GLOBAL,
  applyItemTapPatch,
  applyTurnStartTapPatch,
  applyTurnTapPatch,
  applyUsageTapPatch,
  codexLinuxStatsBarApplyItem,
  codexLinuxStatsBarApplyTurn,
  codexLinuxStatsBarApplyTurnStart,
  codexLinuxStatsBarApplyUsage,
  codexLinuxStatsBarCacheFraction,
  codexLinuxStatsBarCacheState,
  codexLinuxStatsBarEmptyThread,
  codexLinuxStatsBarEmptyTurnStats,
  codexLinuxStatsBarOpenTurn,
  codexLinuxStatsBarFinalizeToks,
  codexLinuxStatsBarFmtCount,
  codexLinuxStatsBarFmtPct,
  codexLinuxStatsBarFmtSecs,
  codexLinuxStatsBarFmtToks,
  codexLinuxStatsBarToolUnionMs,
  codexLinuxStatsBarToolTiming,
  codexLinuxStatsBarRuntimeSource,
  codexLinuxStatsBarUsageSig,
  descriptors,
  findTapSite,
};

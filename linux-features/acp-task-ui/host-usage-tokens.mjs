// Normalized ACP child-task token usage.
//
// Two evidence tiers live in one record and are never interchangeable.
//
//   Wire tier (agent-reported). The ACP `usage_update` session notification
//   carries `used` and `size`. Their meaning is agent-defined and differs per
//   agent: Claude Code reports the turn total, Codex ACP reports the last
//   request total, AGY reports a context delta that resets on compaction.
//   They are stored under agent-reported names so no consumer can mistake
//   them for a comparable context occupancy.
//
//   Artifact tier (host-read). Token buckets read from the agent's own
//   session artifact inside the child task's sandbox home. These are
//   normalized across agents into input, output, reasoning, cache read and
//   cache write.
//
// Rules:
//   - Absent stays absent. A bucket the agent never reported is never zero.
//   - Cumulative artifact buckets never decrease across merges.
//   - Wire values are last-observation-wins; they may legitimately drop.
//
// Pi's session artifact can also carry a cumulative cost observation. It is
// passed to the child-task record with its provenance; the record remains the
// single owner of the displayed cost.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { resolveSystemExecutable } from './host-system-runtime.mjs';
import { LIVE_USAGE_FILE } from './host-live-usage-companion.mjs';

// SQLite and the sandbox are resolved from trusted system paths for each
// read, so ordinary system package upgrades do not disable usage reporting.
const SQLITE_TIMEOUT_MS = 2_000;
const SQLITE_MAX_BYTES = 64 * 1024 * 1024;
const SQLITE_MAX_DATABASE_BYTES = 64 * 1024 * 1024;
// The trajectory is read whole on every turn, and the payload is carried as
// hex, so its size doubles on the way out. The step count is therefore
// bounded as well as the byte count: a trajectory longer than this is
// reported as no evidence rather than silently truncated into a partial
// total.
const AGY_MAX_STEPS = 2_048;
// Trajectories whose last reading is remembered between samples, and how long
// a file must have been quiet before its timestamps can prove it unchanged.
const AGY_MAX_REMEMBERED = 16;
const AGY_SETTLED_MS = 2_000;
// The largest millisecond value the Date type can render. A timestamp
// outside this range is not a time the host can show, so it is no evidence
// for that step instead of a value that throws while it is formatted.
const MAX_TIMESTAMP_MILLIS = 8.64e15;
// Every artifact access goes through an opened descriptor whose kernel target
// is compared with the expected path. The fixed /proc entry names the opened
// object itself, so a rename or symlink swap after the open cannot redirect
// the read.
const PROC_SELF_FD = "/proc/self/fd";
const OPEN_FILE = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

export const USAGE_TOKEN_NUMERIC_FIELDS = Object.freeze([
  "agentReportedTokens",
  "agentReportedWindowTokens",
  "inputTokens",
  "outputTokens",
  "reasoningTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
]);

export const USAGE_TOKEN_SOURCES = Object.freeze([
  "acp-usage-update",
  "agent-artifact",
  "acp-usage-update+agent-artifact",
  "agent-session",
]);
export const CLAUDE_USAGE_METHOD = "claude-request-ref-v1";
export const MCODE_USAGE_METHOD = "mcode-request-sum-v1";
export const MCODE_SPEED_METHOD = "mcode-broker-v1";
// The MiniMax CLI's own record of how long each provider request took.
//
// The broker measures that request from the host, where the CLI's traffic
// passes through the host's own proxy. On a trusted-host route the CLI
// reaches the provider with the owner's own login and no proxy is in the
// path, so the CLI's own record of each request's duration is the only
// measurement of the same quantity.
export const MCODE_REQUEST_DURATION_SPEED_METHOD = "mcode-request-duration-v1";
export const QWEN_SPEED_METHOD = "qwen-broker-v1";
// Qwen's own per-response telemetry includes a measured API duration. This
// is also available on the trusted-host route, where there is no broker.
export const QWEN_REQUEST_DURATION_SPEED_METHOD = "qwen-request-duration-v1";
export const PI_SPEED_METHOD = "pi-request-duration-v1";
export const AGY_SPEED_METHOD = "agy-step-generation-window-v1";
export const MUSE_SPEED_METHOD = "muse-request-duration-v1";
export const MIMO_SPEED_METHOD = "mimo-request-duration-v1";
export const CODEX_SPEED_METHOD = "codex-request-window-v1";
export const VIBE_SPEED_METHOD = "vibe-turn-window-v1";
// The DeepSeek harness's own session store names the step it measured, so
// the rate is the window around one step of the model's own work.
export const DEEPSEEK_SESSION_SPEED_METHOD = "deepseek-step-generation-window-v1";

// Every request-rate method a route may publish.
//
// A rate that names a method outside this list was produced by a measurement
// this build does not know, so it is dropped rather than shown under a label
// that does not describe it.
export const USAGE_SPEED_METHODS = Object.freeze([
  CLAUDE_USAGE_METHOD,
  MCODE_SPEED_METHOD,
  MCODE_REQUEST_DURATION_SPEED_METHOD,
  QWEN_SPEED_METHOD,
  QWEN_REQUEST_DURATION_SPEED_METHOD,
  PI_SPEED_METHOD,
  AGY_SPEED_METHOD,
  MUSE_SPEED_METHOD,
  MIMO_SPEED_METHOD,
  CODEX_SPEED_METHOD,
  VIBE_SPEED_METHOD,
  DEEPSEEK_SESSION_SPEED_METHOD,
]);

// What each route's agent-reported `used` value actually is.
//
// The ACP `usage_update` notification carries `used` and `size`, and their
// meaning is agent-defined. Claude Code reports the turn total, Codex ACP the
// last request total, AGY a context delta that resets on compaction, and
// OpenCode the session token count. Pi and Cursor define their own.
//
// **None of them is a context occupancy.** A consumer that divides one of
// these values by the other side of the pair and reports the result as a
// filled context is reporting a number the agent never measured: Pi's
// cumulative session count against its window is not a share of the context,
// and AGY's delta against its window is not one either. The panel shows the
// reported value with the meaning its route gives it.
//
// The `size` side is the window the agent reports for the model it is running.
// Some adapters initially estimate that value before the provider confirms it.
export const AGENT_REPORTED_USAGE_MEANING = Object.freeze({
  "claude-code": "turn-total",
  "codex-acp": "last-request-total",
  agy: "context-delta",
  opencode: "session-token-count",
  // The DeepSeek harness records the total of the request that produced an
  // answer, and the reader keeps the last one, so it means the same thing the
  // Codex route's own report means.
  deepseek: "last-request-total",
  // The MiniMax CLI reports the tokens it is holding in the window of the
  // model it is running, which is what its own usage update carries.
  mcode: "context-occupancy",
});

// The meaning of a route's agent-reported value. A route that is not listed
// defines its own, and an unknown route is never given a borrowed meaning.
export function agentReportedUsageMeaning(agentKind) {
  return AGENT_REPORTED_USAGE_MEANING[agentKind] ?? "agent-defined";
}

// The file a route publishes for the request that is still running.
//
// The broker's settled record is written when a request ends, so a long first
// request would leave the panel with nothing to show while it runs. The live
// companion carries the prompt side of the running request, which the provider
// reports as soon as the request starts. It is a separate file from the
// settled record, so a running request can never change what a settled
// capture reads. The companion itself is written by the shared module, which
// every broker that proxies a provider request uses.

const ARTIFACT_BUCKETS = Object.freeze([
  "inputTokens",
  "outputTokens",
  "reasoningTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
]);

// Bounds keep a hostile or runaway artifact from consuming the host. A file
// above the byte cap yields no evidence; the record cap is far above what a
// 64 MiB transcript can hold, so a normal session is never silently cut.
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_ARTIFACT_RECORDS = 1_000_000;
// The live companion holds the request that is still running, so it is small
// by construction. A larger file is not evidence rather than a partial read.
const MAX_LIVE_USAGE_BYTES = 64 * 1024;

// Bound aggregate host memory and scratch use across children, not only the
// size of each individual capture. Waiters share the caller's deadline; a
// full or expired queue yields no observation instead of delaying a turn
// indefinitely. The service owns one limiter for the whole loaded host module.
export function createUsageCaptureLimiter({ concurrency = 1, maxQueued = 32 } = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 ||
      !Number.isSafeInteger(maxQueued) || maxQueued < 0) throw new TypeError("invalid usage capture limit");
  let active = 0;
  const waiters = [];
  function releaseOnce() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      while (waiters.length) {
        const next = waiters.shift();
        next.signal?.removeEventListener("abort", next.abort);
        if (next.signal?.aborted) { next.resolve(null); continue; }
        active += 1;
        next.resolve(releaseOnce());
        break;
      }
    };
  }
  function acquire(signal) {
    if (signal?.aborted) return Promise.resolve(null);
    if (active < concurrency) { active += 1; return Promise.resolve(releaseOnce()); }
    if (waiters.length >= maxQueued) return Promise.resolve(null);
    return new Promise(resolve => {
      const waiter = { signal, resolve, abort: null };
      waiter.abort = () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) {
          waiters.splice(index, 1);
          signal?.removeEventListener("abort", waiter.abort);
          resolve(null);
        }
      };
      waiters.push(waiter);
      signal?.addEventListener("abort", waiter.abort, { once: true });
      if (signal?.aborted) waiter.abort();
    });
  }
  return Object.freeze({ async run(work, signal) {
    const release = await acquire(signal);
    if (!release) return null;
    try { return signal?.aborted ? null : await work(); }
    finally { release(); }
  } });
}

// Run one usage capture under the shared limiter, with two separate
// budgets.
//
// The capture's own deadline starts when it owns the limiter slot, so a
// queued capture is not charged for the time it spends waiting behind
// another capture: the capture that runs second is bounded by its own work,
// not by the sum of the work that ran before it. The wait for a slot has its
// own budget, so a burst of captures still cannot delay the host without
// bound: a capture that cannot take a slot in time yields no observation.
export async function runBoundedUsageCapture(limiter, read, { workDeadlineMs = null, queueDeadlineMs = null } = {}) {
  if (!limiter || typeof limiter.run !== "function" || typeof read !== "function") return null;
  const queued = new AbortController();
  const work = new AbortController();
  const bounded = (value) => Number.isSafeInteger(value) && value > 0;
  const queueTimer = bounded(queueDeadlineMs) ? setTimeout(() => queued.abort(), queueDeadlineMs) : null;
  // A capture that only waits for its turn must not keep a closing host alive.
  queueTimer?.unref?.();
  let workTimer = null;
  try {
    return await limiter.run(() => {
      // The capture owns the slot now, so its own deadline starts here.
      if (queueTimer !== null) clearTimeout(queueTimer);
      workTimer = bounded(workDeadlineMs) ? setTimeout(() => work.abort(), workDeadlineMs) : null;
      return read(work.signal);
    }, queued.signal);
  } catch {
    // A capture that fails or is cut short is no evidence, never a zero.
    return null;
  } finally {
    if (queueTimer !== null) clearTimeout(queueTimer);
    if (workTimer !== null) clearTimeout(workTimer);
  }
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// Timestamps arrive in both shapes: ISO strings (Claude Code, Codex, Pi,
// Qwen, Grok) and epoch milliseconds (OpenCode).
function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

// Record one request window the agent measured itself.
//
// `startedAt` and `endedAt` are the agent's own recorded bounds for the
// request that produced these generated tokens. The window therefore includes
// time to first token, provider queueing and any tool time between the two
// recorded events, so a rate derived from it is a request rate and never a
// decode rate.
//
// A request that generated no tokens has no generation rate to report,
// and a window of zero length cannot be divided, so both are left out rather
// than counted as a zero.
function pushRequest(requests, generated, startedAt, endedAt, detail = {}) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return;
  pushRequestWithDuration(requests, generated, endedAt - startedAt, detail);
}

// Record one request window the agent reported as a duration rather than as a
// pair of bounds. Grok records `model_elapsed_ms` per inference, so its window
// is measured rather than inferred.
function pushRequestWithDuration(requests, generated, durationMs, detail = {}) {
  if (!isCount(generated) || generated <= 0) return;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return;
  const record = { generatedTokens: generated, durationMs };
  if (isCount(detail.promptTokens) && detail.promptTokens > 0) record.promptTokens = detail.promptTokens;
  if (isCount(detail.nonReasoningTokens) && detail.nonReasoningTokens > 0) record.nonReasoningTokens = detail.nonReasoningTokens;
  requests.push(record);
}

function optionalCount(value) {
  return isCount(value) ? value : null;
}

// The tokens one request generated.
//
// A provider that folds its reasoning into its output count (Anthropic's
// `output_tokens`, OpenAI's `completion_tokens`) already carries it there, so
// adding the reasoning again would count it twice. A store that reports the
// two separately must add them: the reasoning is tokens the model produced
// inside the measured window, and leaving it out makes the rate describe the
// visible text alone.
//
// A request whose reasoning count was never reported keeps its output count.
// An absent side is not a measured zero and must not become an invented total.
export function generatedTokens(outputTokens, reasoningTokens) {
  const output = optionalCount(outputTokens);
  if (output === null) return null;
  const reasoning = optionalCount(reasoningTokens);
  return reasoning === null ? output : output + reasoning;
}

// How a route's reasoning count relates to its output count.
//
// A store that reports the two separately counts the reasoning outside the
// output, so its output count already excludes the reasoning. A provider
// that folds its reasoning into the output count carries it inside, so the
// non-reasoning count is the output minus the reasoning. A route whose
// relationship is not known reports no non-reasoning split at all.
export const REASONING_SEPARATE = "separate";
export const REASONING_INCLUSIVE = "inclusive";

// The tokens one request generated without its reasoning.
//
// The subtraction is only right for a provider that folds the reasoning into
// its output count. For a store that reports the two separately the output
// count already excludes the reasoning, so subtracting would remove tokens
// twice. When the relationship is unknown, or when an inclusive count's
// reasoning subset was never reported, the split stays absent rather than
// becoming a wrong number.
//
// The result counts generated output, not visible text: output tokens can
// carry tool calls and formatting as well.
export function nonReasoningGenerated(outputTokens, reasoningTokens, relationship) {
  const output = optionalCount(outputTokens);
  if (output === null) return null;
  if (relationship === REASONING_SEPARATE) return output;
  if (relationship !== REASONING_INCLUSIVE) return null;
  const reasoning = optionalCount(reasoningTokens);
  if (reasoning === null) return null;
  return Math.max(0, output - reasoning);
}

// The prompt one request carried, including the cached portion.
//
// This is the context the request occupied, so it is the basis of the host's
// own reconstruction of a request's size. An absent side leaves the total
// absent rather than counting it as a zero.
function promptTotal(...counts) {
  if (!counts.length || counts.some(count => !isCount(count))) return null;
  const total = counts.reduce((sum, count) => sum + count, 0);
  return isCount(total) ? total : null;
}

function nonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function emptyBuckets() {
  const buckets = {};
  for (const field of ARTIFACT_BUCKETS) buckets[field] = null;
  return buckets;
}

function addCounts(target, source, mapping) {
  for (const [field, count] of Object.entries(mapping)) {
    if (!isCount(count)) continue;
    target[field] = (target[field] ?? 0) + count;
  }
  return target;
}

// Parse one ACP `usage_update` session notification.
//
// The two numbers are reported under agent-defined semantics, so they are
// named for what they are rather than for a guessed meaning.
export function parseUsageUpdate(update) {
  if (!update || typeof update !== "object" || Array.isArray(update)) return null;
  if (update.sessionUpdate !== "usage_update") return null;
  return Object.freeze({
    agentReportedTokens: optionalCount(update.used),
    agentReportedWindowTokens: optionalCount(update.size),
  });
}

// Turn one observed ACP `usage_update` into a validated usage record.
//
// The adapter owns the update stream and passes the raw observation
// (`{ update, at }`). Parsing, validation and source labelling happen here
// so every agent reports the same record shape.
//
// The cost-bearing update and the token-bearing update are not always the
// same notification: Codex ACP reports tokens without a cost, while Claude
// Code reports both. An observation that carries neither number is not
// evidence and returns null.
export function usageTokensFromObservation(observation) {
  const parsed = parseUsageUpdate(observation?.update);
  if (!parsed) return null;
  if (parsed.agentReportedTokens === null && parsed.agentReportedWindowTokens === null) return null;
  const at = typeof observation?.at === "string" ? observation.at
    : typeof observation?.observedAt === "string" ? observation.observedAt : null;
  return validateUsageTokens({
    ...parsed,
    source: "acp-usage-update",
    observedAt: at !== null && Number.isFinite(Date.parse(at)) ? at : null,
  });
}

// Validate one usage record before it reaches a durable store.
//
// Every bucket is checked on its own. A malformed bucket is dropped rather
// than repaired, and a record with no usable bucket returns null so the
// caller stores nothing.
export function validateUsageTokens(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  let present = false;
  for (const field of USAGE_TOKEN_NUMERIC_FIELDS) {
    const count = value[field];
    if (isCount(count)) {
      out[field] = count;
      present = true;
    } else out[field] = null;
  }
  if (!present) return null;
  out.source = USAGE_TOKEN_SOURCES.includes(value.source) ? value.source : null;
  if ([CLAUDE_USAGE_METHOD, MCODE_USAGE_METHOD].includes(value.method)) out.method = value.method;
  out.observedAt = typeof value.observedAt === "string" && Number.isFinite(Date.parse(value.observedAt))
    ? value.observedAt
    : null;
  return out;
}

// --- artifact tier -------------------------------------------------------
//
// Each reader maps one agent's native usage shape onto the normalized
// buckets. Per-request values are summed, matching the convention used by
// the standalone Kimi Code session report: every model call contributes the
// tokens it processed.
//
// Several providers report an inclusive prompt count whose cached portion is
// also reported separately. Those agents are normalized to the uncached
// remainder so `inputTokens` means the same thing everywhere.

function parseJsonLines(text, sessionId = null) {
  const lines = text.split("\n");
  const records = [];
  // A shared log names its session inside every record. A line that does not
  // carry the session id cannot be that session's record, so it is skipped
  // before it is parsed.
  const named = typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed) continue;
    if (named !== null && !trimmed.includes(named)) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // A partially written trailing line is expected on a live transcript.
    }
    if (records.length >= MAX_ARTIFACT_RECORDS) {
      // Do not present a prefix as the complete session. An incomplete last
      // line is not a further record; any other valid record exceeds the cap.
      for (let rest = index + 1; rest < lines.length; rest += 1) {
        const next = lines[rest].trim();
        if (!next) continue;
        if (named !== null && !next.includes(named)) continue;
        try { JSON.parse(next); return null; } catch {}
      }
      break;
    }
  }
  return records;
}

function parseJsonDocument(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function readClaudeArtifact(records) {
  const buckets = emptyBuckets();
  const requests = [];
  const starts = new Map();
  const messages = new Map();
  const anonymous = [];
  const maxCount = (first, second) => isCount(first) && isCount(second) ? Math.max(first, second)
    : isCount(first) ? first : isCount(second) ? second : null;
  let observedAtMs = null;
  for (const record of records) {
    const at = parseTimestamp(record?.timestamp);
    if (record?.type === "api-request" && typeof record.id === "string" && at !== null &&
        !starts.has(record.id)) starts.set(record.id, at);
    const message = record && typeof record.message === "object" ? record.message : null;
    const usage = message && typeof message.usage === "object" ? message.usage : null;
    if (!usage) continue;
    if (at !== null && (observedAtMs === null || at > observedAtMs)) observedAtMs = at;
    const id = typeof message.id === "string" && message.id ? message.id : null;
    const ref = typeof record.requestRef === "string" && record.requestRef ? record.requestRef : null;
    if (id === null) { anonymous.push({ usage, ref: null, at }); continue; }
    const previous = messages.get(id);
    const mergedUsage = previous ? {
      input_tokens: maxCount(previous.usage.input_tokens, usage.input_tokens),
      output_tokens: maxCount(previous.usage.output_tokens, usage.output_tokens),
      cache_read_input_tokens: maxCount(previous.usage.cache_read_input_tokens, usage.cache_read_input_tokens),
      cache_creation_input_tokens: maxCount(previous.usage.cache_creation_input_tokens, usage.cache_creation_input_tokens),
      output_tokens_details: { thinking_tokens: maxCount(previous.usage.output_tokens_details?.thinking_tokens,
        usage.output_tokens_details?.thinking_tokens) },
    } : usage;
    const conflict = previous?.conflict === true || Boolean(previous?.ref && ref && previous.ref !== ref);
    messages.set(id, { usage: mergedUsage, conflict, ref: conflict ? null : ref ?? previous?.ref ?? null,
      at: at === null ? previous?.at ?? null : Math.max(at, previous?.at ?? at) });
  }
  const windows = new Map();
  for (const entry of [...messages.values(), ...anonymous]) {
    const usage = entry.usage;
    addCounts(buckets, usage, {
      // Claude reports uncached input separately from the cache tiers.
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      reasoningTokens: usage.output_tokens_details?.thinking_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      cacheWriteTokens: usage.cache_creation_input_tokens,
    });
    // Anthropic counts its thinking inside `output_tokens`, so the rate's
    // numerator already carries the reasoning and must not add it again.
    const output = optionalCount(usage.output_tokens);
    if (entry.ref === null || entry.at === null || output === null || !starts.has(entry.ref)) continue;
    const thinking = optionalCount(usage.output_tokens_details?.thinking_tokens);
    const prompt = promptTotal(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
    const window = windows.get(entry.ref) ?? { outputTokens: 0, endedAt: entry.at, promptTokens: null, thinkingTokens: null };
    window.outputTokens += output;
    if (prompt !== null) window.promptTokens = Math.max(window.promptTokens ?? 0, prompt);
    if (thinking !== null) window.thinkingTokens = Math.max(window.thinkingTokens ?? 0, thinking);
    window.endedAt = Math.max(window.endedAt, entry.at);
    windows.set(entry.ref, window);
  }
  // Claude writes one assistant row per content block, with the same message
  // usage on each row. The API request record supplies the request start;
  // the final block for that request supplies the observed end.
  for (const [ref, window] of windows)
    pushRequest(requests, window.outputTokens, starts.get(ref), window.endedAt, {
      promptTokens: window.promptTokens,
      // Anthropic counts its thinking inside `output_tokens`, so the
      // non-reasoning output is the output minus the thinking.
      nonReasoningTokens: nonReasoningGenerated(window.outputTokens, window.thinkingTokens, REASONING_INCLUSIVE) });
  return { buckets, observedAt: observedAtMs === null ? null : new Date(observedAtMs).toISOString(), requests };
}

// The DeepSeek harness never reports its own token split: its ACP client
// does not emit a usage update. The host's own broker sees the provider's
// Anthropic-format response, so the broker records the usage block it
// observed in the child's own home and the host reads that record.
//
// One line is one provider request. The lines accumulate over the child's
// session, so the totals are the session totals and the request windows are
// the windows the broker measured around each provider response.
function readDeepseekArtifact(records) {
  const buckets = emptyBuckets();
  const requests = [];
  let observedAt = null;
  // A bucket is complete only when every counted request reported it. A
  // request that omits a bucket leaves that bucket's session total unknown,
  // so the total is withdrawn instead of being shown as a smaller but
  // definite number.
  const incomplete = new Set();
  for (const record of records) {
    // The broker stops recording when its file reaches the bound, and it
    // leaves a truncation marker when it does. The recorded totals are then
    // missing the requests that no longer fit, so the artifact yields no
    // evidence rather than a smaller but definite number.
    if (record && typeof record === "object" && record.truncated === true) return null;
    const usage = record && typeof record === "object" && record.usage && typeof record.usage === "object"
      ? record.usage : null;
    if (!usage) continue;
    const reported = {
      // The provider reports uncached input separately from the cache tiers.
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      reasoningTokens: usage.reasoning_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      cacheWriteTokens: usage.cache_creation_input_tokens,
    };
    addCounts(buckets, usage, reported);
    for (const [field, value] of Object.entries(reported)) {
      if (!isCount(value)) incomplete.add(field);
    }
    // The broker measured the window around this provider response itself.
    // The Anthropic-format count carries its reasoning inside `output_tokens`.
    const duration = optionalCount(record.durationMs);
    if (duration !== null) pushRequestWithDuration(requests, optionalCount(usage.output_tokens), duration, {
      promptTokens: optionalCount(usage.prompt_total_tokens) ??
        promptTotal(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
      // Both provider formats fold their reasoning into the completion count,
      // so the count of generated output alone is the completion count minus
      // the thinking count the provider reported. A provider that reported no
      // thinking count keeps its output count.
      nonReasoningTokens: nonReasoningGenerated(usage.output_tokens, usage.reasoning_tokens, REASONING_INCLUSIVE) });
    const at = parseTimestamp(record.at);
    if (at !== null) observedAt = new Date(at).toISOString();
  }
  for (const field of incomplete) buckets[field] = null;
  return { buckets, observedAt, requests };
}

// The identity of one step of the harness's work.
//
// The harness numbers its turns and its steps, so the identity is the pair.
// A step that names neither is not a step the reader can pair.
function deepSeekStepKey(data) {
  const turn = typeof data?.turn === "number" || typeof data?.turn === "string" ? String(data.turn) : null;
  const step = typeof data?.step === "number" || typeof data?.step === "string" ? String(data.step) : null;
  return turn === null || step === null ? null : turn + ":" + step;
}

// The DeepSeek harness's own session store.
//
// The harness records its session as a compressed transcript of events. The
// events this reader uses are the ones the harness itself wrote about the
// model's work:
//
//   assistant/message   the model's answer, with the usage of the request
//                       that produced it
//   request/context     the model it is running and the window of that model
//   step/start          the step the model began
//
// The harness emits no ACP usage update, so on a trusted-host route, which has
// no broker, this store is the only place the measurement exists.
//
// The window the harness names is the model's own advertised limit. It is
// carried under the agent-reported name and is never turned into an
// occupancy: the store says how large the window is, not how full it is.
function readDeepSeekSessionStore(records) {
  const buckets = emptyBuckets();
  const requests = [];
  const stepStarts = new Map();
  let observedAt = null;
  let agentReportedTokens = null;
  let agentReportedWindowTokens = null;
  let present = false;
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const data = record.data && typeof record.data === "object" && !Array.isArray(record.data)
      ? record.data : null;
    if (!data) continue;
    const at = parseTimestamp(record.time);
    if (at !== null) observedAt = new Date(at).toISOString();
    if (record.type === "request/context") {
      // The harness names the model it is running and the window of that
      // model. A window of zero tokens is not a window.
      const window = optionalCount(data.contextWindow);
      if (window !== null && window > 0) agentReportedWindowTokens = window;
      continue;
    }
    if (record.type === "step/start") {
      const step = deepSeekStepKey(data);
      if (step !== null && at !== null) stepStarts.set(step, at);
      continue;
    }
    if (record.type !== "assistant/message") continue;
    const usage = data.usage && typeof data.usage === "object" && !Array.isArray(data.usage)
      ? data.usage : null;
    if (!usage) continue;
    // The harness reports the uncached input beside the cached input, so the
    // buckets keep the split every other route reports.
    const reported = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
    };
    addCounts(buckets, usage, reported);
    for (const value of Object.values(reported)) {
      if (isCount(value)) present = true;
    }
    // The harness reports the total of the request that produced this answer.
    // That is the last request total, the meaning Codex ACP gives its own
    // reported count.
    const total = optionalCount(usage.totalTokens);
    if (total !== null) agentReportedTokens = total;
    // The window around this step of the model's own work: the harness began
    // the step and the answer closed it.
    const step = deepSeekStepKey(data);
    const started = step === null ? null : (stepStarts.get(step) ?? null);
    if (started !== null && at !== null && at > started) {
      pushRequestWithDuration(requests, optionalCount(usage.outputTokens), at - started, {
        promptTokens: promptTotal(optionalCount(usage.inputTokens), optionalCount(usage.cacheReadTokens), 0) });
    }
  }
  if (!present) return null;
  return { buckets, observedAt, requests, agentReportedTokens, agentReportedWindowTokens,
    speed: summarizeRequestRates(requests) };
}

// The in-flight measurement a route publishes beside its settled artifact.
//
// Only the prompt side of a running request is published. The provider
// reports the completion count when the request ends, so a count read before
// that is a placeholder rather than a measurement; it stays out of the live
// tier until the settled record owns it.
//
// A request that reported no prompt count is not evidence, and a companion
// that names no request is no measurement.
function readLiveUsageArtifact(text) {
  let payload;
  try { payload = JSON.parse(text); } catch { return null; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const requests = Array.isArray(payload.requests) ? payload.requests : [];
  const buckets = emptyBuckets();
  let present = false;
  for (const request of requests) {
    if (!request || typeof request !== "object") continue;
    const usage = request.usage && typeof request.usage === "object" ? request.usage : null;
    if (!usage) continue;
    const reported = {
      inputTokens: usage.input_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      cacheWriteTokens: usage.cache_creation_input_tokens,
    };
    for (const [field, count] of Object.entries(reported)) {
      if (!isCount(count)) continue;
      buckets[field] = (buckets[field] ?? 0) + count;
      present = true;
    }
  }
  if (!present) return null;
  const at = parseTimestamp(payload.at);
  return { buckets, observedAt: at === null ? null : new Date(at).toISOString() };
}

// Read the live companion a route publishes beside its artifact.
//
// The companion is a separate file from the settled record and is read only
// for the in-progress tier, so it can never change what a settled capture
// reads. A route that publishes no companion has no in-progress measurement
// and keeps the settled one.
//
// A route whose settled artifact lives in the harness's own home publishes its
// companion in a host-owned directory of its own, because the harness can write
// into its home. The locator names that directory, and it is the only place the
// companion is read from.
export async function readAgentLiveUsageArtifact({ agentKind, root, liveRoot = null, signal } = {}) {
  const layout = ARTIFACT_LAYOUTS[agentKind];
  if (!layout || !layout.live) return null;
  // The companion's own home wins when the route names one. A route that keeps
  // its companion beside its settled artifact names no live home, and the
  // settled home is then the companion's home too.
  const companionRoot = typeof liveRoot === "string" && liveRoot.length > 0 ? liveRoot : root;
  if (typeof companionRoot !== "string" || !path.isAbsolute(companionRoot) || companionRoot.length > 4096) return null;
  let resolvedRoot;
  try {
    resolvedRoot = await fs.realpath(path.resolve(companionRoot));
  } catch {
    return null;
  }
  const directory = path.join(resolvedRoot, layout.live.directory);
  if (!directory.startsWith(resolvedRoot + path.sep)) return null;
  let realDirectory;
  try {
    realDirectory = await fs.realpath(directory);
  } catch {
    return null;
  }
  if (!insideDirectory(resolvedRoot, realDirectory)) return null;
  let text;
  try {
    text = await readContainedText(realDirectory,
      path.join(realDirectory, layout.live.file), MAX_LIVE_USAGE_BYTES, signal);
  } catch {
    // No companion is no in-progress measurement, never a failed read.
    return null;
  }
  if (text === null) return null;
  return readLiveUsageArtifact(text);
}

// The Antigravity (AGY) trajectory store.
//
// The AGY server keeps one SQLite trajectory per session and stores the
// serialized `Step` protos of that session in its `steps` table. The token
// split lives in the metadata of each step, and the step also carries the
// window the model call took, so the request rate is the server's own
// measurement rather than a gap the host guessed.
//
// The protos are read with a minimal wire-format decoder. Only the fields the
// usage is measured from are interpreted; every other field is skipped by its
// own wire type and length, so an unknown field can never make the reader
// guess a value. The field numbers are the ones the shipped server's own
// descriptor defines.
const AGY_STEP_METADATA_FIELD = 5;
const AGY_METADATA_MODEL_USAGE_FIELD = 9;
const AGY_METADATA_CREATED_AT_FIELD = 1;
const AGY_METADATA_FINISHED_GENERATING_AT_FIELD = 7;
const AGY_METADATA_COMPLETED_AT_FIELD = 8;
const AGY_USAGE_INPUT_TOKENS_FIELD = 2;
const AGY_USAGE_OUTPUT_TOKENS_FIELD = 3;
const AGY_USAGE_CACHE_WRITE_TOKENS_FIELD = 4;
const AGY_USAGE_CACHE_READ_TOKENS_FIELD = 5;
const AGY_USAGE_THINKING_TOKENS_FIELD = 9;

function readProtoVarint(buffer, offset) {
  let result = 0;
  let scale = 1;
  let index = offset;
  while (index < buffer.length) {
    const byte = buffer[index++];
    result += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) {
      // A varint that does not fit an exact integer is not a value this
      // reader may interpret. The check belongs on the terminating byte as
      // well as on every continuation byte, because a long varint only
      // overflows once it stops.
      if (!Number.isSafeInteger(result)) return null;
      return { value: result, offset: index };
    }
    scale *= 128;
    if (!Number.isSafeInteger(result)) return null;
  }
  return null;
}

// Walk one protobuf message and hand every field to `visit`.
//
// The walk is bounded by the message itself. A malformed message stops the
// walk instead of producing a partial reading.
function walkProto(buffer, visit) {
  let offset = 0;
  while (offset < buffer.length) {
    const key = readProtoVarint(buffer, offset);
    if (!key) return false;
    offset = key.offset;
    const number = Math.floor(key.value / 8);
    const wire = key.value % 8;
    if (wire === 0) {
      const value = readProtoVarint(buffer, offset);
      if (!value) return false;
      offset = value.offset;
      visit(number, 0, value.value);
    } else if (wire === 2) {
      const length = readProtoVarint(buffer, offset);
      if (!length) return false;
      offset = length.offset;
      const size = length.value;
      if (!Number.isSafeInteger(size) || offset + size > buffer.length) return false;
      visit(number, 2, buffer.subarray(offset, offset + size));
      offset += size;
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) return false;
      visit(number, 1, buffer.subarray(offset, offset + 8));
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) return false;
      visit(number, 5, buffer.subarray(offset, offset + 4));
      offset += 4;
    } else return false;
  }
  return true;
}

function readProtoTimestamp(buffer) {
  let seconds = 0;
  let nanos = 0;
  let seen = false;
  const complete = walkProto(buffer, (number, wire, value) => {
    if (wire !== 0) return;
    if (number === 1) { seconds = value; seen = true; }
    else if (number === 2) { nanos = value; seen = true; }
  });
  // A message without a timestamp field is not a timestamp. Reporting the
  // epoch instead would render a date the provider never reported.
  if (!complete || !seen) return null;
  const millis = seconds * 1000 + Math.floor(nanos / 1e6);
  // A timestamp outside the Date range cannot be rendered: formatting it
  // would throw and discard the whole trajectory. The step keeps its own
  // usage buckets and reports no time for it.
  if (!Number.isFinite(millis) || Math.abs(millis) > MAX_TIMESTAMP_MILLIS) return null;
  return millis;
}

function readAgyStepPayload(payload) {
  const usage = { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null };
  let createdAt = null;
  let finishedGeneratingAt = null;
  let completedAt = null;
  // A malformed message stops the walk instead of producing a partial
  // reading. The step is discarded whole, so a step whose input decoded but
  // whose output did not can never contribute half a split.
  let malformed = false;
  const complete = walkProto(payload, (number, wire, value) => {
    if (malformed || number !== AGY_STEP_METADATA_FIELD) return;
    if (wire !== 2) { malformed = true; return; }
    const metadataComplete = walkProto(value, (metaNumber, metaWire, metaValue) => {
      if (malformed) return;
      if (metaNumber === AGY_METADATA_MODEL_USAGE_FIELD && metaWire !== 2) { malformed = true; return; }
      if (metaNumber === AGY_METADATA_MODEL_USAGE_FIELD) {
        const usageComplete = walkProto(metaValue, (usageNumber, usageWire, usageValue) => {
          if (malformed) return;
          if ([AGY_USAGE_INPUT_TOKENS_FIELD, AGY_USAGE_OUTPUT_TOKENS_FIELD, AGY_USAGE_CACHE_READ_TOKENS_FIELD,
            AGY_USAGE_CACHE_WRITE_TOKENS_FIELD, AGY_USAGE_THINKING_TOKENS_FIELD].includes(usageNumber) && usageWire !== 0) {
            malformed = true;
            return;
          }
          if (usageWire !== 0) return;
          if (usageNumber === AGY_USAGE_INPUT_TOKENS_FIELD) usage.input = usageValue;
          else if (usageNumber === AGY_USAGE_OUTPUT_TOKENS_FIELD) usage.output = usageValue;
          else if (usageNumber === AGY_USAGE_CACHE_READ_TOKENS_FIELD) usage.cacheRead = usageValue;
          else if (usageNumber === AGY_USAGE_CACHE_WRITE_TOKENS_FIELD) usage.cacheWrite = usageValue;
          else if (usageNumber === AGY_USAGE_THINKING_TOKENS_FIELD) usage.reasoning = usageValue;
        });
        if (!usageComplete) malformed = true;
      } else if (metaNumber === AGY_METADATA_CREATED_AT_FIELD && metaWire === 2) {
        createdAt = readProtoTimestamp(metaValue);
      } else if (metaNumber === AGY_METADATA_FINISHED_GENERATING_AT_FIELD && metaWire === 2) {
        finishedGeneratingAt = readProtoTimestamp(metaValue);
      } else if (metaNumber === AGY_METADATA_COMPLETED_AT_FIELD && metaWire === 2) {
        completedAt = readProtoTimestamp(metaValue);
      }
    });
    if (!metadataComplete) malformed = true;
  });
  if (!complete || malformed) return null;
  return { usage, createdAt, finishedGeneratingAt, completedAt };
}

// Returns `{ parsed, steps }`, or null when the text is not a complete query
// result. `parsed` is null when the trajectory is no evidence. `steps` maps
// the digest of each step payload to its decoded numbers, so the next read of
// a changed trajectory transfers and decodes only the payloads it has not seen.
function parseAgyRows(text, known = new Map()) {
  // The SQLite shell prints nothing at all for a query without rows.
  const rows = text.trim() === "" ? [] : parseJsonDocument(text);
  if (!Array.isArray(rows)) return null;
  const steps = new Map();
  // A trajectory longer than the bound was cut by the query. Its totals would
  // be a prefix of the session, so the whole read is no evidence rather than
  // a partial total that looks complete.
  if (rows.length > AGY_MAX_STEPS) return { parsed: null, steps };
  const buckets = emptyBuckets();
  const requests = [];
  let observedAt = null;
  let matched = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const digest = typeof row.digest === "string" && /^[0-9A-F]{64}$/.test(row.digest) ? row.digest : null;
    let step;
    if (typeof row.payload === "string") step = readAgyStepPayload(Buffer.from(row.payload, "hex"));
    else if (digest === null) continue;
    // The query withholds a payload only for a digest it was given.
    else if (known.has(digest)) step = known.get(digest);
    else return null;
    // A malformed step is not evidence at all, and it makes the whole
    // trajectory incomplete: the session total would be a prefix that looks
    // complete. The read is no evidence rather than a partial count.
    if (!step) return { parsed: null, steps };
    if (digest !== null) steps.set(digest, step);
    const usage = step.usage;
    if (usage.input === null && usage.output === null && usage.cacheRead === null) continue;
    matched += 1;
    if (usage.input !== null) buckets.inputTokens = (buckets.inputTokens ?? 0) + usage.input;
    if (usage.output !== null) buckets.outputTokens = (buckets.outputTokens ?? 0) + usage.output;
    if (usage.reasoning !== null) buckets.reasoningTokens = (buckets.reasoningTokens ?? 0) + usage.reasoning;
    if (usage.cacheRead !== null) buckets.cacheReadTokens = (buckets.cacheReadTokens ?? 0) + usage.cacheRead;
    if (usage.cacheWrite !== null) buckets.cacheWriteTokens = (buckets.cacheWriteTokens ?? 0) + usage.cacheWrite;
    // The step creation-to-generation-finished window includes more than
    // model decoding, so the UI labels this rate as an estimate. The step
    // reports its reasoning separately, so the rate counts both sides.
    // ModelUsageStats uses implicit-presence proto3 uint64 fields. A zero
    // bucket is omitted from the wire, so an omitted cache-write/read/input
    // field is zero once this step has at least one prompt bucket. Preserve
    // null in the public bucket totals; this default is only used to estimate
    // this one request's size, never as current context occupancy.
    const hasPrompt = usage.input !== null || usage.cacheRead !== null || usage.cacheWrite !== null;
    if (step.createdAt !== null && step.finishedGeneratingAt !== null && step.finishedGeneratingAt > step.createdAt)
      pushRequestWithDuration(requests, generatedTokens(usage.output, usage.reasoning),
        step.finishedGeneratingAt - step.createdAt, {
          promptTokens: hasPrompt ? promptTotal(usage.input ?? 0, usage.cacheRead ?? 0, usage.cacheWrite ?? 0) : null,
          nonReasoningTokens: nonReasoningGenerated(usage.output, usage.reasoning, REASONING_SEPARATE) });
    // The reader bounds every timestamp to the range the Date type renders, so
    // this conversion cannot throw and cannot discard the trajectory.
    if (step.completedAt !== null) observedAt = new Date(step.completedAt).toISOString();
  }
  return { parsed: matched === 0 ? null : { buckets, observedAt, requests }, steps };
}

// The last reading of each trajectory, least recently used first. An entry
// holds decoded numbers and payload digests, never payloads or file copies.
const agyReadings = new Map();

function rememberAgyReading(dbFile, reading) {
  agyReadings.delete(dbFile);
  agyReadings.set(dbFile, reading);
  while (agyReadings.size > AGY_MAX_REMEMBERED) agyReadings.delete(agyReadings.keys().next().value);
}

const fileFingerprint = (stat) => stat === null ? "absent"
  : [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

// A write can land in the same timestamp tick as an earlier stat, so a file
// changed moments ago (or stamped in the future) cannot be proved unchanged.
function isSettled(stat, now) {
  return stat === null || (now - Number(stat.mtimeMs) >= AGY_SETTLED_MS && now - Number(stat.ctimeMs) >= AGY_SETTLED_MS);
}

async function queryAgyCopy({ bwrap, sqlite, temporary, init, query, signal }) {
  const { stdout } = await runSqliteProcess(bwrap,
    ["--die-with-parent", "--unshare-user", "--disable-userns", "--unshare-pid",
      "--unshare-net", "--unshare-ipc", "--unshare-uts", "--clearenv", "--proc", "/proc",
      "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/sandbox-home", "--dir", "/store", "--dir", "/opt",
      "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
      "--ro-bind", "/lib64", "/lib64", "--ro-bind", sqlite, "/opt/sqlite3", "--bind", temporary, "/store",
      "--setenv", "HOME", "/sandbox-home", "--setenv", "LANG", "C.UTF-8",
      "--chdir", "/sandbox-home", "--", "/opt/sqlite3", "-init", init, "-safe", "-readonly",
      "-batch", "-nofollow", "-noheader", "-json", "/store/trajectory.db", query],
    { timeout: SQLITE_TIMEOUT_MS, maxBuffer: SQLITE_MAX_BYTES, cwd: temporary,
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } }, signal);
  return stdout;
}

// Every step is digested inside the sandbox, and a payload leaves it only
// when its digest is new. Content decides, so a step rewritten in place is
// decoded again wherever it sits in the trajectory.
async function queryAgySteps(options, known) {
  const digests = [...known.keys()].map((digest) => `('${digest}')`);
  await fs.writeFile(path.join(options.temporary, "known.sql"),
    "CREATE TEMP TABLE known(digest TEXT PRIMARY KEY);\n" +
    (digests.length > 0 ? `INSERT INTO known VALUES ${digests.join(",")};\n` : ""), { mode: 0o600, flag: "wx" });
  try {
    return await queryAgyCopy({ ...options, init: "/store/known.sql",
      query: `WITH digested AS MATERIALIZED (SELECT rowid AS step_row, idx, hex(sha3(step_payload, 256)) AS digest
        FROM steps ORDER BY idx LIMIT ${AGY_MAX_STEPS + 1})
        SELECT idx, digest, CASE WHEN digest IN (SELECT digest FROM temp.known) THEN NULL
          ELSE (SELECT hex(step_payload) FROM steps WHERE steps.rowid = step_row) END AS payload
        FROM digested ORDER BY idx;` });
  } catch (error) {
    // Only a query the shell itself rejected is worth asking differently: a
    // shell built without sha3() still answers the plain one.
    if (options.signal?.aborted || error?.killed || typeof error?.code !== "number") throw error;
    return await queryAgyCopy({ ...options, init: "/dev/null",
      query: `SELECT idx, hex(step_payload) AS payload FROM steps ORDER BY idx LIMIT ${AGY_MAX_STEPS + 1};` });
  }
}

// The AGY trajectory is a SQLite database in the child's own lease home. The
// database is opened through the verified descriptor and copied into a
// private host directory before the SQLite parser sees it, exactly like the
// OpenCode store.
//
// The panel samples a running child every few seconds, so a trajectory whose
// database and write-ahead log are both provably unchanged since the last
// reading answers from that reading. The files are still opened and contained
// on every sample, and the fingerprint comes from those descriptors, so a
// replaced, truncated, checkpointed or removed file is always read again.
async function readAgyDatabase(root, dbFile, signal, offload) {
  // A writer can change either file during the copy. Retry instead of
  // querying a database and WAL captured at different moments.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reading = await readAgyDatabaseOnce(root, dbFile, signal, offload);
    if (reading !== "changed") return reading;
  }
  return null;
}

async function readAgyDatabaseOnce(root, dbFile, signal, offload) {
  const walFile = `${dbFile}-wal`;
  let source = null;
  let wal = null;
  let temporary = null;
  try {
    signal?.throwIfAborted();
    try {
      source = await openContainedFile(root, dbFile);
    } catch (error) {
      if (error?.code === "ENOENT") agyReadings.delete(dbFile);
      return null;
    }
    try {
      wal = await openContainedFile(root, walFile);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
    }
    const now = Date.now();
    const stat = await source.stat({ bigint: true });
    const walStat = wal === null ? null : await wal.stat({ bigint: true });
    for (const info of [stat, walStat])
      if (info !== null && (!info.isFile() || info.size > SQLITE_MAX_DATABASE_BYTES)) return null;
    const fingerprint = `${fileFingerprint(stat)}|${fileFingerprint(walStat)}`;
    const previous = agyReadings.get(dbFile);
    if (previous && previous.fingerprint === fingerprint && previous.offload === offload) {
      rememberAgyReading(dbFile, previous);
      return structuredClone(previous.parsed);
    }
    const { bwrap, sqlite } = await resolveArtifactExecutables(signal);
    signal?.throwIfAborted();
    temporary = await createPrivateArtifactDirectory(root);
    if (temporary === null) return null;
    const databaseCopy = path.join(temporary, "trajectory.db");
    // Both files passed the size check before copying. Crossing that limit
    // during a read also means the snapshot changed.
    if (!await copyHandleToFile(source, databaseCopy, SQLITE_MAX_DATABASE_BYTES, signal)) return "changed";
    if (walStat !== null && walStat.size > 0n &&
        !await copyHandleToFile(wal, `${databaseCopy}-wal`, SQLITE_MAX_DATABASE_BYTES, signal)) return "changed";
    const [dbAfterCopy, walAfterCopy] = await Promise.all([
      fs.lstat(dbFile, { bigint: true }).catch(() => null),
      fs.lstat(walFile, { bigint: true }).catch((error) => {
        if (error?.code === "ENOENT") return null;
        throw error;
      }),
    ]);
    if (`${fileFingerprint(dbAfterCopy)}|${fileFingerprint(walAfterCopy)}` !== fingerprint) return "changed";
    const known = previous?.steps ?? new Map();
    const text = await queryAgySteps({ bwrap, sqlite, temporary, signal }, known);
    signal?.throwIfAborted();
    const read = offload ? await parseArtifactOffThread({ kind: "agy-rows", text, known }, signal)
      : parseAgyRows(text, known);
    if (!read) return null;
    rememberAgyReading(dbFile, {
      fingerprint: isSettled(stat, now) && isSettled(walStat, now) ? fingerprint : null,
      offload, parsed: structuredClone(read.parsed), steps: read.steps,
    });
    return read.parsed;
  } catch {
    return null;
  } finally {
    await source?.close().catch(() => {});
    await wal?.close().catch(() => {});
    if (temporary !== null) await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

function readCodexArtifact(records) {
  let usage = null;
  let observedAt = null;
  const requests = [];
  let requestStart = null;
  for (const record of records) {
    if (!record) continue;
    const boundary = record.type === "event_msg" && record.payload?.type === "task_started" ||
      record.type === "response_item" && ["custom_tool_call_output", "function_call_output"].includes(record.payload?.type);
    if (boundary) {
      requestStart = parseTimestamp(record.timestamp);
      continue;
    }
    if (record.type !== "token_usage_record") continue;
    const payload = typeof record.payload === "object" && record.payload ? record.payload : null;
    if (!payload) continue;
    // thread_token_usage is the cumulative thread total; using it avoids
    // double counting the per-turn and per-response records.
    usage = payload.thread_token_usage ?? payload.turn_token_usage ?? payload.usage ?? usage;
    // A completed tool output or the start of a turn is the nearest observed
    // request boundary. Gaps between responses include tool or idle time.
    // OpenAI's output count carries its reasoning inside it.
    const at = parseTimestamp(record.timestamp);
    pushRequest(requests, optionalCount(payload.usage?.output_tokens), requestStart, at, {
      promptTokens: optionalCount(payload.usage?.input_tokens),
      nonReasoningTokens: nonReasoningGenerated(payload.usage?.output_tokens,
        payload.usage?.reasoning_output_tokens, REASONING_INCLUSIVE) });
    requestStart = null;
    if (at !== null) observedAt = new Date(at).toISOString();
  }
  if (!usage) return { buckets: emptyBuckets(), observedAt, requests };
  const buckets = emptyBuckets();
  const input = optionalCount(usage.input_tokens);
  const cached = optionalCount(usage.cached_input_tokens);
  if (input !== null && cached !== null && cached <= input) {
    // OpenAI reports input_tokens inclusive of the cached portion. The
    // uncached remainder is only derivable when both sides were reported;
    // an absent cache field is not a measured zero and must not turn the
    // whole prompt into an uncached total.
    buckets.inputTokens = input - cached;
  }
  buckets.cacheReadTokens = cached;
  buckets.cacheWriteTokens = optionalCount(usage.cache_write_input_tokens);
  buckets.outputTokens = optionalCount(usage.output_tokens);
  buckets.reasoningTokens = optionalCount(usage.reasoning_output_tokens);
  return { buckets, observedAt, requests };
}

// Grok Build's unified log.
//
// The live record for a model call is
// `{ ts, msg: "shell.turn.inference_done", ctx: { prompt_tokens,
// cached_prompt_tokens, completion_tokens, reasoning_tokens,
// model_elapsed_ms, ... } }`. The token counts are nested under `ctx`, not a
// top-level `usage` object, and `model_elapsed_ms` is the agent's own measured
// request duration. Older fixtures and helper rows may carry a top-level
// `usage`; both shapes are accepted so a log that mixes them stays readable.
//
// The Grok profile keeps one unified log for every session that used it, so a
// record that names another session is another turn's evidence and is skipped.
// The session id is the ACP session id the CLI logged under, which makes the
// shared log sound to read for one child.
function readGrokArtifact(records, { sessionId = null } = {}) {
  const buckets = emptyBuckets();
  const requests = [];
  let observedAt = null;
  let incompletePrompt = false;
  let incompleteCache = false;
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    if (sessionId !== null && record.sid !== sessionId) continue;
    const at = parseTimestamp(record.ts) ?? parseTimestamp(record.timestamp);
    const usage = typeof record.usage === "object" && record.usage ? record.usage : null;
    const ctx = record.msg === "shell.turn.inference_done" &&
      typeof record.ctx === "object" && record.ctx ? record.ctx : null;
    const tokens = usage ?? ctx;
    if (tokens) {
      const prompt = optionalCount(tokens.prompt_tokens);
      const cached = optionalCount(tokens.cached_prompt_tokens);
      if (cached === null) incompleteCache = true;
      // The prompt count is inclusive of cached tokens. Without the cached
      // side there is no uncached remainder to derive, so the input bucket
      // stays absent instead of claiming the whole prompt as uncached.
      if (prompt !== null && cached !== null && cached <= prompt) {
        buckets.inputTokens = (buckets.inputTokens ?? 0) + prompt - cached;
      } else {
        incompletePrompt = true;
      }
      if (cached !== null) buckets.cacheReadTokens = (buckets.cacheReadTokens ?? 0) + cached;
      if (isCount(tokens.completion_tokens)) {
        buckets.outputTokens = (buckets.outputTokens ?? 0) + tokens.completion_tokens;
      }
      if (isCount(tokens.reasoning_tokens)) {
        buckets.reasoningTokens = (buckets.reasoningTokens ?? 0) + tokens.reasoning_tokens;
      }
      // Only the model's measured duration describes its request speed;
      // gaps between events can include idle time or tool execution. The
      // completion count carries its reasoning inside it.
      const measured = optionalCount(tokens.model_elapsed_ms);
      if (measured !== null) pushRequestWithDuration(requests, optionalCount(tokens.completion_tokens), measured, {
        promptTokens: optionalCount(tokens.prompt_tokens),
        nonReasoningTokens: nonReasoningGenerated(tokens.completion_tokens, tokens.reasoning_tokens, REASONING_INCLUSIVE) });
      // The observed moment is the parsed timestamp, never the raw string: a
      // provider log that carries an unparseable stamp must not produce a
      // record the store refuses.
      if (at !== null) observedAt = new Date(at).toISOString();
    }
  }
  if (incompletePrompt) buckets.inputTokens = null;
  if (incompleteCache) buckets.cacheReadTokens = null;
  return { buckets, observedAt, requests };
}

function readPiArtifact(records) {
  const buckets = emptyBuckets();
  const requests = [];
  let observedAt = null;
  let incompleteInput = false;
  let incompleteCache = false;
  let costTotal = 0;
  let costCount = 0;
  let incompleteCost = false;
  let costFromProvider = true;
  for (const record of records) {
    const at = parseTimestamp(record?.timestamp);
    const message = record && typeof record.message === "object" ? record.message : null;
    const usage = message && typeof message.usage === "object" ? message.usage : null;
    if (usage) {
      if (!isCount(usage.input)) incompleteInput = true;
      if (!isCount(usage.cacheRead)) incompleteCache = true;
      const cost = usage.cost;
      if (!cost || nonNegative(cost.total) === null) incompleteCost = true;
      else {
        costTotal += cost.total;
        costCount += 1;
        if (cost.totalFromProvider !== true) costFromProvider = false;
      }
      // Pi reports input as the uncached remainder and the cache buckets
      // separately.
      addCounts(buckets, usage, {
        inputTokens: usage.input,
        outputTokens: usage.output,
        reasoningTokens: usage.reasoning,
        cacheReadTokens: usage.cacheRead,
        cacheWriteTokens: usage.cacheWrite,
      });
      // Pi records the actual request duration on the assistant message.
      // The preceding event is not a reliable request boundary. Pi reports its
      // reasoning separately, so the rate counts both sides.
      pushRequestWithDuration(requests, generatedTokens(usage.output, usage.reasoning), message.durationMs, {
        promptTokens: promptTotal(usage.input, usage.cacheRead, usage.cacheWrite),
        nonReasoningTokens: nonReasoningGenerated(usage.output, usage.reasoning, REASONING_SEPARATE) });
      // The observed moment is the parsed timestamp, never the raw string: a
      // provider log that carries an unparseable stamp must not produce a
      // record the store refuses.
      if (at !== null) observedAt = new Date(at).toISOString();
    }
  }
  if (incompleteInput) buckets.inputTokens = null;
  if (incompleteCache) buckets.cacheReadTokens = null;
  const cost = !incompleteCost && costCount > 0 && Number.isFinite(costTotal) &&
    (costTotal > 0 || costFromProvider) && observedAt !== null
    ? { amount: costTotal, source: costFromProvider ? "provider-reported" : "estimated", observedAt }
    : null;
  return { buckets, observedAt, requests, cost };
}

function readQwenArtifact(records) {
  const buckets = emptyBuckets();
  const requests = [];
  let observedAt = null;
  let agentReportedWindowTokens = null;
  let latestRequestComplete = false;
  let nonReasoningComplete = true;
  const responseIds = new Set();
  let incompletePrompt = false;
  let incompleteCache = false;
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const at = parseTimestamp(record?.timestamp);
    const event = record.type === "system" && record.subtype === "ui_telemetry" &&
      record.systemPayload && typeof record.systemPayload === "object"
      ? record.systemPayload.uiEvent : null;
    if (event && typeof event === "object" && !Array.isArray(event) &&
        (event["event.name"] === "qwen-code.api_response" || event["event.name"] === "api_response") &&
        !event.subagent_name) {
      const responseId = typeof event.response_id === "string" && event.response_id.length > 0 &&
        event.response_id.length <= 512 ? event.response_id : null;
      if (responseId !== null && responseIds.has(responseId)) continue;
      if (responseId !== null) responseIds.add(responseId);
      // The CLI derives generated tokens from total minus prompt when that
      // value is consistent with its output and reasoning counts. Do not
      // guess whether reasoning is inclusive when the counts disagree.
      latestRequestComplete = false;
      const prompt = optionalCount(event.input_token_count);
      const output = optionalCount(event.output_token_count);
      const reasoning = optionalCount(event.thoughts_token_count);
      const total = optionalCount(event.total_token_count);
      const duration = event.duration_ms;
      const generated = prompt !== null && total !== null && total >= prompt ? total - prompt : null;
      if (event.status_code === 200 && prompt !== null && prompt > 0 && output !== null && reasoning !== null &&
          Number.isSafeInteger(output + reasoning) && generated !== null &&
          generated >= output && generated <= output + reasoning &&
          Number.isFinite(duration) && duration > 0) {
        pushRequestWithDuration(requests, generated, duration,
          // Qwen defaults missing reasoning counts to zero, so a zero cannot
          // prove how much of the output was non-reasoning.
          { promptTokens: prompt, nonReasoningTokens: reasoning > 0 && generated >= reasoning ? generated - reasoning : null });
        if (generated > 0 && (reasoning === 0 || generated <= reasoning)) nonReasoningComplete = false;
        latestRequestComplete = generated > 0;
      }
    }
    const usage = typeof record.usageMetadata === "object" && record.usageMetadata
      ? record.usageMetadata
      : null;
    if (usage) {
      const window = optionalCount(record.contextWindowSize);
      agentReportedWindowTokens = window !== null && window > 0 ? window : null;
      const prompt = optionalCount(usage.promptTokenCount);
      const cached = optionalCount(usage.cachedContentTokenCount);
      if (cached === null) incompleteCache = true;
      // Gemini reports promptTokenCount inclusive of cached content. Without
      // the cached side there is no uncached remainder to derive, so the
      // input bucket stays absent instead of claiming the whole prompt.
      if (prompt !== null && cached !== null && cached <= prompt) {
        buckets.inputTokens = (buckets.inputTokens ?? 0) + prompt - cached;
      } else {
        incompletePrompt = true;
      }
      if (cached !== null) buckets.cacheReadTokens = (buckets.cacheReadTokens ?? 0) + cached;
      if (isCount(usage.candidatesTokenCount)) {
        buckets.outputTokens = (buckets.outputTokens ?? 0) + usage.candidatesTokenCount;
      }
      if (isCount(usage.thoughtsTokenCount)) {
        buckets.reasoningTokens = (buckets.reasoningTokens ?? 0) + usage.thoughtsTokenCount;
      }
      // A neighboring log entry is not the start of this request. Only the
      // CLI's own response-duration telemetry above can supply a rate here.
      // The observed moment is the parsed timestamp, never the raw string: a
      // provider log that carries an unparseable stamp must not produce a
      // record the store refuses.
      if (at !== null) observedAt = new Date(at).toISOString();
    }
  }
  if (incompletePrompt) buckets.inputTokens = null;
  if (incompleteCache) buckets.cacheReadTokens = null;
  let speed = summarizeRequestRates(requests);
  if (speed !== null) {
    speed = { ...speed, method: QWEN_REQUEST_DURATION_SPEED_METHOD };
    if (!latestRequestComplete) delete speed.lastRequestTokens;
    if (!nonReasoningComplete) {
      delete speed.meanNonReasoningTokensPerSecond;
      delete speed.medianNonReasoningTokensPerSecond;
      delete speed.nonReasoningRequestCount;
    }
  }
  return { buckets, observedAt, requests, speed,
    ...(agentReportedWindowTokens === null ? {} : { agentReportedWindowTokens }) };
}

// Add one OpenCode message record to the running totals.
//
// The message shape is the same in the legacy JSON store and in the `message`
// table's `data` column: `tokens.{input,output,reasoning,cache.read,cache.write}`
// and `time.{created,completed}`.
function addOpenCodeMessage(buckets, requests, record, state) {
  if (!record || typeof record !== "object") return;
  const tokens = typeof record.tokens === "object" && record.tokens ? record.tokens : null;
  if (!tokens) return;
  if (!isCount(tokens.input)) state.incompleteInput = true;
  if (!isCount(tokens.cache?.read)) state.incompleteCache = true;
  // OpenCode reports input as the uncached remainder and the cache
  // buckets separately.
  addCounts(buckets, tokens, {
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    reasoningTokens: tokens.reasoning,
    cacheReadTokens: tokens.cache?.read,
    cacheWriteTokens: tokens.cache?.write,
  });
  // OpenCode stores the exact bounds of the request it answered, so this
  // is the one agent whose window is measured rather than inferred. Its store
  // reports the reasoning separately from the output, so the rate counts both.
  pushRequest(requests, generatedTokens(tokens.output, tokens.reasoning),
    parseTimestamp(record.time?.created), parseTimestamp(record.time?.completed), {
      promptTokens: promptTotal(tokens.input, tokens.cache?.read, tokens.cache?.write),
      nonReasoningTokens: nonReasoningGenerated(tokens.output, tokens.reasoning, REASONING_SEPARATE) });
  const completed = record.time?.completed;
  if (Number.isFinite(completed)) state.observedAt = new Date(completed).toISOString();
}

function openCodeTotals() {
  return { buckets: emptyBuckets(), requests: [], observedAt: null, incompleteInput: false, incompleteCache: false,
    totalCost: 0, incompleteCost: false };
}

function addOpenCodeCost(state, record) {
  if (!record?.tokens || typeof record.tokens !== "object") return;
  const amount = nonNegative(record.cost);
  // A zero from an unpriced model is indistinguishable from a free request.
  // Do not present a partial or fabricated session total as an estimate.
  if (!Number.isFinite(record.time?.completed) || amount === null || amount === 0) state.incompleteCost = true;
  else state.totalCost += amount;
}

function finishOpenCodeCost(state) {
  if (!state.incompleteCost && state.totalCost > 0 && Number.isFinite(state.totalCost) && state.observedAt) {
    state.cost = { amount: state.totalCost, source: "estimated", observedAt: state.observedAt };
  }
  return state;
}

// The legacy on-disk store: one JSON file per message, either directly inside
// the session directory or one directory per message below it. Every file is
// opened through the contained reader, never by a pathname the child could
// have swapped since the session directory was resolved.
async function readOpenCodeMessages(root, directory, signal, offload) {
  // The session directory holds one subdirectory per message, so every
  // message of the session has to be read, not only the ones that sit
  // directly in it.
  const collected = [];
  const budget = { visited: 0, exhausted: false };
  await collectReadableFiles(root, directory, ".json", 0, collected, budget, signal);
  if (budget.exhausted) return null;
  const files = [...collected].sort();
  const texts = [];
  let totalBytes = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    let text;
    try {
      text = await readContainedText(root, file, MAX_ARTIFACT_BYTES, signal);
    } catch {
      continue;
    }
    if (text === null) return null;
    // The directory inode size says nothing about the contents, so the file
    // budget is enforced per file and in aggregate here.
    totalBytes += Buffer.byteLength(text);
    if (totalBytes > MAX_ARTIFACT_BYTES) return null;
    texts.push(text);
  }
  return offload ? await parseArtifactOffThread({ kind: "opencode-documents", texts }, signal)
    : parseOpenCodeDocuments(texts);
}

// The compressed transcript of one DeepSeek session.
//
// The harness writes its session store compressed, so the host reads the bytes
// through a verified descriptor and hands them to the system decompressor.
// The decompressor is resolved as a trusted system executable and its identity
// is rechecked for every read, exactly like the SQLite reader's.
//
// A store that cannot be decompressed is no evidence rather than a guess.
async function readDeepSeekSessionArtifact(root, directory, signal) {
  const collected = [];
  const budget = { visited: 0, exhausted: false };
  await collectReadableFiles(root, directory, ".zstd", 0, collected, budget, signal);
  if (budget.exhausted || collected.length === 0) return null;
  const files = [...collected].sort();
  const records = [];
  for (const file of files) {
    signal?.throwIfAborted();
    const compressed = await readContainedBytes(root, file, MAX_ARTIFACT_BYTES, signal);
    if (compressed === null) return null;
    const text = await decompressZstd(compressed, signal);
    if (text === null) return null;
    const parsed = parseJsonLines(text);
    if (parsed === null) return null;
    records.push(...parsed);
  }
  return readDeepSeekSessionStore(records);
}

// Decompress one zstd payload with the system decompressor.
//
// The output is bounded: a transcript that expands past the artifact bound is
// not evidence rather than a truncated session.
async function decompressZstd(payload, signal) {
  signal?.throwIfAborted();
  let zstd;
  try {
    zstd = await resolveSystemExecutable('zstd', { trustedSystem: true });
    await requirePinnedExecutable(zstd, null, signal);
  } catch {
    return null;
  }
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn(zstd, ['--decompress', '--stdout', '--quiet'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let total = 0;
    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_ARTIFACT_BYTES) {
        try { child.kill('SIGKILL'); } catch {}
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => {
      if (code !== 0) { finish(null); return; }
      finish(Buffer.concat(chunks, total).toString('utf8'));
    });
    signal?.addEventListener('abort', () => { try { child.kill('SIGKILL'); } catch {} finish(null); }, { once: true });
    child.stdin.on('error', () => {});
    child.stdin.end(payload);
  });
}

// Read one contained file as bytes.
//
// The file is opened through a verified descriptor and read with the same
// bound the text reader uses, so a file that grows while it is read is not
// the bounded evidence the caller admitted.
async function readContainedBytes(root, candidate, maxBytes = MAX_ARTIFACT_BYTES, signal) {
  signal?.throwIfAborted();
  const handle = await openContainedFile(root, candidate);
  try {
    const stat = await handle.stat();
    if (stat.size > maxBytes) return null;
    const chunks = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => {});
  }
}

function parseOpenCodeDocuments(texts) {
  const state = openCodeTotals();
  for (const text of texts) {
    const record = parseJsonDocument(text);
    if (record) {
      addOpenCodeMessage(state.buckets, state.requests, record, state);
      addOpenCodeCost(state, record);
    }
  }
  if (state.incompleteInput) state.buckets.inputTokens = null;
  if (state.incompleteCache) state.buckets.cacheReadTokens = null;
  return finishOpenCodeCost(state);
}

// OpenCode stores messages in `session_message` in current sessions and in
// `message` in older stores. Both hold the message JSON in `data`. The database is opened through
// the verified descriptor and copied into a private host directory before the
// SQLite parser sees it, so a path swapped between resolution and the query
// cannot make the parser read another file. The copy is also why the pinned
// CLI needs no write access to the child's home.
async function readOpenCodeDatabase(root, dbFile, sessionId, signal, offload, mimo = false) {
  // A database can contain more than one session. Never sum every session
  // when the child's own identifier is unavailable.
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  const where = ` WHERE session_id = '${sessionId}'`;
  let source;
  try {
    signal?.throwIfAborted();
    source = await openContainedFile(root, dbFile);
  } catch {
    return null;
  }
  let temporary = null;
  try {
    const stat = await source.stat();
    // The SQLite container may hold several sessions and a WAL, so its file
    // size is not the size of the evidence; the query output and both input
    // copies are bounded instead.
    if (!stat.isFile() || stat.size > SQLITE_MAX_DATABASE_BYTES) return null;
    const { bwrap, sqlite } = await resolveArtifactExecutables(signal);
    signal?.throwIfAborted();
    temporary = await createPrivateArtifactDirectory(root);
    if (temporary === null) return null;
    const databaseCopy = path.join(temporary, "opencode.db");
    if (!await copyHandleToFile(source, databaseCopy, SQLITE_MAX_DATABASE_BYTES, signal)) return null;
    // A live WAL may hold rows the main database has not checkpointed. Copy
    // it through its own verified descriptor; a missing WAL is normal, an
    // unreadable or changing one is no evidence rather than a silent
    // undercount.
    let wal = null;
    try {
      wal = await openContainedFile(root, `${dbFile}-wal`);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
    }
    if (wal !== null) {
      try {
        const walStat = await wal.stat();
        if (!walStat.isFile() || walStat.size > SQLITE_MAX_DATABASE_BYTES) return null;
        if (walStat.size > 0 &&
            !await copyHandleToFile(wal, `${databaseCopy}-wal`, SQLITE_MAX_DATABASE_BYTES, signal)) return null;
      } finally {
        await wal.close().catch(() => {});
      }
    }
    // Prefer the current table but allow a session from an older store. A
    // missing table or an empty result can fall back; other errors must not
    // disguise a failed capture as a valid result.
    for (const table of ["session_message", "message"]) {
      let stdout;
      try {
        ({ stdout } = await runSqliteProcess(bwrap,
        ["--die-with-parent", "--unshare-user", "--disable-userns", "--unshare-pid",
          "--unshare-net", "--unshare-ipc", "--unshare-uts", "--clearenv", "--proc", "/proc",
          "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/sandbox-home", "--dir", "/store", "--dir", "/opt",
          "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
          "--ro-bind", "/lib64", "/lib64", "--ro-bind", sqlite, "/opt/sqlite3", "--bind", temporary, "/store",
          "--setenv", "HOME", "/sandbox-home", "--setenv", "LANG", "C.UTF-8",
          "--chdir", "/sandbox-home", "--", "/opt/sqlite3", "-init", "/dev/null", "-safe", "-readonly",
          "-batch", "-nofollow", "-noheader", "-json", "/store/opencode.db",
          `SELECT session_id AS sid, data FROM ${table}${where};`],
        { timeout: SQLITE_TIMEOUT_MS, maxBuffer: SQLITE_MAX_BYTES, cwd: temporary,
          env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } }, signal));
      } catch (error) {
        signal?.throwIfAborted();
        if (table === "session_message" && /no such table: session_message/.test(String(error?.stderr ?? error?.message ?? ""))) continue;
        return null;
      }
      signal?.throwIfAborted();
      const parsed = offload ? await parseArtifactOffThread({ kind: "opencode-rows", text: stdout, sessionId, mimo }, signal)
        : parseOpenCodeRows(stdout, sessionId, mimo);
      if (parsed !== null) return parsed;
    }
    return null;
  } catch {
    return null;
  } finally {
    await source.close().catch(() => {});
    if (temporary !== null) await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

function parseOpenCodeRows(text, sessionId, mimo = false) {
  const rows = parseJsonDocument(text);
  if (!Array.isArray(rows)) return null;
  const state = openCodeTotals();
  let matched = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (typeof sessionId === "string" && row.sid !== sessionId) continue;
    const record = typeof row.data === "string" ? parseJsonDocument(row.data) : null;
    if (!record || typeof record !== "object") continue;
    if (mimo && (record.role !== "assistant" || !record.tokens || !Number.isFinite(record.time?.completed))) continue;
    matched += 1;
    addOpenCodeMessage(state.buckets, state.requests, record, state);
    addOpenCodeCost(state, record);
  }
  if (matched === 0) return null;
  if (state.incompleteInput) state.buckets.inputTokens = null;
  if (state.incompleteCache) state.buckets.cacheReadTokens = null;
  return finishOpenCodeCost(state);
}

// The MiniMax Code local-runtime store.
//
// The CLI keeps its usage accounting in `local_runtime_token_usage`, one row
// per turn, inside the SQLite store that lives in the child's own data
// directory. Each row contains that request's input, output and cache counts;
// the CLI's own session summary sums those columns. The store has no request
// duration, so it cannot provide a request rate by itself.
//
// The database is opened through the verified descriptor and copied into a
// private host directory before the SQLite parser sees it, exactly like the
// OpenCode store, so a path swapped between resolution and the query cannot
// make the parser read another file.
async function readMcodeDatabase(root, dbFile, sessionId, signal, offload) {
  let source;
  try {
    signal?.throwIfAborted();
    source = await openContainedFile(root, dbFile);
  } catch {
    return null;
  }
  let temporary = null;
  try {
    const stat = await source.stat();
    // The store may hold several sessions and a WAL, so its file size is not
    // the size of the evidence; the query output and both input copies are
    // bounded instead.
    if (!stat.isFile() || stat.size > SQLITE_MAX_DATABASE_BYTES) return null;
    const { bwrap, sqlite } = await resolveArtifactExecutables(signal);
    signal?.throwIfAborted();
    temporary = await createPrivateArtifactDirectory(root);
    if (temporary === null) return null;
    const databaseCopy = path.join(temporary, "runtime-state.sqlite");
    if (!await copyHandleToFile(source, databaseCopy, SQLITE_MAX_DATABASE_BYTES, signal)) return null;
    // A live WAL may hold rows the main database has not checkpointed. Copy
    // it through its own verified descriptor; a missing WAL is normal, an
    // unreadable or changing one is no evidence rather than a silent
    // undercount.
    let wal = null;
    try {
      wal = await openContainedFile(root, `${dbFile}-wal`);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
    }
    if (wal !== null) {
      try {
        const walStat = await wal.stat();
        if (!walStat.isFile() || walStat.size > SQLITE_MAX_DATABASE_BYTES) return null;
        if (walStat.size > 0 &&
            !await copyHandleToFile(wal, `${databaseCopy}-wal`, SQLITE_MAX_DATABASE_BYTES, signal)) return null;
      } finally {
        await wal.close().catch(() => {});
      }
    }
    let stdout;
    try {
      ({ stdout } = await runSqliteProcess(bwrap,
        ["--die-with-parent", "--unshare-user", "--disable-userns", "--unshare-pid",
          "--unshare-net", "--unshare-ipc", "--unshare-uts", "--clearenv", "--proc", "/proc",
          "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/sandbox-home", "--dir", "/store", "--dir", "/opt",
          "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
          "--ro-bind", "/lib64", "/lib64", "--ro-bind", sqlite, "/opt/sqlite3", "--bind", temporary, "/store",
          "--setenv", "HOME", "/sandbox-home", "--setenv", "LANG", "C.UTF-8",
          "--chdir", "/sandbox-home", "--", "/opt/sqlite3", "-init", "/dev/null", "-safe", "-readonly",
        "-batch", "-nofollow", "-noheader", "-json", "/store/runtime-state.sqlite",
        `SELECT session_id AS sid, ts, input_tokens AS input, output_tokens AS output,
                reasoning_tokens AS reasoning, cache_read_tokens AS cacheRead,
                cache_write_tokens AS cacheWrite, raw
         FROM local_runtime_token_usage ORDER BY ts ASC, id ASC;`],
        { timeout: SQLITE_TIMEOUT_MS, maxBuffer: SQLITE_MAX_BYTES, cwd: temporary,
          env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } }, signal));
    } catch {
      return null;
    }
    signal?.throwIfAborted();
    return offload ? await parseArtifactOffThread({ kind: "mcode-rows", text: stdout, sessionId }, signal)
      : parseMcodeRows(stdout, sessionId);
  } catch {
    return null;
  } finally {
    await source.close().catch(() => {});
    if (temporary !== null) await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

// The owner's own store, read where it lies.
//
// A trusted-host child writes into the owner's own store, which holds every
// session the owner has ever run. That store is far too large to copy for
// every sample, and the disk it lives on is the owner's own, so it is read in
// place.
//
// The read keeps the containment of the copied store: the database and its
// write-ahead log are bound read-only into the sandbox, and only the
// shared-memory index is writable, because SQLite needs it to read a
// write-ahead log. The rows are selected by the session id inside the query,
// so the owner's other sessions are never read.
//
// The child on this route already holds the owner's own authority, so the
// owner's store is not a new trust boundary here.
async function runSharedSqliteQuery({ root, dbFile, query, signal }) {
  let resolvedRoot;
  try {
    signal?.throwIfAborted();
    resolvedRoot = await fs.realpath(path.resolve(root));
  } catch {
    return null;
  }
  const database = path.join(resolvedRoot, dbFile);
  if (!database.startsWith(resolvedRoot + path.sep)) return null;
  let real;
  try {
    real = await fs.realpath(database);
  } catch {
    return null;
  }
  if (!insideDirectory(resolvedRoot, real)) return null;
  let info;
  try { info = await fs.lstat(real); } catch { return null; }
  if (!info.isFile() || info.isSymbolicLink()) return null;
  // The write-ahead log holds the rows the agent has not checkpointed yet, and
  // the shared-memory index is what SQLite reads them through. A store
  // without them is a checkpointed store, which SQLite reads on its own.
  const optional = async (suffix) => {
    try {
      const candidate = `${real}${suffix}`;
      const target = await fs.realpath(candidate);
      if (!insideDirectory(resolvedRoot, target)) return null;
      const stat = await fs.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      return target;
    } catch {
      return null;
    }
  };
  const wal = await optional("-wal");
  const shm = await optional("-shm");
  const { bwrap, sqlite } = await resolveArtifactExecutables(signal);
  signal?.throwIfAborted();
  const binds = ["--ro-bind", real, "/store/runtime-state.sqlite"];
  if (wal !== null) binds.push("--ro-bind", wal, "/store/runtime-state.sqlite-wal");
  if (shm !== null) binds.push("--bind", shm, "/store/runtime-state.sqlite-shm");
  const { stdout } = await runSqliteProcess(bwrap,
    ["--die-with-parent", "--unshare-user", "--disable-userns", "--unshare-pid",
      "--unshare-net", "--unshare-ipc", "--unshare-uts", "--clearenv", "--proc", "/proc",
      "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/sandbox-home", "--dir", "/store", "--dir", "/opt",
      "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
      "--ro-bind", "/lib64", "/lib64", "--ro-bind", sqlite, "/opt/sqlite3", ...binds,
      "--setenv", "HOME", "/sandbox-home", "--setenv", "LANG", "C.UTF-8",
      "--chdir", "/sandbox-home", "--", "/opt/sqlite3", "-init", "/dev/null", "-readonly",
    "-batch", "-nofollow", "-noheader", "-json", "/store/runtime-state.sqlite", query],
    { timeout: SQLITE_TIMEOUT_MS, maxBuffer: SQLITE_MAX_BYTES, cwd: resolvedRoot,
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } }, signal);
  signal?.throwIfAborted();
  return stdout;
}

// The owner's own MiniMax Code store.
//
// The CLI records one row per model call in its own store, and the rows of a
// session are named by that session's id. It also records the message that
// each call produced, and that message carries what the row does not: how long
// the provider request took, and how much of the model's context the call
// held.
//
// The CLI sends the same fields in its usage update. Store and wire snapshots
// can still describe different requests when they are observed at different
// times; their values are not combined across calls.
//
// A store whose message table is missing still reports its token counts.
async function readMcodeSharedDatabase(root, dbFile, sessionId, signal, offload) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId)) return null;
  try {
    const rows = await runSharedSqliteQuery({ root, dbFile, signal, query:
      `SELECT session_id AS sid, ts, input_tokens AS input, output_tokens AS output,
              reasoning_tokens AS reasoning, cache_read_tokens AS cacheRead,
              cache_write_tokens AS cacheWrite, raw
       FROM local_runtime_token_usage WHERE session_id = '${sessionId}'
       ORDER BY ts ASC, id ASC;` });
    if (rows === null) return null;
    const messages = await runSharedSqliteQuery({ root, dbFile, signal, query:
      `SELECT data_json AS data FROM local_runtime_message_rows
       WHERE session_id = '${sessionId}' AND role = 'assistant'
       ORDER BY created_at_ms ASC, id ASC;` });
    return offload ? await parseArtifactOffThread({ kind: "mcode-store", rows, messages: messages ?? "", sessionId }, signal)
      : parseMcodeStore(rows, messages ?? "", sessionId);
  } catch {
    return null;
  }
}

// The owner's own MiniMax Code store.
//
// The rows carry the token split of every call. The messages carry the
// duration of each provider request and the context the call held.
//
// The duration is the CLI's own record of the provider request, which is the
// same quantity the broker measures from the host where the CLI's traffic
// passes through the host's proxy. It is a different observer, so it carries
// its own method name and never replaces the broker's measurement.
function parseMcodeStore(rowsText, messagesText, sessionId) {
  const rows = parseMcodeRows(rowsText, sessionId);
  if (rows === null) return null;
  const requests = [];
  let agentReportedTokens = null;
  let agentReportedWindowTokens = null;
  const messages = parseJsonDocument(messagesText);
  if (Array.isArray(messages)) {
    for (const row of messages) {
      const data = typeof row?.data === "string" ? parseJsonDocument(row.data) : null;
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      // The context the call held, in the window of the model it is running.
      const context = data.context_usage && typeof data.context_usage === "object" && !Array.isArray(data.context_usage)
        ? data.context_usage : null;
      const usage = data.usage && typeof data.usage === "object" && !Array.isArray(data.usage) ? data.usage : null;
      if (context || usage) {
        const used = optionalCount(context?.usedTokens);
        const window = optionalCount(context?.contextWindowTokens);
        const complete = used !== null && window !== null && window > 0;
        // Both values must come from this same latest measured call. A
        // partial later observation must not borrow the older half.
        agentReportedTokens = complete ? used : null;
        agentReportedWindowTokens = complete ? window : null;
      }
      if (!usage) continue;
      const duration = optionalCount(usage.request_duration_ms);
      const output = optionalCount(usage.output_tokens);
      if (duration === null || output === null) continue;
      pushRequestWithDuration(requests, generatedTokens(output, optionalCount(usage.reasoning_tokens)), duration, {
        promptTokens: promptTotal(optionalCount(usage.input_tokens), optionalCount(usage.cache_read),
          optionalCount(usage.cache_write)) });
    }
  }
  const summary = summarizeRequestRates(requests);
  return {
    buckets: rows.buckets,
    observedAt: rows.observedAt,
    requests,
    ...(summary === null ? {} : { speed: { ...summary, method: MCODE_REQUEST_DURATION_SPEED_METHOD } }),
    ...(agentReportedTokens === null ? {} : { agentReportedTokens }),
    ...(agentReportedWindowTokens === null ? {} : { agentReportedWindowTokens })
  };
}

// The owner's own OpenCode store.
//
// The store keeps one row per message of a session, and every assistant row
// carries the tokens that message used.
async function readOpenCodeSharedDatabase(root, dbFile, sessionId, signal, offload) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId)) return null;
  try {
    const stdout = await runSharedSqliteQuery({ root, dbFile, signal, query:
      `SELECT session_id AS sid, data FROM session_message WHERE session_id = '${sessionId}';` });
    if (stdout === null) return null;
    return offload ? await parseArtifactOffThread({ kind: "opencode-rows", text: stdout, sessionId }, signal)
      : parseOpenCodeRows(stdout, sessionId);
  } catch {
    return null;
  }
}

function parseMcodeRows(text, sessionId) {
  const rows = parseJsonDocument(text);
  if (!Array.isArray(rows)) return null;
  // The store lives in the child's own data directory, so every row in it
  // belongs to this child. The named session is preferred when the store
  // knows it.
  const named = typeof sessionId === "string" && sessionId.length > 0
    ? rows.filter(row => row && typeof row === "object" && row.sid === sessionId) : [];
  // A named session that is not there is no artifact. Falling back to the
  // other rows of the same store would report another session's turns as
  // this session's own.
  if (typeof sessionId === "string" && sessionId.length > 0 && named.length === 0) return null;
  const selected = named.length > 0 ? named : rows;
  if (!selected.length) return null;

  // Rows are grouped by the session that recorded them.
  const groups = new Map();
  for (const row of selected) {
    if (!row || typeof row !== "object") continue;
    const sid = typeof row.sid === "string" ? row.sid : "";
    if (!groups.has(sid)) groups.set(sid, []);
    groups.get(sid).push(row);
  }

  const buckets = emptyBuckets();
  const requests = [];
  let observedAt = null;
  let matched = 0;
  for (const group of groups.values()) {
    for (const row of group) {
      const at = parseTimestamp(row.ts);
      const input = optionalCount(row.input);
      const output = optionalCount(row.output);
      const reasoning = optionalCount(row.reasoning);
      const cacheWrite = optionalCount(row.cacheWrite);
      const cacheRead = optionalCount(row.cacheRead);
      const raw = typeof row.raw === "string" ? parseJsonDocument(row.raw) : null;
      const reportedReasoning = raw && typeof raw === "object" &&
        ["reasoning", "reasoningTokens", "reasoning_tokens"].some(key => Object.hasOwn(raw, key));
      if (input === null && output === null && cacheRead === null) continue;
      matched += 1;
      if (input !== null) buckets.inputTokens = (buckets.inputTokens ?? 0) + input;
      if (output !== null) buckets.outputTokens = (buckets.outputTokens ?? 0) + output;
      if (reasoning !== null && (reasoning > 0 || reportedReasoning)) buckets.reasoningTokens = (buckets.reasoningTokens ?? 0) + reasoning;
      if (cacheWrite !== null) buckets.cacheWriteTokens = (buckets.cacheWriteTokens ?? 0) + cacheWrite;
      if (cacheRead !== null) buckets.cacheReadTokens = (buckets.cacheReadTokens ?? 0) + cacheRead;
      // The store records when a turn finished, not when it started. The gap
      // since the previous turn therefore carries the owner's idle time and
      // the work between the turns as well as the model's own work, so it is
      // not a request duration. No request rate is reported from it; the
      // token split above is the evidence this store supports.
      if (at !== null) observedAt = new Date(at).toISOString();
    }
  }
  if (matched === 0) return null;
  return { buckets, observedAt, requests };
}

// Abort closes the owned process, and the promise does not settle until its
// close event: callers may then safely remove its private database copy.
function runSqliteProcess(file, args, options, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let result;
    const child = execFile(file, args, { ...options, killSignal: "SIGKILL" }, (error, stdout) => {
      result = error ? { error } : { stdout };
    });
    const abort = () => { try { child.kill("SIGKILL"); } catch {} };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.once("close", () => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason ?? new Error("ABORTED"));
      if (!result || result.error) return reject(result?.error ?? new Error("SQLITE_NO_RESULT"));
      resolve(result);
    });
  });
}

// Recheck both executables for each invocation: a previous successful read
// must not authorize a later package replacement or a symlinked binary.
async function requirePinnedExecutable(file, expected, signal) {
  const handle = await fs.open(file, OPEN_FILE);
  try {
    const before = await handle.stat();
    if (!before.isFile() || (before.mode & 0o111) === 0 ||
        await fs.realpath(path.join(PROC_SELF_FD, String(handle.fd))) !== file)
      throw new Error("ARTIFACT_EXECUTABLE_IDENTITY_MISMATCH");
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      signal?.throwIfAborted();
      hash.update(chunk);
    }
    const after = await fs.lstat(file);
    const observedDigest = hash.digest("hex");
    if (!after.isFile() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        (expected !== null && observedDigest !== expected)) throw new Error("ARTIFACT_EXECUTABLE_IDENTITY_MISMATCH");
  } finally {
    await handle.close().catch(() => {});
  }
}

async function resolveArtifactExecutables(signal) {
  const [bwrap, sqlite] = await Promise.all([
    resolveSystemExecutable('bwrap'), resolveSystemExecutable('sqlite3', { trustedSystem: true }),
  ]);
  const results = await Promise.allSettled([
    requirePinnedExecutable(sqlite, null, signal),
    requirePinnedExecutable(bwrap, null, signal),
  ]);
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  return { bwrap, sqlite };
}

// Host-owned scratch beside the child's home, never inside it: the database
// copy is not reachable by the child, so it cannot be swapped while SQLite
// reads it.
async function createPrivateArtifactDirectory(root) {
  try {
    const parent = path.dirname(root);
    const directory = await fs.mkdtemp(path.join(parent, ".acp-usage-db-"));
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
        (info.mode & 0o077) !== 0) {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
      return null;
    }
    return directory;
  } catch {
    return null;
  }
}

async function copyHandleToFile(handle, target, maxBytes, signal) {
  const output = await fs.open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return false;
      let offset = 0;
      while (offset < bytesRead) {
        signal?.throwIfAborted();
        const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
        offset += bytesWritten;
      }
    }
    await output.sync();
    return true;
  } finally {
    await output.close().catch(() => {});
  }
}


const ARTIFACT_READERS = Object.freeze({
  agy: { directory: false, read: null },
  claude: { directory: false, read: readClaudeArtifact },
  codex: { directory: false, read: readCodexArtifact },
  deepseek: { directory: false, read: readDeepseekArtifact },
  grok: { directory: false, read: readGrokArtifact },
  // OpenCode is either a file (the 2.x SQLite store) or a directory (the
  // legacy JSON message store); the reader dispatches on the resolved path.
  opencode: { directory: null, read: null },
  // The MiniMax Code CLI keeps its turn accounting in the SQLite store of its
  // own data directory, so the reader is a database reader.
  mcode: { directory: false, read: null },
  mimo: { directory: false, read: null },
  pi: { directory: false, read: readPiArtifact },
  qwen: { directory: false, read: readQwenArtifact },
});

export const AGENT_USAGE_ARTIFACT_KINDS = Object.freeze(Object.keys(ARTIFACT_READERS).sort());

// The adapter kinds whose settled usage artifact is read under a differently
// named reader. Each target names a reader in ARTIFACT_READERS; an adapter
// kind that already matches its reader kind needs no entry. A route with no
// entry here has no settled-artifact measurement source, which is capability
// evidence for pre-session surfaces (auto-compact eligibility and its
// opt-in), not a provider policy list: adding a route is a measurement
// capability declaration. An adapter kind with neither a same-name reader nor
// an entry here has no settled-artifact measurement source. A stale target
// fails closed because the projection only accepts a name that still exists
// in the reader registry.
export const AGENT_USAGE_ARTIFACT_KIND_BY_ADAPTER = Object.freeze({
  'claude-code': 'claude',
  'codex-acp': 'codex',
  'grok-build': 'grok',
  'qwen-code': 'qwen',
});

// Where each agent writes its session inside its own sandbox home.
//
// The home is the child's own run root, never the owner's personal agent
// directory. Every candidate below is a path *inside* that home, so resolving
// an artifact can never reach another run, another child or the owner.
const ARTIFACT_LAYOUTS = Object.freeze({
  // The Antigravity server keeps one SQLite trajectory per session in the
  // lease's own Gemini home. The harness names no session for it, so more
  // than one trajectory in that home is ambiguous rather than resolvable by
  // age.
  agy: { roots: ["gemini/antigravity-acp/conversations"], extension: ".db", uniqueCandidate: true },
  claude: { roots: [".claude/projects"], extension: ".jsonl" },
  codex: { roots: [".codex/sessions"], extension: ".jsonl" },
  // The DeepSeek harness reports no usage of its own, so the host's broker
  // records what the provider reported in the child's own usage directory.
  // The broker's live companion sits beside that record and names the request
  // that is still running.
  //
  // The harness does keep a session store of its own, and that store holds the
  // usage of each model call and the window of the model it is running. A
  // trusted-host child has no broker, so that store is the only place its
  // measurement exists; the session id names the store of this child.
  deepseek: { roots: ["usage"], extension: ".jsonl",
    sessionStore: { roots: ["sessions"], extension: ".zstd", sessionDirectory: true },
    live: { directory: "usage", file: LIVE_USAGE_FILE } },
  // The confined route gives each child its own Grok home, so its log lives
  // under `grok-home/logs`. The trusted-host route shares one content-versioned
  // Grok profile between its sessions, so its log lives under `logs`.
  //
  // Either log is one file for every session that used its profile. The
  // session id selects the records of one ACP session inside it, so a shared
  // log is read soundly instead of being published as an unsound artifact.
  grok: { roots: ["grok-home/logs", "logs"], extension: ".jsonl", recordSession: true },
  // The pinned 2.x agent writes `opencode.db`; the JSON roots are kept for
  // legacy sessions that predate the SQLite store.
  // The owner's own OpenCode store. A trusted-host child writes into it, so
  // it holds every session the owner has run and is read where it lies.
  opencode: { roots: ["data/opencode/storage/message", "storage/message"],
    extension: ".json", database: "data/opencode/opencode.db",
    sharedDatabase: "opencode.db", sessionDirectory: true },
  // The MiniMax Code CLI stores its turn accounting in the local-runtime
  // SQLite database inside the child's own data directory. The CLI writes that
  // accounting when its turn ends, so the host's own broker publishes the
  // running request in a companion of its own while the request is in flight.
  //
  // A trusted-host child has no private data directory: the CLI writes into
  // the owner's own store, and the session id picks this child's own rows out
  // of it. That store is shared with every other session the owner runs, so
  // it is read in place and never copied.
  mcode: { roots: [], database: "data/v2/sqlite/runtime-state.sqlite",
    sharedDatabase: "v2/sqlite/runtime-state.sqlite",
    live: { directory: "usage", file: LIVE_USAGE_FILE } },
  mimo: { roots: [], database: ".local/share/mimocode/mimocode.db" },
  pi: { roots: [".pi/agent/sessions"], extension: ".jsonl" },
  qwen: { roots: [".qwen/projects"], extension: ".jsonl" },
});

const MAX_ARTIFACT_DEPTH = 5;
const MAX_ARTIFACT_CANDIDATES = 4096;
// The resolver visits directories, symlinks and non-matching files too, so
// the budget counts every visited entry rather than only the files that end
// up as candidates. A wide or deeply branched host directory is therefore
// bounded work, not an invitation to walk it.
const MAX_ARTIFACT_VISITED = 4096;
// A named session can share an owner home with many unrelated conversations.
// Match names before touching files and allow a larger, still bounded walk.
const MAX_NAMED_ARTIFACT_VISITED = 65536;

async function visitDirectory(root, directory, visit, signal) {
  let handle;
  let entries;
  try {
    signal?.throwIfAborted();
    handle = await openContainedDirectory(root, directory);
    entries = await fs.opendir(path.join(PROC_SELF_FD, String(handle.fd)));
  } catch {
    await handle?.close().catch(() => {});
    return;
  }
  try {
    for await (const entry of entries) {
      signal?.throwIfAborted();
      if (await visit(entry) === false) break;
    }
  } finally {
    await entries.close().catch(() => {});
    await handle.close().catch(() => {});
  }
}

async function collectArtifactFiles(root, directory, extension, depth, found, scanRoot, budget, signal, sessionId) {
  signal?.throwIfAborted();
  if (depth > MAX_ARTIFACT_DEPTH || budget.visited >= budget.limit ||
      found.length >= MAX_ARTIFACT_CANDIDATES) {
    budget.exhausted = true;
    return;
  }
  const sessionInDirectory = sessionId && path.relative(scanRoot, directory).split(path.sep).includes(sessionId);
  await visitDirectory(root, directory, async (entry) => {
    if (budget.visited >= budget.limit || found.length >= MAX_ARTIFACT_CANDIDATES) {
      budget.exhausted = true;
      return false;
    }
    budget.visited += 1;
    // A symlink entry is neither a file nor a directory to Dirent, but an
    // explicit skip keeps the rule legible: only real files are evidence.
    if (entry.isSymbolicLink()) return true;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectArtifactFiles(root, full, extension, depth + 1, found, scanRoot, budget, signal, sessionId);
      return true;
    }
    if (!entry.isFile()) return true;
    if (extension && !entry.name.endsWith(extension)) return true;
    const base = entry.name.slice(0, extension ? -extension.length : undefined);
    if (sessionId && base !== sessionId && !base.endsWith(`_${sessionId}`) &&
        !base.endsWith(`-${sessionId}`) && !sessionInDirectory)
      return true;
    // Re-resolve the file so a path swapped between readdir and stat cannot
    // escape the scan root. The read repeats the check through an opened
    // descriptor, so this is the cheap filter, not the security boundary.
    let real;
    try {
      real = await fs.realpath(full);
    } catch {
      return true;
    }
    if (!insideDirectory(scanRoot, real)) return true;
    // The scan root travels with the candidate: it is the directory the
    // agent files its sessions under, and a session directory is found
    // relative to it.
    found.push({ file: real, base,
      root: scanRoot });
    return true;
  }, signal);
}

// Does this candidate belong to the child session the caller named?
//
// The session id can be the file name, a suffix of it, or the directory the
// agent files the session under.
function selectSessionCandidate(candidates, sessionId, sessionDirectory) {
  const exact = [], filed = [], suffixed = [];
  for (const candidate of candidates) {
    const segments = path.relative(candidate.root, candidate.file).split(path.sep).slice(0, -1);
    if (candidate.base === sessionId) exact.push(candidate);
    if (segments.includes(sessionId)) filed.push(candidate);
    if (candidate.base.endsWith(`_${sessionId}`) || candidate.base.endsWith(`-${sessionId}`))
      suffixed.push(candidate);
  }
  if (sessionDirectory) {
    const directories = new Set(filed.map(candidate => sessionDirectoryOf(candidate, sessionId)));
    if (!filed.length || directories.size !== 1 || directories.has(null)) return null;
    const directory = [...directories][0];
    return insideDirectory(filed[0].root, directory) ? { candidate: filed[0], directory } : null;
  }
  for (const tier of [exact, filed, suffixed]) {
    if (tier.length === 1) return { candidate: tier[0], directory: null };
    if (tier.length > 1) return null;
  }
  return null;
}

// The session directory of a candidate.
//
// An agent that files a session as a directory keeps its messages inside that
// directory. The session artifact is therefore the directory, not one file
// inside it, and the reader has to see every message of that session.
//
// The session is named by a directory between the scan root and the message
// file, so the deepest such directory is the session. When the session id
// names no directory, the candidate matched by its file name instead and its
// own directory is the best evidence available.
function sessionDirectoryOf(candidate, sessionId) {
  const relative = path.relative(candidate.root, candidate.file);
  const segments = relative.split(path.sep).filter((segment) => segment.length > 0);
  if (!segments.length) return null;
  const directories = segments.slice(0, -1);
  if (typeof sessionId === "string" && sessionId.length) {
    for (let index = directories.length - 1; index >= 0; index -= 1) {
      if (directories[index] === sessionId) {
        return path.join(candidate.root, ...directories.slice(0, index + 1));
      }
    }
  }
  return path.dirname(candidate.file);
}

// Is `child` a directory strictly inside `parent`?
//
// The scan root holds every session of the child run, so reading it would
// read runs this child never owned. Only a directory below it is evidence of
// one session.
function insideDirectory(parent, child) {
  const relative = path.relative(parent, child);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

// Open one path and prove, from the descriptor, that it is the object the
// caller already resolved. `O_NOFOLLOW` refuses a final-component symlink;
// the /proc descriptor target refuses a parent-directory swap and any other
// replacement between the containment check and the open. Everything after
// this point reads the descriptor, so a later rename or unlink cannot change
// which bytes are parsed.
async function openContainedFile(root, candidate) {
  const handle = await fs.open(candidate, OPEN_FILE);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("ARTIFACT_NOT_A_FILE");
    const target = await fs.realpath(path.join(PROC_SELF_FD, String(handle.fd)));
    if (target !== candidate || !insideDirectory(root, target)) throw new Error("ARTIFACT_OUTSIDE_ROOT");
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function openContainedDirectory(root, candidate) {
  const handle = await fs.open(candidate, OPEN_FILE | fsConstants.O_DIRECTORY);
  try {
    const target = await fs.realpath(path.join(PROC_SELF_FD, String(handle.fd)));
    if (target !== candidate || !insideDirectory(root, target)) throw new Error("ARTIFACT_OUTSIDE_ROOT");
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function readContainedText(root, candidate, maxBytes = MAX_ARTIFACT_BYTES, signal) {
  signal?.throwIfAborted();
  const handle = await openContainedFile(root, candidate);
  try {
    const stat = await handle.stat();
    if (stat.size > maxBytes) return null;
    const chunks = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      // A file that grew after its stat is not the bounded evidence the
      // caller admitted.
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close().catch(() => {});
  }
}

// --- incremental live reads ----------------------------------------------
//
// A live sample repeats every few seconds for every running session, and a
// transcript normally only grows. The live reader keeps one cursor per running
// turn, and a sample then parses only the lines added since the last one. All
// of this runs in the live reader's own thread, so neither a very long record
// nor a large aggregation can hold the host. The settled capture does not use
// a cursor: it always reads the whole artifact.
const CURSOR_MAX_RECORDS = 20_000;
const CURSOR_MAX_RETAINED_CHARS = 2 * 1024 * 1024;
const CURSOR_MAX_STRING = 1024;
// A file changed this recently can change again without a new timestamp.
const CURSOR_SETTLED_MS = 2_000;

// The readers use counts, identities and timestamps. Message and tool bodies
// are dropped and other long text is cut, so a cursor does not hold a second
// copy of the conversation. A usage object can name its token count "output",
// so that key is dropped only when it holds text or a list.
const CURSOR_BODY_KEYS = new Set(["content", "toolUseResult", "text", "thinking", "encrypted_content", "output", "arguments"]);
function compactRecord(key, value) {
  if (CURSOR_BODY_KEYS.has(key) && (typeof value === "string" || Array.isArray(value))) return undefined;
  return typeof value === "string" && value.length > CURSOR_MAX_STRING
    ? value.slice(0, CURSOR_MAX_STRING + 1) : value;
}

async function readCursorWindow(handle, start, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);
  return buffer.subarray(0, bytesRead);
}

// Whether every byte this cursor already parsed is still in the file. Reading
// and hashing those bytes costs far less than parsing them, and it is the only
// check that notices a rewritten record in the middle of a longer file.
async function cursorPrefixUnchanged(handle, cursor, signal) {
  const seen = createHash("sha256");
  for (let position = 0; position < cursor.offset;) {
    signal?.throwIfAborted();
    const chunk = await readCursorWindow(handle, position, Math.min(256 * 1024, cursor.offset - position));
    if (chunk.length === 0) return false;
    seen.update(chunk);
    position += chunk.length;
  }
  return seen.digest("hex") === cursor.hash.copy().digest("hex");
}

// Returns the records of the complete artifact, or undefined when this
// artifact is not suitable for a cursor and the caller must read it whole.
// Progress stays in the cursor when the deadline aborts a read, so a large
// transcript is caught up over several samples instead of starting again.
export async function readRecordsFromCursor(root, candidate, cursor, { sessionId = null, signal } = {}) {
  if (cursor.unsuitable === candidate) return undefined;
  const handle = await openContainedFile(root, candidate);
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    if (size > MAX_ARTIFACT_BYTES) return null;
    const identity = `${candidate}\0${stat.dev}:${stat.ino}\0${sessionId ?? ""}`;
    // A replaced, truncated or rewritten file starts again.
    if (cursor.identity !== identity || size < cursor.offset ||
        !await cursorPrefixUnchanged(handle, cursor, signal))
      Object.assign(cursor, { identity, offset: 0, hash: createHash("sha256"), records: [], retained: 0 });
    let pending = [];
    let position = cursor.offset;
    const accept = line => {
      const text = line.toString("utf8").trim();
      if (!text || (sessionId !== null && !text.includes(sessionId))) return null;
      try {
        const record = JSON.parse(text, compactRecord);
        return { record, chars: JSON.stringify(record).length };
      } catch { return null; }
    };
    while (position < size) {
      signal?.throwIfAborted();
      const chunk = await readCursorWindow(handle, position, Math.min(64 * 1024, size - position));
      if (chunk.length === 0) break;
      position += chunk.length;
      pending.push(chunk);
      // Chunks are joined once per line, so one very long line is not
      // copied again for every chunk.
      if (chunk.indexOf(10) < 0) continue;
      const data = Buffer.concat(pending);
      let from = 0;
      for (let end = data.indexOf(10, from); end >= 0; end = data.indexOf(10, from)) {
        const line = accept(data.subarray(from, end));
        from = end + 1;
        if (line !== null) {
          cursor.records.push(line.record);
          cursor.retained += line.chars;
        }
      }
      // The records, the offset and the digest always describe the same bytes.
      cursor.hash.update(data.subarray(0, from));
      cursor.offset += from;
      pending = from < data.length ? [data.subarray(from)] : [];
      if (cursor.records.length > CURSOR_MAX_RECORDS || cursor.retained > CURSOR_MAX_RETAINED_CHARS) {
        for (const key of Object.keys(cursor)) delete cursor[key];
        cursor.unsuitable = candidate;
        return undefined;
      }
    }
    // The last line can be complete without its newline. It counts for this
    // sample, and the next sample reads it again.
    const last = pending.length ? accept(Buffer.concat(pending)) : null;
    return last === null ? cursor.records : [...cursor.records, last.record];
  } finally {
    await handle.close().catch(() => {});
  }
}

// One live sample, inside the live reader's thread.
async function readLiveLines({ root, artifactPath, agentKind, sessionId }, cursor, signal) {
  const handle = await openContainedFile(root, artifactPath);
  let stat;
  try { stat = await handle.stat({ bigint: true }); } finally { await handle.close().catch(() => {}); }
  const observedAtMs = Date.now();
  const version = `${artifactPath}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0${sessionId ?? ""}`;
  if (cursor.settledVersion === version) return cursor.settledResult;
  cursor.settledVersion = null;
  let records = await readRecordsFromCursor(root, artifactPath, cursor, { sessionId, signal });
  if (records === undefined) {
    const text = await readContainedText(root, artifactPath, MAX_ARTIFACT_BYTES, signal);
    records = text === null ? null : parseJsonLines(text, sessionId);
  }
  let parsed = records === null ? null : ARTIFACT_READERS[agentKind].read(records, { sessionId });
  if (parsed) parsed = reduceRequestRates(parsed, agentKind === "qwen");
  if (observedAtMs - Number(stat.ctimeMs) > CURSOR_SETTLED_MS)
    Object.assign(cursor, { settledVersion: version, settledResult: parsed });
  return parsed;
}

// Collect message files through descriptor-relative traversal. The opened
// directory's canonical target is fixed before its entries are listed, and
// each candidate is opened no-follow against the child root. A directory
// swapped during the walk is skipped, never followed.
async function collectReadableFiles(root, directory, extension, depth, found, budget, signal) {
  signal?.throwIfAborted();
  if (depth > MAX_ARTIFACT_DEPTH || budget.visited >= MAX_ARTIFACT_VISITED ||
      found.length >= MAX_ARTIFACT_CANDIDATES) {
    budget.exhausted = true;
    return;
  }
  let directoryHandle;
  try {
    directoryHandle = await openContainedDirectory(root, directory);
  } catch {
    return;
  }
  try {
    const entries = await fs.opendir(path.join(PROC_SELF_FD, String(directoryHandle.fd)));
    try {
      for await (const entry of entries) {
        signal?.throwIfAborted();
        if (budget.visited >= MAX_ARTIFACT_VISITED || found.length >= MAX_ARTIFACT_CANDIDATES) {
          budget.exhausted = true;
          break;
        }
        budget.visited += 1;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await collectReadableFiles(root, full, extension, depth + 1, found, budget, signal);
          continue;
        }
        if (!entry.isFile() || (extension && !entry.name.endsWith(extension))) continue;
        try {
          const fileHandle = await openContainedFile(root, full);
          await fileHandle.close();
        } catch {
          continue;
        }
        found.push(full);
      }
    } finally {
      await entries.close().catch(() => {});
    }
  } finally {
    await directoryHandle.close().catch(() => {});
  }
}

// Find the session artifact of one child task inside its own sandbox home.
//
// `root` is the child's own run root on the host. `sessionId` is the ACP
// session the child owns; when the artifact file is named after that session
// it is matched exactly, and otherwise the newest file inside the child's own
// home is used.
//
// The result is always a path inside `root`. A path that escapes the root, or
// a home that cannot be read, yields no artifact rather than a guess.
export async function resolveAgentUsageArtifact({ agentKind, root, sessionId, signal, store = null } = {}) {
  signal?.throwIfAborted();
  const layout = ARTIFACT_LAYOUTS[agentKind];
  if (!layout) return null;
  if (typeof root !== "string" || !path.isAbsolute(root) || root.length > 4096) return null;
  // Resolve the home itself first: every containment check below is against
  // the physical root, so a symlinked home or layout directory cannot turn a
  // lexical `..`-free path into an escape.
  let resolvedRoot;
  try {
    resolvedRoot = await fs.realpath(path.resolve(root));
  } catch {
    return null;
  }
  // A route can keep more than one store in the same home: the child's own
  // private store, the owner's shared one and the harness's own session
  // store. The locator names the one it means, so a route never resolves the
  // evidence of another store, and a store the layout does not have resolves
  // to nothing at all.
  const sessionStore = store === "session" ? (layout.sessionStore ?? null) : null;
  const database = store === "shared" ? (layout.sharedDatabase ?? null) : (layout.database ?? null);
  const roots = sessionStore ? sessionStore.roots : layout.roots;
  const extension = sessionStore ? sessionStore.extension : layout.extension;
  // A JSON message store files each session as a directory; the SQLite store
  // is a single file handled above.
  const sessionDirectory = (sessionStore ? sessionStore.sessionDirectory : layout.sessionDirectory) === true;

  // A database-backed artifact is a single file inside the home. It is
  // preferred over the legacy JSON roots when present.
  if (database) {
    const candidate = path.join(resolvedRoot, database);
    if (candidate.startsWith(resolvedRoot + path.sep)) {
      try {
        const real = await fs.realpath(candidate);
        if (insideDirectory(resolvedRoot, real) && (await fs.stat(real)).isFile()) return real;
      } catch {
        // No database in this home; fall through to the legacy roots.
      }
    }
  }

  if (typeof sessionId === "string" && sessionId.length > 256) return null;
  // A layout that names its session inside the artifact's records keeps one
  // file for many sessions, so its session id selects records rather than a
  // file. The file itself is chosen by age like any other artifact.
  const recordSession = layout.recordSession === true;
  const namedSession = !recordSession && typeof sessionId === "string" && sessionId.length > 0
    ? sessionId : null;
  const candidates = [];
  // Every root is scanned. Stopping at the first root that yields a file
  // would hide a named session that lives under a later root. One budget is
  // shared across the roots so the total visited work is still bounded.
  const budget = { visited: 0, exhausted: false,
    limit: namedSession ? MAX_NAMED_ARTIFACT_VISITED : MAX_ARTIFACT_VISITED };
  for (const relative of roots) {
    signal?.throwIfAborted();
    if (budget.exhausted) break;
    const directory = path.join(resolvedRoot, relative);
    if (!directory.startsWith(resolvedRoot + path.sep)) continue;
    let realDirectory;
    try {
      realDirectory = await fs.realpath(directory);
    } catch {
      continue;
    }
    if (!insideDirectory(resolvedRoot, realDirectory)) continue;
    await collectArtifactFiles(resolvedRoot, realDirectory, extension, 0, candidates, realDirectory, budget, signal, namedSession);
  }
  if (budget.exhausted || !candidates.length) return null;
  if (!recordSession && typeof sessionId === "string" && sessionId.length > 0 && sessionId.length <= 256) {
    const selected = selectSessionCandidate(candidates, sessionId, sessionDirectory);
    // A named session that is not there is no artifact. Falling back to
    // another session would read a run this child never owned.
    if (!selected) return null;
    if (!sessionDirectory) return containedPath(resolvedRoot, selected.candidate.file);
    return containedPath(resolvedRoot, selected.directory);
  }
  let newest = null;
  let newestAt = -Infinity;
  // A harness that keeps one artifact per conversation cannot be resolved by
  // age alone: the newest file is not necessarily this child's session. More
  // than one candidate is ambiguous, so the tier yields no artifact rather
  // than another conversation's totals.
  if (layout.uniqueCandidate === true && candidates.length > 1) return null;
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      const stat = await fs.stat(candidate.file);
      if (stat.mtimeMs > newestAt) {
        newestAt = stat.mtimeMs;
        newest = candidate;
      }
    } catch {
      // A file that vanished between the scan and the stat is not evidence.
    }
  }
  if (!newest) return null;
  if (!sessionDirectory) return containedPath(resolvedRoot, newest.file);
  const directory = sessionDirectoryOf(newest, null);
  if (directory === null || !insideDirectory(newest.root, directory)) return null;
  return containedPath(resolvedRoot, directory);
}

// Re-resolve a chosen artifact and require physical containment.
async function containedPath(root, candidate) {
  if (typeof candidate !== "string") return null;
  try {
    const real = await fs.realpath(candidate);
    return insideDirectory(root, real) ? real : null;
  } catch {
    return null;
  }
}

// Read one agent's own session artifact and normalize it.
//
// `artifactPath` is supplied by the caller: which file inside the child
// task's sandbox home holds the session depends on the agent and on the
// adapter that owns the process. `root` is that same child home and is
// required: the reader opens the artifact through a descriptor and refuses
// anything whose kernel target is not exactly the expected path inside the
// home. This module only knows how to parse it.
export async function readAgentUsageArtifact({ agentKind, artifactPath, sessionId, root, signal, offload = false, store = null,
  cursor = null } = {}) {
  const reader = ARTIFACT_READERS[agentKind];
  if (!reader) return null;
  if (typeof root !== "string" || !path.isAbsolute(root) || root.length > 4096) return null;
  if (typeof artifactPath !== "string" || !path.isAbsolute(artifactPath)) return null;
  try {
    signal?.throwIfAborted();
    const resolvedRoot = await fs.realpath(path.resolve(root));
    // Every candidate the resolver returns is canonical and strictly inside
    // the home. A caller-supplied path outside it is not evidence.
    if (!insideDirectory(resolvedRoot, artifactPath)) return null;
    let parsed;
    if (agentKind === "opencode") {
      parsed = path.basename(artifactPath) === "opencode.db"
        ? (store === "shared"
          ? await readOpenCodeSharedDatabase(resolvedRoot, path.relative(resolvedRoot, artifactPath), sessionId, signal, offload)
          : await readOpenCodeDatabase(resolvedRoot, artifactPath, sessionId, signal, offload))
        : await readOpenCodeMessages(resolvedRoot, artifactPath, signal, offload);
    } else if (agentKind === "mcode") {
      // The child's own store is copied into a private directory before the
      // parser sees it; the owner's shared store is read where it lies.
      parsed = store === "shared"
        ? await readMcodeSharedDatabase(resolvedRoot, path.relative(resolvedRoot, artifactPath), sessionId, signal, offload)
        : await readMcodeDatabase(resolvedRoot, artifactPath, sessionId, signal, offload);
    } else if (agentKind === "mimo") {
      if (typeof sessionId !== "string" || !sessionId) return null;
      parsed = await readOpenCodeDatabase(resolvedRoot, artifactPath, sessionId, signal, offload, true);
    } else if (agentKind === "agy") {
      parsed = await readAgyDatabase(resolvedRoot, artifactPath, signal, offload);
    } else if (agentKind === "deepseek" && store === "session") {
      // The harness's own session store is a directory holding one
      // compressed transcript of the session.
      parsed = await readDeepSeekSessionArtifact(resolvedRoot, artifactPath, signal);
    } else {
      // A layout whose session lives inside its records keeps one file for
      // many sessions. Its session id names the records this child owns, and
      // the reader ignores every record of another session.
      const recordSession = ARTIFACT_LAYOUTS[agentKind]?.recordSession === true &&
        typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
      const text = cursor !== null ? null
        : await readContainedText(resolvedRoot, artifactPath, MAX_ARTIFACT_BYTES, signal);
      if (cursor === null && text === null) return null;
      if (cursor !== null) parsed = await liveUsageReader.read(cursor,
        { root: resolvedRoot, artifactPath, agentKind, sessionId: recordSession }, signal);
      else if (offload) parsed = await parseArtifactOffThread({ kind: "lines", agentKind, text, sessionId: recordSession }, signal);
      else {
        const records = parseJsonLines(text, recordSession);
        parsed = records === null ? null : reader.read(records, { sessionId: recordSession });
      }
    }
    if (!parsed) return null;
    const { buckets, observedAt, requests } = parsed;
    if (!buckets) return null;
    const present = Object.values(buckets).some((value) => value !== null);
    if (!present) return null;
    return Object.freeze({
      ...buckets,
      // A harness that records the window of the model it is running in its
      // own store names that window itself. It is carried under the
      // agent-reported names, so it is never mistaken for a measurement of
      // how full the window is.
      ...(isCount(parsed.agentReportedTokens) ? { agentReportedTokens: parsed.agentReportedTokens } : {}),
      ...(isCount(parsed.agentReportedWindowTokens) ? { agentReportedWindowTokens: parsed.agentReportedWindowTokens } : {}),
      source: "agent-artifact",
      observedAt: observedAt ?? null,
      requests: Object.freeze([...(requests ?? [])]),
      ...(parsed.cost ? { cost: parsed.cost } : {}),
      // A reader that measures the request windows itself publishes the rate
      // it derived from them; the off-thread read derives it from the windows
      // it parsed.
      ...(parsed.speed !== undefined ? { speed: parsed.speed } : offload ? { speed: null } : {}),
    });
  } catch {
    // A missing or unreadable artifact means no artifact evidence, never a
    // fabricated zero.
    return null;
  }
}

// --- merge ---------------------------------------------------------------

// Combine the source labels of the merged observations.
//
// A record that already carries the artifact tier keeps it: an artifact
// observation is never dropped because a later wire-only observation
// arrived.
function mergeUsageTokenSource(sources) {
  let wire = false;
  let artifact = false;
  let session = false;
  for (const source of sources) {
    if (source.includes("agent-artifact")) artifact = true;
    if (source.includes("acp-usage-update")) wire = true;
    if (source === "agent-session") session = true;
  }
  if (wire && artifact) return "acp-usage-update+agent-artifact";
  if (artifact) return "agent-artifact";
  if (wire) return "acp-usage-update";
  if (session) return "agent-session";
  // No observation carried a source, so none is asserted. A provenance label
  // is evidence, never a default.
  return null;
}

function mergeArtifactBuckets(previous, next) {
  const merged = emptyBuckets();
  const artifactObserved = typeof next?.source === "string" &&
    (next.source.includes("agent-artifact") || next.source === "agent-session");
  for (const field of ARTIFACT_BUCKETS) {
    const before = previous?.[field];
    const after = next?.[field];
    if (isCount(after)) merged[field] = isCount(before) ? Math.max(before, after) : after;
    else merged[field] = !artifactObserved && isCount(before) ? before : null;
  }
  return merged;
}

// Merge two usage observations into one cumulative record.
//
// Reported artifact buckets are cumulative session counters and never decrease.
// A newer artifact that omits a bucket withdraws its older value; otherwise a
// partial prompt/cache pair can leave a stale, misleading percentage visible.
// Wire values are last-observation-wins because their agent-defined
// semantics allow a drop (compaction, delta reporting).
export function mergeUsageTokens(previous, next) {
  if (!next) return previous ?? null;
  const base = previous && typeof previous === "object" ? previous : {};
  const wireTokens = next.agentReportedTokens ?? null;
  const wireWindow = next.agentReportedWindowTokens ?? null;
  // Corrected full-session captures replace incompatible historical totals.
  const knownMethod = [CLAUDE_USAGE_METHOD, MCODE_USAGE_METHOD].includes(next.method);
  const artifactBase = knownMethod && base.method !== next.method ? {} : base;
  const merged = {
    agentReportedTokens: isCount(wireTokens)
      ? wireTokens
      : (isCount(base.agentReportedTokens) ? base.agentReportedTokens : null),
    agentReportedWindowTokens: isCount(wireWindow)
      ? wireWindow
      : (isCount(base.agentReportedWindowTokens) ? base.agentReportedWindowTokens : null),
    ...mergeArtifactBuckets(artifactBase, next),
  };
  if (knownMethod) merged.method = next.method;
  else if ([CLAUDE_USAGE_METHOD, MCODE_USAGE_METHOD].includes(base.method)) merged.method = base.method;
  const sources = new Set();
  if (base.source) sources.add(base.source);
  if (next.source) sources.add(next.source);
  merged.source = mergeUsageTokenSource(sources);
  const baseTime = parseTimestamp(base.observedAt);
  const nextTime = parseTimestamp(next.observedAt);
  if (baseTime !== null && nextTime !== null) {
    merged.observedAt = nextTime >= baseTime ? next.observedAt : base.observedAt;
  } else if (nextTime !== null) {
    merged.observedAt = next.observedAt;
  } else if (baseTime !== null) {
    merged.observedAt = base.observedAt;
  } else {
    merged.observedAt = next.observedAt ?? base.observedAt ?? null;
  }
  return merged;
}

// Rebuild a speed record field by field. A caller-supplied unknown key is not
// part of the measurement and never reaches a persisted snapshot.
function normalizeUsageSpeed(value) {
  return {
    meanTokensPerSecond: value.meanTokensPerSecond,
    medianTokensPerSecond: value.medianTokensPerSecond,
    requestCount: value.requestCount,
    // The non-reasoning split travels only where the route states how its
    // reasoning count relates to its output count.
    ...(isCount(value.meanNonReasoningTokensPerSecond)
      ? { meanNonReasoningTokensPerSecond: value.meanNonReasoningTokensPerSecond } : {}),
    ...(isCount(value.medianNonReasoningTokensPerSecond)
      ? { medianNonReasoningTokensPerSecond: value.medianNonReasoningTokensPerSecond } : {}),
    ...(Number.isSafeInteger(value.nonReasoningRequestCount) && value.nonReasoningRequestCount > 0
      ? { nonReasoningRequestCount: value.nonReasoningRequestCount } : {}),
    // The host's own reconstruction of the last request's size.
    ...(isCount(value.lastRequestTokens) && value.lastRequestTokens > 0
      ? { lastRequestTokens: value.lastRequestTokens } : {}),
    source: value.source ?? null,
    observedAt: value.observedAt ?? null,
    ...(USAGE_SPEED_METHODS.includes(value.method) ? { method: value.method } : {}),
  };
}

// Merge two request-rate summaries.
//
// The artifact tier is cumulative: a later read of the same session sees
// every request the child made, so it carries a larger sample. The
// observation with the larger sample wins, and an equal sample is
// last-observation-wins because the later read saw the same requests with
// fresher values.
export function mergeUsageSpeed(previous, next) {
  if (!next) return previous ?? null;
  const base = previous && typeof previous === "object" ? previous : null;
  if (!base) return normalizeUsageSpeed(next);
  if (USAGE_SPEED_METHODS.includes(next.method) && base.method !== next.method)
    return normalizeUsageSpeed(next);
  const nextCount = Number.isSafeInteger(next.requestCount) ? next.requestCount : 0;
  const baseCount = Number.isSafeInteger(base.requestCount) ? base.requestCount : 0;
  if (nextCount < baseCount) return normalizeUsageSpeed(base);
  return normalizeUsageSpeed(next);
}

// --- display -------------------------------------------------------------

export function formatTokenCount(value) {
  if (!isCount(value)) return null;
  if (value < 1000) return String(value);
  // The tier boundary is chosen after rounding: a value that would round up
  // across a unit must not render as `1000k` or `1000M`.
  if (value < 9_950) return `${(value / 1000).toFixed(1)}k`;
  if (value < 999_500) return `${Math.round(value / 1000)}k`;
  if (value < 9_950_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value < 999_500_000) return `${Math.round(value / 1_000_000)}M`;
  return `${(value / 1_000_000_000).toFixed(1)}B`;
}

// The request-rate summary.
//
// A rate is the tokens one request generated over the window the agent
// measured for that request. The mean and the median are both reported: the
// mean describes the average request, the median describes the typical one
// and resists the tail of slow requests. The request count travels with them,
// because a rate over one request is not a distribution.
//
// This is a request rate, not a decode rate. The window includes time to
// first token, provider queueing and any tool time between the recorded
// events, so it always understates the generation speed of the model itself.
export function summarizeRequestRates(requests) {
  if (!Array.isArray(requests) || requests.length === 0) return null;
  const rates = [];
  // The non-reasoning rates are pooled over the requests whose route states
  // how its reasoning count relates to its output count. A route that leaves
  // the relationship unknown contributes to the total rate and not to this
  // one, so the split is never drawn from a guess.
  const nonReasoningRates = [];
  // The size of the last request the agent measured. It is the host's own
  // reconstruction of a request's size, so the panel labels it an estimate.
  let lastRequestTokens = null;
  for (const request of requests) {
    const generated = request?.generatedTokens;
    const durationMs = request?.durationMs;
    if (!isCount(generated) || !Number.isFinite(durationMs) || durationMs <= 0) continue;
    const rate = (generated / durationMs) * 1000;
    if (Number.isFinite(rate) && rate > 0) rates.push(rate);
    const nonReasoning = request?.nonReasoningTokens;
    if (isCount(nonReasoning) && nonReasoning > 0) {
      const nonReasoningRate = (nonReasoning / durationMs) * 1000;
      if (Number.isFinite(nonReasoningRate) && nonReasoningRate > 0) nonReasoningRates.push(nonReasoningRate);
    }
    const prompt = request?.promptTokens;
    // A later measured request without its full prompt supersedes an older
    // estimate; retaining that older value would mislabel it as the last one.
    lastRequestTokens = isCount(prompt) && isCount(prompt + generated) ? prompt + generated : null;
  }
  if (!rates.length) return null;
  rates.sort((left, right) => left - right);
  const total = rates.reduce((sum, rate) => sum + rate, 0);
  const middle = Math.floor(rates.length / 2);
  const median = rates.length % 2 === 1
    ? rates[middle]
    : (rates[middle - 1] + rates[middle]) / 2;
  const summary = {
    meanTokensPerSecond: total / rates.length,
    medianTokensPerSecond: median,
    requestCount: rates.length,
  };
  if (nonReasoningRates.length) {
    nonReasoningRates.sort((left, right) => left - right);
    const nonReasoningTotal = nonReasoningRates.reduce((sum, rate) => sum + rate, 0);
    const nonReasoningMiddle = Math.floor(nonReasoningRates.length / 2);
    summary.meanNonReasoningTokensPerSecond = nonReasoningTotal / nonReasoningRates.length;
    summary.medianNonReasoningTokensPerSecond = nonReasoningRates.length % 2 === 1
      ? nonReasoningRates[nonReasoningMiddle]
      : (nonReasoningRates[nonReasoningMiddle - 1] + nonReasoningRates[nonReasoningMiddle]) / 2;
    summary.nonReasoningRequestCount = nonReasoningRates.length;
  }
  if (lastRequestTokens !== null) summary.lastRequestTokens = lastRequestTokens;
  return Object.freeze(summary);
}

// Replace the request windows with their bounded rate summary.
function reduceRequestRates(parsed, ownSpeed) {
  // Qwen's parser also withdraws a stale last-request estimate when the
  // latest response lacks complete telemetry; retain that decision.
  const speed = ownSpeed ? parsed.speed : summarizeRequestRates(parsed.requests);
  // Some stores name their own observer. Keep that method when the requests
  // are reduced to a bounded summary.
  return { ...parsed, speed: speed && parsed.speed?.method
    ? { ...speed, method: parsed.speed.method } : speed, requests: [] };
}

// Parsing untrusted session artifacts and sorting request rates must not run
// on the interactive host event loop. The same digest-bound module is the
// worker entry, so no unpinned helper is introduced. The caller waits for a
// terminated worker on abort before allowing the sandbox home to be removed.
function parseArtifactOffThread(payload, signal) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL(import.meta.url), {
        workerData: { acpUsageParse: true, payload },
        resourceLimits: { maxOldGenerationSizeMb: 512 },
        execArgv: [],
      });
    } catch {
      resolve(null);
      return;
    }
    let result = null;
    let aborted = false;
    const abort = () => { aborted = true; void worker.terminate(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    worker.once("message", value => { result = value; });
    // An error is followed by exit, which is the proof that the worker has
    // actually stopped; do not resolve on the error event alone.
    worker.once("error", () => {});
    worker.once("exit", code => {
      signal?.removeEventListener("abort", abort);
      resolve(!aborted && code === 0 ? result : null);
    });
  });
}

// The live reader: one thread that outlives a sample, because it holds the
// cursors. It starts on first use and stops after a quiet minute. A caller's
// cursor is only a handle; losing the thread costs one complete read.
const LIVE_READER_IDLE_MS = 60_000;
const LIVE_READER_ABORT_MS = 250;
const LIVE_READER_MAX_CURSORS = 64;
const LIVE_READER_MAX_RETAINED_CHARS = 32 * 1024 * 1024;
const liveUsageReader = (() => {
  let thread = null, lastId = 0, lastCursor = 0;
  function start() {
    const pending = new Map();
    const worker = new Worker(new URL(import.meta.url), { workerData: { acpUsageLive: true },
      resourceLimits: { maxOldGenerationSizeMb: 512 }, execArgv: [] });
    const started = { worker, pending, idle: null };
    worker.on("message", ({ id, parsed }) => pending.get(id)?.(parsed));
    worker.on("error", () => {});
    worker.once("exit", () => {
      if (thread === started) thread = null;
      clearTimeout(started.idle);
      for (const settle of [...pending.values()]) settle(null);
    });
    return started;
  }
  return {
    // Resolves only when the thread no longer reads for this request, so the
    // caller can remove the session home.
    read(cursor, request, signal) {
      if (signal?.aborted) return Promise.resolve(null);
      let used;
      try { used = thread ??= start(); } catch { return Promise.resolve(null); }
      clearTimeout(used.idle);
      used.worker.ref();
      const id = ++lastId;
      cursor.id ??= ++lastCursor;
      return new Promise(resolve => {
        let stuck = null, aborted = false;
        const abort = () => {
          aborted = true;
          used.worker.postMessage({ type: "abort", id });
          // One long record can keep the thread from noticing.
          stuck = setTimeout(() => {
            if (thread === used) thread = null;
            void used.worker.terminate();
          }, LIVE_READER_ABORT_MS);
        };
        used.pending.set(id, parsed => {
          used.pending.delete(id);
          clearTimeout(stuck);
          signal?.removeEventListener("abort", abort);
          if (used.pending.size === 0 && thread === used) {
            used.worker.unref();
            used.idle = setTimeout(() => {
              thread = null;
              void used.worker.terminate();
            }, LIVE_READER_IDLE_MS);
            used.idle.unref?.();
          }
          resolve(aborted ? null : parsed);
        });
        signal?.addEventListener("abort", abort, { once: true });
        used.worker.postMessage({ type: "read", id, cursor: cursor.id, request });
      });
    },
    release(cursor) {
      if (thread !== null && cursor?.id !== undefined) thread.worker.postMessage({ type: "release", cursor: cursor.id });
    },
  };
})();

// The turn ended, so the thread can drop what it kept for this cursor.
export function releaseUsageCursor(cursor) {
  liveUsageReader.release(cursor);
}

function serveLiveUsageReads() {
  const cursors = new Map(), active = new Map();
  parentPort.on("message", async ({ type, id, cursor: key, request }) => {
    if (type === "abort") { active.get(id)?.abort(); return; }
    if (type === "release") { cursors.delete(key); return; }
    const cursor = cursors.get(key) ?? {};
    cursors.delete(key);
    cursors.set(key, cursor);
    const controller = new AbortController();
    active.set(id, controller);
    let parsed = null;
    try { parsed = await readLiveLines(request, cursor, controller.signal); } catch { /* No evidence. */ }
    active.delete(id);
    let retained = 0;
    for (const entry of cursors.values()) retained += entry.retained ?? 0;
    for (const [oldest, entry] of cursors) {
      if (oldest === key || cursors.size <= LIVE_READER_MAX_CURSORS && retained <= LIVE_READER_MAX_RETAINED_CHARS) break;
      retained -= entry.retained ?? 0;
      cursors.delete(oldest);
    }
    parentPort.postMessage({ id, parsed });
  });
}

// Render one rate. A rate is a measurement with a fraction, so it keeps one
// decimal until it is large enough that the decimal stops carrying meaning.
export function formatTokensPerSecond(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (value < 10) return `${value.toFixed(2)} tok/s`;
  if (value < 100) return `${value.toFixed(1)} tok/s`;
  return `${Math.round(value)} tok/s`;
}

// Cache-read share of the reported prompt.
//
// The denominator includes cached reads, uncached input, and any reported
// cache writes. If the provider omits cache writes, the share uses the two
// reported buckets rather than inventing a write count.
//
// The share stays absent when the agent never reported the uncached input or
// the cache read, and when the denominator is zero. An absent share is never
// rendered as 0%.
export function cacheReadShare(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const cacheRead = nonNegative(tokens.cacheReadTokens);
  const input = nonNegative(tokens.inputTokens);
  if (cacheRead === null || input === null) return null;
  const denominator = cacheRead + input + (nonNegative(tokens.cacheWriteTokens) ?? 0);
  if (denominator <= 0) return null;
  return (cacheRead / denominator) * 100;
}

// Build the label/value pairs the child-task panel renders.
//
// A bucket that was never reported is omitted rather than shown as zero, so
// "not reported" stays distinguishable from "reported as zero".
export function summarizeUsageTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return [];
  const rows = [];
  const add = (label, value) => {
    if (value === null || value === undefined) return;
    rows.push(Object.freeze({ label, value }));
  };
  add("Tokens reported", formatTokenCount(tokens.agentReportedTokens));
  add("Window", formatTokenCount(tokens.agentReportedWindowTokens));
  const completeInput = [tokens.inputTokens, tokens.cacheReadTokens, tokens.cacheWriteTokens].every(isCount);
  add(completeInput ? "Input" : "Uncached input", formatTokenCount(completeInput
    ? tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens : tokens.inputTokens));
  add("Output", formatTokenCount(tokens.outputTokens));
  add("Reasoning", formatTokenCount(tokens.reasoningTokens));
  add("Cache read", formatTokenCount(tokens.cacheReadTokens));
  const share = cacheReadShare(tokens);
  if (share !== null) rows.push(Object.freeze({ label: "Cache read %", value: `${share.toFixed(1)}%` }));
  add("Cache write", formatTokenCount(tokens.cacheWriteTokens));
  return rows;
}

export function hasArtifactUsage(tokens) {
  if (!tokens || typeof tokens !== "object") return false;
  return ARTIFACT_BUCKETS.some((field) => isCount(tokens[field]));
}

export { nonNegative };

if (!isMainThread && workerData?.acpUsageParse === true) {
  let parsed = null;
  try {
    const payload = workerData.payload;
    if (payload?.kind === "lines" && ARTIFACT_READERS[payload.agentKind]?.read) {
      const records = parseJsonLines(payload.text, payload.sessionId ?? null);
      if (records !== null) {
        parsed = ARTIFACT_READERS[payload.agentKind].read(records, { sessionId: payload.sessionId ?? null });
      }
    }
    else if (payload?.kind === "opencode-documents") parsed = parseOpenCodeDocuments(payload.texts);
    else if (payload?.kind === "opencode-rows") parsed = parseOpenCodeRows(payload.text, payload.sessionId, payload.mimo === true);
    else if (payload?.kind === "mcode-rows") parsed = parseMcodeRows(payload.text, payload.sessionId);
    else if (payload?.kind === "mcode-store") parsed = parseMcodeStore(payload.rows, payload.messages ?? "", payload.sessionId);
    else if (payload?.kind === "agy-rows") {
      const read = parseAgyRows(payload.text, payload.known);
      parsed = read && { ...read, parsed: read.parsed &&
        { ...read.parsed, speed: summarizeRequestRates(read.parsed.requests), requests: [] } };
    }
    if (parsed && payload.kind !== "agy-rows") {
      parsed = reduceRequestRates(parsed, payload?.kind === "lines" && payload.agentKind === "qwen");
    }
  } catch {
    parsed = null;
  }
  parentPort.postMessage(parsed);
}
if (!isMainThread && workerData?.acpUsageLive === true) serveLiveUsageReads();

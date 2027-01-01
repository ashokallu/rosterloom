import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeEvidence } from "./evidence.mjs";
import { claudeUsageLimitNotice } from "./claude-usage-limit-policy.mjs";
import { isMuseApprovalRejectCode, isMuseApprovalRejectDetail } from "./muse-approval-policy.mjs";
import {
  ACP_PROTOCOL_VERSION,
  AGENT_METHODS,
  CLIENT_METHODS,
  AcpProtocolError,
  advertisedSessionCapabilities,
  authMethodInventory,
  isRecord,
  rpcError,
  rpcNotification,
  rpcRequest,
  rpcResult,
  sessionConfigSelections,
  validateAgentMethodParams,
  validateAuthenticateResult,
  validateCloseSessionResult,
  validateEnvelope,
  validateInitializeResult,
  validateNewSessionResult,
  validatePromptResult,
  validatePermissionRequest,
  validateResumeSessionResult,
  validateLoadSessionResult,
  validateListSessionsResult,
  validateForkSessionResult,
  SESSION_FORK_METHOD,
  validateSetSessionConfigOptionResult,
  validateSessionUpdate,
} from "./protocol-v1.mjs";

const CORE_CAPABILITIES = new Set([
  "session.new",
  "session.prompt",
  "session.cancel",
  "session.update",
  "session.resume",
  "session.load",
  "session.close",
  "session.list",
  "session.fork",
]);
const BASE_CAPABILITIES = new Set(["session.new", "session.prompt", "session.cancel", "session.update"]);
const TRANSPORT_CLOSE_CAUSES = new Set([
  "process-exit", "spawn-error", "stdin-error", "stdout-error", "frame-overflow",
  "early-frame-overflow", "stdout-noise-overflow", "stderr-overflow",
  "message-handler-error", "stderr-identity-mismatch", "stderr-observer-error",
  "stdout-auth-identity-mismatch", "stdout-auth-observer-error", "stderr-auth-invalid",
  "stderr-auth-identity-mismatch", "stderr-auth-observer-error", "stdout-auth-invalid",
  "unexpected-scope-gate-frame", "scope-gate-invalid", "scope-gate-unexpected-output",
  "scope-gate-write-unconfirmed", "actor-result-invalid", "transport-write-unconfirmed",
]);

// The host scopes this observer to one adapter startup. It carries no request
// arguments or responses and retires when startup returns, so later prompts
// cannot overwrite the startup phase. It never affects protocol behavior.
const startupProfiler = new AsyncLocalStorage();
export function withAcpStartupProfiler(onPhase, operation) {
  if (typeof onPhase !== 'function' || typeof operation !== 'function') throw new TypeError('startup profiler requires callbacks');
  const scope = { active: true, onPhase };
  return startupProfiler.run(scope, async () => {
    try { return await operation(); } finally { scope.active = false; }
  });
}
const STARTUP_REQUEST_PHASES = Object.freeze({
  initialize: 'acp-initialize-begin',
  authenticate: 'acp-authenticate-begin',
  'session/new': 'acp-session-begin',
  'session/resume': 'acp-session-begin',
  'session/load': 'acp-session-begin',
  'session/set_config_option': 'acp-configuration-begin',
});
const BOUND_SESSION_UPDATE_TYPES = new Set([
  "available_commands_update",
  "config_option_update",
  "current_mode_update",
  "session_info_update",
  "usage_update",
]);
const DEFAULT_MAX_EVENTS_PER_JOB = 256;
const MAX_UPDATE_BYTES_PER_JOB = 16 * 1024 * 1024;
const MAX_UPDATES_PER_JOB = 65_536;
const MAX_PERMISSION_DECISIONS_PER_JOB = 65_536;
const TEXT_STREAM_TYPES = new Set(["agent_message_chunk", "agent_thought_chunk"]);
const DEFAULT_MAX_REQUEST_TOMBSTONES = 256;
// After a prompt deadline the core asks the agent to cancel the turn and waits
// this long for its answer. A responsive agent keeps its connection and its
// session; only silence beyond the grace period faults the connection.
const DEFAULT_PROMPT_CANCEL_GRACE_MS = 15_000;
const MIN_PROMPT_CANCEL_GRACE_MS = 1_000;
const MAX_PROMPT_CANCEL_GRACE_MS = 120_000;
const MAX_INITIALIZE_TIMEOUT_MS = 300_000;
// Frames the core tolerates without owning them: agent-private notifications,
// updates for sessions this connection never bound, trailing chunks from a
// finished turn, and JSON stdout lines that are not JSON-RPC. They are counted,
// never delivered, and bounded per connection.
const MAX_IGNORED_FRAMES = 65_536;
// A tool_call_update carrying any of these keys is streamed tool output and
// counts as turn progress even when the tool status did not change.
const TOOL_PROGRESS_KEYS = Object.freeze(["content", "rawOutput", "rawInput", "locations"]);
// Terminal reasons after which the live session is still consistent on the
// agent side, so a new job may continue it without a new process.
const RECOVERABLE_REASONS = new Set([
  "REQUEST_TIMEOUT", "REMOTE_ERROR", "AGENT_REFUSAL", "MAX_TOKENS", "MAX_TURN_REQUESTS",
  "CANCELLED_BY_PARENT", "CANCEL_RACE_UNRECONCILED", "UNSOLICITED_CANCEL", "EMPTY_RESULT",
  // The host refused a tool and the agent ended the turn cancelled in response.
  // The agent-side session is still consistent, so the owner may continue it.
  "PERMISSION_REFUSED",
]);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STEERING_METHOD = "_session/steering";
const DEFAULT_PROMPT_REQUEST_TIMEOUT_MS = 90_000;
const MIN_REQUEST_TIMEOUT_MS = 100;
const MAX_PROMPT_REQUEST_TIMEOUT_MS = 43_200_000;
const SAFE_EVIDENCE_KEYS = Object.freeze([
  "amount",
  "availableCommands",
  "code",
  "command",
  "configOptions",
  "content",
  "contentBlocks",
  "cost",
  "currentModeId",
  "currentValue",
  "entries",
  "id",
  "input",
  "jobId",
  "kind",
  "line",
  "locations",
  "message",
  "method",
  "mode",
  "name",
  "options",
  "path",
  "priority",
  "reason",
  "requestId",
  "retirement",
  "scopeId",
  "sessionId",
  "sessionUpdate",
  "size",
  "status",
  "text",
  "title",
  "toolCallId",
  "type",
  "updatedAt",
  "used",
  "value",
]);

// These records are diagnostic summaries. The actual updates are still
// delivered, in order, to the adapter's output callback. Compact their
// redacted metadata into a bounded, explicitly marked hash tree rather than
// terminating a valid long-running turn when the diagnostic list is full.
// Lifecycle/configuration records remain individual and retain their order.
const COMPACTABLE_DIAGNOSTICS = new Set([
  "SESSION_UPDATE", "PERMISSION_ALLOWED_ONCE", "PERMISSION_DENIED", "DIAGNOSTIC_EVENTS_COMPACTED",
]);

function compactDiagnosticEvents(events) {
  const retained = [];
  let compacted = 0;
  for (let index = 0; index < events.length;) {
    if (!COMPACTABLE_DIAGNOSTICS.has(events[index].type)) {
      retained.push(events[index++]);
      continue;
    }
    let end = index + 1;
    while (end < events.length && COMPACTABLE_DIAGNOSTICS.has(events[end].type)) end += 1;
    if (end - index < 2) { retained.push(events[index]); index = end; continue; }
    const counts = Object.create(null);
    const hash = createHash("sha256");
    let firstSeq = null, lastSeq = null, represented = 0;
    for (const event of events.slice(index, end)) {
      const encoded = JSON.stringify(event);
      hash.update(`${Buffer.byteLength(encoded)}:`).update(encoded);
      const first = event.compacted?.firstSeq ?? event.stream?.firstSeq ?? event.seq;
      const last = event.compacted?.lastSeq ?? event.stream?.lastSeq ?? event.seq;
      firstSeq ??= first; lastSeq = last;
      if (event.compacted) {
        represented += event.compacted.count;
        for (const [type, count] of Object.entries(event.compacted.types))
          counts[type] = (counts[type] ?? 0) + count;
      } else {
        const count = event.stream?.count ?? 1;
        represented += count;
        counts[event.type] = (counts[event.type] ?? 0) + count;
      }
    }
    retained.push(Object.freeze({ seq: lastSeq, type: "DIAGNOSTIC_EVENTS_COMPACTED",
      compacted: Object.freeze({ firstSeq, lastSeq, count: represented, types: Object.freeze(counts),
        digest: hash.digest("hex"), algorithm: "sha256-redacted-event-tree-v1" }) }));
    compacted += end - index - 1;
    index = end;
  }
  return { events: retained, compacted };
}

export class AcpCoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "AcpCoreError";
    this.code = code;
    if (Number.isSafeInteger(extra.remoteCode)) this.remoteCode = extra.remoteCode;
    if (extra.sessionKnown === false) this.sessionKnown = false;
    if (isRecord(extra.failure)) this.failure = extra.failure;
    if (typeof extra.transportCause === "string") this.transportCause = extra.transportCause;
  }
}

// Only fixed host-owned classifications cross the diagnostic boundary; never
// retain arbitrary transport messages, paths, credentials, or process output.
function transportWriteCause(error) {
  const byCode = new Map([
    ["TRUSTED_HOST_AUTHORITY_CHANGED", "trusted-host-authority-changed"],
    ["OWNER_MCP_PROMPT_OVERLAP", "owner-mcp-prompt-overlap"],
    ["OWNER_MCP_SERVER_UNAVAILABLE", "owner-mcp-server-unavailable"],
    ["EPIPE", "transport-pipe-closed"],
    ["ERR_STREAM_DESTROYED", "transport-pipe-closed"],
    ["ERR_STREAM_WRITE_AFTER_END", "transport-pipe-closed"],
  ]);
  const byMessage = new Map([
    ["ACP_TOOL_PROMPT_OVERLAP", "project-tool-prompt-overlap"],
    ["ACP_SCOPE_GATE_HELD", "scope-gate-held"],
    ["stdio transport is closed", "transport-pipe-closed"],
  ]);
  return byCode.get(error?.code) ?? byMessage.get(error?.message) ?? null;
}

// The host MCP wrapper marks only failures from its final authority check,
// before it activates either tool broker or calls the underlying transport.
// A peer cannot mark a JSON-RPC error as a local pre-write refusal.
const beforePromptWriteRefusals = new WeakSet();
export function beforePromptWriteRefusal(error) {
  const refusal = error instanceof Error ? error : new Error("prompt authority check failed");
  beforePromptWriteRefusals.add(refusal);
  return refusal;
}

// A session-map miss is not a per-option refusal: the agent still answers, but
// the session identity is already gone. Prefer the structured sessionKnown:false
// marker; the fixed "Unknown session" phrasing is only a compatibility net for
// free-form agent text and must not be the primary contract.
function remoteSessionUnknown(error, rawMessage) {
  if (error?.sessionKnown === false) return true;
  return /\bUnknown (?:Muse )?session\b/i.test(String(rawMessage ?? error?.message ?? ""));
}

// Coalesce adjacent text fragments without losing text or bounding generation
// by tokenizer chunk count. Non-stream records and encoded bytes stay bounded.
const updateBuffers = new WeakMap();
function streamShape(update) {
  return TEXT_STREAM_TYPES.has(update?.sessionUpdate) && update.content?.type === "text" &&
    typeof update.content.text === "string" && update.content.text.length > 0
    ? JSON.stringify({ ...update, content: { ...update.content, text: "" } }) : null;
}
function streamBytes(update) {
  return Buffer.byteLength(JSON.stringify(update.content.text)) - 2;
}
const TOOL_UPDATE_TYPES = new Set(["tool_call", "tool_call_update"]);

// The form of an update that counts against the retention bounds. Tool output
// is still delivered to the observer in full, but no adapter reads it back from
// its turn buffer and core evidence omits string values, so retaining it only
// fills the bounds. Its encoded size is returned; nothing else is removed.
function retainedSessionUpdate(update) {
  if (!TOOL_UPDATE_TYPES.has(update?.sessionUpdate)) return { update, omittedBytes: 0 };
  let omittedBytes = 0;
  const without = (source, keys) => {
    const kept = { ...source };
    for (const key of keys) {
      if (kept[key] === undefined) continue;
      omittedBytes += Buffer.byteLength(JSON.stringify(kept[key]));
      delete kept[key];
    }
    return kept;
  };
  const kept = without(update, ["content", "rawOutput"]);
  if (isRecord(kept._meta)) {
    kept._meta = without(kept._meta, ["terminal_output", "terminal_output_delta"]);
    if (isRecord(kept._meta.claudeCode)) kept._meta.claudeCode = without(kept._meta.claudeCode, ["toolResponse"]);
  }
  return { update: kept, omittedBytes };
}

// A cost the adapters can report: a finite, non-negative USD amount.
function usableUsdCost(update) {
  return update?.cost?.currency === "USD" && typeof update.cost.amount === "number"
    && Number.isFinite(update.cost.amount) && update.cost.amount >= 0;
}

// Repeated progress for one tool call, and repeated usage reports, share one
// retained record per turn. Later fields win, as the adapters already merge them.
function replaceableSlot(update, jobId) {
  if (update?.sessionUpdate === "usage_update") return JSON.stringify([jobId, "usage"]);
  return TOOL_UPDATE_TYPES.has(update?.sessionUpdate) && typeof update.toolCallId === "string"
    ? JSON.stringify([jobId, "tool", update.toolCallId]) : null;
}

function updateBufferBound(bound) {
  return Object.assign(new AcpCoreError("UPDATE_BOUND_EXCEEDED",
    `adapter update buffer exceeded its ${bound === "count" ? "count" : "byte"} bound`), { bound });
}

export function appendSessionUpdate(buffer, record) {
  const prior = buffer.length === 0
    ? { count: 0, bytes: 0, slots: new Map() } : updateBuffers.get(buffer);
  if (!prior || prior.count !== buffer.length) {
    throw new AcpCoreError("UPDATE_BOUND_EXCEEDED", "update buffer changed outside its turn boundary");
  }
  const { update, omittedBytes } = retainedSessionUpdate(record.update);
  const slot = replaceableSlot(update, record.jobId);
  let existing = slot === null ? undefined : prior.slots.get(slot);
  let previous = existing ? buffer[existing.index] : undefined;
  const costSlot = JSON.stringify([record.jobId, "usage-cost"]);
  let carryCost = true;
  // A later report with no usable cost must not move the last usable cost to its own time,
  // because the cost was observed when it was reported. That report stays a record of its own
  // and the new one becomes the latest observation. A job holds at most these two usage
  // records. At a bound the report merges and carries the cost instead.
  if (update?.sessionUpdate === "usage_update" && !usableUsdCost(update) && existing && usableUsdCost(previous.update)) {
    const keeper = prior.slots.get(costSlot);
    if (keeper) {
      const size = Buffer.byteLength(JSON.stringify(previous));
      const bytes = prior.bytes - keeper.bytes + size;
      if (bytes <= MAX_UPDATE_BYTES_PER_JOB) {
        buffer[keeper.index] = previous;
        keeper.bytes = size;
        prior.bytes = bytes;
        carryCost = false;
      }
    } else if (buffer.length < MAX_UPDATES_PER_JOB) {
      prior.slots.set(costSlot, existing);
      prior.slots.delete(slot);
      existing = undefined;
      previous = undefined;
    }
  }
  const omitted = (previous?.omittedOutputBytes ?? 0) + omittedBytes;
  let stored = update === record.update ? record : { ...record, update };
  if (omitted > 0) stored = { ...stored, omittedOutputBytes: omitted };
  if (existing) {
    const next = { ...previous.update, ...update };
    // Progress on a tool call does not turn the record of that call into progress only.
    if (previous.update.sessionUpdate === "tool_call") next.sessionUpdate = "tool_call";
    // A usage report without a cost does not withdraw the last reported cost.
    if (update.sessionUpdate === "usage_update" && update.cost == null && previous.update.cost != null) {
      if (carryCost) next.cost = previous.update.cost;
      else delete next.cost;
    }
    stored = { ...previous, ...stored, update: next };
    const size = Buffer.byteLength(JSON.stringify(stored));
    const bytes = prior.bytes - existing.bytes + size;
    if (bytes > MAX_UPDATE_BYTES_PER_JOB) throw updateBufferBound("bytes");
    buffer[existing.index] = stored;
    existing.bytes = size;
    // The record keeps its place, so an adjacent text stream stays adjacent.
    updateBuffers.set(buffer, { ...prior, bytes });
    return;
  }
  const shape = streamShape(update);
  // Both timestamp spellings are observation times, not stream identity.
  // Retain the latest timestamp just as we already do for `at`.
  const key = shape === null ? null : JSON.stringify({ ...record, at: undefined, observedAt: undefined, update: shape });
  const merge = key !== null && key === prior.streamKey;
  const size = merge ? streamBytes(update) : Buffer.byteLength(JSON.stringify(stored));
  const bytes = prior.bytes + size;
  if (!merge && buffer.length >= MAX_UPDATES_PER_JOB) throw updateBufferBound("count");
  if (bytes > MAX_UPDATE_BYTES_PER_JOB) throw updateBufferBound("bytes");
  if (merge) {
    const tail = buffer.at(-1);
    buffer[buffer.length - 1] = { ...tail, ...record,
      update: { ...update, content: { ...update.content,
        text: tail.update.content.text + update.content.text } } };
  } else buffer.push(stored);
  if (slot !== null) prior.slots.set(slot, { index: buffer.length - 1, bytes: size });
  updateBuffers.set(buffer, { count: buffer.length, bytes, streamKey: key, slots: prior.slots });
}

function toSet(values, label) {
  if (!values || typeof values === "string" || typeof values[Symbol.iterator] !== "function") {
    throw new AcpCoreError("INVALID_CONFIGURATION", `${label} must be iterable`);
  }
  const result = new Set(values);
  for (const value of result) {
    if (!CORE_CAPABILITIES.has(value)) {
      throw new AcpCoreError("INVALID_CONFIGURATION", `unknown ${label} capability: ${String(value)}`);
    }
  }
  return result;
}

function intersection(...sets) {
  return new Set([...sets[0]].filter((value) => sets.every((set) => set.has(value))));
}

function requireClock(clock) {
  if (!clock || typeof clock.schedule !== "function" || typeof clock.cancel !== "function") {
    throw new AcpCoreError("INVALID_CONFIGURATION", "clock must provide schedule(callback, delayMs) and cancel(token)");
  }
  return clock;
}

function alphaEmptyArray(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new AcpCoreError("INVALID_REQUEST", `${label} must be an array`);
  if (value.length > 0) {
    throw new AcpCoreError("CAPABILITY_DENIED", `${label} are not admitted by the provider-free alpha`);
  }
  return [];
}

function promptContent(prompt) {
  const content = typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt;
  if (
    !Array.isArray(content)
    || content.length === 0
    || content.some((block) => !isRecord(block) || block.type !== "text" || typeof block.text !== "string")
  ) {
    throw new AcpCoreError("INVALID_REQUEST", "alpha prompts must contain one or more ACP text blocks");
  }
  return content;
}

// Exact /compact is a single text block whose trimmed text is literally
// "/compact". Any other command, tool, or normal prompt is not silent.
function isExactCompactPrompt(content) {
  return Array.isArray(content)
    && content.length === 1
    && isRecord(content[0])
    && content[0].type === "text"
    && typeof content[0].text === "string"
    && content[0].text.trim() === "/compact";
}

function clientJobReference(value) {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new AcpCoreError("INVALID_REQUEST", "clientJobRef must be a non-empty string of at most 256 characters");
  }
  return value;
}

function requestKey(id) {
  return `${typeof id}:${String(id)}`;
}

function deferredSignal() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function faultEvidence(detail) {
  if (typeof detail === "string") return { detail };
  if (!isRecord(detail)) return {};
  const result = {};
  for (const key of ["code", "message", "reason", "method", "jobId"]) {
    if (typeof detail[key] === "string") result[key] = detail[key];
  }
  return result;
}

function publicJob(job, { includePermissionDecisions = true } = {}) {
  return structuredClone({
    jobId: job.jobId,
    clientJobRef: job.clientJobRef,
    sessionId: job.sessionId,
    phase: job.phase,
    stopIntent: job.stopIntent,
    subsequentStops: job.subsequentStops,
    eventCount: job.events.length,
    ...(job.diagnosticRecordsCombined > 0 ? { diagnosticHistory: {
      compacted: true, recordsCombined: job.diagnosticRecordsCombined,
    } } : {}),
    updateCount: job.updateCount,
    updateBytes: job.updateBytes,
    retainedUpdateCount: job.retainedUpdateCount,
    retainedUpdateBytes: job.retainedUpdateBytes,
    ...(job.updateBound ? { updateBound: job.updateBound } : {}),
    limits: job.limits,
    events: job.events,
    ...(includePermissionDecisions && job.permissionDecisions.length > 0
      ? { permissionDecisions: job.permissionDecisions } : {}),
    ...(job.permissionDecisionsOmitted > 0 ? { permissionDecisionsOmitted: job.permissionDecisionsOmitted } : {}),
    terminal: job.terminal,
    cleanup: job.cleanup,
    configSelections: job.configSelections,
    released: job.released,
    releaseMode: job.releaseMode,
  });
}

export class AcpControlCore {
  #authMethods = Object.freeze([]);
  #authenticating = false;
  #clock;
  #connectionId;
  #coreInstanceId;
  #cleanupScopes = new Map();
  #effectiveCapabilities = new Set();
  #steeringAdvertised = false;
  #hostCapabilities;
  #jobs = new Map();
  #expiredJobs = 0;
  #maxEventsPerJob;
  #compactDiagnosticEvents;
  #maxRequestTombstones;
  #nextJobId = 1;
  #nextRequestId = 1;
  #onOpenCodeRetry;
  #onPostResponseAvailableCommands;
  #onPromptResponse;
  #onSessionUpdate;
  #onUnexpectedOutput;
  #pending = new Map();
  #permissionDecision;
  #promptRequestTimeoutMs;
  #promptIdleTimeoutMs;
  #promptToolIdleTimeoutMs;
  #promptCancelGraceMs;
  #initializeTimeoutMs;
  #ignored = { nonJsonRpc: 0, notifications: 0, unknownSessionUpdates: 0, strayUpdates: 0, postTerminalUpdates: 0 };
  #requestTimeoutMs;
  #sessionReadExtensions;
  #sessionStartTimeoutMs;
  #requireTextResponse;
  #recoverPreWriteRefusals;
  #sessions = new Map();
  #state = "OPENED";
  #tombstones = new Map();
  #transport;

  static ownsTransport(core, transport) {
    try { return core instanceof AcpControlCore && core.#transport === transport; }
    catch { return false; }
  }

  constructor(options) {
    const transportMethods = ["send", "onMessage", "onClose", "close"];
    if (!options?.transport || transportMethods.some((method) => typeof options.transport[method] !== "function")) {
      throw new AcpCoreError(
        "INVALID_CONFIGURATION",
        "transport must provide send(frame), onMessage(handler), onClose(handler), and close(reason)",
      );
    }
    this.#transport = options.transport;
    if (options.onOpenCodeRetry !== undefined && typeof options.onOpenCodeRetry !== "function") {
      throw new AcpCoreError("INVALID_CONFIGURATION", "onOpenCodeRetry must be a function when supplied");
    }
    this.#onOpenCodeRetry = options.onOpenCodeRetry ?? null;
    if (options.onPostResponseAvailableCommands !== undefined && typeof options.onPostResponseAvailableCommands !== "function") {
      throw new AcpCoreError("INVALID_CONFIGURATION", "onPostResponseAvailableCommands must be a function when supplied");
    }
    this.#onPostResponseAvailableCommands = options.onPostResponseAvailableCommands ?? null;
    if (options.onSessionUpdate !== undefined && typeof options.onSessionUpdate !== "function") {
      throw new AcpCoreError("INVALID_CONFIGURATION", "onSessionUpdate must be a function when supplied");
    }
    this.#onSessionUpdate = options.onSessionUpdate ?? null;
    if (options.onPromptResponse !== undefined && typeof options.onPromptResponse !== "function") {
      throw new AcpCoreError("INVALID_CONFIGURATION", "onPromptResponse must be a function when supplied");
    }
    this.#onPromptResponse = options.onPromptResponse ?? null;
    if (options.onUnexpectedOutput !== undefined && typeof options.onUnexpectedOutput !== "function") {
      throw new AcpCoreError("INVALID_CONFIGURATION", "onUnexpectedOutput must be a function when supplied");
    }
    this.#onUnexpectedOutput = options.onUnexpectedOutput ?? null;
    if (options.permissionDecision !== undefined && typeof options.permissionDecision !== "function") {
      throw new AcpCoreError("INVALID_CONFIGURATION", "permissionDecision must be a function when supplied");
    }
    this.#permissionDecision = options.permissionDecision ?? null;
    this.#clock = requireClock(options.clock);
    this.#connectionId = options.connectionId;
    if (typeof this.#connectionId !== "string" || this.#connectionId.length === 0) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "connectionId must be a non-empty string");
    }
    this.#coreInstanceId = options.coreInstanceId;
    if (typeof this.#coreInstanceId !== "string" || this.#coreInstanceId.length === 0) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "coreInstanceId must be a non-empty string");
    }
    this.#requireTextResponse = options.requireTextResponse ?? false;
    if (typeof this.#requireTextResponse !== "boolean") throw new AcpCoreError("INVALID_CONFIGURATION", "requireTextResponse must be boolean");
    this.#recoverPreWriteRefusals = options.recoverPreWriteRefusals ?? false;
    if (typeof this.#recoverPreWriteRefusals !== "boolean") throw new AcpCoreError("INVALID_CONFIGURATION", "recoverPreWriteRefusals must be boolean");
    this.#hostCapabilities = toSet(options.hostCapabilities ?? BASE_CAPABILITIES, "host");
    const extensions = options.sessionReadExtensions ?? [];
    if (!Array.isArray(extensions) || extensions.length > 16 ||
        extensions.some(method => typeof method !== "string" || !/^_[a-z][a-z0-9-]{0,63}\/read$/u.test(method)) ||
        new Set(extensions).size !== extensions.length) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "session read extensions must be explicitly listed");
    }
    this.#sessionReadExtensions = new Set(extensions);
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isInteger(this.#requestTimeoutMs) || this.#requestTimeoutMs < MIN_REQUEST_TIMEOUT_MS) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "requestTimeoutMs must be an integer of at least 100");
    }
    this.#sessionStartTimeoutMs = options.sessionStartTimeoutMs ?? this.#requestTimeoutMs;
    if (!Number.isSafeInteger(this.#sessionStartTimeoutMs) || this.#sessionStartTimeoutMs < 100 ||
        (options.sessionStartTimeoutMs !== undefined && this.#sessionStartTimeoutMs > 120_000)) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "sessionStartTimeoutMs must be an integer from 100 through 120000");
    }
    // A host may explicitly keep an agent turn open until it finishes, is
    // cancelled, or loses its transport. Other requests still have deadlines.
    this.#promptRequestTimeoutMs = options.promptRequestTimeoutMs === null ? null :
      options.promptRequestTimeoutMs ?? (options.requestTimeoutMs ?? DEFAULT_PROMPT_REQUEST_TIMEOUT_MS);
    if (this.#promptRequestTimeoutMs !== null && (
      !Number.isSafeInteger(this.#promptRequestTimeoutMs)
      || this.#promptRequestTimeoutMs < MIN_REQUEST_TIMEOUT_MS
      || this.#promptRequestTimeoutMs > MAX_PROMPT_REQUEST_TIMEOUT_MS
    )) {
      throw new AcpCoreError(
        "INVALID_CONFIGURATION",
        `promptRequestTimeoutMs must be an integer from 100 through ${MAX_PROMPT_REQUEST_TIMEOUT_MS}`,
      );
    }
    this.#promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? null;
    if (this.#promptIdleTimeoutMs !== null && (!Number.isSafeInteger(this.#promptIdleTimeoutMs)
      || this.#promptIdleTimeoutMs < MIN_REQUEST_TIMEOUT_MS
      || this.#promptRequestTimeoutMs !== null && this.#promptIdleTimeoutMs > this.#promptRequestTimeoutMs)) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "promptIdleTimeoutMs must be an integer from 100 through promptRequestTimeoutMs");
    }
    this.#promptToolIdleTimeoutMs = options.promptToolIdleTimeoutMs ?? this.#promptIdleTimeoutMs;
    if (this.#promptToolIdleTimeoutMs !== null && (!Number.isSafeInteger(this.#promptToolIdleTimeoutMs)
      || this.#promptIdleTimeoutMs === null || this.#promptToolIdleTimeoutMs < this.#promptIdleTimeoutMs
      || this.#promptRequestTimeoutMs !== null && this.#promptToolIdleTimeoutMs > this.#promptRequestTimeoutMs)) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "promptToolIdleTimeoutMs must be bounded by idle and absolute deadlines");
    }
    this.#promptCancelGraceMs = options.promptCancelGraceMs ?? DEFAULT_PROMPT_CANCEL_GRACE_MS;
    if (!Number.isSafeInteger(this.#promptCancelGraceMs) || this.#promptCancelGraceMs < MIN_PROMPT_CANCEL_GRACE_MS
      || this.#promptCancelGraceMs > MAX_PROMPT_CANCEL_GRACE_MS) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "promptCancelGraceMs must be an integer from 1000 through 120000");
    }
    this.#initializeTimeoutMs = options.initializeTimeoutMs ?? this.#requestTimeoutMs;
    if (!Number.isSafeInteger(this.#initializeTimeoutMs) || this.#initializeTimeoutMs < MIN_REQUEST_TIMEOUT_MS
      || this.#initializeTimeoutMs > MAX_INITIALIZE_TIMEOUT_MS) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "initializeTimeoutMs must be an integer from 100 through 300000");
    }
    this.#maxEventsPerJob = options.maxEventsPerJob ?? DEFAULT_MAX_EVENTS_PER_JOB;
    if (!Number.isInteger(this.#maxEventsPerJob) || this.#maxEventsPerJob < 1) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "maxEventsPerJob must be a positive integer");
    }
    if (options.compactDiagnosticEvents !== undefined && typeof options.compactDiagnosticEvents !== "boolean")
      throw new AcpCoreError("INVALID_CONFIGURATION", "compactDiagnosticEvents must be a boolean");
    this.#compactDiagnosticEvents = options.compactDiagnosticEvents === true;
    this.#maxRequestTombstones = options.maxRequestTombstones ?? DEFAULT_MAX_REQUEST_TOMBSTONES;
    if (!Number.isInteger(this.#maxRequestTombstones) || this.#maxRequestTombstones < 1) {
      throw new AcpCoreError("INVALID_CONFIGURATION", "maxRequestTombstones must be a positive integer");
    }
    this.#transport.onMessage((frame) => this.#receive(frame));
    this.#transport.onClose((detail) => this.#fault("TRANSPORT_LOST", detail));
  }

  get state() {
    return this.#state;
  }

  get connectionId() {
    return this.#connectionId;
  }

  get coreInstanceId() {
    return this.#coreInstanceId;
  }

  get effectiveCapabilities() {
    return [...this.#effectiveCapabilities].sort();
  }

  get authMethods() {
    return structuredClone(this.#authMethods);
  }

  get retention() {
    return { retainedJobs: this.#jobs.size, expiredJobs: this.#expiredJobs, maxRetiredJobs: 8 };
  }

  // Counts of frames this connection tolerated without delivering them.
  get diagnostics() {
    return Object.freeze({ ...this.#ignored, ignoredFrameBound: MAX_IGNORED_FRAMES });
  }

  async initialize(options = {}) {
    if (this.#state !== "OPENED") {
      throw new AcpCoreError("INVALID_TRANSITION", `cannot initialize from ${this.#state}`);
    }
    this.#state = "NEGOTIATING";
    try {
      const clientCapabilities = options.clientCapabilities ?? {};
      const clientInfo = options.clientInfo ?? { name: "codex-desktop", version: "alpha" };
      if (!isRecord(clientCapabilities)) {
        throw new AcpCoreError("INVALID_REQUEST", "clientCapabilities must be an object");
      }
      if (
        !isRecord(clientInfo)
        || typeof clientInfo.name !== "string"
        || clientInfo.name.length === 0
        || typeof clientInfo.version !== "string"
        || clientInfo.version.length === 0
      ) {
        throw new AcpCoreError("INVALID_REQUEST", "clientInfo must contain non-empty name and version strings");
      }
      const result = validateInitializeResult(
        await this.#request(AGENT_METHODS.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities,
          clientInfo,
        }, null, this.#initializeTimeoutMs),
      );
      this.#authMethods = authMethodInventory(result.authMethods);
      this.#steeringAdvertised = result._meta?.steering?.supported === true;
      const advertised = advertisedSessionCapabilities(result);
      this.#effectiveCapabilities = intersection(CORE_CAPABILITIES, this.#hostCapabilities, advertised);
      for (const capability of BASE_CAPABILITIES) {
        if (!this.#effectiveCapabilities.has(capability)) {
          throw new AcpCoreError("CAPABILITY_DENIED", `required capability is unavailable: ${capability}`);
        }
      }
      this.#state = "READY";
      return Object.freeze({
        connectionId: this.#connectionId,
        protocolVersion: ACP_PROTOCOL_VERSION,
        capabilities: this.effectiveCapabilities,
        authMethods: this.authMethods,
      });
    } catch (error) {
      this.#fault(error.code ?? "INITIALIZE_FAILED", { message: error.message });
      throw error;
    }
  }

  async authenticate(methodId) {
    this.#requireReady();
    if (this.#authenticating || this.#pending.size > 0) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot authenticate while an ACP request is active");
    }
    if (this.#sessions.size > 0) {
      throw new AcpCoreError("ACTIVE_SESSIONS", "cannot authenticate while a session is bound");
    }
    if (typeof methodId !== "string" || methodId.length === 0 || methodId.length > 256) {
      throw new AcpCoreError("INVALID_REQUEST", "methodId must be a bounded non-empty string");
    }
    if (!this.#authMethods.some((method) => method.id === methodId)) {
      throw new AcpCoreError("CAPABILITY_DENIED", "authentication method was not advertised by this agent");
    }
    this.#authenticating = true;
    try {
      validateAuthenticateResult(await this.#request(AGENT_METHODS.authenticate, { methodId }));
      return Object.freeze({ methodId, authenticated: true });
    } catch (error) {
      this.#faultOnProtocolError(error, AGENT_METHODS.authenticate, null);
      throw error;
    } finally {
      this.#authenticating = false;
    }
  }

  async createSession(options) {
    this.#requireReady();
    if (this.#authenticating) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot create a session during authentication");
    }
    this.#requireCapability("session.new");
    if (!options || typeof options.cwd !== "string" || !options.cwd.startsWith("/")) {
      throw new AcpCoreError("INVALID_REQUEST", "cwd must be an absolute path");
    }
    const mcpServers = alphaEmptyArray(options.mcpServers, "MCP servers");
    const additionalDirectories = alphaEmptyArray(options.additionalDirectories, "additional directories");
    const job = this.#createJob(options.clientJobRef);
    job.phase = "BINDING";
    job.bindingOperation = "new";
    try {
      const result = validateNewSessionResult(
        await this.#request(
          AGENT_METHODS.session_new,
          {
            cwd: options.cwd,
            mcpServers,
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
          },
          job.jobId,
          this.#sessionStartTimeoutMs,
        ),
      );
      const provisionalOwner = this.#sessions.get(result.sessionId);
      if (provisionalOwner && provisionalOwner !== job.jobId) {
        const error = new AcpCoreError(
          "IDENTITY_COLLISION",
          "agent returned a sessionId already bound on this connection",
        );
        this.#fault(error.code, { message: error.message, method: AGENT_METHODS.session_new, jobId: job.jobId });
        throw error;
      }
      if (job.sessionId !== null && job.sessionId !== result.sessionId) {
        const error = new AcpCoreError(
          "IDENTITY_MISMATCH",
          "agent returned a different sessionId after a pre-bind control update",
        );
        this.#fault(error.code, { message: error.message, method: AGENT_METHODS.session_new, jobId: job.jobId });
        throw error;
      }
      job.sessionId = result.sessionId;
      this.#applyConfigResponse(job, result.configOptions);
      job.phase = "BOUND";
      this.#sessions.set(result.sessionId, job.jobId);
      this.#record(job, "SESSION_BOUND", { sessionId: result.sessionId });
      return publicJob(job);
    } catch (error) {
      this.#faultOnProtocolError(error, AGENT_METHODS.session_new, job.jobId);
      if (!job.terminal) {
        this.#setStop(job, error.code === "REQUEST_TIMEOUT" ? "DEADLINE_EXPIRED" : "PROTOCOL_VIOLATION");
        this.#settle(job, "FAILED", false, error.code ?? "SESSION_CREATE_FAILED");
      }
      throw error;
    }
  }

  async resumeSession(options) {
    this.#requireReady();
    if (this.#authenticating) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot resume a session during authentication");
    }
    this.#requireCapability("session.resume");
    if (!options || typeof options.sessionId !== "string" || options.sessionId.length === 0) {
      throw new AcpCoreError("INVALID_REQUEST", "sessionId is required");
    }
    if (this.#sessions.has(options.sessionId)) {
      throw new AcpCoreError("IDENTITY_COLLISION", "session is already bound on this connection");
    }
    if (typeof options.cwd !== "string" || !options.cwd.startsWith("/")) {
      throw new AcpCoreError("INVALID_REQUEST", "cwd must be an absolute path");
    }
    const mcpServers = alphaEmptyArray(options.mcpServers, "MCP servers");
    const additionalDirectories = alphaEmptyArray(options.additionalDirectories, "additional directories");
    const job = this.#createJob(options.clientJobRef);
    job.sessionId = options.sessionId;
    job.phase = "BINDING";
    job.bindingOperation = "resume";
    this.#sessions.set(options.sessionId, job.jobId);
    try {
      const result = validateResumeSessionResult(
        await this.#request(
          AGENT_METHODS.session_resume,
          {
            sessionId: options.sessionId,
            cwd: options.cwd,
            mcpServers,
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
          },
          job.jobId,
        ),
      );
      this.#applyConfigResponse(job, result.configOptions);
      job.phase = "BOUND";
      this.#sessions.set(options.sessionId, job.jobId);
      this.#record(job, "SESSION_RESUMED", { sessionId: options.sessionId });
      // Provider extensions are exposed only from the consumed resume result.
      const resumeCwd = result.cwd ?? result.workingDirectory ?? result.session?.cwd;
      return { ...publicJob(job), ...(typeof resumeCwd === "string" && resumeCwd.length > 0
        ? { resumeCwd } : {}) };
    } catch (error) {
      this.#faultOnProtocolError(error, AGENT_METHODS.session_resume, job.jobId);
      if (!job.terminal) {
        this.#setStop(job, error.code === "REQUEST_TIMEOUT" ? "DEADLINE_EXPIRED" : "PROTOCOL_VIOLATION");
        this.#settle(job, "FAILED", false, error.code ?? "SESSION_RESUME_FAILED");
      }
      // A failed binding must not leave the session id bound to a terminal
      // job on this connection; a later retry on the same core would hit
      // IDENTITY_COLLISION instead of attempting the resume again.
      if (this.#sessions.get(options.sessionId) === job.jobId) this.#sessions.delete(options.sessionId);
      throw error;
    }
  }

  // Load replays history via session/update before the response. Updates
  // arriving during BINDING are recorded as replay, never as budget-spending
  // turns.
  async loadSession(options) {
    this.#requireReady();
    if (this.#authenticating) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot load a session during authentication");
    }
    this.#requireCapability("session.load");
    if (!options || typeof options.sessionId !== "string" || options.sessionId.length === 0) {
      throw new AcpCoreError("INVALID_REQUEST", "sessionId is required");
    }
    if (this.#sessions.has(options.sessionId)) {
      throw new AcpCoreError("IDENTITY_COLLISION", "session is already bound on this connection");
    }
    if (typeof options.cwd !== "string" || !options.cwd.startsWith("/")) {
      throw new AcpCoreError("INVALID_REQUEST", "cwd must be an absolute path");
    }
    const mcpServers = alphaEmptyArray(options.mcpServers, "MCP servers");
    const additionalDirectories = alphaEmptyArray(options.additionalDirectories, "additional directories");
    const job = this.#createJob(options.clientJobRef);
    job.sessionId = options.sessionId;
    job.phase = "BINDING";
    job.bindingOperation = "load";
    this.#sessions.set(options.sessionId, job.jobId);
    try {
      const result = validateLoadSessionResult(
        await this.#request(
          AGENT_METHODS.session_load,
          {
            sessionId: options.sessionId,
            cwd: options.cwd,
            mcpServers,
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
          },
          job.jobId,
        ),
      );
      this.#applyConfigResponse(job, result.configOptions);
      job.phase = "BOUND";
      this.#sessions.set(options.sessionId, job.jobId);
      this.#record(job, "SESSION_LOADED", { sessionId: options.sessionId });
      return publicJob(job);
    } catch (error) {
      this.#faultOnProtocolError(error, AGENT_METHODS.session_load, job.jobId);
      if (!job.terminal) {
        this.#setStop(job, error.code === "REQUEST_TIMEOUT" ? "DEADLINE_EXPIRED" : "PROTOCOL_VIOLATION");
        this.#settle(job, "FAILED", false, error.code ?? "SESSION_LOAD_FAILED");
      }
      if (this.#sessions.get(options.sessionId) === job.jobId) this.#sessions.delete(options.sessionId);
      throw error;
    }
  }

  // Native history for this connection only. The caller supplies the exact
  // cwd filter; this core never guesses a scope from a previous session.
  async listSessions(options = {}) {
    this.#requireReady();
    if (this.#authenticating) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot list sessions during authentication");
    }
    this.#requireCapability("session.list");
    const cwd = options?.cwd ?? null;
    if (cwd !== null && (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length > 4096)) {
      throw new AcpCoreError("INVALID_REQUEST", "session/list cwd must be an absolute path");
    }
    const cursor = options?.cursor ?? null;
    if (cursor !== null && (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 2048)) {
      throw new AcpCoreError("INVALID_REQUEST", "session/list cursor must be a bounded non-empty string");
    }
    try {
      return validateListSessionsResult(
        await this.#request(AGENT_METHODS.session_list, {
          ...(cwd !== null ? { cwd } : {}),
          ...(cursor !== null ? { cursor } : {}),
        }, null),
      );
    } catch (error) {
      this.#faultOnProtocolError(error, AGENT_METHODS.session_list, null);
      throw error;
    }
  }

  // Fork binds a new job to the forked session on this connection. The source
  // sessionId is never rebound and no prompt is sent.
  async forkSession(options) {
    this.#requireReady();
    if (this.#authenticating) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot fork a session during authentication");
    }
    this.#requireCapability("session.fork");
    if (!options || typeof options.sessionId !== "string" || options.sessionId.length === 0 || options.sessionId.length > 512) {
      throw new AcpCoreError("INVALID_REQUEST", "sessionId is required");
    }
    if (typeof options.cwd !== "string" || !options.cwd.startsWith("/")) {
      throw new AcpCoreError("INVALID_REQUEST", "cwd must be an absolute path");
    }
    const mcpServers = alphaEmptyArray(options.mcpServers, "MCP servers");
    const additionalDirectories = alphaEmptyArray(options.additionalDirectories, "additional directories");
    const job = this.#createJob(options.clientJobRef);
    job.phase = "BINDING";
    job.bindingOperation = "fork";
    try {
      const result = validateForkSessionResult(
        await this.#request(SESSION_FORK_METHOD, {
          sessionId: options.sessionId,
          cwd: options.cwd,
          mcpServers,
          ...(additionalDirectories.length ? { additionalDirectories } : {}),
        }, job.jobId, this.#sessionStartTimeoutMs),
      );
      if (result.sessionId === options.sessionId) {
        const error = new AcpCoreError("IDENTITY_MISMATCH", "agent forked a session to its own sessionId");
        this.#fault(error.code, { message: error.message, method: SESSION_FORK_METHOD, jobId: job.jobId });
        throw error;
      }
      if (job.sessionId !== null && job.sessionId !== result.sessionId) {
        // A control update pre-bound this fork before its response. A
        // different response identity would otherwise leave both the
        // pre-bound and response sessionIds mapped to this job, so fail
        // closed and unwind both session states before faulting.
        const preboundSessionId = job.sessionId;
        if (this.#sessions.get(preboundSessionId) === job.jobId) this.#sessions.delete(preboundSessionId);
        if (this.#sessions.get(result.sessionId) === job.jobId) this.#sessions.delete(result.sessionId);
        job.sessionId = null;
        const error = new AcpCoreError("IDENTITY_MISMATCH", "agent returned a different sessionId after a pre-bind control update");
        this.#fault(error.code, { message: error.message, method: SESSION_FORK_METHOD, jobId: job.jobId });
        throw error;
      }
      const existing = this.#sessions.get(result.sessionId);
      if (existing && existing !== job.jobId) {
        const error = new AcpCoreError("IDENTITY_COLLISION", "agent returned a sessionId already bound on this connection");
        this.#fault(error.code, { message: error.message, method: SESSION_FORK_METHOD, jobId: job.jobId });
        throw error;
      }
      job.sessionId = result.sessionId;
      this.#applyConfigResponse(job, result.configOptions);
      job.phase = "BOUND";
      this.#sessions.set(result.sessionId, job.jobId);
      this.#record(job, "SESSION_FORKED", { sessionId: result.sessionId, forkedFromSessionId: options.sessionId });
      return { ...publicJob(job), forkedFromSessionId: options.sessionId };
    } catch (error) {
      this.#faultOnProtocolError(error, SESSION_FORK_METHOD, job.jobId);
      if (!job.terminal) {
        this.#setStop(job, error.code === "REQUEST_TIMEOUT" ? "DEADLINE_EXPIRED" : "PROTOCOL_VIOLATION");
        this.#settle(job, "FAILED", false, error.code ?? "SESSION_FORK_FAILED");
      }
      throw error;
    }
  }

  async setConfigOption(jobId, configId, value, { settleTimeoutMs = 0 } = {}) {
    this.#requireReady();
    if (!Number.isSafeInteger(settleTimeoutMs) || settleTimeoutMs < 0 || settleTimeoutMs > 1000) {
      throw new AcpCoreError("INVALID_REQUEST", "config echo settlement must be bounded to one second");
    }
    const job = this.#requireJob(jobId);
    if (job.phase !== "BOUND") {
      throw new AcpCoreError("INVALID_TRANSITION", `cannot configure job from ${job.phase}`);
    }
    if (typeof configId !== "string" || !configId || configId.length > 256) {
      throw new AcpCoreError("INVALID_REQUEST", "configId must be a bounded non-empty string");
    }
    const selected = job.configSelections.find((entry) => entry.id === configId);
    if (!selected || selected.type !== "select") {
      throw new AcpCoreError("CAPABILITY_DENIED", "select config option is not advertised by this session");
    }
    if (typeof value !== "string" || !value || value.length > 512) {
      throw new AcpCoreError("INVALID_REQUEST", "config value must be a bounded non-empty string");
    }
    if (!selected.options.some((choice) => choice.value === value)) {
      throw new AcpCoreError("CAPABILITY_DENIED", "config value is not advertised by this session");
    }
    job.phase = "CONFIGURING";
    try {
      const result = validateSetSessionConfigOptionResult(
        await this.#request(
          AGENT_METHODS.session_set_config_option,
          { sessionId: job.sessionId, configId, value },
          job.jobId,
        ),
      );
      const selections = sessionConfigSelections(result.configOptions);
      const responseConfirmed = selections.some((entry) => entry.id === configId && entry.type === "select" && entry.currentValue === value);
      this.#applyConfigResponse(job, result.configOptions);
      const confirmed = () => job.configSelections.some((entry) => entry.id === configId && entry.type === "select" && entry.currentValue === value);
      // Some adapters publish the live selection after the RPC response. Wait
      // on this same configuring job only; never restore an older response.
      const deadline = performance.now() + settleTimeoutMs;
      while (!confirmed() && performance.now() < deadline) {
        await new Promise(resolve => this.#clock.schedule(resolve, Math.min(25, deadline - performance.now())));
        this.#requireReady();
      }
      if (!confirmed()) {
        throw new AcpCoreError("IDENTITY_MISMATCH", responseConfirmed
          ? "a subsequent config update changed the requested config value"
          : "agent did not confirm the requested config value");
      }
      job.phase = "BOUND";
      this.#record(job, "CONFIG_SELECTED", { id: configId, value });
      return publicJob(job);
    } catch (error) {
      // A session-map miss must not look like a live per-option refusal. The
      // agent answered, but the session identity is gone: fault the connection
      // so createSession fails closed instead of restoring BOUND on a corpse.
      if (remoteSessionUnknown(error)) {
        const faultCode = "SESSION_UNKNOWN";
        this.#fault(faultCode, {
          message: error.message,
          method: AGENT_METHODS.session_set_config_option,
          jobId: job.jobId,
        });
        throw new AcpCoreError(faultCode, error.message, {
          remoteCode: Number.isSafeInteger(error.remoteCode) ? error.remoteCode : null,
          sessionKnown: false,
          failure: {
            code: faultCode,
            remoteCode: Number.isSafeInteger(error.remoteCode) ? error.remoteCode : null,
            method: AGENT_METHODS.session_set_config_option,
            sessionKnown: false,
            updatesObserved: job.updateCount,
            replaySafe: false,
          },
        });
      }
      if (error.code === "REMOTE_ERROR" && this.#state === "READY") {
        // The agent answered and refused this one option. Its session is
        // unchanged, so the job returns to BOUND and the connection stays up.
        job.phase = "BOUND";
        this.#record(job, "CONFIG_REJECTED", { id: configId, value });
        throw error;
      }
      this.#fault(error.code ?? "CONFIGURATION_FAILED", {
        message: error.message,
        method: AGENT_METHODS.session_set_config_option,
        jobId: job.jobId,
      });
      throw error;
    }
  }

  // Host-selected ACP extensions receive only the already-bound session ID.
  // Their result is private to the caller and is not recorded in job evidence.
  async readSessionExtension(jobId, method) {
    this.#requireReady();
    const job = this.#requireJob(jobId);
    if (!this.#sessionReadExtensions.has(method)) {
      throw new AcpCoreError("CAPABILITY_DENIED", "session extension was not enabled by the host");
    }
    if (job.phase !== "BOUND" || this.#sessions.get(job.sessionId) !== job.jobId) {
      throw new AcpCoreError("INVALID_TRANSITION", "session extension requires a bound idle job");
    }
    job.phase = "READING_EXTENSION";
    try {
      const result = await this.#request(method, { sessionId: job.sessionId }, job.jobId,
        this.#requestTimeoutMs, true);
      if (!isRecord(result) || this.#state !== "READY" || job.phase !== "READING_EXTENSION" ||
          this.#sessions.get(job.sessionId) !== job.jobId) {
        throw new AcpCoreError("MALFORMED_MESSAGE", "session extension result is invalid");
      }
      job.phase = "BOUND";
      return result;
    } catch (error) {
      if (error?.code === "REMOTE_ERROR" && this.#state === "READY" && !remoteSessionUnknown(error)) {
        job.phase = "BOUND";
        throw new AcpCoreError("REMOTE_ERROR", "session extension was rejected");
      }
      this.#fault(error?.code ?? "SESSION_EXTENSION_FAILED", { method, jobId: job.jobId,
        message: "session extension failed" });
      throw new AcpCoreError(error?.code ?? "SESSION_EXTENSION_FAILED", "session extension failed");
    }
  }

  // After a turn ended in a reconciled failure, refusal, cancellation or a
  // deadline the agent acknowledged, the agent-side session is still
  // consistent. Bind a new job to that live session so the child continues
  // without a new process; the failed turn's evidence stays retained.
  recoverSession(jobId, clientJobRef) {
    this.#requireReady();
    this.#requireCapability("session.prompt");
    const previous = this.#requireJob(jobId);
    if (previous.outputCallbacks.size > 0) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "turn output callbacks are still pending");
    }
    if (
      previous.phase !== "TERMINAL"
      || previous.released
      || previous.sessionId === null
      || !RECOVERABLE_REASONS.has(previous.terminal?.reason)
      || previous.cleanup.status !== "NOT_REQUIRED"
    ) {
      throw new AcpCoreError("INVALID_TRANSITION", "only a reconciled failed, refused or cancelled turn on a live session may recover it");
    }
    if (this.#sessions.get(previous.sessionId) !== previous.jobId) {
      throw new AcpCoreError("IDENTITY_MISMATCH", "session is not bound to the terminal turn");
    }
    if ([...this.#pending.values()].some((pending) => pending.jobId === previous.jobId)) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "terminal turn still owns an active request");
    }
    const next = this.#createJob(clientJobRef);
    next.sessionId = previous.sessionId;
    next.previousJobId = previous.jobId;
    next.configSelections = structuredClone(previous.configSelections);
    next.phase = "BOUND";
    previous.released = true;
    previous.releaseMode = "recovered";
    this.#sessions.set(next.sessionId, next.jobId);
    this.#record(previous, "SESSION_RECOVERED", { sessionId: previous.sessionId, jobId: next.jobId });
    this.#record(next, "SESSION_BOUND", { sessionId: next.sessionId });
    this.#pruneRetiredJobs();
    return publicJob(next);
  }

  continueSession(jobId, clientJobRef) {
    this.#requireReady();
    this.#requireCapability("session.prompt");
    const previous = this.#requireJob(jobId);
    if (previous.outputCallbacks.size > 0) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "turn output callbacks are still pending");
    }
    if (
      previous.phase !== "TERMINAL"
      || previous.released
      || previous.terminal?.outcome !== "SUCCEEDED"
      || previous.terminal?.completeness !== "COMPLETE"
      || previous.terminal?.stopReason !== "NORMAL_COMPLETION"
      || previous.terminal?.reason !== "END_TURN"
      || previous.terminal?.admissible !== true
      || previous.cleanup.status !== "NOT_REQUIRED"
    ) {
      throw new AcpCoreError("INVALID_TRANSITION", "only a complete successful turn may continue its live session");
    }
    if (this.#sessions.get(previous.sessionId) !== previous.jobId) {
      throw new AcpCoreError("IDENTITY_MISMATCH", "session is not bound to the completed turn");
    }
    if ([...this.#pending.values()].some((pending) => pending.jobId === previous.jobId)) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "completed turn still owns an active request");
    }
    const next = this.#createJob(clientJobRef);
    next.sessionId = previous.sessionId;
    next.previousJobId = previous.jobId;
    next.configSelections = structuredClone(previous.configSelections);
    next.phase = "BOUND";
    previous.released = true;
    previous.releaseMode = "continued";
    this.#sessions.set(next.sessionId, next.jobId);
    this.#record(previous, "SESSION_CONTINUED", { sessionId: previous.sessionId, jobId: next.jobId });
    this.#record(next, "SESSION_BOUND", { sessionId: next.sessionId });
    this.#pruneRetiredJobs();
    return publicJob(next);
  }

  // ACP v1 session/prompt is one turn per session job: there is no protocol
  // primitive for interleaving a second prompt into a running turn. The host
  // serializes same-child follow-ups and calls this method only for the
  // current exact bound job. A harness that genuinely supports in-flight
  // steering exposes it through the adapter seam, never by calling prompt
  // concurrently.
  async prompt(jobId, prompt, options) {
    this.#requireReady();
    this.#requireCapability("session.prompt");
    const job = this.#requireJob(jobId);
    if (job.phase !== "BOUND") {
      throw new AcpCoreError("INVALID_TRANSITION", `cannot prompt job from ${job.phase}`);
    }
    const requiredEffort = options?.expectedEffort;
    if (requiredEffort && !job.configSelections.some(option =>
      option.id === requiredEffort.id && option.currentValue === requiredEffort.value)) {
      throw new AcpCoreError("PROMPT_PRE_WRITE_REFUSED", "reasoning effort changed before prompt dispatch");
    }
    const content = promptContent(prompt);
    // Per-prompt opt-in for silent completion of exact /compact only.
    // Never fabricated provider text; the bypass is limited to the two
    // admission paths and still requires verified end_turn, output
    // persistence, clean evidence and no shutdown/cancel.
    const allowSilentCompact = options != null && typeof options === "object" && options.allowSilentCompact === true;
    job.silentCompact = Boolean(allowSilentCompact && isExactCompactPrompt(content));
    job.phase = "TURN_ACTIVE";
    this.#record(job, "PROMPT_STARTED", { contentBlocks: content.length });
    try {
      const result = validatePromptResult(
        await this.#request(
          AGENT_METHODS.session_prompt,
          { sessionId: job.sessionId, prompt: content },
          job.jobId,
          this.#promptRequestTimeoutMs,
        ),
      );
      const maySucceed = job.stopIntent === "NONE" && result.stopReason === "end_turn";
      if (maySucceed && !(this.#requireTextResponse && !job.textResponseObserved && !job.silentCompact)) {
        do {
          await this.#drainOutputCallbacks(job);
        } while (job.outputCallbacks.size > 0 && job.stopIntent === "NONE" && !job.terminal);
      }
      if (job.terminal) return structuredClone(job.terminal);
      if (job.outputCallbackFailure) {
        return this.#settle(job, "FAILED", false, "OUTPUT_PERSISTENCE_FAILED");
      }
      const terminal = this.#promptTerminal(job, result);
      return this.#settle(job, terminal.outcome, terminal.complete, terminal.reason);
    } catch (error) {
      if (error.code === "FRAME_TOO_LARGE" || error.code === "PROMPT_PRE_WRITE_REFUSED") {
        // Nothing reached the agent. The job is still bound and idle.
        job.phase = "BOUND";
        this.#record(job, "PROMPT_REJECTED", { code: error.code });
        throw error;
      }
      this.#faultOnProtocolError(error, AGENT_METHODS.session_prompt, job.jobId);
      if (!job.terminal) {
        this.#setStop(job, error.code === "REQUEST_TIMEOUT" ? "DEADLINE_EXPIRED" : "PROTOCOL_VIOLATION");
      }
      return this.#settle(job, "FAILED", false, error.code ?? "PROMPT_FAILED");
    } finally {
      // Finish requests already sent for this job before handing its session
      // to the next job. Each steer has its own bounded deadline.
      await Promise.allSettled(job.steeringRequests);
    }
  }

  registerCleanupObligation(jobId, scopeId) {
    const job = this.#requireJob(jobId);
    if (job.terminal) throw new AcpCoreError("STATE_CLOSED", "cannot add cleanup after terminal reconciliation");
    if (typeof scopeId !== "string" || scopeId.length === 0) {
      throw new AcpCoreError("INVALID_REQUEST", "cleanup scopeId must be a non-empty string");
    }
    const owner = this.#cleanupScopes.get(scopeId);
    if (owner && owner !== jobId) {
      throw new AcpCoreError("IDENTITY_COLLISION", "cleanup scopeId is already bound to another job");
    }
    if (job.cleanup.status !== "NOT_REQUIRED") {
      if (job.cleanup.scopeId === scopeId) return publicJob(job);
      throw new AcpCoreError("IDENTITY_COLLISION", "job already owns a different cleanup scope");
    }
    this.#cleanupScopes.set(scopeId, jobId);
    job.cleanup = { scopeId, status: "PENDING" };
    this.#record(job, "CLEANUP_REQUIRED", { scopeId });
    return publicJob(job);
  }

  attestCleanup(jobId, attestation) {
    const job = this.#requireJob(jobId);
    if (
      !isRecord(attestation)
      || typeof attestation.scopeId !== "string"
      || !new Set(["CONFIRMED_EMPTY", "UNPROVEN"]).has(attestation.status)
    ) {
      throw new AcpCoreError(
        "INVALID_REQUEST",
        "cleanup attestation requires scopeId and status CONFIRMED_EMPTY or UNPROVEN",
      );
    }
    if (job.cleanup.scopeId !== attestation.scopeId || this.#cleanupScopes.get(attestation.scopeId) !== jobId) {
      throw new AcpCoreError("IDENTITY_MISMATCH", "cleanup attestation does not belong to this job");
    }
    if (attestation.status === "CONFIRMED_EMPTY" && !job.terminal) {
      throw new AcpCoreError("INVALID_TRANSITION", "cleanup cannot be confirmed before terminal reconciliation");
    }
    if (job.cleanup.status === "CONFIRMED_EMPTY" && attestation.status !== "CONFIRMED_EMPTY") {
      throw new AcpCoreError("STATE_CLOSED", "confirmed cleanup evidence cannot be downgraded");
    }
    if (job.cleanup.status === attestation.status) return publicJob(job);
    job.cleanup = { scopeId: attestation.scopeId, status: attestation.status };
    this.#record(job, "CLEANUP_ATTESTED", attestation);
    this.#refreshTerminal(job);
    return publicJob(job);
  }

  cancel(jobId) {
    this.#requireReady();
    this.#requireCapability("session.cancel");
    const job = this.#requireJob(jobId);
    if (job.phase !== "TURN_ACTIVE") {
      throw new AcpCoreError("INVALID_TRANSITION", `cannot cancel job from ${job.phase}`);
    }
    this.#setStop(job, "CANCEL_REQUESTED");
    this.#record(job, "CANCEL_REQUESTED", {});
    try {
      const params = { sessionId: job.sessionId };
      validateAgentMethodParams(AGENT_METHODS.session_cancel, params);
      this.#send(rpcNotification(AGENT_METHODS.session_cancel, params));
    } catch (error) {
      this.#fault(error.code ?? "TRANSPORT_WRITE_FAILED", {
        message: error.message,
        method: AGENT_METHODS.session_cancel,
        jobId,
      });
      throw error;
    }
    // An agent that never answers a cancel would otherwise hold the turn until
    // its absolute deadline. The grace period now bounds the wait on its own;
    // the turn's idle and absolute timers no longer apply to a cancelled turn.
    for (const pending of this.#pending.values()) {
      if (pending.jobId === job.jobId && pending.method === AGENT_METHODS.session_prompt && pending.graceTimer == null) {
        if (pending.timer != null) this.#clock.cancel(pending.timer);
        if (pending.idleTimer != null) {
          this.#clock.cancel(pending.idleTimer);
          pending.idleTimer = null;
        }
        pending.graceTimer = this.#clock.schedule(() => pending.expire("cancel"), this.#promptCancelGraceMs);
      }
    }
    return publicJob(job);
  }

  turnControls(jobId) {
    const job = this.#jobs.get(jobId);
    const pending = this.#state === "READY" && job?.phase === "TURN_ACTIVE" &&
      job.stopIntent === "NONE" && [...this.#pending.values()].some(
        (request) => request.jobId === jobId && request.method === AGENT_METHODS.session_prompt);
    return {
      interrupt: pending && this.#effectiveCapabilities.has("session.cancel"),
      steer: pending && this.#steeringAdvertised,
    };
  }

  async steerPrompt(jobId, prompt) {
    if (!this.turnControls(jobId).steer) return { outcome: "noRunningTurn" };
    const job = this.#requireJob(jobId);
    const request = this.#request(STEERING_METHOD, {
      sessionId: job.sessionId,
      prompt: promptContent(prompt),
      _meta: { steering: { idleBehavior: "promptRequired" } },
    }, jobId);
    job.steeringRequests.add(request);
    let result;
    try {
      result = await request;
    } finally {
      job.steeringRequests.delete(request);
    }
    if (result?.outcome === "injected") return { outcome: "injected" };
    if (result?.outcome === "promptRequired" && result.reason === "noRunningTurn") {
      return { outcome: "noRunningTurn" };
    }
    throw new AcpCoreError("STEERING_UNCONFIRMED", "steering delivery could not be confirmed");
  }

  // Wait for already-accepted output callbacks without changing the terminal
  // result or granting release authority. Adapters can use this before their
  // normal release/shutdown checks, including after an unsuccessful turn.
  async waitForOutputCallbacks(jobId, { signal } = {}) {
    const job = this.#requireJob(jobId);
    if (job.phase !== "TERMINAL") {
      throw new AcpCoreError("INVALID_TRANSITION", "output callbacks can be drained only after a terminal turn");
    }
    if (signal != null && (typeof signal.addEventListener !== "function" ||
        typeof signal.removeEventListener !== "function" || typeof signal.aborted !== "boolean")) {
      throw new AcpCoreError("INVALID_REQUEST", "output callback wait requires an AbortSignal");
    }
    while (job.outputCallbacks.size > 0) {
      if (signal?.aborted) throw new AcpCoreError("OUTPUT_WAIT_ABORTED", "output callback wait was aborted");
      const wake = job.outputCallbackWake.promise;
      if (!signal) { await wake; continue; }
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = action => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          action();
        };
        const onAbort = () => finish(() => reject(new AcpCoreError("OUTPUT_WAIT_ABORTED", "output callback wait was aborted")));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        wake.then(() => finish(resolve), error => finish(() => reject(error)));
      });
    }
    return Object.freeze({ drained: true, persistenceFailed: job.outputCallbackFailure !== null });
  }

  async release(jobId) {
    const job = this.#requireJob(jobId);
    if (job.outputCallbacks.size > 0) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "turn output callbacks are still pending");
    }
    if (job.phase === "TERMINAL" && job.released && job.releaseMode === "connection-fault") {
      return publicJob(job);
    }
    this.#requireReady();
    if (job.phase === "BOUND") {
      this.#setStop(job, "CANCEL_REQUESTED");
      this.#record(job, "SESSION_CLOSED_UNPROMPTED", { sessionId: job.sessionId });
      this.#settle(job, "CANCELLED", true, "CLOSED_WITHOUT_PROMPT");
    }
    if (job.phase !== "TERMINAL") {
      throw new AcpCoreError("INVALID_TRANSITION", `cannot release job from ${job.phase}`);
    }
    if (job.released) return publicJob(job);
    if (this.#effectiveCapabilities.has("session.close")) {
      try {
        validateCloseSessionResult(
          await this.#request(AGENT_METHODS.session_close, { sessionId: job.sessionId }, job.jobId),
        );
      } catch (error) {
        this.#faultOnProtocolError(error, AGENT_METHODS.session_close, job.jobId);
        throw error;
      }
      job.releaseMode = "wire";
    } else {
      job.releaseMode = "local";
    }
    this.#sessions.delete(job.sessionId);
    job.released = true;
    this.#record(job, "SESSION_RELEASED", { sessionId: job.sessionId, mode: job.releaseMode });
    this.#pruneRetiredJobs();
    return publicJob(job);
  }

  observe(jobId) {
    return publicJob(this.#requireJob(jobId));
  }

  shutdown() {
    if (this.#state === "CLOSED") return;
    if (
      this.#state === "NEGOTIATING"
      || this.#pending.size > 0
      || [...this.#jobs.values()].some((job) => job.phase !== "TERMINAL")
    ) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot shut down while ACP operations are active");
    }
    if ([...this.#jobs.values()].some((job) => job.outputCallbacks.size > 0)) {
      throw new AcpCoreError("ACTIVE_REQUESTS", "cannot shut down while output callbacks are pending");
    }
    if ([...this.#jobs.values()].some((job) => job.sessionId && !job.released)) {
      throw new AcpCoreError("ACTIVE_SESSIONS", "release every session before shutdown");
    }
    try {
      this.#transport.close("core shutdown");
    } catch (error) {
      const failure = new AcpCoreError(
        "TRANSPORT_CLOSE_FAILED",
        error instanceof Error ? error.message : "transport close failed",
      );
      this.#fault(failure.code, { message: failure.message });
      throw failure;
    }
    this.#state = "CLOSED";
  }

  #createJob(clientJobRef) {
    const normalizedClientJobRef = clientJobReference(clientJobRef);
    const jobId = `${this.#coreInstanceId}:job-${this.#nextJobId++}`;
    const job = {
      jobId,
      clientJobRef: normalizedClientJobRef,
      sessionId: null,
      previousJobId: null,
      phase: "CREATED",
      stopIntent: "NONE",
      subsequentStops: [],
      events: [],
      // The diagnostic list may be compacted. Preserve every redacted
      // authority decision separately, in its original sequence.
      permissionDecisions: [],
      permissionDecisionsOmitted: 0,
      // A recent refused tool can be followed directly by an agent-cancelled
      // prompt. Clear this marker if the agent continues independent work.
      hostPermissionRefused: null,
      diagnosticRecordsCombined: 0,
      eventSeq: 0,
      updateCount: 0,
      updateBytes: 0,
      retainedUpdateCount: 0,
      retainedUpdateBytes: 0,
      updateSlots: new Set(),
      updateBound: null,
      lastUpdateStream: null,
      textResponseObserved: false,
      toolProgress: new Map(),
      activeToolCount: 0,
      limits: { maxEvents: this.#maxEventsPerJob, lifecycleReserve: 1, maxUpdates: MAX_UPDATES_PER_JOB,
        maxUpdateBytes: MAX_UPDATE_BYTES_PER_JOB, promptAbsoluteMs: this.#promptRequestTimeoutMs,
        promptIdleMs: this.#promptIdleTimeoutMs, promptToolIdleMs: this.#promptToolIdleTimeoutMs,
        sessionStartMs: this.#sessionStartTimeoutMs },
      terminal: null,
      cleanup: { scopeId: null, status: "NOT_REQUIRED" },
      configSelections: [],
      configUpdateRevision: 0,
      configResponseRevision: 0,
      released: false,
      releaseMode: null,
      promptResponseReceived: false,
      endTurnResponseReceived: false,
      postResponseCommandUpdates: 0,
      steeringRequests: new Set(),
      outputCallbacks: new Set(),
      outputCallbackFailure: null,
      outputCallbackWake: deferredSignal(),
      evidenceComplete: true,
      incompleteReason: null,
      strayUpdates: 0,
      postTerminalIgnored: 0,
    };
    this.#jobs.set(jobId, job);
    return job;
  }

  #ignore(kind) {
    this.#ignored[kind] += 1;
    const total = Object.values(this.#ignored).reduce((sum, count) => sum + count, 0);
    if (total > MAX_IGNORED_FRAMES) this.#fault("NOISE_BOUND_EXCEEDED", { reason: kind });
  }

  #reportUnexpectedOutput(reason, jobId) {
    if (!this.#onUnexpectedOutput) return;
    try {
      const result = this.#onUnexpectedOutput(Object.freeze({ reason, jobId }));
      if (result && typeof result.then === "function") Promise.resolve(result).catch(() => {
        this.#fault("OUTPUT_PERSISTENCE_FAILED", { jobId, reason: "unexpected-output-hold-unconfirmed" });
      });
    } catch {
      this.#fault("OUTPUT_PERSISTENCE_FAILED", { jobId, reason: "unexpected-output-hold-unconfirmed" });
    }
  }

  #fault(code, detail) {
    if (this.#state === "CLOSED" || this.#state === "FAULTED") return;
    this.#state = "FAULTED";
    const stopIntent = code === "TRANSPORT_LOST" || code === "TRANSPORT_WRITE_FAILED"
      ? "LOSS_DETECTED"
      : code === "REQUEST_TIMEOUT"
        ? "DEADLINE_EXPIRED"
        : "PROTOCOL_VIOLATION";
    const evidence = faultEvidence(detail);
    const closeCause = code === "TRANSPORT_LOST" && TRANSPORT_CLOSE_CAUSES.has(detail?.reason)
      ? detail.reason : null;
    const closeExit = closeCause === "process-exit"
      ? (Number.isInteger(detail?.code) && detail.code >= 0 && detail.code <= 255
        ? String(detail.code)
        : typeof detail?.signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(detail.signal)
          ? detail.signal : null)
      : null;
    for (const pending of this.#pending.values()) {
      if (pending.timer != null) this.#clock.cancel(pending.timer);
      if (pending.idleTimer != null) this.#clock.cancel(pending.idleTimer);
      if (pending.graceTimer != null) this.#clock.cancel(pending.graceTimer);
      this.#retireRequest(pending, "CONNECTION_FAULTED");
      pending.reject(new AcpCoreError(code, `ACP connection faulted: ${code}`));
    }
    this.#pending.clear();
    for (const job of this.#jobs.values()) {
      this.#wakeOutputCallbacks(job);
      if (!job.terminal) {
        this.#setStop(job, stopIntent);
        this.#record(job, "CONNECTION_FAULT", { code, ...evidence });
        // A deadline recorded before the fault keeps its own observation.
        job.failure ??= { code, method: typeof detail?.method === "string" ? detail.method : null,
          deadline: code === "REQUEST_TIMEOUT" ? detail?.reason ?? null : null,
          updatesObserved: job.updateCount, replaySafe: false,
          ...(closeCause ? { transportCause: closeCause } :
            typeof detail?.transportCause === "string" ? { transportCause: detail.transportCause } : {}),
          ...(closeExit ? { transportExit: closeExit } : {}),
          ...(detail?.exception ? { exception: detail.exception } : {}),
          ...(detail?.configurationMismatch ? { configurationMismatch: detail.configurationMismatch } : {}),
          ...(typeof detail?.validation?.definition === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(detail.validation.definition) &&
              typeof detail.validation.path === 'string' && detail.validation.path.length <= 512 &&
              /^\$(?:\.[A-Za-z0-9_]+|\[\d+\])*$/.test(detail.validation.path)
            ? { validation: { definition: detail.validation.definition, path: detail.validation.path } } : {}) };
        this.#settle(job, "FAILED", false, code);
      }
      if (job.sessionId && !job.released) {
        this.#sessions.delete(job.sessionId);
        job.released = true;
        job.releaseMode = "connection-fault";
        this.#record(job, "SESSION_ABANDONED", { sessionId: job.sessionId, code });
      }
    }
    try {
      this.#transport.close(code);
    } catch {
      // The connection is already faulted and every live job is inadmissible.
    }
  }

  #receive(rawFrame) {
    if (this.#state === "FAULTED" || this.#state === "CLOSED") return;
    try {
      if (!isRecord(rawFrame) || rawFrame.jsonrpc !== "2.0") {
        // JSON on stdout that is not JSON-RPC (a structured logger, for
        // example). It cannot be a peer message; skip it, bounded.
        this.#ignore("nonJsonRpc");
        return;
      }
      const frame = validateEnvelope(rawFrame);
      if (typeof frame.method === "string") {
        this.#receiveMethod(frame);
        return;
      }
      this.#receiveResponse(frame);
    } catch (error) {
      // Name only our source location and standard error type, never provider
      // text, paths, input values or the rest of an exception stack.
      const site = /\b(core|protocol-v1|schema-v1-validator|host-claude-adapter|host-subscription-profile-controller|native-qualification-evidence)\.mjs:(\d{1,6}):\d{1,6}\b/.exec(error?.stack ?? '');
      const exception = site ? { type: ['Error', 'TypeError', 'RangeError', 'AcpProtocolError', 'AcpCoreError', 'AcpEvidenceError'].includes(error?.name) ? error.name : 'other',
        source: site[1] + '.mjs', line: Number(site[2]) } : null;
      const publicChoices = new Set(['default', 'low', 'medium', 'high', 'xhigh', 'max', 'auto', 'plan', 'acceptEdits', 'bypassPermissions', 'dontAsk',
        'haiku', 'sonnet', 'fable', 'opus', 'claude-fable-5-1']);
      const choiceClass = value => publicChoices.has(value) || typeof value === 'string' && value.length <= 128 &&
        /^claude-(?:haiku|sonnet|fable|opus)-\d+(?:-\d+){0,4}(?:\[(?:1m|2m)\])?$/.test(value) ? value : 'other';
      const options = rawFrame?.params?.update?.configOptions;
      const invalid = rawFrame?.params?.update?.sessionUpdate === 'config_option_update' && Array.isArray(options)
        ? options.slice(0, 128).find(option => option?.type === 'select' && Array.isArray(option.options) &&
          !option.options.some(choice => choice?.value === option.currentValue || Array.isArray(choice?.options) &&
            choice.options.some(item => item?.value === option.currentValue))) : null;
      const configurationMismatch = invalid ? { option: ['model', 'effort', 'mode', 'reasoning_effort'].includes(invalid.id) ? invalid.id : 'other',
        selected: choiceClass(invalid.currentValue), advertised: invalid.options.slice(0, 16).flatMap(choice =>
          Array.isArray(choice?.options) ? choice.options.slice(0, 16).map(item => choiceClass(item?.value)) : [choiceClass(choice?.value)]).slice(0, 16) } : null;
      this.#fault(error.code ?? "MALFORMED_MESSAGE", { message: error.message, validation: error.validation,
        ...(exception ? { exception } : {}),
        ...(configurationMismatch ? { configurationMismatch } : {}),
        method: Object.values(CLIENT_METHODS).includes(rawFrame?.method) ? rawFrame.method : null });
    }
  }

  #receiveMethod(frame) {
    if (frame.method === CLIENT_METHODS.session_update) {
      if (Object.hasOwn(frame, "id")) {
        throw new AcpProtocolError("MALFORMED_MESSAGE", "session/update must be an ACP notification without an id");
      }
      const params = validateSessionUpdate(frame.params);
      let jobId = this.#sessions.get(params.sessionId);
      if (!jobId && BOUND_SESSION_UPDATE_TYPES.has(params.update.sessionUpdate)) {
        const candidates = [...this.#jobs.values()].filter(
          (job) => job.phase === "BINDING" && job.sessionId === null,
        );
        if (candidates.length === 1) {
          const [job] = candidates;
          job.sessionId = params.sessionId;
          this.#sessions.set(params.sessionId, job.jobId);
          this.#record(job, "SESSION_PREBOUND", { sessionId: params.sessionId });
          jobId = job.jobId;
        }
      }
      if (!jobId) {
        // An agent-internal or sub-agent session this connection never bound.
        // Not ours to deliver; skip it, bounded.
        this.#ignore("unknownSessionUpdates");
        return;
      }
      const job = this.#requireJob(jobId);
      // The prompt response is the protocol boundary even while persistence
      // callbacks are draining and the local terminal record is not yet set.
      if (job.terminal || job.promptResponseReceived) {
        // Commands describe the live session. The opt-in observer never
        // writes to the settled turn's evidence or output callbacks.
        if (params.update.sessionUpdate === "available_commands_update" &&
            this.#onPostResponseAvailableCommands && job.endTurnResponseReceived &&
            job.postResponseCommandUpdates < MAX_UPDATES_PER_JOB &&
            this.#state === "READY" && !job.released && job.sessionId === params.sessionId &&
            job.cleanup.status === "NOT_REQUIRED" && job.evidenceComplete && !job.outputCallbackFailure &&
            (job.terminal === null ? job.stopIntent === "NONE" : job.terminal.admissible === true)) {
          job.postResponseCommandUpdates += 1;
          try {
            this.#onPostResponseAvailableCommands(params.update, Object.freeze({
              jobId: job.jobId, sessionId: job.sessionId,
            }));
          } catch { /* Menu state never disturbs the turn. */ }
          return;
        }
        if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content?.type === "text"
          && typeof params.update.content.text === "string" && params.update.content.text.length > 0
          && (this.#onUnexpectedOutput || params.update.content.text.trim().length > 0)) {
          // Reply text after the turn ended is content the caller never saw.
          this.#record(job, "POST_TERMINAL_UPDATE_REJECTED", params.update);
          job.evidenceComplete = false;
          job.incompleteReason = "POST_TERMINAL_UPDATE";
          this.#refreshTerminal(job);
          this.#reportUnexpectedOutput("POST_TERMINAL_OUTPUT", job.jobId);
          return;
        }
        // A trailing tool status, usage report or thought after the result
        // frame loses nothing. Count it without touching the terminal record.
        job.postTerminalIgnored += 1;
        this.#ignore("postTerminalUpdates");
        return;
      }
      if (
        job.phase !== "TURN_ACTIVE"
        && !(job.phase === "BOUND" && BOUND_SESSION_UPDATE_TYPES.has(params.update.sessionUpdate))
        && !(job.phase === "CONFIGURING" && BOUND_SESSION_UPDATE_TYPES.has(params.update.sessionUpdate))
        && !(job.phase === "READING_EXTENSION" && BOUND_SESSION_UPDATE_TYPES.has(params.update.sessionUpdate))
        && !(job.phase === "BINDING" && BOUND_SESSION_UPDATE_TYPES.has(params.update.sessionUpdate))
      ) {
        // Content outside an active turn: typically the tail of a turn whose
        // session already continued into this job. It belongs to no active
        // prompt, so it is counted and never delivered — except during a
        // load BINDING, where full-history replay is expected and must not
        // consume the stray-noise bound.
        if (job.phase === "BINDING" && job.bindingOperation === "load") {
          job.replayIgnored = (job.replayIgnored ?? 0) + 1;
          // Long legitimate replay is expected, but an unbounded BINDING
          // stream is not noise: fault explicitly at the same generous
          // per-job update bound instead of only timing out.
          if (job.replayIgnored > MAX_UPDATES_PER_JOB) {
            job.evidenceComplete = false;
            job.incompleteReason = "REPLAY_BOUND_EXCEEDED";
            this.#fault("REPLAY_BOUND_EXCEEDED", { jobId: job.jobId, replayIgnored: job.replayIgnored });
          }
          return;
        }
        job.strayUpdates += 1;
        this.#ignore("strayUpdates");
        if (job.previousJobId && params.update.sessionUpdate === "agent_message_chunk" &&
            params.update.content?.type === "text" && typeof params.update.content.text === "string" &&
            params.update.content.text.length > 0) {
          this.#reportUnexpectedOutput("BETWEEN_TURNS_OUTPUT", job.previousJobId);
        }
        return;
      }
      this.#acceptSessionUpdate(job, params.update);
      return;
    }

    if (frame.method === CLIENT_METHODS.session_request_permission && Object.hasOwn(frame, "id")) {
      if (frame.id === null) throw new AcpProtocolError("MALFORMED_MESSAGE", "permission request id cannot be null");
      const permission = validatePermissionRequest(frame.params);
      const sessionId = permission.sessionId;
      const jobId = typeof sessionId === "string" ? this.#sessions.get(sessionId) : null;
      const job = jobId ? this.#requireJob(jobId) : null;
      // A refusal the host sends during an active, uncancelled turn is the
      // host's own decision. Record that fact before answering: an agent may
      // answer the refusal with a cancelled prompt, and that cancellation is
      // solicited by this host rather than unsolicited by the agent.
      const hostRefusal = job?.phase === "TURN_ACTIVE" && job.stopIntent === "NONE" &&
        !job.promptResponseReceived;
      // An option ID is the entire wire choice. If two options share it, a
      // selected allow_once or reject_once could be interpreted as a standing
      // grant instead. Do not ask a policy to choose from ambiguous input.
      const optionIds = permission.options.map(option => option.optionId);
      if (optionIds.length > 32 || optionIds.some(id => typeof id !== "string" || !id.trim() ||
          id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) || new Set(optionIds).size !== optionIds.length) {
        if (job) {
          if (hostRefusal) job.hostPermissionRefused = permission.toolCall?.toolCallId ?? null;
          this.#record(job, "PERMISSION_DENIED", { sessionId });
        }
        this.#send(rpcResult(frame.id, { outcome: { outcome: "cancelled" } }));
        return;
      }
      let optionId = null;
      if (job?.phase === "TURN_ACTIVE" && !job.promptResponseReceived && this.#permissionDecision !== null) {
        try {
          const selected = this.#permissionDecision(structuredClone(permission),
            publicJob(job, { includePermissionDecisions: false }));
          const exact = permission.options.filter((option) =>
            option.optionId === selected && option.kind === "allow_once");
          if (typeof selected === "string" && exact.length === 1) optionId = selected;
        } catch {}
      }
      if (optionId !== null) {
        job.hostPermissionRefused = null;
        if (!this.#record(job, "PERMISSION_ALLOWED_ONCE", { sessionId })) {
          this.#send(rpcResult(frame.id, { outcome: { outcome: "cancelled" } }));
          this.#fault("EVIDENCE_BOUND_EXCEEDED", { jobId: job.jobId });
          return;
        }
        this.#send(rpcResult(frame.id, { outcome: { outcome: "selected", optionId } }));
        return;
      }
      if (job) {
        if (hostRefusal) job.hostPermissionRefused = permission.toolCall?.toolCallId ?? null;
        this.#record(job, "PERMISSION_DENIED", { sessionId });
      }
      // ACP defines a `cancelled` permission outcome as a cancelled prompt
      // turn, so agents stopped the whole turn whenever a tool was refused.
      // During an active turn the host did not cancel, refuse with the
      // agent's exact reject_once option so the turn continues without it.
      const rejectOnce = job?.phase === "TURN_ACTIVE" && job.stopIntent === "NONE"
        ? permission.options.filter((option) => option.kind === "reject_once") : [];
      this.#send(rpcResult(frame.id, { outcome: rejectOnce.length === 1
        ? { outcome: "selected", optionId: rejectOnce[0].optionId } : { outcome: "cancelled" } }));
      return;
    }

    if (Object.hasOwn(frame, "id")) {
      this.#send(rpcError(frame.id, -32601, "Method not found"));
      return;
    }
    // An agent-private or newer-protocol notification. It carries no session
    // state this core owns; skip it, bounded, instead of ending the connection.
    this.#ignore("notifications");
  }

  #receiveResponse(frame) {
    const key = requestKey(frame.id);
    const pending = this.#pending.get(key);
    if (!pending) {
      const tombstone = this.#tombstones.get(key);
      if (!tombstone) {
        throw new AcpProtocolError("UNKNOWN_RESPONSE", `response id is not pending: ${String(frame.id)}`);
      }
      const retiredJob = this.#jobs.get(tombstone.jobId);
      if (retiredJob) {
        this.#record(retiredJob, "LATE_RESPONSE_REJECTED", {
          requestId: frame.id,
          retirement: tombstone.retirement,
        });
      }
      return;
    }
    this.#pending.delete(key);
    if (pending.timer != null) this.#clock.cancel(pending.timer);
    if (pending.idleTimer != null) this.#clock.cancel(pending.idleTimer);
    if (pending.graceTimer != null) this.#clock.cancel(pending.graceTimer);
    this.#retireRequest(pending, "ANSWERED");
    if (pending.method === AGENT_METHODS.session_prompt) {
      const job = this.#jobs.get(pending.jobId);
      if (job) {
        job.promptResponseReceived = true;
        this.#reportOpenCodeRetry(job, null);
      }
    }
    this.#observePromptResponse(pending, frame);
    if (Object.hasOwn(frame, "error")) {
      const code = isRecord(frame.error) ? frame.error.code : "UNKNOWN";
      const message = isRecord(frame.error) ? frame.error.message : "malformed JSON-RPC error";
      // Explicit provider usage-limit evidence stated in the envelope's own
      // message is validated and bounded at this wire boundary. The
      // constructed notice is the only provider-derived text that may cross
      // it into the failure envelope; free-form message text stays out.
      const usageLimit = claudeUsageLimitNotice(typeof message === "string" ? message : null);
      const job = this.#jobs.get(pending.jobId);
      if (pending.method === AGENT_METHODS.session_prompt && job?.phase === "TURN_ACTIVE" && !job.terminal) {
        const data = isRecord(frame.error.data) ? frame.error.data : {};
        // Capture before promise rejection: a queued transport fault can settle
        // the job before its catch runs. Earlier timeout/fault evidence wins.
        job.failure ??= { code: "REMOTE_ERROR",
          remoteCode: Number.isSafeInteger(code) && code >= -2147483648 && code <= 2147483647 ? code : null,
          method: pending.method,
          updatesObserved: job.updateCount,
          replaySafe: false,
          ...(this.#onOpenCodeRetry && Number.isInteger(data.status) && data.status >= 100 && data.status <= 599
            ? { status: data.status } : {}),
          ...(this.#onOpenCodeRetry && Number.isSafeInteger(data.retryAfterMs) && data.retryAfterMs >= 0
            ? { retryAfterMs: data.retryAfterMs } : {}),
          messageClass: Object.hasOwn(data, "reasonCode") && isMuseApprovalRejectCode(data.reasonCode) ? data.reasonCode : null,
          ...(Object.hasOwn(data, "reasonCode") && Object.hasOwn(data, "reasonDetail") &&
            isMuseApprovalRejectDetail(data.reasonCode, data.reasonDetail) ? { reasonDetail: data.reasonDetail } : {}),
          completion: Object.hasOwn(data, "completion") && ["failed", "unproved"].includes(data.completion) ? data.completion : null,
          sessionRetained: Object.hasOwn(data, "sessionRetained") && typeof data.sessionRetained === "boolean" ? data.sessionRetained : null,
          // Typed, bounded notice evidence captured at the wire boundary so
          // the terminal can carry it to the host without another text scrape.
          ...(usageLimit ? { claudeUsageLimit: usageLimit } : {}) };
      }
      const remoteCode = Number.isSafeInteger(code) && code >= -2147483648 && code <= 2147483647 ? code : null;
      const sessionKnown = isRecord(frame.error.data) && frame.error.data.sessionKnown === false ? false : null;
      pending.reject(new AcpCoreError("REMOTE_ERROR", `${pending.method} failed (${String(code)}): ${String(message)}`, {
        remoteCode,
        ...(sessionKnown === false ? { sessionKnown: false } : {}),
        // Bounded shape for host diagnostics. Free-form provider text stays
        // out; validated usage-limit notice evidence is the one exception.
        failure: {
          code: "REMOTE_ERROR",
          remoteCode,
          method: pending.method,
          sessionKnown,
          replaySafe: false,
          ...(usageLimit ? { claudeUsageLimit: usageLimit } : {}),
        },
      }));
      return;
    }
    if ([AGENT_METHODS.session_new, AGENT_METHODS.session_resume, AGENT_METHODS.session_load,
      AGENT_METHODS.session_set_config_option].includes(pending.method)) {
      const job = this.#jobs.get(pending.jobId);
      if (job) job.configResponseRevision = job.configUpdateRevision;
    }
    pending.resolve(frame.result);
  }

  #observePromptResponse(pending, frame) {
    if (pending.method !== AGENT_METHODS.session_prompt ||
        (!this.#onPromptResponse && !this.#onPostResponseAvailableCommands)) return;
    const job = this.#jobs.get(pending.jobId);
    const hasError = Object.hasOwn(frame, "error");
    let wireStopReason = null;
    if (!hasError) {
      try {
        wireStopReason = validatePromptResult(frame.result).stopReason;
      } catch {
        // The prompt path will reject the malformed result. A malformed frame
        // cannot become a positive response observation.
        return;
      }
    }
    if (job && this.#onPostResponseAvailableCommands) {
      job.endTurnResponseReceived = wireStopReason === "end_turn";
    }
    if (!this.#onPromptResponse) return;
    const errorCode = hasError && isRecord(frame.error) &&
      Number.isSafeInteger(frame.error.code) ? frame.error.code : null;
    try {
      this.#onPromptResponse(Object.freeze({
        schemaVersion: 1,
        requestId: frame.id,
        jobId: pending.jobId,
        sessionId: job?.sessionId ?? null,
        responseKind: hasError ? "error" : "result",
        wireStopReason,
        errorCode,
      }));
    } catch {
      // This callback is evidence-only. If it fails, the response is still
      // delivered to the protocol, but the owning terminal must not remain
      // admissible as if the host had observed a binding.
      if (job) {
        job.evidenceComplete = false;
        job.incompleteReason = "PROMPT_RESPONSE_OBSERVER_FAILED";
      }
    }
  }

  #applyConfigResponse(job, configOptions) {
    // Receiving a response resolves a promise; its continuation runs later.
    // A config update received in between is newer and must survive that
    // continuation. Updates received before the response are superseded by it.
    const selections = sessionConfigSelections(configOptions);
    if (job.configUpdateRevision === job.configResponseRevision) job.configSelections = selections;
  }

  #record(job, type, value, allowedStrings = []) {
    // A completed turn may fill its evidence budget exactly. Its one final
    // release/continuation/abandonment record must not invalidate that complete
    // result. These transitions are mutually exclusive and idempotent; no
    // provider update can consume this single reserved lifecycle slot.
    const lifecycleSlot = job.phase === "TERMINAL"
      && (type === "SESSION_CONTINUED" || type === "SESSION_RELEASED" || type === "SESSION_ABANDONED");
    const limit = this.#maxEventsPerJob + (lifecycleSlot ? 1 : 0);
    if (job.events.length >= limit && this.#compactDiagnosticEvents) {
      const result = compactDiagnosticEvents(job.events);
      if (result.compacted > 0) {
        job.events = result.events;
        job.diagnosticRecordsCombined += result.compacted;
      }
    }
    const permissionDecision = type === "PERMISSION_ALLOWED_ONCE" || type === "PERMISSION_DENIED";
    if (job.events.length >= limit ||
        permissionDecision && job.permissionDecisions.length >= MAX_PERMISSION_DECISIONS_PER_JOB) {
      if (permissionDecision) job.permissionDecisionsOmitted += 1;
      this.#setStop(job, "EVIDENCE_BOUND_EXCEEDED");
      job.evidenceComplete = false;
      job.incompleteReason = "EVIDENCE_BOUND_EXCEEDED";
      this.#refreshTerminal(job);
      return null;
    }
    job.eventSeq += 1;
    const event = Object.freeze({
      seq: job.eventSeq,
      type,
      evidence: normalizeEvidence(value, { allowedKeys: SAFE_EVIDENCE_KEYS, allowedStrings }),
    });
    job.events.push(event);
    if (permissionDecision) job.permissionDecisions.push(event);
    return event;
  }

  #acceptSessionUpdate(job, update) {
    if (job.hostPermissionRefused !== null) {
      const type = update.sessionUpdate;
      const continuedText = (type === "agent_message_chunk" || type === "agent_thought_chunk") &&
        update.content?.type === "text" && typeof update.content.text === "string" && update.content.text.length > 0;
      const continuedTool = (type === "tool_call" || type === "tool_call_update") &&
        (update.toolCallId !== job.hostPermissionRefused ||
          (type === "tool_call_update" && ["pending", "in_progress", "completed"].includes(update.status)));
      if (continuedText || continuedTool) job.hostPermissionRefused = null;
    }
    // Every notification is still validated and delivered in full. The bounds
    // charge what is retained: tool output is not charged, and a text stream,
    // tool call or usage report counts once rather than once per notification.
    // Every notification still adds bytes, so a flood stays finite.
    const shape = streamShape(update);
    const merge = shape !== null && shape === job.lastUpdateStream;
    const bytes = merge ? streamBytes(update) : Buffer.byteLength(JSON.stringify(update));
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" &&
        typeof update.content.text === "string" && update.content.text.trim()) job.textResponseObserved = true;
    const retained = retainedSessionUpdate(update).update;
    const slot = replaceableSlot(retained, job.jobId);
    const repeated = slot !== null && job.updateSlots.has(slot);
    if (slot !== null) job.updateSlots.add(slot);
    job.updateCount += 1;
    job.updateBytes += bytes;
    job.retainedUpdateBytes += retained === update ? bytes : Buffer.byteLength(JSON.stringify(retained));
    if (!merge && !repeated) job.retainedUpdateCount += 1;
    // A repeated slot update is an event of its own, so it ends a text run just as a new one does.
    if (!merge) job.lastUpdateStream = shape;
    const exceeded = job.retainedUpdateCount > MAX_UPDATES_PER_JOB ? "count"
      : job.retainedUpdateBytes > MAX_UPDATE_BYTES_PER_JOB ? "bytes" : null;
    if (exceeded !== null) {
      job.updateBound = exceeded;
      job.evidenceComplete = false;
      job.incompleteReason = "UPDATE_BOUND_EXCEEDED";
      this.#fault("UPDATE_BOUND_EXCEEDED", { jobId: job.jobId });
      return;
    }
    if (update.sessionUpdate === "config_option_update") {
      job.configSelections = sessionConfigSelections(update.configOptions, { observedModel: true });
      job.configUpdateRevision += 1;
    }
    const allowedStrings = [update.sessionUpdate];
    if (isRecord(update.content) && typeof update.content.type === "string") {
      allowedStrings.push(update.content.type);
    }
    const stream = TEXT_STREAM_TYPES.has(update.sessionUpdate) && update.content?.type === "text";
    const previous = job.events.at(-1);
    const adjacent = stream && previous?.type === "SESSION_UPDATE"
      && previous.stream?.kind === update.sessionUpdate;
    let event;
    if (stream) {
      const evidence = normalizeEvidence(update, { allowedKeys: SAFE_EVIDENCE_KEYS, allowedStrings });
      const encoded = JSON.stringify(evidence);
      const prior = adjacent ? previous.stream : null;
      const digest = createHash("sha256").update(prior?.digest ?? "")
        .update(`${Buffer.byteLength(encoded)}:`).update(encoded).digest("hex");
      if (adjacent) {
        job.eventSeq += 1;
        event = { seq: job.eventSeq, type: "SESSION_UPDATE", evidence };
      } else {
        event = this.#record(job, "SESSION_UPDATE", update, allowedStrings);
      }
      if (event) {
        event = Object.freeze({ ...event, stream: Object.freeze({ kind: update.sessionUpdate,
          count: (prior?.count ?? 0) + 1, bytes: (prior?.bytes ?? 0) + bytes,
          firstSeq: prior?.firstSeq ?? event.seq, lastSeq: event.seq, digest }) });
        job.events[job.events.length - 1] = event;
      }
    } else {
      event = this.#record(job, "SESSION_UPDATE", update, allowedStrings);
    }
    if (!event) {
      this.#fault("EVIDENCE_BOUND_EXCEEDED", { jobId: job.jobId });
      return;
    }
    if (this.#onOpenCodeRetry && job.phase === "TURN_ACTIVE" && !job.promptResponseReceived &&
        update.sessionUpdate === "session_info_update") {
      const retry = update._meta?.["opencode/retry"];
      if (retry === null) this.#reportOpenCodeRetry(job, null);
      else if (isRecord(retry) && Number.isSafeInteger(retry.attempt) && retry.attempt > 0) {
        const deadline = typeof retry.nextRetryAt === "string" && retry.nextRetryAt.length <= 35 &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(retry.nextRetryAt)
          ? Date.parse(retry.nextRetryAt) : NaN;
        this.#reportOpenCodeRetry(job, { attempt: retry.attempt,
          nextRetryAt: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null });
      }
    }
    this.#observePromptProgress(job, update);
    if (this.#onSessionUpdate) {
      let persistence;
      try {
        persistence = this.#onSessionUpdate(structuredClone(update), Object.freeze({
          eventSeq: event.seq, jobId: job.jobId, sessionId: job.sessionId,
          phase: job.phase, stopIntent: job.stopIntent,
        }));
      } catch (error) {
        if (error?.bound === "count" || error?.bound === "bytes") job.updateBound = error.bound;
        throw error;
      }
      this.#trackOutputCallback(job, persistence);
    }
  }

  #reportOpenCodeRetry(job, retry) {
    if (!this.#onOpenCodeRetry || (retry === null && !job.openCodeRetryActive)) return;
    job.openCodeRetryActive = retry !== null;
    try { this.#onOpenCodeRetry(retry, job.jobId); }
    catch { /* Activity observation cannot change prompt delivery or settlement. */ }
  }

  async #drainOutputCallbacks(job) {
    // A callback promise is an ordering acknowledgment from this core's
    // consumer. It is not proof of fsync, complete writer scope or release.
    while (job.outputCallbacks.size > 0 && job.stopIntent === "NONE" &&
           (!job.terminal || job.terminal.outcome === "SUCCEEDED")) {
      await job.outputCallbackWake.promise;
    }
  }

  #wakeOutputCallbacks(job) {
    const previous = job.outputCallbackWake;
    job.outputCallbackWake = deferredSignal();
    previous.resolve();
  }

  #trackOutputCallback(job, persistence) {
    if (!persistence || typeof persistence.then !== "function") return;
    const entry = {};
    job.outputCallbacks.add(entry);
    Promise.resolve(persistence).then(
      () => { job.outputCallbacks.delete(entry); this.#wakeOutputCallbacks(job); },
      (error) => {
        job.outputCallbacks.delete(entry);
        this.#outputCallbackFailed(job, error);
        this.#wakeOutputCallbacks(job);
      },
    );
  }

  #outputCallbackFailed(job, error) {
    const message = error instanceof Error ? error.message : "output persistence failed";
    job.outputCallbackFailure ??= { code: "OUTPUT_PERSISTENCE_FAILED", message };
    if (job.terminal?.outcome === "SUCCEEDED") {
      job.updateSlots.clear();
      job.terminal = Object.freeze({
        ...job.terminal,
        outcome: "FAILED",
        completeness: "INCOMPLETE",
        reason: "OUTPUT_PERSISTENCE_FAILED",
        admissible: false,
      });
    }
    this.#fault("OUTPUT_PERSISTENCE_FAILED", { jobId: job.jobId, message });
  }

  #observePromptProgress(job, update) {
    if (job.phase !== "TURN_ACTIVE" || this.#promptIdleTimeoutMs === null) return;
    let progressed = TEXT_STREAM_TYPES.has(update.sessionUpdate)
      && update.content?.type === "text" && update.content.text.trim().length > 0;
    if (update.sessionUpdate === "plan") progressed = true;
    if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) {
      // Track state transitions and streamed tool output, not repeated status,
      // titles or bare keepalives.
      const prior = job.toolProgress.get(update.toolCallId);
      const streamed = TOOL_PROGRESS_KEYS.some((key) => update[key] !== undefined);
      progressed = streamed;
      if (update.status) {
        // The update count and byte budgets already bound distinct tool IDs.
        // Keeping their latest states avoids mistaking a duplicate completion
        // for progress or losing an active tool when diagnostic events compact.
        progressed = streamed || prior !== update.status;
        if ((prior === "in_progress") !== (update.status === "in_progress"))
          job.activeToolCount += update.status === "in_progress" ? 1 : -1;
        job.toolProgress.set(update.toolCallId, update.status);
      }
    }
    if (!progressed) return;
    for (const pending of this.#pending.values()) {
      if (pending.jobId !== job.jobId || pending.method !== AGENT_METHODS.session_prompt) continue;
      // Once the deadline has fired the turn is being cancelled; late progress
      // does not reopen its idle allowance.
      if (pending.graceTimer != null) continue;
      if (pending.idleTimer != null) this.#clock.cancel(pending.idleTimer);
      const activeTool = job.activeToolCount > 0;
      pending.idleTimer = this.#clock.schedule(() => pending.expire("idle"),
        activeTool ? this.#promptToolIdleTimeoutMs : this.#promptIdleTimeoutMs);
    }
  }

  #refreshTerminal(job) {
    if (!job.terminal) return;
    const complete = job.terminal.completeness === "COMPLETE" && job.evidenceComplete;
    const cleanup = job.cleanup.status === "PENDING" ? "UNPROVEN" : job.cleanup.status;
    job.updateSlots.clear();
    job.terminal = Object.freeze({
      ...job.terminal,
      completeness: complete ? "COMPLETE" : "INCOMPLETE",
      cleanup,
      reason: job.evidenceComplete ? job.terminal.reason : job.incompleteReason ?? "INCOMPLETE_EVIDENCE",
      admissible: job.terminal.outcome === "SUCCEEDED" && complete && cleanup !== "UNPROVEN",
    });
  }

  #request(method, params, jobId = null, timeoutMs = this.#requestTimeoutMs, sessionReadExtension = false) {
    if (sessionReadExtension) {
      if (!this.#sessionReadExtensions.has(method) || !isRecord(params) ||
          Object.keys(params).length !== 1 || typeof params.sessionId !== "string" || !params.sessionId) {
        throw new AcpCoreError("INVALID_REQUEST", "invalid session extension request");
      }
    } else if (method !== STEERING_METHOD && method !== SESSION_FORK_METHOD) validateAgentMethodParams(method, params);
    const profiler = startupProfiler.getStore();
    const startupPhase = STARTUP_REQUEST_PHASES[method];
    if (profiler?.active && startupPhase) {
      try { profiler.onPhase(startupPhase); } catch { /* Diagnostics must not affect the request. */ }
    }
    const id = this.#nextRequestId++;
    const key = requestKey(id);
    return new Promise((resolve, reject) => {
      const finalExpire = (deadline) => {
        const pending = this.#pending.get(key);
        if (!pending) return;
        this.#pending.delete(key);
        if (pending.timer != null) this.#clock.cancel(pending.timer);
        if (pending.idleTimer != null) this.#clock.cancel(pending.idleTimer);
        if (pending.graceTimer != null) this.#clock.cancel(pending.graceTimer);
        this.#retireRequest(pending, "TIMED_OUT");
        if (method === STEERING_METHOD) {
          pending.reject(new AcpCoreError("STEERING_UNCONFIRMED", "steering response deadline expired"));
          return;
        }
        pending.reject(new AcpCoreError("REQUEST_TIMEOUT", `${method} ${deadline} deadline expired`));
        this.#fault("REQUEST_TIMEOUT", { method, jobId: jobId ?? "connection", reason: deadline });
      };
      const expire = (deadline) => {
        const pending = this.#pending.get(key);
        if (!pending) return;
        const job = jobId === null ? null : this.#jobs.get(jobId);
        if (method === AGENT_METHODS.session_prompt && pending.graceTimer != null && deadline !== "cancel") {
          // A grace period is already running for this turn; it decides.
          return;
        }
        if (method !== AGENT_METHODS.session_prompt || pending.graceTimer != null || !job || job.terminal
          || !this.#effectiveCapabilities.has("session.cancel")) {
          finalExpire(deadline);
          return;
        }
        // The turn missed its deadline. Stop its timers, ask the agent to
        // cancel, and wait a bounded grace period for the prompt response. An
        // agent that answers keeps its connection and session; the job still
        // fails with the deadline recorded.
        if (pending.timer != null) this.#clock.cancel(pending.timer);
        if (pending.idleTimer != null) {
          this.#clock.cancel(pending.idleTimer);
          pending.idleTimer = null;
        }
        const requestCancel = job.stopIntent === "NONE";
        this.#setStop(job, "DEADLINE_EXPIRED");
        job.failure = { code: "REQUEST_TIMEOUT", method, deadline, updatesObserved: job.updateCount, replaySafe: false };
        this.#record(job, "DEADLINE_EXPIRED", { reason: deadline });
        if (requestCancel) {
          try {
            this.#send(rpcNotification(AGENT_METHODS.session_cancel, { sessionId: job.sessionId }));
          } catch (error) {
            finalExpire(deadline);
            this.#fault(error.code ?? "TRANSPORT_WRITE_FAILED", {
              message: error.message, method: AGENT_METHODS.session_cancel, jobId });
            return;
          }
        }
        pending.graceTimer = this.#clock.schedule(() => finalExpire(deadline), this.#promptCancelGraceMs);
      };
      const timer = timeoutMs === null ? null : this.#clock.schedule(() => expire("absolute"), timeoutMs);
      const idleTimer = method === AGENT_METHODS.session_prompt && this.#promptIdleTimeoutMs !== null
        ? this.#clock.schedule(() => expire("idle"), this.#promptIdleTimeoutMs) : null;
      this.#pending.set(key, { id, method, jobId, resolve, reject, timer, idleTimer, graceTimer: null, expire });
      try {
        this.#send(rpcRequest(id, method, params));
      } catch (error) {
        if (timer != null) this.#clock.cancel(timer);
        if (idleTimer != null) this.#clock.cancel(idleTimer);
        this.#pending.delete(key);
        this.#retireRequest({ id, method, jobId }, "WRITE_FAILED");
        reject(error);
        if (error.code === "FRAME_TOO_LARGE" || error.code === "PROMPT_PRE_WRITE_REFUSED") return;
        this.#fault(error.code ?? "TRANSPORT_WRITE_FAILED", {
          message: error.message,
          method,
          jobId: jobId ?? "connection",
          ...(error.transportCause ? { transportCause: error.transportCause } : {}),
        });
      }
    });
  }

  #send(frame) {
    try {
      this.#transport.send(frame);
    } catch (error) {
      // Consume the proof once: the same Error object must not make a later,
      // potentially delivered write look like another pre-write refusal.
      const beforePromptWrite = beforePromptWriteRefusals.delete(error);
      throw new AcpCoreError(
        error?.code === "FRAME_TOO_LARGE" ? "FRAME_TOO_LARGE" :
          this.#recoverPreWriteRefusals && frame?.method === AGENT_METHODS.session_prompt &&
            beforePromptWrite ? "PROMPT_PRE_WRITE_REFUSED" : "TRANSPORT_WRITE_FAILED",
        error instanceof Error ? error.message : "transport write failed",
        { transportCause: transportWriteCause(error) },
      );
    }
  }

  #faultOnProtocolError(error, method, jobId) {
    if (!(error instanceof AcpProtocolError)) return;
    this.#fault(error.code, { message: error.message, method, jobId });
  }

  #requireCapability(capability) {
    if (!this.#effectiveCapabilities.has(capability)) {
      throw new AcpCoreError("CAPABILITY_DENIED", `capability is not effective: ${capability}`);
    }
  }

  #requireJob(jobId) {
    const job = this.#jobs.get(jobId);
    if (!job) {
      const prefix = `${this.#coreInstanceId}:job-`;
      const suffix = typeof jobId === "string" && jobId.startsWith(prefix) ? jobId.slice(prefix.length) : "";
      const number = Number(suffix);
      const expired = /^[1-9]\d*$/.test(suffix) && Number.isSafeInteger(number) && number < this.#nextJobId;
      throw new AcpCoreError(expired ? "JOB_HISTORY_EXPIRED" : "UNKNOWN_JOB",
        `${expired ? "retired job history expired" : "unknown jobId"}: ${String(jobId)}`);
    }
    return job;
  }

  #pruneRetiredJobs() {
    const pendingJobs = new Set([...this.#pending.values()].map(request => request.jobId));
    const retired = [...this.#jobs.values()].filter(job => job.released && job.phase === "TERMINAL"
      && job.cleanup.status === "NOT_REQUIRED" && job.outputCallbacks.size === 0 && !pendingJobs.has(job.jobId));
    // A finished turn that its session has moved past keeps its lifecycle
    // events and one digest per run of updates, like a turn that hit its limit.
    if (this.#compactDiagnosticEvents) for (const job of retired) {
      const result = compactDiagnosticEvents(job.events);
      if (result.compacted === 0) continue;
      job.events = result.events;
      job.diagnosticRecordsCombined += result.compacted;
    }
    // Cleanup-bearing jobs retain their identity and evidence for reconciliation.
    // This bounds ordinary same-session turns, not active sessions or cleanup obligations.
    for (const job of retired.slice(0, Math.max(0, retired.length - 8))) {
      this.#jobs.delete(job.jobId);
      this.#expiredJobs++;
    }
  }

  #requireReady() {
    if (this.#state !== "READY") {
      throw new AcpCoreError("INVALID_TRANSITION", `connection is ${this.#state}, not READY`);
    }
  }

  #setStop(job, stopIntent) {
    if (job.stopIntent === "NONE") {
      job.stopIntent = stopIntent;
      this.#wakeOutputCallbacks(job);
    } else if (job.stopIntent !== stopIntent && !job.subsequentStops.includes(stopIntent)) {
      job.subsequentStops.push(stopIntent);
      this.#wakeOutputCallbacks(job);
    }
  }

  #retireRequest(pending, retirement) {
    const key = requestKey(pending.id);
    this.#tombstones.delete(key);
    this.#tombstones.set(key, {
      id: pending.id,
      method: pending.method,
      jobId: pending.jobId,
      retirement,
    });
    while (this.#tombstones.size > this.#maxRequestTombstones) {
      this.#tombstones.delete(this.#tombstones.keys().next().value);
    }
  }

  #promptTerminal(job, result) {
    if (job.stopIntent === "DEADLINE_EXPIRED") {
      // The deadline fired, the core asked for cancellation, and the agent
      // answered within the grace period. The turn failed on time; the
      // connection and session remain live for recovery.
      return { outcome: "FAILED", complete: false, reason: "REQUEST_TIMEOUT" };
    }
    if (job.stopIntent === "NONE") {
      if (result.stopReason === "cancelled") {
        // Some agents cancel immediately after a host refusal. Preserve the
        // refusal as the observed explanation only while no independent work
        // has appeared since it; the owner did not cancel the turn.
        if (job.hostPermissionRefused) {
          this.#setStop(job, "HOST_PERMISSION_REFUSED");
          return { outcome: "FAILED", complete: false, reason: "PERMISSION_REFUSED" };
        }
        this.#setStop(job, "PROTOCOL_VIOLATION");
      } else if (result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests") {
        this.#setStop(job, "LIMIT_REACHED");
      } else this.#setStop(job, "NORMAL_COMPLETION");
    }
    if (job.stopIntent === "CANCEL_REQUESTED" && result.stopReason !== "cancelled") {
      return { outcome: "CANCELLED", complete: false, reason: "CANCEL_RACE_UNRECONCILED" };
    }
    if (result.stopReason === "cancelled") {
      return {
        outcome: job.stopIntent === "CANCEL_REQUESTED" ? "CANCELLED" : "FAILED",
        complete: job.stopIntent === "CANCEL_REQUESTED",
        reason: job.stopIntent === "CANCEL_REQUESTED" ? "CANCELLED_BY_PARENT" : "UNSOLICITED_CANCEL",
      };
    }
    if (result.stopReason === "refusal") {
      return { outcome: "BLOCKED", complete: true, reason: "AGENT_REFUSAL" };
    }
    if (result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests") {
      return { outcome: "FAILED", complete: true, reason: result.stopReason.toUpperCase() };
    }
    return { outcome: "SUCCEEDED", complete: true, reason: result.stopReason.toUpperCase() };
  }

  #settle(job, outcome, complete, reason) {
    if (job.terminal) return structuredClone(job.terminal);
    this.#reportOpenCodeRetry(job, null);
    if (job.outputCallbacks.size > 0 || job.outputCallbackFailure) {
      // Non-success outcomes can carry partial output too. Do not describe it
      // as complete while its callback is outstanding or has failed.
      complete = false;
      if (outcome === "SUCCEEDED") {
        outcome = "FAILED"; reason = "OUTPUT_PERSISTENCE_FAILED";
      }
    }
    if (outcome === "SUCCEEDED" && complete && this.#requireTextResponse && !job.textResponseObserved) {
      // Silent /compact is allowed only for a verified end_turn with clean
      // evidence and no shutdown/cancel, and still requires normal output
      // persistence (handled above). Any other tool, command or normal
      // prompt keeps the EMPTY_RESULT fence; no fabricated text is emitted.
      const verifiedEndTurn = reason === "END_TURN" && job.stopIntent === "NORMAL_COMPLETION";
      const cleanEvidence = job.evidenceComplete === true;
      const silentCompactAllowed = job.silentCompact === true && verifiedEndTurn && cleanEvidence;
      if (!silentCompactAllowed) {
        outcome = "FAILED"; reason = "EMPTY_RESULT";
      }
    }
    const isComplete = complete && job.evidenceComplete;
    const cleanup = job.cleanup.status === "PENDING" ? "UNPROVEN" : job.cleanup.status;
    if (job.cleanup.status === "PENDING") job.cleanup = { ...job.cleanup, status: "UNPROVEN" };
    job.phase = "TERMINAL";
    job.updateSlots.clear();
    job.terminal = Object.freeze({
      outcome,
      completeness: isComplete ? "COMPLETE" : "INCOMPLETE",
      cleanup,
      stopReason: job.stopIntent,
      reason: job.evidenceComplete ? reason : job.incompleteReason ?? "INCOMPLETE_EVIDENCE",
      ...(job.diagnosticRecordsCombined > 0 ? { diagnosticHistory: "compacted" } : {}),
      ...(job.permissionDecisionsOmitted > 0 ? { permissionHistory: "incomplete-redacted-records-in-memory",
        permissionDecisionsOmitted: job.permissionDecisionsOmitted }
        : job.permissionDecisions.length > 0 ? { permissionHistory: "redacted-records-in-memory" } : {}),
      ...(job.failure ? { failure: job.failure } : {}),
      admissible: outcome === "SUCCEEDED" && isComplete && cleanup !== "UNPROVEN",
    });
    return structuredClone(job.terminal);
  }
}

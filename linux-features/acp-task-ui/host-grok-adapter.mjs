// Grok Build native ACP adapter.
import { createSessionEffortSetter } from "./host-agent-config.mjs";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isBeforeTransportRefusal, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { isDeepStrictEqual } from 'node:util';
import { GROK_MODEL_ID, parseGrokInitializeCatalog } from "./host-grok-protocol.mjs";

import { CLI_VERSION } from "./host-grok-runtime.mjs";
// Match the council's one-day cache without caching login authority: runtime
// verification still rereads auth and proves confinement for every operation.
const MODEL_TTL_MS = 24 * 60 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
// Grok Build answers its own command/skill reload with this private result
// (`{ result: { reloaded: n } }`): about three seconds after a session opens,
// around prompts and closes, and with no client request pending at all. It is
// never a reply to the client: all client request IDs are numeric. Passing it
// through while idle faulted the connection before the next prompt. Match its
// observed frame exactly; every other unmatched response still reaches
// AcpControlCore and faults there.
const PRIVATE_PROMPT_RESULT_ID_SHA256 =
  "731058153ec89c5e512596d24d5ac95c7262a9cb4e5c58fbdcebd36677f9b38e";
// Grok 1.0.46 emits about 25 private `_x.ai/` notices while starting and one
// per tool step afterwards, so a lifetime count of 64 closed every real review
// within two minutes. Sessions may run for hours, so only a burst counts as a
// flood: many private notices within seconds and no ACP frame between them
// (observed maximum: 12 back to back). Idle trickle never accumulates.
const VENDOR_BURST_WINDOW_MS = 10_000;
const MAX_VENDOR_NOTIFICATIONS_PER_BURST = 256;
export const GROK_VENDOR_NOTICE_BOUND = "grok-vendor-notice-bound";
const TRANSPORT_CAUSE_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
// Grok repeats each tool result in `rawOutput`, often as a JSON array of byte
// values, which made one file read cost about four copies of the file against
// the core's 16 MiB per-turn update budget. The ACP `content` the host renders
// is kept; a large raw payload is replaced by its type and size.
const MAX_GROK_RAW_OUTPUT_BYTES = 4 * 1024;
// The tool meta repeats the call's display input. Its envelope is already
// bounded at 64 KiB, so the mirrored command/description must not be held to a
// tighter bound than the authoritative rawInput (1 MiB). The former 4 KiB
// mirror bound refused a real benign 6,947-character benchmark command; Grok
// then ended the turn cancelled and the host closed an otherwise live session.
const MAX_GROK_TOOL_META_INPUT_CHARS = 64 * 1024;

function compactToolUpdate(frame) {
  const update = frame?.params?.update;
  if (frame?.method !== "session/update" || update === null || typeof update !== "object" ||
      !["tool_call", "tool_call_update"].includes(update.sessionUpdate) ||
      update.rawOutput === undefined) return frame;
  const bytes = Buffer.byteLength(JSON.stringify(update.rawOutput) ?? "");
  if (bytes <= MAX_GROK_RAW_OUTPUT_BYTES) return frame;
  const type = typeof update.rawOutput?.type === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(update.rawOutput.type)
    ? update.rawOutput.type : "unknown";
  // Preserve structured shell completion when bulky stdout is compacted.
  // Never infer an exit status from the agent's prose.
  const exits = []; let disqualified = false;
  const collect = (v, depth = 0) => {
    if (!v || typeof v !== 'object' || Array.isArray(v) || depth > 2) return;
    if (v.command_timed_out === true || v.completion_unverified === true || v.run_in_background === true || v.is_background === true ||
        /background/i.test(String(v.variant ?? ''))) { disqualified = true; return; }
    if (Number.isSafeInteger(v.exit_code)) exits.push(v.exit_code);
    for (const key of ['data', 'output', 'result']) collect(v[key], depth + 1);
  };
  collect(update.rawOutput);
  const completion = disqualified || exits.some(v => v !== exits[0]) ? { completion_unverified: true } :
    exits.length && exits.every(v => v === exits[0]) ? { exit_code: exits[0] } : {};
  return { ...frame, params: { ...frame.params,
    update: { ...update, rawOutput: { type, omittedByHost: true, bytes, ...completion } } } };
}

function isPrivatePromptResult(frame) {
  return frame?.jsonrpc === "2.0" && typeof frame.id === "string" &&
    frame.id.length === 13 &&
    createHash("sha256").update(frame.id).digest("hex") === PRIVATE_PROMPT_RESULT_ID_SHA256 &&
    frame.result !== null && typeof frame.result === "object" &&
    !Array.isArray(frame.result) &&
    Object.keys(frame.result).length === 1 && Object.hasOwn(frame.result, "result") &&
    !Object.hasOwn(frame, "method") && !Object.hasOwn(frame, "error");
}

export class GrokCatalogTransport {
  constructor(inner, { now = Date.now, isPrivateResult = isPrivatePromptResult } = {}) {
    this.inner = inner;
    this.isPrivateResult = isPrivateResult;
    this.catalog = null;
    this.catalogError = null;
    this.now = now;
    this.vendorNotifications = 0;
    this.vendorBurst = 0;
    this.vendorBurstStartedAt = null;
    this.closeReason = null;
    this.closeDetail = null;
    this.pendingPromptId = null;
    this.pendingCloseId = null;
    this.privatePromptResults = 0;
    this.privatePromptResultsTotal = 0;
    this.promptRequests = 0;
    this.privateCloseResults = 0;
    this.privateCloseResultsTotal = 0;
    this.privateIdleResultsTotal = 0;
  }
  get identity() { return this.inner.identity; }
  get diagnostics() { return this.inner.diagnostics; }
  get projectToolsEnabled() { return this.inner.projectToolsEnabled; }
  get ownerMcpServers() { return this.inner.ownerMcpServers; }
  ready(options) { return this.inner.ready(options); }
  // A close this wrapper initiated reports its own reason instead of the
  // process exit it causes, so the failure is not a bare transport loss.
  onClose(handler) {
    this.inner.onClose((detail) => {
      this.closeDetail = detail ?? null;
      handler(this.closeReason === null ? detail
        : { ...(detail !== null && typeof detail === "object" ? detail : {}), reason: this.closeReason });
    });
  }
  // Host-owned close evidence only: a fixed reason slug and the exit status.
  transportFailureEvidence() {
    const reason = this.closeReason ?? this.closeDetail?.reason;
    const evidence = {};
    if (typeof reason === "string" && TRANSPORT_CAUSE_PATTERN.test(reason)) evidence.transportCause = reason;
    const { signal, code } = this.closeDetail ?? {};
    if (typeof signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(signal)) evidence.transportExit = signal;
    else if (Number.isSafeInteger(code) && code >= 0 && code <= 255) evidence.transportExit = String(code);
    return evidence;
  }
  onLocalWrite(handler) { this.inner.onLocalWrite(handler); }
  send(frame) {
    if (frame?.method === "session/prompt" && Number.isSafeInteger(frame.id)) {
      this.pendingPromptId = frame.id;
      this.privatePromptResults = 0;
      this.promptRequests += 1;
    }
    if (frame?.method === "session/close" && Number.isSafeInteger(frame.id)) {
      this.pendingCloseId = frame.id;
      this.privateCloseResults = 0;
    }
    this.inner.send(frame);
  }
  close() { this.inner.close(); }
  reap(options) { return this.inner.reap(options); }
  onMessage(handler) {
    this.inner.onMessage((frame) => {
      const privateResult = this.isPrivateResult(frame);
      if (privateResult || (frame?.id === undefined && frame?.method?.startsWith("_x.ai/"))) {
        // Grok emits private notices outside the ACP notification namespace.
        if (privateResult) {
          // Attribution is evidence only; the frame is dropped in every state.
          if (this.pendingPromptId !== null || this.promptRequests > this.privatePromptResultsTotal) {
            this.privatePromptResults += 1;
            this.privatePromptResultsTotal += 1;
          } else if (this.pendingCloseId !== null) {
            this.privateCloseResults += 1;
            this.privateCloseResultsTotal += 1;
          } else this.privateIdleResultsTotal += 1;
        }
        this.vendorNotifications += 1;
        const at = this.now();
        if (this.vendorBurstStartedAt === null || at - this.vendorBurstStartedAt > VENDOR_BURST_WINDOW_MS) {
          this.vendorBurstStartedAt = at;
          this.vendorBurst = 0;
        }
        if (++this.vendorBurst > MAX_VENDOR_NOTIFICATIONS_PER_BURST && this.closeReason === null) {
          this.closeReason = GROK_VENDOR_NOTICE_BOUND;
          this.catalogError = new Error("Grok vendor notification bound exceeded");
          this.inner.close();
        }
        return;
      }
      this.vendorBurstStartedAt = null;
      frame = compactToolUpdate(frame);
      if (frame?.id === this.pendingPromptId) this.pendingPromptId = null;
      if (frame?.id === this.pendingCloseId) this.pendingCloseId = null;
      if (frame?.result?._meta?.modelState) {
        try { this.catalog = parseGrokInitializeCatalog(frame.result); }
        catch (error) { this.catalogError = error; }
      }
      handler(frame);
    });
  }
}

function normalizeCatalog(catalog) {
  if (catalog?.source !== "grok-initialize-model-state" || !Array.isArray(catalog.modelOptions) ||
      catalog.modelOptions.length === 0 || catalog.modelOptions.length > 32) {
    throw new Error("Grok did not return an exact bounded model catalog");
  }
  return catalog.modelOptions.map((model) => ({
    id: model.id, label: model.label,
    effortOptions: model.effortOptions.map((effort) => ({ id: effort.id, label: effort.label })),
    // Grok Build advertises the context windows of each model it offers, so
    // the limit describes that model rather than the route. The model's limit
    // is the largest window it offers, not the window the session happens to
    // run with. A model that advertises no window carries no limit, and the
    // panel shows none.
    ...(Number.isSafeInteger(model.maxContextTokens) && model.maxContextTokens > 0
      ? { contextLimit: model.maxContextTokens } : {}) }));
}

// The window a model should run with.
//
// The agent advertises the window it is running with and the windows it
// offers. A model that offers a larger window is run with that window, so the
// session gets the context the model has. Only a window the agent itself
// advertised is ever requested, and the agent's own limit bounds it.
const MAX_GROK_CONTEXT_WINDOW = 4_000_000;

function contextWindowOverrides(catalog) {
  const overrides = {};
  for (const model of catalog?.modelOptions ?? []) {
    const limit = model?.maxContextTokens;
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_GROK_CONTEXT_WINDOW) continue;
    // A model already running with its largest window needs no override.
    if (Number.isSafeInteger(model.totalContextTokens) && model.totalContextTokens >= limit) continue;
    if (typeof model.id !== "string" || !GROK_MODEL_ID.test(model.id)) continue;
    overrides[model.id] = limit;
  }
  return overrides;
}

// The usage artifact of one Grok session.
//
// The confined route gives each child its own Grok home; the trusted-host
// route shares one content-versioned profile between its sessions. Either way
// the log inside that home holds every session that used it, so the session id
// names this child's records inside the log.
export function grokUsageArtifactLocator({ root = null, sessionId = null } = {}) {
  if (typeof root !== "string" || root.length === 0) return null;
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;
  return { agentKind: "grok", root, sessionId };
}

export function grokSelectionConfirmed(catalog, modelId, effortId) {
  return catalog?.currentModelId === modelId &&
    catalog.modelOptions.some((model) => model.id === modelId &&
      model.currentEffortId === effortId &&
      model.effortOptions.some((effort) => effort.id === effortId));
}

function exactSessionConfig(job, modelId, effortId) {
  return ["model", "reasoning_effort"].every((id) =>
    job.configSelections.filter((entry) => entry.id === id &&
      entry.type === "select" && entry.currentValue ===
        (id === "model" ? modelId : effortId)).length === 1);
}

// Grok honours --model for its initialize catalog, but a new session starts
// on the CLI default model. Select the exact advertised values through session
// config; anything the session does not advertise stays a mismatch.
export async function selectSessionConfig(core, job, modelId, effortId) {
  for (const [id, value] of [["model", modelId], ["reasoning_effort", effortId]]) {
    const option = job.configSelections.find((entry) => entry.id === id && entry.type === "select");
    if (!option || option.currentValue === value ||
        !option.options?.some((entry) => entry.value === value)) continue;
    job = await core.setConfigOption(job.jobId, id, value);
  }
  return job;
}

function reason(proof) {
  if (proof?.eligible !== true || proof?.runtimeIdentityVerified !== true ||
      proof?.confinementVerified !== true) return proof?.reason ?? "Grok runtime is not verified";
  if (proof.egressVerified !== true) return "Grok confined provider egress is not admitted; no provider prompt can be sent";
  return "Grok model and effort discovery is required";
}

function grokWorkspaceTarget(target, cloneRoot, directory = false) {
  if (typeof target !== 'string' || target.length > 4096 || /[\x00-\x1f\x7f]/.test(target) ||
      path.posix.normalize(target) !== target || target.split('/').includes('.git') ||
      (!(directory && target === '/workspace') && !target.startsWith('/workspace/'))) return false;
  try {
    if (!path.isAbsolute(cloneRoot ?? '') || realpathSync(cloneRoot) !== cloneRoot ||
        !lstatSync(cloneRoot).isDirectory()) return false;
    if (target === '/workspace') return directory;
    const parts = target.slice('/workspace/'.length).split('/'); let current = cloneRoot;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]); let st;
      try { st = lstatSync(current); } catch (error) { return !directory && error.code === 'ENOENT'; }
      if (st.isSymbolicLink() || (i < parts.length - 1 || directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) return false;
    }
    return true;
  } catch { return false; }
}

function grokBenignToolMeta(meta) {
  if (meta === null || meta === undefined) return true;
  if (typeof meta !== 'object' || Array.isArray(meta) ||
      Buffer.byteLength(JSON.stringify(meta)) > 65536) return false;
  const keys = Object.keys(meta);
  if (!keys.includes('x.ai/tool') || keys.some(key => !['x.ai/tool', 'x.ai/requestingSessionId'].includes(key))) return false;
  // Vendor session labels are display metadata; the ACP envelope binds authority.
  if (Object.hasOwn(meta, 'x.ai/requestingSessionId') &&
      (typeof meta['x.ai/requestingSessionId'] !== 'string' ||
       !/^[A-Za-z0-9_-]{1,256}$/.test(meta['x.ai/requestingSessionId']))) return false;
  const inner = meta['x.ai/tool'];
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return false;
  if (JSON.stringify(Object.keys(inner).sort()) !==
      JSON.stringify(['input', 'kind', 'label', 'name', 'namespace', 'read_only', 'version'])) return false;
  if (inner.version !== 1 || typeof inner.read_only !== 'boolean') return false;
  for (const key of ['name', 'kind', 'namespace', 'label']) {
    if (typeof inner[key] !== 'string' || inner[key].length === 0 || inner[key].length > 256) return false;
  }
  const input = inner.input;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;
  if (JSON.stringify(Object.keys(input)) === JSON.stringify(['path']))
    return typeof input.path === 'string' && input.path.length > 0 && input.path.length <= 4096;
  // CLI 1.0.50 describes shell calls with their command and description
  // (observed live). The mirror is display data; its size is bounded by the
  // 64 KiB envelope above, not by the 4 KiB path bound.
  if (JSON.stringify(Object.keys(input).sort()) !== JSON.stringify(['command', 'description'])) return false;
  return typeof input.command === 'string' && input.command.length > 0 &&
    input.command.length <= MAX_GROK_TOOL_META_INPUT_CHARS &&
    typeof input.description === 'string' && input.description.length <= MAX_GROK_TOOL_META_INPUT_CHARS;
}

// CLI 1.0.50 bounds a foreground Bash call with its own native 10-minute
// streaming window: every observed foreground execute request carries
// block_until_ms = 600000, and the active-cancellation qualification case
// depends on that foreground hold surviving until the host cancels it. The
// R88 live diagnostic refused exactly that shape under the former 5-minute
// ceiling, which cancelled the turn before any shell marker and failed the
// case. The host's own turn timers (absolute request, idle and tool-idle
// deadlines) still bound an approved call; this ceiling only refuses a model
// asking the CLI to block far beyond the turn it was approved inside.
const GROK_FOREGROUND_BLOCK_CEILING_MS = 600_000;

export function grokIsolatedWorktreePermissionDecision(permission, cloneRoot = null) {
  const toolCall = permission?.toolCall;
  const rawInput = toolCall?.rawInput;
  if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput) ||
      Buffer.byteLength(JSON.stringify(rawInput)) > 1024 * 1024 ||
      permission._meta != null || !grokBenignToolMeta(toolCall._meta)) return null;
  if (toolCall.kind === 'edit') {
  const fields = JSON.stringify(Object.keys(rawInput).sort());
  const create = fields === JSON.stringify(["content", "file_path", "variant"]) &&
    typeof rawInput.content === "string" && Buffer.byteLength(rawInput.content) <= 1024 * 1024;
  // The CLI also asks permission for replace-text edits. The first live Fast
  // follow-up used this shape; accepting only content writes rejected it.
  const replace = fields === JSON.stringify(["file_path", "new_string", "old_string", "replace_all", "variant"]) &&
    typeof rawInput.old_string === "string" &&
    typeof rawInput.new_string === "string" && typeof rawInput.replace_all === "boolean" &&
    Buffer.byteLength(rawInput.old_string) + Buffer.byteLength(rawInput.new_string) <= 1024 * 1024;
  if ((!create && !replace) || typeof rawInput.variant !== 'string' ||
      !grokWorkspaceTarget(rawInput.file_path, cloneRoot)) return null;
  // CLI 1.0.50 routes file creation through search_replace with an empty
  // old_string (observed live). Accept that single insertion; a global
  // replace over an empty pattern is never benign and stays denied.
  if (!create && rawInput.old_string === "" && rawInput.replace_all !== false) return null;
  } else if (toolCall.kind === 'execute') {
    // Native Bash input: command plus optional description, timeout and
    // background controls. Never accept environment or sandbox overrides.
    const fields = new Set(['command', 'description', 'timeout', 'run_in_background', 'is_background', 'block_until_ms',
      'cwd', 'workdir', 'working_directory', 'variant']);
    if (Object.keys(rawInput).some(k => !fields.has(k)) || typeof rawInput.command !== 'string' ||
        !rawInput.command.trim() || rawInput.command.includes('\0') ||
        rawInput.description != null && typeof rawInput.description !== 'string' ||
        rawInput.variant != null && typeof rawInput.variant !== 'string' ||
        rawInput.run_in_background != null && typeof rawInput.run_in_background !== 'boolean' ||
        rawInput.is_background != null && typeof rawInput.is_background !== 'boolean' ||
        ['timeout', 'block_until_ms'].some(k => rawInput[k] != null && (!Number.isSafeInteger(rawInput[k]) || rawInput[k] < 0 || rawInput[k] > GROK_FOREGROUND_BLOCK_CEILING_MS))) return null;
    const dirs = ['cwd', 'workdir', 'working_directory'].filter(k => Object.hasOwn(rawInput, k));
    if (dirs.length > 1 || !grokWorkspaceTarget(dirs.length ? rawInput[dirs[0]] : '/workspace', cloneRoot, true)) return null;
    // No command-string allowlist. The checked launch, exact clone mount,
    // read-only .git, hidden host paths and leased egress own confinement.
  } else return null;
  if (!Array.isArray(permission.options)) return null;
  const options = permission.options.filter((option) => option.kind === "allow_once" &&
    typeof option.optionId === "string" && option.optionId.length > 0);
  return options.length === 1 ? options[0].optionId : null;
}

export function createGrokWorktreePermissionController(cloneRoot) {
  const calls = new Map(); let activeJobId = null;
  return {
    observe(update, owner) {
      if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) || typeof update.toolCallId !== 'string') return;
      if (activeJobId !== owner.jobId) { calls.clear(); activeJobId = owner.jobId; }
      const id = update.toolCallId;
      if (update.sessionUpdate === 'tool_call' && !calls.has(id) && calls.size < 4096)
        calls.set(id, { owner: structuredClone(owner), start: structuredClone(update), used: false });
      const call = calls.get(id);
      if (call && update.sessionUpdate === 'tool_call_update' && !call.used) Object.assign(call.start, structuredClone(update));
      if (call && ['completed', 'failed'].includes(update.status)) { call.used = true; delete call.start; delete call.owner; }
    },
    decide(permission, job) {
      const tool = permission?.toolCall, call = calls.get(tool?.toolCallId);
      if (!call || call.used) return null;
      call.used = true;
      // Observed wire shape (both 1.0.49 and 1.0.50): active calls carry no
      // status, and progress updates attach locations the permission
      // snapshot omits. Bind the observed call, turn, arguments and
      // metadata; locations are advisory display data the grant never
      // acts on, and only a terminal status refuses.
      const terminal = status => ['completed', 'failed', 'cancelled'].includes(status);
      if (job?.jobId !== activeJobId || job.phase !== 'TURN_ACTIVE' || job.stopIntent !== 'NONE' ||
          job.sessionId !== permission.sessionId || call.owner.sessionId !== job.sessionId ||
          terminal(call.start.status) || terminal(tool.status) ||
          call.start.kind !== tool.kind || call.start.title !== tool.title ||
          !isDeepStrictEqual(call.start.rawInput, tool.rawInput) ||
          !grokBenignToolMeta(call.start._meta) || !grokBenignToolMeta(tool._meta) ||
          !isDeepStrictEqual(call.start._meta?.['x.ai/tool'], tool._meta?.['x.ai/tool'])) return null;
      return grokIsolatedWorktreePermissionDecision(permission, cloneRoot);
    },
  };
}

const TRUSTED_HOST_ACCESS_MODE = "trusted-full-host";

// The selected host session already holds the desktop user's authority and the
// owner's selection is the permission input. A native Grok prompt (edit, shell,
// MCP tool) is answered once, for this exact session and active turn, never with
// a standing allow, and never while a stop is pending.
export function grokTrustedHostPermission(permission, job) {
  if (job?.phase !== "TURN_ACTIVE" || job.stopIntent !== "NONE" ||
      permission?.sessionId !== job.sessionId || !permission.toolCall ||
      typeof permission.toolCall.toolCallId !== "string" || !Array.isArray(permission.options)) return null;
  const once = permission.options.filter((option) => option.kind === "allow_once" &&
    typeof option.optionId === "string" && option.optionId.length > 0);
  return once.length === 1 ? once[0].optionId : null;
}

// A host launch reports its own process-group cleanup. Grok's designed stop is
// SIGTERM (it can outlive stdin EOF), so SIGTERM is not an escalation; SIGKILL
// is. The owned group being empty never claims wider host scope.
export function grokHostCleanupComplete(result, { allowEscalated = false, wireOnly = false } = {}) {
  return result?.status === "CONFIRMED_EMPTY" && result.remainingMembers === 0 &&
    (wireOnly || result.trustedHost?.confirmed === true && result.trustedHost.wireProcessGroupEmpty === true) &&
    (allowEscalated || result.terminationSignal !== "SIGKILL");
}

function trustedHostStarted(launched) {
  return launched?.ok !== false && launched?.confined !== true &&
    launched?.hostAccess?.readHost === true && launched.hostAccess.writeHost === true &&
    launched.hostAccess.runHostCommands === true;
}

// The host route cannot pass --model/--reasoning-effort (one route serves every
// model), so the live initialize catalog must still advertise the exact row the
// owner selected, with the chosen effort. Other models may come and go.
function hostCatalogMatches(catalog, selection, selectedRow) {
  let live;
  try { live = normalizeCatalog(catalog).filter((model) => model.id === selection.modelId); } catch { return false; }
  return live.length === 1 && JSON.stringify(live[0]) === JSON.stringify(selectedRow) &&
    live[0].effortOptions.some((effort) => effort.id === selection.effortId);
}

export async function createGrokReadOnlyAdapter({ featureDir, verifyRuntime,
  coreDir = path.join(featureDir, "acp"), createConfinedTransport,
  resolveReadOnlyTarget, drainRetainedStarts,
  createTrustedHostTransport = null, verifyTrustedHostRuntime = null,
  trustedHostUsageHome = null, prepareTrustedHostUsage = null }) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof coreDir !== "string" || !path.isAbsolute(coreDir) ||
      typeof verifyRuntime !== "function" || typeof createConfinedTransport !== "function" ||
      typeof resolveReadOnlyTarget !== "function" || typeof drainRetainedStarts !== "function") {
    throw new TypeError("Grok adapter requires its staged runtime");
  }
  if (createTrustedHostTransport !== null && typeof createTrustedHostTransport !== "function" ||
      verifyTrustedHostRuntime !== null && typeof verifyTrustedHostRuntime !== "function" ||
      trustedHostUsageHome !== null && typeof trustedHostUsageHome !== "function" ||
      prepareTrustedHostUsage !== null && typeof prepareTrustedHostUsage !== "function") {
    throw new TypeError("Grok adapter trusted-host hooks must be host-owned functions");
  }
  // Host access needs both the launcher and the pinned-runtime proof. Without
  // either the adapter advertises no host support and refuses a selection.
  const hostCapable = createTrustedHostTransport !== null && verifyTrustedHostRuntime !== null;
  const [{ AcpControlCore, appendSessionUpdate }] = await Promise.all([
    import(pathToFileURL(path.join(coreDir, "core.mjs")).href),
  ]);
  const clock = { schedule: (fn, ms) => setTimeout(fn, ms),
    cancel: (id) => clearTimeout(id) };
  const sessions = new Map();
  const setSessionEffort = createSessionEffortSetter(sessions, session => ({
    id: "reasoning_effort", defaultValue: session.selection.effortId,
  }));
  const pendingCleanup = new Set();
  const pendingLaunches = new Set();
  // Transports that came from the host launcher. Their cleanup is judged by the
  // launcher's owned-group result, never by the confined run-root fields.
  const hostTransports = new WeakMap();
  let cached = null;
  let draining = false;

  function completeCleanup(result, { allowEscalated = false, host = null } = {}) {
    if (host !== null) return grokHostCleanupComplete(result, { allowEscalated, wireOnly: host === "wire" });
    return result?.status === "CONFIRMED_EMPTY" && result.remainingMembers === 0 &&
      (allowEscalated || result.escalated === false) && result.runRootRemoved === true && result.credentialRemoved === true &&
      result.cleanupObligationRemoved === true &&
      result.providerEgress?.closed === true &&
      result.providerEgress?.socketRemoved === true &&
      result.providerEgress?.remainingPeers === 0;
  }

  async function cleanupTransport(transport, { allowEscalated = false } = {}) {
    pendingCleanup.add(transport);
    const host = hostTransports.get(transport) ?? null;
    try { transport.close(); } catch {}
    let result = await transport.reap({ allowEscalated });
    if (!completeCleanup(result, { allowEscalated, host })) result = await transport.reap({ allowEscalated });
    if (!completeCleanup(result, { allowEscalated, host })) {
      throw new Error("Grok exact transport cleanup is incomplete; ownership retained");
    }
    pendingCleanup.delete(transport);
    return result;
  }

  async function reconcilePendingCleanup() {
    for (const transport of pendingCleanup) await cleanupTransport(transport);
    for (const [childId, session] of sessions) {
      if (!session.cancelIntent) continue;
      if (session.active || session.turnSettled) {
        throw new Error(`Grok child ${childId} still has an unsettled cleanup obligation`);
      }
      await cleanupTransport(session.transport);
      sessions.delete(childId);
    }
  }

  function makeCore(transport, connectionId, onSessionUpdate, permissionDecision = null, onPromptResponse = null) {
    return new AcpControlCore({ transport, clock, connectionId,
      coreInstanceId: connectionId,
      hostCapabilities: ["session.new", "session.prompt", "session.cancel",
        "session.update", "session.close", "session.resume"], promptRequestTimeoutMs: null, promptIdleTimeoutMs: null,
        promptToolIdleTimeoutMs: null,
      // Every tool call and update is its own evidence event, so the core's
      // 256-event default faulted long agentic turns and lost the session.
      maxEventsPerJob: 4096, compactDiagnosticEvents: true,
      ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
      ...(permissionDecision === null ? {} : { permissionDecision }),
      onSessionUpdate });
  }

  async function requireLaunchIdentity(launched, proof) {
    if (["cliVersion", "cliSha256", "runtimeRevision"].some(key =>
      typeof proof?.[key] !== "string" || launched?.runtimeIdentity?.[key] !== proof[key])) {
      if (launched?.transport?.reap) await cleanupTransport(launched.transport);
      throw new Error("Grok runtime identity changed before launch");
    }
  }

  async function discoverModelOptions() {
    if (draining) return { refreshed: false, reason: "Grok ACP host is shutting down" };
    await reconcilePendingCleanup();
    const proof = await verifyRuntime({ fresh: true });
    if (proof?.eligible !== true || proof?.runtimeIdentityVerified !== true ||
        proof?.confinementVerified !== true || typeof proof.cliVersion !== "string" || !proof.cliVersion) {
      return { refreshed: false, reason: reason(proof) };
    }
    const launched = await witnessLaunch(createConfinedTransport)({ discovery: true });
    await requireLaunchIdentity(launched, proof);
    const transport = new GrokCatalogTransport(launched.transport);
    pendingCleanup.add(transport);
    const core = makeCore(transport, `grok_catalog_${randomUUID()}`);
    let succeeded = false;
    try {
      await transport.ready();
      await core.initialize();
      if (transport.catalogError) throw transport.catalogError;
      const catalog = transport.catalog;
      if (!catalog) throw new Error("Grok initialize omitted modelState");
      const modelOptions = normalizeCatalog(catalog);
      cached = { modelOptions, contextWindows: contextWindowOverrides(catalog), observedCliVersion: proof.cliVersion,
        modelDiscovery: { source: catalog.source,
          observedAt: new Date().toISOString(),
          billing: "unverified", network: "denied" },
        runtimeRevision: proof.runtimeRevision,
        catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
      succeeded = true;
    } catch (error) {
      cached = null;
      return { refreshed: false, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      core.shutdown();
      try { await cleanupTransport(transport); }
      catch {
        cached = null;
        succeeded = false;
      }
    }
    return { refreshed: succeeded,
      ...(succeeded ? {} : { reason: "Grok model discovery cleanup is unproven" }) };
  }

  async function readinessCheck(context) {
    if (draining) return { eligible: false, status: "shutting-down", reason: "Grok ACP host is shutting down" };
    try { await reconcilePendingCleanup(); }
    catch (error) { return { eligible: false, status: "cleanup-unproven",
      reason: error instanceof Error ? error.message : String(error), modelOptions: [] }; }
    const proof = await verifyRuntime({ fresh: context?.fresh === true });
    const catalogReady = cached?.runtimeRevision === proof?.runtimeRevision &&
      cached?.observedCliVersion === proof?.cliVersion &&
      Date.now() - Date.parse(cached?.modelDiscovery?.observedAt) <= MODEL_TTL_MS;
    const runtimeReady = proof?.eligible === true && proof?.runtimeIdentityVerified === true &&
      proof?.confinementVerified === true && proof?.egressVerified === true &&
      typeof proof?.cliVersion === "string" && proof.cliVersion.length > 0;
    const eligible = runtimeReady && catalogReady;
    const modelOptions = catalogReady ? cached.modelOptions : [];
    return { eligible, status: eligible ? "ready" : runtimeReady ? "model-discovery-required" : "not-ready",
      reason: eligible ? null : reason(proof), expectedVersion: CLI_VERSION,
      installedVersion: proof?.cliVersion ?? null,
      cliVersion: proof?.cliVersion ?? null, cliSha256: proof?.cliSha256 ?? null,
      expectedCliVersion: CLI_VERSION, installedCliVersion: proof?.cliVersion ?? null,
      runtimeIdentityVerified: proof?.runtimeIdentityVerified === true,
      confinementVerified: proof?.confinementVerified === true,
      runtimeRevision: proof?.runtimeRevision ?? null,
      catalogRevision: catalogReady ? createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") : null,
      modelOptions,
      modelDiscovery: catalogReady ? cached.modelDiscovery : null };
  }

  async function resolveTarget({ targetMode, parentTaskId, checkoutWriterProof }) {
    if (targetMode === "isolated-worktree") return { target: "/workspace" };
    if (targetMode === "current-branch" && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? "")) return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") throw new Error("Grok's admitted target mode is invalid");
    return { target: await resolveReadOnlyTarget({ parentTaskId }) };
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, projectRoot = null, parentTaskId, targetMode, target, worktree,
    checkoutWriterProof = null, verifyCurrentCheckout = null, selection, onProgress, onOutputChunk, onPromptResponse, diagnostics = null,
    trustedHost = null, writerScopeAuthority = null, assignment = null }) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('Grok resume requires a prior sessionId');
    if (draining) throw new Error("Grok ACP host is shutting down");
    const hostAccess = trustedHost !== null;
    // The two launchers are never interchangeable: a host selection reaches only
    // the host launcher, and an absent one reaches only the confined launcher.
    if (hostAccess && (typeof trustedHost !== "object" || trustedHost.selection == null || !hostCapable)) {
      throw new Error("Grok trusted-host selection or host launcher is unavailable");
    }
    const direct = targetMode === "current-branch", writable = targetMode !== "read-only";
    if (!["read-only", "isolated-worktree", "current-branch"].includes(targetMode) || sessions.has(childId) ||
        direct && (target !== projectRoot || target !== checkoutWriterProof?.checkoutPath || typeof verifyCurrentCheckout !== 'function')) {
      throw new Error("Grok child identity or target is invalid");
    }
    // Host authority describes the process, not the workspace. The workspace
    // target only chooses where the host session starts: the project for a
    // read-only target, the recorded clone for an isolated worktree, or the
    // admitted checkout for a current-branch writer.
    let hostCwd = null;
    if (hostAccess) {
      const absolute = (value) => typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value;
      if (targetMode === "read-only") hostCwd = absolute(projectRoot) ? projectRoot : null;
      else if (targetMode === "isolated-worktree") {
        hostCwd = worktree?.lifecycleState === "active" && absolute(worktree.path) && target === worktree.path
          ? worktree.path : null;
      } else hostCwd = absolute(target) ? target : null;
      if (hostCwd === null) throw new Error("Grok trusted-host session needs an exact host directory for its workspace target");
    }
    const available = await readinessCheck();
    if (!available.eligible) throw new Error(available.reason ?? "Grok runtime or model discovery is unavailable");
    if (available.runtimeRevision !== selection?.runtimeRevision) {
      throw new Error("Grok confined provider route changed before session creation");
    }
    if (available.catalogRevision !== selection?.catalogRevision ||
        !available.modelOptions.some((model) => model.id === selection.modelId &&
          model.effortOptions.some((effort) => effort.id === selection.effortId))) {
      throw new Error("Grok selected model, effort, or catalog changed before session creation; refresh models");
    }
    const selectedRow = available.modelOptions.find((model) => model.id === selection.modelId);
    // The windows the agent's own catalog offers. A model that offers a larger
    // window is run with it, so the session gets the context the model has.
    const contextWindows = cached?.contextWindows ?? {};
    let launched;
    let transport;
    let sessionAssignment = null;
    const assignmentHolder = { retired: false };
    let hostProof = null;
    // P3 trusted-host identity: capture dev:ino at launch, re-verify in assert.
    let hostTargetIdentity = null;
    if (hostAccess && typeof hostCwd === "string" && path.isAbsolute(hostCwd)) {
      try {
        const info = statSync(hostCwd);
        if (realpathSync(hostCwd) !== hostCwd) throw Error("moved");
        if (!info.isDirectory()) throw Error("not a directory");
        hostTargetIdentity = `${info.dev}:${info.ino}`;
      } catch { throw Error('trusted-host workspace target changed'); }
    }
    const assertTargetCurrent = () => {
      if (hostAccess && targetMode === "isolated-worktree" &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== "function" ||
            writerScopeAuthority.isCurrent() !== true)) throw Error("ACP_WRITER_TARGET_AUTHORIZATION_CHANGED");
      if (hostAccess && typeof hostCwd === "string") {
        let info;
        try { info = statSync(hostCwd); if (realpathSync(hostCwd) !== hostCwd) throw Error("moved"); }
        catch { throw Error("trusted-host workspace target changed"); }
        if (!info.isDirectory() || `${info.dev}:${info.ino}` !== hostTargetIdentity) throw Error("trusted-host workspace target changed");
      }
    };
    const assertCurrentCheckout = async () => {
      if (!direct) return;
      const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
      await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
    };
    if (hostAccess) {
      // The host route runs the same pinned executable the confined route does.
      // Prove that identity and the owner's login now, before anything spawns.
      hostProof = await verifyTrustedHostRuntime();
      if (hostProof?.eligible !== true || hostProof.runtimeIdentityVerified !== true ||
          hostProof.cliVersion !== available.cliVersion || hostProof.cliSha256 !== available.cliSha256 ||
          typeof hostProof.runtimeRevision !== "string") {
        throw new Error(hostProof?.reason ?? "Grok trusted-host runtime or login is not verified");
      }
      assertTargetCurrent();
      await assertCurrentCheckout();
      // This task owns the launch from request to adopted transport, so a
      // shutdown that begins now still reaps what it started. No branch below
      // calls the confined launcher: a failed host launch is a refusal.
      const task = (async () => {
        // The trusted-host route shares one Grok profile between its sessions.
        // The profile's own configuration carries the windows the agent's
        // catalog offers, so the CLI starts with the window the model has.
        if (typeof prepareTrustedHostUsage === "function") {
          await prepareTrustedHostUsage(contextWindows);
        }
        const started = await witnessLaunch(createTrustedHostTransport)({
          ...(projectRoot === null ? {} : { projectRoot }), childId, parentTaskId, targetMode, target, worktree,
          ...(diagnostics === null ? {} : { diagnostics }),
          ...(direct ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
          modelId: selection.modelId, effortId: selection.effortId,
          workspaceClaim: { targetMode, root: hostCwd }, assertTargetCurrent, trustedHost });
        const raw = started?.transport;
        // Trusted-full-host assignment channel (token-gated host socket; OS
        // trust, not isolation). Registered by send interception inside the
        // adopted transport; retired on release below. Confined launches
        // never use this (the helper refuses them), so the tool is
        // unavailable there.
        const adopted = typeof raw?.reap === "function" ? new GrokCatalogTransport(raw) : null;
        if (adopted !== null) {
          hostTransports.set(adopted, started?.ok === true ? "host" : "wire");
          pendingCleanup.add(adopted);
        }
        try {
          const assignmentReady = started?.ok === true && typeof raw?.reap === "function" && assignment != null;
          if (assignmentReady) {
            const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
            const assignmentStarted = await startAdapterTrustedAssignment({ featureDir, coreDir,
              clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
              assignment, launched: { transport: raw, confined: false }, childId, targetMode,
              assertCurrent: () => { if (draining || assignmentHolder.retired) throw Error('Grok session retired'); } });
            if (assignmentStarted !== null) {
              sessionAssignment = assignmentStarted;
              adopted.inner = interceptAdapterTrustedAssignment(raw, assignmentStarted);
            }
          }
          // A started launch carries the launcher's owned-group cleanup contract. A
          // failed one only has the bare wire result, which still proves emptiness.
          const plan = started?.plan;
          const bound = started?.ok === true && trustedHostStarted(started) && adopted !== null &&
            plan?.agentKind === "grok-build" && plan.accessMode === TRUSTED_HOST_ACCESS_MODE &&
            plan.modelId === selection.modelId && plan.effortId === selection.effortId &&
            typeof started.runtimeDigest === "string" && plan.runtimeDigest === started.runtimeDigest;
          if (!bound || draining) {
            if (!draining && started?.transport == null && isBeforeTransportRefusal(started?.startupError))
              throw started.startupError;
            // A launch the shutdown or the binding check rejects is reaped before
            // anything can prompt it. The error never names credentials.
            let cleanupConfirmed = true;
            if (adopted !== null) {
              try { await cleanupTransport(adopted, { allowEscalated: true }); } catch { cleanupConfirmed = false; }
            }
            if (draining) throw new Error("Grok ACP host is shutting down");
            const why = typeof started?.reason === "string" && started.reason ? `: ${started.reason}` : "";
            throw Object.assign(new Error(`Grok transport did not confirm the selected trusted host access${why}` +
              (cleanupConfirmed ? "" : "; exact cleanup is unconfirmed")),
            { code: "GROK_TRUSTED_HOST_LAUNCH_REFUSED", launchReason: started?.reason ?? null, cleanupConfirmed });
          }
          return { started, adopted };
        } catch (error) {
          assignmentHolder.retired = true;
          try { await sessionAssignment?.close(); } catch {}
          if (adopted !== null && pendingCleanup.has(adopted)) {
            try { await cleanupTransport(adopted, { allowEscalated: true }); } catch {}
          }
          throw error;
        }
      })();
      pendingLaunches.add(task);
      try { ({ started: launched, adopted: transport } = await task); }
      finally { pendingLaunches.delete(task); }
      try { assertTargetCurrent(); await assertCurrentCheckout(); }
      catch (error) {
        assignmentHolder.retired = true;
        try { await sessionAssignment?.close(); } catch {}
        await cleanupTransport(transport); throw error;
      }
    } else {
      launched = await witnessLaunch(createConfinedTransport)({ ...(projectRoot === null ? {} : { projectRoot }), childId, ...(priorChildId ? { priorChildId } : {}), parentTaskId, targetMode, target, worktree,
        ...(direct ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        modelId: selection.modelId, effortId: selection.effortId,
        // The child's own Grok home carries the windows the agent's catalog
        // offers, so the CLI starts with the window the model has.
        contextWindows });
      if (launched?.confined !== true || launched?.networkAvailable !== true ||
          typeof launched.transport?.reap !== "function") {
        if (launched?.transport?.reap) await cleanupTransport(launched.transport);
        throw new Error("Grok transport did not attest confined provider egress and exact cleanup");
      }
      await requireLaunchIdentity(launched, available);
      transport = new GrokCatalogTransport(launched.transport);
      pendingCleanup.add(transport);
    }
    let core = null;
    try {
      const updates = [];
      const permissions = writable && !hostAccess ? createGrokWorktreePermissionController(direct ? target : worktree.path) : null;
      const connectionId = `grok_${randomUUID().replaceAll("-", "")}`;
      core = makeCore(transport, connectionId, (update, owner) => {
        permissions?.observe(update, owner);
        appendSessionUpdate(updates, { update, jobId: owner.jobId });
            if (typeof onOutputChunk === "function" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
              return onOutputChunk(update.content.text, owner.jobId);
            }

        if (typeof onProgress === "function" &&
            ["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) {
          onProgress({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: "Agent tool call",
            status: update.status ?? "observed", observedAt: new Date().toISOString() });
        }
      }, hostAccess ? grokTrustedHostPermission : writable ? (permission, owner) => {
        return permissions.decide(permission, owner);
      } : null, onPromptResponse);
      await transport.ready();
      await core.initialize();
      if (transport.catalogError) throw transport.catalogError;
      if (hostAccess) {
        // The process starts on the CLI's default model. Nothing is prompted
        // until the live catalog offers the owner's exact model and the session's own
        // configuration echo shows the exact selected model and effort.
        if (!hostCatalogMatches(transport.catalog, selection, selectedRow)) {
          throw new Error("Grok initialize did not advertise the owner's selected model, effort and catalog");
        }
      } else if (!grokSelectionConfirmed(transport.catalog, selection.modelId, selection.effortId)) {
        throw new Error("Grok initialize did not confirm the selected model, effort and context window");
      }
      const created = resumeSessionId === null
        ? await core.createSession({ cwd: hostAccess ? hostCwd : writable ? "/workspace" : target })
        : await core.resumeSession({ sessionId: resumeSessionId, cwd: hostAccess ? hostCwd : writable ? "/workspace" : target });
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: created.jobId, sessionId: created.sessionId, core });
      const job = await selectSessionConfig(core, created, selection.modelId, selection.effortId);
      if (!exactSessionConfig(job, selection.modelId, selection.effortId)) {
        throw new Error("Grok session did not confirm the selected model and effort");
      }
      if (hostAccess) { assertTargetCurrent(); await assertCurrentCheckout(); }
      if (draining) throw new Error("Grok ACP host shut down during session creation");
      // The Grok home this session writes its log into. The confined route
      // gives each child its own home; the trusted-host route shares one
      // content-versioned profile between its sessions.
      const usageHome = hostAccess
        ? (typeof trustedHostUsageHome === "function" ? await trustedHostUsageHome() : null)
        : (typeof launched?.usageHome === "string" ? launched.usageHome : null);
      // The log of a Grok profile holds every session that used it, so the
      // session id names this child's records inside that log.
      const usageArtifact = grokUsageArtifactLocator({ root: usageHome, sessionId: job.sessionId });
      sessions.set(childId, { core, transport, sessionId: job.sessionId,
        assignment: sessionAssignment, assignmentHolder,
        jobId: job.jobId, selection, currentCheckoutProof: direct ? checkoutWriterProof : null,
        usageHome: typeof usageHome === "string" ? usageHome : null,
        usageArtifact,
        accessMode: hostAccess ? TRUSTED_HOST_ACCESS_MODE : null,
        hostRuntimeRevision: hostAccess ? hostProof.runtimeRevision : null,
        assertTargetCurrent: hostAccess ? assertTargetCurrent : null,
        updates, outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES,
        active: null, turnSettled: null, cancelIntent: false });
      pendingCleanup.delete(transport);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId,
        provider: "grok-build", model: selection.modelId,
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        ...(hostAccess ? { accessMode: TRUSTED_HOST_ACCESS_MODE } : {}),
        observedModelId: hostAccess ? job.configSelections.find((entry) => entry.id === "model").currentValue
          : transport.catalog.currentModelId,
        observedEffortId: selection.effortId,
        observedConfigSource: hostAccess ? "acp-session-config-echo:config-options" : "grok-initialize-model-state",
        observedConfigAt: new Date().toISOString(),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      try { assignmentHolder.retired = true; await sessionAssignment?.close(); } catch {}
      try { core?.shutdown(); } catch {}
      await cleanupTransport(transport);
      throw error;
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Grok resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, captureUsageArtifact, assertPromptRouteNotPaused }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId ||
        session.turnSettled || session.cancelIntent) throw new Error("Grok child is not the exact idle session");
    session.terminalObserved = false;
    session.cancelAfterTerminal = false;
    const hostSession = session.accessMode === TRUSTED_HOST_ACCESS_MODE;
    const hostMode = hostSession ? hostTransports.get(session.transport) ?? "host" : null;
    const operation = (async () => {
      if (session.core.state !== "READY") {
        // Name the idle fault; a bare state transition hid every such loss.
        let failure = null;
        try { failure = session.core.observe(jobId)?.failure ?? null; } catch {}
        const code = typeof failure?.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(failure.code)
          ? failure.code : "UNKNOWN";
        const { transportCause, transportExit } = session.transport.transportFailureEvidence();
        throw new Error(`Grok connection faulted before prompt: ${code}` +
          (transportCause ? `; cause=${transportCause}` : "") + (transportExit ? `; exit=${transportExit}` : ""));
      }
      // Served proofs are fresh or at most 30s old; reuse the window instead of
      // paying a full verification (digests plus bwrap isolation spawn) before
      // every prompt. The revision gate below still compares against this
      // session's exact selection.
      if (hostSession) {
        // A host session is judged against its own pinned executable and the
        // owner's login, not the confined namespace it never entered.
        const proof = await verifyTrustedHostRuntime();
        if (proof?.eligible !== true || proof.runtimeRevision !== session.hostRuntimeRevision) {
          throw new Error(proof?.eligible === false ? (proof.reason ?? "Grok trusted-host runtime is not verified")
            : "Grok trusted-host runtime changed before prompt");
        }
        session.assertTargetCurrent?.();
      } else {
        const proof = await verifyRuntime();
        if (proof?.egressVerified !== true || proof.runtimeRevision !== session.selection.runtimeRevision) {
          throw new Error("Grok provider route changed before prompt");
        }
      }
      if (!exactSessionConfig(session.core.observe(jobId), session.selection.modelId,
        session.promptEffort?.value ?? session.selection.effortId)) {
        throw new Error("Grok model or effort changed before prompt");
      }
      if (session.currentCheckoutProof) {
        const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
        await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
      }
      const start = session.updates.length;
      if (session.cancelIntent) throw new Error("Grok child was cancelled before prompt");
      if (typeof onLocalWrite === "function") session.transport.onLocalWrite(onLocalWrite);
      if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
      session.active = session.core.prompt(jobId, text, { expectedEffort: session.promptEffort });
      let terminal;
      try { terminal = await session.active; }
      finally { session.active = null; session.transport.onLocalWrite(null); }
      session.terminalObserved = true;

      const chunks = [];
      let outputBytes = 0;
      for (const { update } of session.updates.slice(start)) {
        if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") continue;
        outputBytes += Buffer.byteLength(update.content.text ?? "");
        if (outputBytes > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("Grok output bound exceeded");
        chunks.push(update.content.text);
      }
      const messages = chunks.length ? [{ actor: "agent", text: chunks.join(""),
        messageId: `m_${randomUUID().replaceAll("-", "")}` }] : [];
      const failure = terminal?.reason === "TRANSPORT_LOST"
        ? { ...(terminal.failure ?? {}), ...session.transport.transportFailureEvidence() }
        : terminal?.failure;
      const terminalSummary = { outcome: terminal?.outcome ?? null,
        completeness: terminal?.completeness ?? null, admissible: terminal?.admissible === true, reason: terminal?.reason ?? null,
        stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
        ...(failure ? { failure } : {}) };
      const originalTerminalJson = JSON.stringify(terminal);
      // Capture while this run's home still exists, including retained errors
      // and terminal failures. The host validates and bounds the actual read.
      const usageArtifact = session.usageArtifact ?? null;
      const usageEvidence = usageArtifact ? { usageArtifact } : {};
      if (usageArtifact && typeof captureUsageArtifact === "function")
        usageEvidence.usageCaptured = await captureUsageArtifact(usageArtifact);
      if (terminal?.outcome === "SUCCEEDED" && terminal?.completeness === "COMPLETE" &&
          terminal?.admissible === true && (!session.cancelIntent || session.cancelAfterTerminal)) {
        const next = session.core.continueSession(jobId);
        session.jobId = next.jobId;
        session.updates.length = 0;
        const result = { turnComplete: true, sessionClosed: false, nextJobId: next.jobId, terminalSummary, originalTerminalJson, messages,
          ...usageEvidence };
        return result;
      }
      // The agent answered with an error, refusal, limit or an acknowledged
      // deadline and its session is still consistent: keep the process and let
      // the owner's next message continue the same session. A host-solicited
      // permission refusal (PERMISSION_REFUSED) is recoverable too; only an
      // unexplained cancel, protocol violation, unreconciled race or transport
      // loss leaves the agent-side state uncertain.
      if ((!session.cancelIntent || session.cancelAfterTerminal) && !["UNSOLICITED_CANCEL", "PROTOCOL_VIOLATION", "CANCEL_RACE_UNRECONCILED", "TRANSPORT_LOST"].includes(terminal?.reason) && session.core.state === "READY" &&
          typeof session.core.recoverSession === "function") {
        let recovered = null;
        try { recovered = session.core.recoverSession(jobId); } catch { recovered = null; }
        if (recovered) {
          session.jobId = recovered.jobId;
          session.updates.length = 0;
          return { turnComplete: false, sessionClosed: false, sessionRetained: true,
            nextJobId: recovered.jobId, terminalSummary, messages, ...usageEvidence };
        }
      }
      if (session.assignmentHolder) session.assignmentHolder.retired = true;
      try { await session.assignment?.close(); } catch {}
      const released = await session.core.release(jobId);
      session.core.shutdown();
      let cleanup;
      try { cleanup = await cleanupTransport(session.transport); }
      catch { session.cancelIntent = true; }
      const clean = completeCleanup(cleanup, { host: hostMode });
      if (clean) sessions.delete(childId);
      return { turnComplete: false, sessionClosed: true,
        cleanupComplete: released.released === true && clean,
        cancelled: terminal?.outcome === "CANCELLED" &&
          terminal?.stopReason === "CANCEL_REQUESTED" && clean,
        terminalSummary, messages, ...usageEvidence };
    })();
    const settled = operation.then(
      (result) => ({ cancelled: result.cancelled === true,
        cleanupComplete: result.cleanupComplete === true }),
      () => ({ cancelled: false, cleanupComplete: false }),
    );
    session.turnSettled = settled;
    try { return await operation; }
    catch (error) {
      if (session.assignmentHolder) session.assignmentHolder.retired = true;
      try { await session.assignment?.close(); } catch {}
      try { await session.core.release(jobId); } catch {}
      session.core.shutdown();
      session.cancelIntent = true;
      try { await cleanupTransport(session.transport); sessions.delete(childId); } catch {}
      throw error;
    } finally { if (session.turnSettled === settled) session.turnSettled = null; }
  }

  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) {
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    session.cancelAfterTerminal = session.turnSettled != null && session.terminalObserved === true;
    session.cancelIntent = true;
    if (session.turnSettled) {
      if (session.active) try { session.core.cancel(jobId); } catch {}
      // A remote cancellation is advisory; only the terminal and exact reap
      // from sendMessage can claim that the active turn was cancelled.
      let timer;
      const timeout = Symbol("timeout");
      const settled = await Promise.race([session.turnSettled,
        new Promise((resolve) => { timer = setTimeout(() => resolve(timeout), 15_000); })]);
      clearTimeout(timer);
      if (settled === timeout) {
        try { await cleanupTransport(session.transport); sessions.delete(childId); } catch {}
        return { cancelled: false, reconciled: false, jobId, descendants: [] };
      }
      return { cancelled: settled?.cancelled === true,
        reconciled: settled?.cleanupComplete === true, jobId, descendants: [] };
    }
    let released;
    try { released = await session.core.release(jobId); } catch {}
    session.core.shutdown();
    let cleanup;
    try { cleanup = await cleanupTransport(session.transport); } catch {}
    const clean = completeCleanup(cleanup, { host: hostTransports.get(session.transport) ?? null });
    if (clean) sessions.delete(childId);
    const reconciled = released?.released === true && clean;
    return { cancelled: reconciled, reconciled, jobId, descendants: [] };
  }

  async function shutdown() {
    draining = true;
    const cleanedChildIds = [];
    const unconfirmedChildIds = [];
    for (const [childId, session] of sessions) {
      if (session.assignmentHolder) session.assignmentHolder.retired = true;
      try { await session.assignment?.close(); } catch {}
      session.cancelIntent = true;
      try { if (session.active) session.core.cancel(session.jobId); } catch {}
      try { session.transport.close(); } catch {}
      try { session.core.shutdown(); } catch {}
      try {
        await cleanupTransport(session.transport, { allowEscalated: true });
        sessions.delete(childId);
        cleanedChildIds.push(childId);
      } catch {
        unconfirmedChildIds.push(childId);
      }
    }
    // A host launch still in flight adopts and reaps its own transport once it
    // settles; wait for that so shutdown does not report empty beneath it.
    await Promise.allSettled([...pendingLaunches]);
    for (const transport of [...pendingCleanup]) {
      try { await cleanupTransport(transport, { allowEscalated: true }); } catch {}
    }
    let runtimeDrain;
    try { runtimeDrain = await drainRetainedStarts(); } catch {}
    return { confirmedEmpty: sessions.size === 0 && pendingCleanup.size === 0 &&
        runtimeDrain?.confirmedEmpty === true,
      cleanedChildIds, unconfirmedChildIds };
  }

  return Object.freeze({ kind: "grok-build", label: "Grok Build", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    trustedHost: hostCapable,
    trustedHostTargetModes: hostCapable ? ["read-only", "isolated-worktree", "current-branch"] : [],
    readOnlyRole: { roleId: "grok-readonly-contributor" }, worktreeRole: { roleId: "grok-worktree-contributor" }, readinessCheck, discoverModelOptions,
    resolveTarget, createSession, resumeSession: witnessResume(resumeSession), sendMessage, setSessionEffort, cancel, shutdown,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.hostRuntimeRevision ?? session.selection.runtimeRevision,
        installed: (session.hostRuntimeRevision === null ? await verifyRuntime()
          : await verifyTrustedHostRuntime())?.runtimeRevision ?? null } : null;
    } });
}

// Google Antigravity native ACP read-only adapter. The host CLI supplies the
// discovery catalog. The live ACP session confirms the exact model, effort,
// and permission mode before a prompt can be sent. A
// registration additionally requires an admitted read-only role, so this
// module's presence admits nothing on its own.
//
// Read-only here is enforced by two layers that this adapter relies on but
// does not own: the bwrap namespace (empty workspace, hidden host home and
// checkout, unshared network behind an exact CONNECT allowlist), and the
// vendor's `default` session mode, in which every file edit and command
// execution asks `session/request_permission` first and the staged ACP core
// denies native tools for readers. Only the two host-owned project tools can
// receive an exact-once approval inside their separate confined service.
// `auto_edit` and `yolo` are never selected.

import { createSessionEffortSetter } from "./host-agent-config.mjs";
import { validAcpMemoryToolArgs } from './host-memory-access.mjs';
import { beforeTransportRefusal, isBeforeTransportRefusal, markConfinedAttemptDrained, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { launchedRuntime } from './host-trusted-host-access.mjs';
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync, realpathSync, statSync } from "node:fs";
import { open as openFd } from "node:fs/promises";
import path from "node:path";
import { currentAgentOutputFolder, OUTPUT_MOUNT } from "./host-output-folder.mjs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";

import { AGY_ROLE_ID, agyCliSignInGuidance, agyCredentialHome, requireAgyPersonalOAuthMethod,
  runAgyDiscoveryOperation } from "./host-agy-runtime.mjs";
import { AGY_TESTED_CLI_VERSION, AGY_TESTED_SERVER_VERSION } from "./host-agy-candidate.mjs";
import { DIAGNOSTIC_OPERATIONS } from "./host-diagnostics.mjs";

const MAX_OUTPUT_BYTES = 64 * 1024;
const MODEL_CATALOG_TTL_MS = 10 * 60_000;
const PERSONAL_OAUTH_METHOD = "oauth-personal";
export const AGY_MODE_CONFIG_ID = "mode";
export const AGY_MODEL_CONFIG_ID = "model";
export const AGY_THINKING_CONFIG_ID = "thinking_level";
const AGY_DEFAULT_EFFORT = 'default';
// Fixed, data-free codes the host launch seam returns before a transport exists. Free-form launcher detail is
// never surfaced, and an unlisted code still fails closed with no suffix.
const SAFE_TRUSTED_HOST_LAUNCH_REASONS = new Set([
  "agy-runtime-changed-refresh-routes",
  "agy-runtime-identity-unavailable",
  "command-digest-mismatch",
  "command-not-resolved",
  "command-unreadable",
  "descriptor-not-host-minted",
  "host-scope-preparation-failed",
  "isolated-copy-unverified",
  "malformed-runtime",
  "registration-retired",
  "route-mismatch",
  "route-registration-refused",
  "route-registry-unavailable",
  "route-unavailable",
  "runtime-digest-changed",
  "runtime-digest-mismatch",
  "runtime-expired",
  "runtime-identity-changed",
  "runtime-not-host-owned",
  "runtime-was-altered",
  "selection-expired",
  "trusted-host-launch-unavailable",
  "trusted-host-mcp-cleanup-unconfirmed",
  "trusted-host-mcp-unavailable",
  "workspace-claim-not-canonical",
  "workspace-identity-changed",
]);
// The vendor's own gate: prompt before edits and execution. Never a read-only
// guarantee by itself, and never `auto_edit` or `yolo`.
export const AGY_PERMISSION_PROMPT_MODE = "default";
// Antigravity's own cadence is bimodal. Measured over one 3,950 s architect
// turn (401 logged steps): 396 inter-step gaps under 60 s, then three silent
// phases of 968 s, 853 s and 637 s while it planned. The former 300 s idle
// budget expired inside that silent distribution, so the host sent
// session/cancel, Antigravity answered "The request was cancelled by the
// client", and the turn was recorded FAILED/REQUEST_TIMEOUT after the agent had
// already produced its result. 25 of 26 recorded AGY turn failures were this.
//
// Ordinary turns have no host deadline: slow planning is not a failure.
// Owner cancellation and genuine transport failures still stop a session.
export const AGY_PROMPT_IDLE_TIMEOUT_MS = null;
export const AGY_PROMPT_REQUEST_TIMEOUT_MS = null;

// Native 1.3.0 tools.py classifies these tools as edits. The title is emitted
// by the server, not inferred from the agent's prose or a model risk verdict.
const AGY_EDIT_TOOLS = new Set(["create_file", "edit_file", "write_file",
  "replace_file_content", "multi_replace_file_content", "write_to_file"]);
const AGY_FILE_FIELDS = ["TargetFile", "target_file", "FilePath", "file_path",
  "AbsolutePath", "absolute_path", "path"];

function workspacePathAllowed(target, cloneRoot, { directory = false, sandboxRoot = "/workspace" } = {}) {
  if (typeof target !== "string" || target.includes("\0") ||
      path.posix.normalize(target) !== target ||
      (!(directory && target === sandboxRoot) && !target.startsWith(sandboxRoot + "/")) ||
      target.split("/").includes(".git")) return false;
  // Point-in-time validation complements the independently attested namespace;
  // it cannot replace the read-only system and .git mounts during execution.
  try {
    if (typeof cloneRoot !== 'string' || !path.isAbsolute(cloneRoot) ||
        realpathSync(cloneRoot) !== cloneRoot || !lstatSync(cloneRoot).isDirectory()) return false;
    if (target === sandboxRoot) return directory;
    const parts = target.slice(sandboxRoot.length + 1).split('/');
    let current = cloneRoot;
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]);
      let info;
      try { info = lstatSync(current); }
      catch (error) { if (!directory && error.code === 'ENOENT') return true; return false; }
      if (info.isSymbolicLink() || (index < parts.length - 1 ? !info.isDirectory()
        : directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) return false;
    }
    return true;
  } catch { return false; }
}

function reportFileAllowed(target, output) {
  if (output?.mounted !== true || typeof target !== "string" || !target.startsWith(OUTPUT_MOUNT + "/")) return false;
  try {
    output.assertCurrent();
    return workspacePathAllowed(target, path.join(output.record.parentPath, output.record.name),
      { sandboxRoot: OUTPUT_MOUNT });
  } catch { return false; }
}

export function agyIsolatedWorktreePermissionDecision(permission, cloneRoot = null, {
  observedCall = false, observedToolName = null, reportOutput = null, workspaceNativeEdits = false,
} = {}) {
  const toolCall = permission?.toolCall, rawInput = toolCall?.rawInput;
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput) ||
      Buffer.byteLength(JSON.stringify(rawInput)) > 1024 * 1024 ||
      permission._meta != null || toolCall._meta != null ||
      ["sandbox_permissions", "permission_profile", "approval", "env"].some(key =>
        Object.hasOwn(rawInput, key))) return null;
  if (toolCall.kind === "edit") {
    const titleName = /^Run (\w+)\?$/.exec(toolCall.title ?? "")?.[1];
    // The current native tools report their identity in the observed call
    // name and their target in Path, separately from a human display title
    // that does not match the legacy `Run <tool>?` form. Only an identity
    // observed on the preceding tool call can select this form; a name that
    // first appears in the permission subject itself authorizes nothing.
    const observedName = observedCall && AGY_EDIT_TOOLS.has(observedToolName) &&
      (toolCall.name == null || toolCall.name === observedToolName)
      ? observedToolName : null;
    const name = workspaceNativeEdits ? observedName ?? titleName : titleName;
    const nativeWrite = observedName === "write_file" && Object.hasOwn(rawInput, "Path");
    const nativeEdit = workspaceNativeEdits && observedName != null && Object.hasOwn(rawInput, "Path");
    const targets = nativeWrite ? ["Path"] :
      [...(nativeEdit ? ["Path"] : []), ...AGY_FILE_FIELDS.filter(key => Object.hasOwn(rawInput, key))];
    const target = rawInput[targets[0]];
    const allowed = nativeWrite
      ? Object.keys(rawInput).every(key => ["Path", "Content", "Overwrite"].includes(key)) &&
        typeof rawInput.Content === "string" &&
        (!Object.hasOwn(rawInput, "Overwrite") || typeof rawInput.Overwrite === "boolean") &&
        (reportFileAllowed(target, reportOutput) || workspaceNativeEdits && workspacePathAllowed(target, cloneRoot))
      : AGY_EDIT_TOOLS.has(name) && targets.length === 1 &&
        (workspacePathAllowed(target, cloneRoot) || reportFileAllowed(target, reportOutput));
    if (!allowed || toolCall.locations != null && (!Array.isArray(toolCall.locations) ||
      toolCall.locations.some(location => location.path !== target))) return null;
  } else if (toolCall.kind === "execute") {
    const commands = ["CommandLine", "command_line", "command"].filter(key => Object.hasOwn(rawInput, key));
    const dirs = ["Cwd", "cwd", "WorkingDir", "working_dir", "WorkingDirectory", "workingDirectory", "workdir"]
      .filter(key => Object.hasOwn(rawInput, key));
    if (commands.length !== 1 || dirs.length > 1) return null;
    const command = rawInput[commands[0]];
    if (typeof command !== "string" || !command.trim() || command.includes("\0") ||
        (!observedCall && toolCall.title !== command.trim()) ||
        !workspacePathAllowed(dirs.length ? rawInput[dirs[0]] : "/workspace", cloneRoot, { directory: true })) return null;
    // No command-string allowlist: kernel mounts and the leased namespace
    // confine arbitrary development commands, including their subprocesses.
  } else return null;
  if (!Array.isArray(permission.options)) return null;
  const options = permission.options.filter((option) => option.kind === "allow_once" &&
    typeof option.optionId === "string" && option.optionId.length > 0);
  return options.length === 1 ? options[0].optionId : null;
}

function agyProjectToolArguments(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!Object.hasOwn(raw, "arguments")) return raw;
  const { arguments: args, ...flat } = raw;
  if (args === null || typeof args !== "object" || Array.isArray(args) ||
      (Object.keys(flat).length > 0 && !isDeepStrictEqual(args, flat))) return null;
  return args;
}

const AGY_PROJECT_TOOL_PREFIX = "mcp_codex-project-tools_";

function agyBoundProjectShellCwd(cwd) {
  return typeof cwd === 'string' && /^\/(?:workspace|tmp)(?:\/|$)/.test(cwd) &&
    !/[\x00-\x1f\x7f]/.test(cwd) && !cwd.endsWith('/') &&
    path.posix.normalize(cwd) === cwd && !cwd.split('/').includes('.git');
}

export function agyProjectToolPermissionDecision(permission, { diagnostics = false, browser = false, toolNetworkDisabled = false, bound = false } = {}) {
  const tool = permission?.toolCall, meta = tool?._meta;
  if (permission?._meta != null || tool == null) return null;
  const nativeName = bound && typeof tool.name === "string" && tool.name.startsWith(AGY_PROJECT_TOOL_PREFIX)
    ? tool.name.slice(AGY_PROJECT_TOOL_PREFIX.length) : null;
  let toolName;
  if (meta == null) {
    toolName = nativeName;
  } else {
    if (meta.is_mcp_tool_call !== true || meta.mcp?.server !== 'codex-project-tools' ||
        Object.keys(meta).some(key => !['mcp', 'is_mcp_tool_call', 'prompt'].includes(key)) ||
        Object.keys(meta.mcp).sort().join() !== 'server,tool' ||
        (nativeName !== "web_search" && tool.title !== `codex-project-tools_${meta.mcp.tool}`) ||
        (nativeName !== null && nativeName !== meta.mcp.tool)) return null;
    toolName = meta.mcp.tool;
  }
  const nativeWeb = nativeName === 'web_search' && toolName === nativeName;
  if (tool.kind !== 'other' && !(nativeWeb && ['search', 'fetch'].includes(tool.kind))) return null;
  if (!['shell', 'memory_search', 'memory_read', ...(!toolNetworkDisabled ? ['web_search'] : []),
    ...(diagnostics && !toolNetworkDisabled ? ['host_diagnostics'] : []), ...(browser ? ['browser'] : [])].includes(toolName)) return null;
  let args = agyProjectToolArguments(tool.rawInput);
  if (args === null) return null;
  if ((nativeName === "shell" || nativeWeb) && Object.hasOwn(args, "toolSummary")) {
    // Antigravity adds a display summary to the native permission subject.
    // Keep it in call correlation and validate the operation separately.
    const { toolSummary, ...operationArgs } = args;
    if (typeof toolSummary !== "string") return null;
    args = operationArgs;
  }
  if (!bound) {
    const { arguments: nested, ...flat } = tool.rawInput;
    if (!isDeepStrictEqual(nested, flat)) return null;
  }
  // The broker checks that the directory exists inside the granted mounts
  // and reports a missing or changed directory before launching the shell.
  const valid = toolName === 'shell'
    ? typeof args.command === 'string' && args.command.length > 0 && args.command.length <= 12288 &&
      !args.command.includes('\0') && Object.keys(args).every(key => ['command', 'cwd', 'timeout_ms'].includes(key)) &&
      (args.cwd === undefined || args.cwd === '/workspace' || (bound && agyBoundProjectShellCwd(args.cwd))) &&
      (args.timeout_ms === undefined || Number.isInteger(args.timeout_ms) && args.timeout_ms >= 1 && args.timeout_ms <= 120000)
    : toolName === 'web_search'
      ? typeof args.query === 'string' && args.query.length > 0 && args.query.length <= 512 && Object.keys(args).join() === 'query'
      : ['memory_search', 'memory_read'].includes(toolName)
        ? validAcpMemoryToolArgs(toolName, args)
      : toolName === 'browser'
        ? typeof args.op === 'string' && ['open', 'text', 'title', 'screenshot', 'close'].includes(args.op) &&
          Object.keys(args).every(key => ['op', 'html'].includes(key)) &&
          (args.op !== 'open' || typeof args.html === 'string' && !args.html.includes('\0') &&
            Buffer.byteLength(args.html, 'utf8') <= 256 * 1024)
      : DIAGNOSTIC_OPERATIONS.includes(args.operation) && Object.keys(args).every(key => ['operation', 'filters'].includes(key)) &&
        (args.filters === undefined || args.filters !== null && typeof args.filters === 'object' && !Array.isArray(args.filters));
  const once = permission.options?.filter(option => option.kind === 'allow_once');
  return valid && once?.length === 1 ? once[0].optionId : null;
}

export function agyOwnerMcpPermissionDecision(permission, ownerMcpServers = []) {
  const tool = permission?.toolCall, meta = tool?._meta, raw = tool?.rawInput;
  if (!Array.isArray(ownerMcpServers) || ownerMcpServers.length === 0 ||
      permission?._meta != null || tool?.kind !== 'other' || meta?.is_mcp_tool_call !== true ||
      Object.keys(meta).some(key => !['mcp', 'is_mcp_tool_call', 'prompt'].includes(key)) ||
      Object.keys(meta.mcp ?? {}).sort().join() !== 'server,tool' ||
      !ownerMcpServers.includes(meta.mcp?.server) || meta.mcp.server === 'codex-project-tools' ||
      typeof meta.mcp.tool !== 'string' || meta.mcp.tool.length === 0 || meta.mcp.tool.length > 128 ||
      /[\u0000-\u001f\u007f]/u.test(meta.mcp.tool) ||
      tool.title !== `${meta.mcp.server}_${meta.mcp.tool}` ||
      raw == null || typeof raw !== 'object' || Array.isArray(raw) ||
      raw.arguments == null || typeof raw.arguments !== 'object' || Array.isArray(raw.arguments)) return null;
  const { arguments: args, ...flat } = raw;
  if (!isDeepStrictEqual(args, flat)) return null;
  const once = permission.options?.filter(option => option.kind === 'allow_once');
  return once?.length === 1 ? once[0].optionId : null;
}

// Bind exact-once approval to the server's preceding pending tool event and
// this active core job. A late request after cancellation never executes.
export function createAgyWorktreePermissionController(cloneRoot, { projectTools = false, diagnostics = false, browser = false,
  toolNetworkDisabled = false, ownerMcpServers = [], reportOutput = null, workspaceNativeEdits = false } = {}) {
  const calls = new Map();
  let activeJobId = null;
  return {
    observe(update, owner) {
      if (!["tool_call", "tool_call_update"].includes(update?.sessionUpdate) ||
          typeof update.toolCallId !== "string") return;
      if (activeJobId !== owner.jobId) {
        calls.clear();
        activeJobId = owner.jobId;
      }
      const key = update.toolCallId;
      if (update.sessionUpdate === "tool_call") {
        if (!calls.has(key) && calls.size < 4096) calls.set(key, {
          owner: structuredClone(owner), fields: structuredClone(update), used: false });
        return;
      }
      const call = calls.get(key);
      if (!call || call.used || call.owner.sessionId !== owner.sessionId) return;
      if (["completed", "failed"].includes(update.status)) {
        call.used = true;
        delete call.fields;
        delete call.owner;
        return;
      }
      for (const field of ["name", "kind", "status", "title", "rawInput", "locations", "_meta"]) {
        if (Object.hasOwn(update, field)) call.fields[field] = structuredClone(update[field]);
      }
    },
    decide(permission, job) {
      const tool = permission?.toolCall;
      const call = calls.get(tool?.toolCallId);
      if (!call || call.used || job?.jobId !== activeJobId ||
          job.phase !== "TURN_ACTIVE" || job.stopIntent !== "NONE" ||
          job.sessionId !== permission.sessionId || call.owner.sessionId !== job.sessionId) return null;
      const recorded = call.fields;
      if ((recorded.status ?? "pending") !== "pending" || (tool.status ?? "pending") !== "pending") return null;

      // The permission subject is an update to the same call and can omit
      // fields already advertised. A repeated operation field must agree.
      const projectCall = (recorded.kind === "other" ||
        (recorded.name === AGY_PROJECT_TOOL_PREFIX + "web_search" && ["search", "fetch"].includes(recorded.kind))) &&
        (recorded._meta?.mcp?.server === "codex-project-tools" ||
          (typeof recorded.name === "string" && recorded.name.startsWith(AGY_PROJECT_TOOL_PREFIX)));

      // A permission request cannot introduce a location the pending native
      // command never advertised. Reject it before consuming the one-shot call.
      if (recorded.kind === "execute" && recorded.locations === undefined && tool.locations !== undefined)
        return null;
      const fields = { ...recorded, ...tool };
      for (const field of ["name", "kind", "rawInput", "locations", "_meta", "title"]) {
        if (recorded[field] === undefined || tool[field] === undefined) continue;
        if (field === "rawInput" && projectCall) {
          const observed = agyProjectToolArguments(recorded.rawInput), requested = agyProjectToolArguments(tool.rawInput);
          if (observed === null || requested === null || !isDeepStrictEqual(observed, requested)) return null;
        } else if (!isDeepStrictEqual(recorded[field], tool[field])) {
          return null;
        }
      }
      call.used = true;
      delete call.fields;
      delete call.owner;
      const bound = { ...permission, toolCall: fields };
      return (projectTools ? agyProjectToolPermissionDecision(bound, { diagnostics, browser, toolNetworkDisabled, bound: true }) : null) ??
        (!toolNetworkDisabled ? agyOwnerMcpPermissionDecision(bound, ownerMcpServers) : null) ??
        agyIsolatedWorktreePermissionDecision(bound, cloneRoot, {
          observedCall: true, observedToolName: recorded.name, reportOutput, workspaceNativeEdits,
        });
    },
  };
}

function selector(job, { id = null, category = null }) {
  const matches = job.configSelections.filter((entry) => entry.type === "select" &&
    Array.isArray(entry.options) && (id === null || entry.id === id) &&
    (category === null || entry.category === category));
  return matches.length === 1 ? matches[0] : null;
}

function bounded(selection, maximum) {
  return selection !== null && selection.options.length > 0 && selection.options.length <= maximum
    ? selection : null;
}

function exactSelected(job, id, value) {
  return job.configSelections.some((entry) => entry.id === id && entry.currentValue === value);
}

function thinkingSelector(job) {
  const controls = job.configSelections.filter(entry =>
    entry.id === AGY_THINKING_CONFIG_ID || entry.category === 'thought_level');
  if (controls.length === 0) return null;
  const canonical = controls.filter(entry => entry.id === AGY_THINKING_CONFIG_ID && entry.category === 'thought_level');
  const thinking = controls.length === 1 ? controls[0] : canonical.length === 1 ? canonical[0] : null;
  if (!thinking || typeof thinking.id !== 'string' || !thinking.id.trim() || thinking.id !== thinking.id.trim() ||
      thinking.id.length > 64 || [AGY_MODEL_CONFIG_ID, 'mode'].includes(thinking.id) ||
      job.configSelections.filter(entry => entry.id === thinking.id).length !== 1 || thinking.type !== 'select' ||
      !Array.isArray(thinking.options) || thinking.options.length < 1 || thinking.options.length > 32)
    throw Error('Antigravity advertised an invalid thinking-level selector');
  const values = new Set();
  for (const option of thinking.options) {
    if (typeof option.value !== 'string' || !option.value.trim() || option.value !== option.value.trim() ||
        option.value.length > 256 || values.has(option.value) || typeof option.name !== 'string' ||
        !option.name.trim() || option.name.length > 256)
      throw Error('Antigravity advertised invalid thinking-level choices');
    values.add(option.value);
  }
  return thinking;
}

export async function selectAgyModelAndEffort(core, job, { modelId, effortId }) {
  const model = bounded(selector(job, { id: AGY_MODEL_CONFIG_ID, category: 'model' }), 64);
  if (model === null || !model.options.some(option => option.value === modelId))
    throw Error('Antigravity did not advertise the selected model in this session');
  job = await core.setConfigOption(job.jobId, model.id, modelId);
  const thinking = thinkingSelector(job);
  if (thinking === null) {
    if (effortId !== AGY_DEFAULT_EFFORT || !exactSelected(job, model.id, modelId))
      throw Error('Antigravity did not advertise a thinking level for this model');
    return { job, modelConfigId: model.id, effortConfigId: null, effectiveEffortId: null };
  }
  const hasExactEffort = thinking.options.some(option => option.value === effortId);
  const useCurrentEffort = effortId === AGY_DEFAULT_EFFORT && !hasExactEffort;
  const effectiveEffortId = useCurrentEffort ? thinking.currentValue : effortId;
  if (!thinking.options.some(option => option.value === effectiveEffortId))
    throw Error('Antigravity did not advertise the selected thinking level for this model');
  if (!useCurrentEffort) job = await core.setConfigOption(job.jobId, thinking.id, effectiveEffortId);
  if (!exactSelected(job, model.id, modelId) || !exactSelected(job, thinking.id, effectiveEffortId))
    throw Error('Antigravity did not confirm the exact model and thinking level');
  return { job, modelConfigId: model.id, effortConfigId: thinking.id, effectiveEffortId };
}

function terminalSummary(terminal) {
  return { outcome: terminal?.outcome ?? null, completeness: terminal?.completeness ?? null,
    reason: terminal?.reason ?? null, stopReason: terminal?.stopReason ?? null,
    cleanup: terminal?.cleanup ?? null, ...(terminal?.failure ? { failure: terminal.failure } : {}) };
}

/**
 * The exact option set this adapter hands the ACP core. Exported so the measured
 * turn policy is proven against the object the core actually receives, not
 * against source text that a comment could satisfy.
 */
export function agyCoreOptions() {
  return {
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume"],
    requireTextResponse: true, recoverPreWriteRefusals: true, sessionStartTimeoutMs: 120_000,
    promptRequestTimeoutMs: AGY_PROMPT_REQUEST_TIMEOUT_MS,
    promptIdleTimeoutMs: AGY_PROMPT_IDLE_TIMEOUT_MS, promptToolIdleTimeoutMs: AGY_PROMPT_IDLE_TIMEOUT_MS,
    // Every tool call and update is its own evidence event, so the core's
    // 256-event default faulted long agentic turns and lost the session.
    maxEventsPerJob: 4096, compactDiagnosticEvents: true,
    clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
  };
}

async function connect({ coreDir, launched, onSessionUpdate = null, onPromptResponse = null,
  permissionDecision = null }) {
  const { AcpControlCore } = await import(pathToFileURL(path.join(coreDir, "core.mjs")).href);
  const id = `agy_${randomUUID().replaceAll("-", "")}`;
  const core = new AcpControlCore({ transport: launched.transport, connectionId: id, coreInstanceId: id,
    ...agyCoreOptions(),
    ...(onSessionUpdate ? { onSessionUpdate } : {}),
    ...(onPromptResponse ? { onPromptResponse } : {}),
    ...(permissionDecision ? { permissionDecision } : {}) });
  return { core, connectionId: id };
}

function trustedHostPermission(permission, job) {
  if (job.stopIntent !== "NONE" || permission.sessionId !== job.sessionId ||
      !permission.toolCall || typeof permission.toolCall.toolCallId !== "string") return null;
  const once = permission.options.filter(option => option.kind === "allow_once");
  return once.length === 1 ? once[0].optionId : null;
}

// Proves the handshake is authenticated on the ACP wire from the private
// file-backed profile. `authenticate` refreshes the stored token through the
// leased CONNECT tunnel; it never opens a browser here, because the controlled
// BROWSER helper only emits a marker line that no observer is attached to
// consume, so a cold profile fails closed instead of starting a login.
async function authenticatedHandshake(core, hostAccess = false) {
  const negotiated = await core.initialize();
  requireAgyPersonalOAuthMethod(negotiated.authMethods);
  try {
    await core.authenticate(PERSONAL_OAUTH_METHOD);
  } catch (error) {
    if (!/no browser is available|no graphical display/i.test(String(error?.message ?? ""))) throw error;
    throw Object.assign(new Error(agyCliSignInGuidance(hostAccess),
      { cause: error }), { code: "AGY_OWNER_SIGN_IN_REQUIRED", failure: error.failure });
  }
  return negotiated;
}

function sessionError(error, cliHostAccess = null) {
  const message = error instanceof Error ? error.message : String(error);
  return /auth|login|onboard|unauthor|credential|-32000/i.test(message)
    ? new Error(cliHostAccess === null
      ? "Antigravity ACP refused the session: run the owner Connect action for this account, then re-admit"
      : agyCliSignInGuidance(cliHostAccess))
    : error;
}

function cleanupProven(result, hostAccess = false) {
  return result?.status === "CONFIRMED_EMPTY" &&
    (hostAccess ? result.trustedHost?.confirmed === true :
      result.remainingMembers === 0 && result.bridgeRootRemoved === true && result.credentialCopiesRemoved === true &&
      result.cleanupObligationRemoved === true &&
      result.providerEgress?.closed === true && result.providerEgress?.socketRemoved === true &&
      result.providerEgress?.remainingPeers === 0);
}

async function releaseLease(core, launched, { allowEscalated = false } = {}) {
  try { core.shutdown(); } catch {}
  try { return await launched.transport.reap({ allowEscalated }); }
  catch { return { status: "UNPROVEN", bridgeRootRemoved: false }; }
}

export async function probeAgyHostModelOptions(listHostModels) {
  const { stdout, runtimeRevision } = await listHostModels();
  const malformed = () => new Error("Antigravity host model listing has an unsupported format");
  if (typeof stdout !== "string" || Buffer.byteLength(stdout, "utf8") > 65_536) throw malformed();
  const models = new Map();
  const slugs = new Set();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^Available models:$/i.test(line)) continue;
    const row = /^([a-z0-9][a-z0-9._-]{0,127})(?: {2,}|\t+)([^\p{C}]{1,160})$/u.exec(line);
    if (row === null || slugs.has(row[1]) || slugs.size >= 256) throw malformed();
    const [, slug, display] = row;
    slugs.add(slug);
    const tier = /-(low|medium|high|xhigh|max)$/.exec(slug)?.[1];
    const namedTier = / \((low|medium|high|xhigh|extra high|max)\)$/i.exec(display);
    const confirmedTier = tier !== undefined &&
      namedTier?.[1].toLowerCase().replace("extra high", "xhigh") === tier;
    const id = confirmedTier ? slug.slice(0, -(tier.length + 1)) : slug;
    const label = confirmedTier ? display.slice(0, namedTier.index) : display;
    const model = models.get(id) ?? { id, label, effortOptions: [] };
    if (model.label !== label) throw malformed();
    models.set(id, model);
    if (confirmedTier) model.effortOptions.push({ id: tier, label: namedTier[1] });
    else model.effortOptions.push({ id: AGY_DEFAULT_EFFORT, label: "Provider default" });
  }
  if (!models.size || models.size > 64) throw malformed();
  return {
    modelOptions: [...models.values()],
    modeId: AGY_PERMISSION_PROMPT_MODE, modeConfigId: AGY_MODE_CONFIG_ID, modelConfigId: AGY_MODEL_CONFIG_ID,
    modelDiscovery: { source: "agy-host-models", observedAt: new Date().toISOString(),
      effortControl: "validated-at-session-open", billing: "unverified" },
    runtimeRevision,
  };
}

export async function probeAgySessionOptions({ featureDir, coreDir = path.join(featureDir, "acp"),
  verifyRuntime, createLeasedTransport } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof coreDir !== "string" || !path.isAbsolute(coreDir) ||
      typeof verifyRuntime !== "function" || typeof createLeasedTransport !== "function") {
    throw new TypeError("Antigravity discovery requires a staged feature and leased runtime");
  }
  const proof = await verifyRuntime({ fresh: true });
  if (!proof.eligible) throw new Error(proof.reason);
  const launched = await createLeasedTransport();
  const { core } = await connect({ coreDir, launched });
  let job = null;
  try {
    await authenticatedHandshake(core);
    try { job = await core.createSession({ cwd: launched.workspace ?? "/workspace" }); }
    catch (error) { throw sessionError(error); }
    const mode = bounded(selector(job, { id: AGY_MODE_CONFIG_ID, category: "mode" }), 32);
    if (mode === null || !mode.options.some((option) => option.value === AGY_PERMISSION_PROMPT_MODE)) {
      throw new Error("Antigravity ACP advertised no permission-prompt session mode");
    }
    job = await core.setConfigOption(job.jobId, mode.id, AGY_PERMISSION_PROMPT_MODE);
    if (!exactSelected(job, mode.id, AGY_PERMISSION_PROMPT_MODE)) {
      throw new Error("Antigravity ACP did not confirm its permission-prompt session mode");
    }
    const model = bounded(selector(job, { id: AGY_MODEL_CONFIG_ID, category: "model" }), 64);
    if (model === null) throw new Error("Antigravity ACP did not advertise one bounded model selector");
    const modelOptions = [];
    for (const choice of model.options) {
      job = await core.setConfigOption(job.jobId, model.id, choice.value);
      if (!exactSelected(job, model.id, choice.value))
        throw Error('Antigravity did not confirm the discovered model');
      const thinking = thinkingSelector(job);
      modelOptions.push({ id: choice.value, label: choice.name, effortConfigId: thinking?.id ?? null,
        effortOptions: thinking === null ? [{ id: AGY_DEFAULT_EFFORT, label: 'Provider default' }] :
          thinking.options.map(option => ({ id: option.value, label: option.name })) });
    }
    const released = await core.release(job.jobId);
    job = null;
    const cleanup = await releaseLease(core, launched);
    if (released.released !== true || !cleanupProven(cleanup)) {
      throw new Error("Antigravity discovery release or lease cleanup is unproven: " +
        JSON.stringify({ released: released.released, status: cleanup.status,
          remainingMembers: cleanup.remainingMembers, bridgeRootRemoved: cleanup.bridgeRootRemoved }));
    }
    return { modelOptions,
      modeId: AGY_PERMISSION_PROMPT_MODE, modeConfigId: mode.id, modelConfigId: model.id,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString(),
        effortControl: modelOptions.some(option => option.effortConfigId === null)
          ? "acp-session-config-or-provider-default" : "acp-session-config", billing: "unverified" },
      providerEgress: launched.providerEgress?.() ?? null,
      runtimeRevision: proof.runtimeRevision };
  } catch (error) {
    try { if (job) await core.release(job.jobId); } catch {}
    await releaseLease(core, launched, { allowEscalated: true });
    throw error;
  }
}

// The artifact this child's usage measurement is read from.
//
// A confined child writes its own trajectory in its own private lease home,
// and that home holds exactly one conversation, so the home names the
// artifact on its own.
//
// A host-authority child has no private home: the Antigravity server writes
// into the owner's credential home, where every conversation lives. There the
// session id names this child's own trajectory.
//
// The Antigravity conversation is not named after the ACP session id in the
// private home, so a session id there would name nothing and the measurement
// would resolve to no artifact at all.
export function agyUsageArtifactLocator({ hostAccess = false, usageHome = null, ownerHome, sessionId = null } = {}) {
  if (hostAccess) {
    if (typeof ownerHome !== "string" || ownerHome.length === 0) return null;
    return { agentKind: "agy", root: agyCredentialHome(ownerHome), sessionId };
  }
  return typeof usageHome === "string" && usageHome.length > 0
    ? { agentKind: "agy", root: usageHome } : null;
}

function wrapResumeCwdObserver(transport, onWireCwd) {
  if (typeof transport?.send !== "function" || typeof transport?.onMessage !== "function") {
    return transport;
  }
  let resumeRequestId = null;
  return new Proxy(transport, {
    get(target, prop, receiver) {
      if (prop === "send") {
        return (message) => {
          if (message?.method === "session/resume" && message.id != null) {
            resumeRequestId = message.id;
          }
          return target.send(message);
        };
      }
      if (prop === "onMessage") {
        return (handler) => target.onMessage((message) => {
          if (resumeRequestId !== null && message?.id === resumeRequestId && !Object.hasOwn(message, "method")) {
            const candidate = message?.result?.cwd ?? message?.result?.workingDirectory ??
              message?.result?.session?.cwd ?? null;
            if (typeof candidate === "string" && candidate.length > 0) onWireCwd(candidate);
          }
          return handler(message);
        });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const AGY_SESSION_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const AGY_META_MAX_BYTES = 64 * 1024;

function isSafeAgySessionToken(sessionId) {
  return typeof sessionId === "string" && AGY_SESSION_TOKEN_RE.test(sessionId) &&
    sessionId !== "." && sessionId !== ".." && !sessionId.includes("..");
}

async function inspectAgyConversationSidecar(ownerHome, sessionId) {
  if (typeof ownerHome !== "string" || !path.isAbsolute(ownerHome) || !isSafeAgySessionToken(sessionId)) {
    return null;
  }
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid)) return null;
  const handles = [];
  let convDirHandle = null;
  let dbHandle = null;
  let metaHandle = null;
  try {
    let parent = agyCredentialHome(ownerHome);
    for (const part of [null, "gemini", "antigravity-acp", "conversations"]) {
      const targetPath = part === null ? parent : `${parent}/${part}`;
      const dir = await openFd(targetPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      handles.push(dir);
      const info = await dir.stat();
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) !== 0) {
        return null;
      }
      parent = `/proc/self/fd/${dir.fd}`;
      convDirHandle = dir;
    }
    if (!convDirHandle) return null;
    try {
      dbHandle = await openFd(`${parent}/${sessionId}.db`,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      const dbInfo = await dbHandle.stat({ bigint: true });
      if (!dbInfo.isFile() || dbInfo.uid !== BigInt(uid) || dbInfo.nlink !== 1n || (dbInfo.mode & 0o022n) !== 0n) {
        return { dbExists: false, metaExists: false };
      }
    } catch (error) {
      if (error?.code === "ENOENT") return { dbExists: false, metaExists: false };
      return null;
    }
    try {
      metaHandle = await openFd(`${parent}/${sessionId}.meta`,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      const before = await metaHandle.stat({ bigint: true });
      if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n ||
          (before.mode & 0o022n) !== 0n || before.size < 2n || before.size > BigInt(AGY_META_MAX_BYTES)) {
        return { dbExists: true, metaExists: false };
      }
      const bytes = await metaHandle.readFile();
      const after = await metaHandle.stat({ bigint: true });
      if (BigInt(bytes.length) !== before.size || before.dev !== after.dev || before.ino !== after.ino ||
          before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
        return { dbExists: true, metaExists: false };
      }
      const parsed = JSON.parse(bytes.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { dbExists: true, metaExists: false };
      }
      return {
        dbExists: true,
        metaExists: true,
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : null,
        metaSha256: createHash("sha256").update(bytes).digest("hex"),
        mtimeNs: before.mtimeNs,
        ctimeNs: before.ctimeNs,
        ino: before.ino,
      };
    } catch (error) {
      if (error?.code === "ENOENT") return { dbExists: true, metaExists: false };
      return { dbExists: true, metaExists: false };
    }
  } catch {
    return null;
  } finally {
    await metaHandle?.close().catch(() => {});
    await dbHandle?.close().catch(() => {});
    for (const handle of handles.reverse()) {
      await handle.close().catch(() => {});
    }
  }
}

function verifySidecarDirectoryMatch(sidecar, expectedPath, previousPath, expectedRootIdentity) {
  if (!sidecar || sidecar.dbExists !== true || sidecar.metaExists !== true ||
      typeof sidecar.cwd !== "string" || !path.isAbsolute(sidecar.cwd)) {
    return null;
  }
  try {
    const info = lstatSync(expectedPath);
    const canonicalExpected = realpathSync(expectedPath);
    const canonicalSidecar = realpathSync(sidecar.cwd);
    if (!info.isDirectory() || info.isSymbolicLink() || canonicalExpected !== expectedPath ||
        canonicalSidecar !== expectedPath || sidecar.cwd !== expectedPath ||
        (previousPath != null && sidecar.cwd === previousPath)) {
      return null;
    }
    const observedRootIdentity = `${info.dev}:${info.ino}`;
    if (expectedRootIdentity && observedRootIdentity !== expectedRootIdentity) return null;
    return observedRootIdentity;
  } catch {
    return null;
  }
}

export async function canAgySessionSidecarRelocate({ ownerHome = homedir(), child } = {}) {
  if (child?.accessMode !== "trusted-full-host" || typeof child?.binding?.sessionId !== "string") {
    return false;
  }
  const sidecar = await inspectAgyConversationSidecar(ownerHome, child.binding.sessionId);
  return Boolean(sidecar?.dbExists === true && sidecar?.metaExists === true &&
    typeof sidecar.cwd === "string" && sidecar.cwd.length > 0);
}

function verifyLiveTransportProcessCwd(transport, expectedPath, expectedRootIdentity) {
  if (!transport || transport.closed === true ||
      typeof transport.hasExactLiveIdentity !== "function" ||
      transport.hasExactLiveIdentity() !== true) {
    return false;
  }
  const pid = transport.identity?.pid;
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      const procCwd = `/proc/${pid}/cwd`;
      const canonical = realpathSync(procCwd);
      if (canonical !== expectedPath) return false;
      if (expectedRootIdentity) {
        const info = statSync(procCwd);
        if (`${info.dev}:${info.ino}` !== expectedRootIdentity) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function verifyConnectionWireCwd(wireCwd, expectedPath, previousPath, expectedRootIdentity) {
  if (typeof wireCwd !== "string" || !wireCwd.length || !path.isAbsolute(wireCwd)) {
    return null;
  }
  try {
    const info = lstatSync(wireCwd);
    const canonical = realpathSync(wireCwd);
    if (!info.isDirectory() || info.isSymbolicLink() || canonical !== expectedPath ||
        wireCwd !== expectedPath || (previousPath != null && wireCwd === previousPath)) {
      return null;
    }
    const observedRootIdentity = `${info.dev}:${info.ino}`;
    if (expectedRootIdentity && observedRootIdentity !== expectedRootIdentity) return null;
    return observedRootIdentity;
  } catch {
    return null;
  }
}

export function createAgySessionSidecarRelocatedCwdVerifier({ ownerHome = homedir() } = {}) {
  if (typeof ownerHome !== "string" || !path.isAbsolute(ownerHome)) {
    throw new TypeError("Antigravity sidecar verifier requires an absolute owner home");
  }
  const snapshots = new Map();
  const verifyRelocatedCwd = async ({ childId, sessionId, expectedPath, previousPath,
    expectedRootIdentity, wireCwd, transport }) => {
    const pre = snapshots.get(childId);
    if (!pre || pre.sessionId !== sessionId || pre.dbExists !== true || pre.metaExists !== true) {
      throw Object.assign(new Error("Antigravity session sidecar baseline was not captured before resume"),
        { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    }
    if (!verifyLiveTransportProcessCwd(transport, expectedPath, expectedRootIdentity)) {
      throw Object.assign(new Error("Antigravity session transport closed or process cwd diverged from relocated checkout"),
        { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    }
    const wireRootIdentity = verifyConnectionWireCwd(
      wireCwd, expectedPath, previousPath, expectedRootIdentity);
    if (!wireRootIdentity) {
      throw Object.assign(new Error("Antigravity session/resume did not provide affirmative connection-bound cwd proof"),
        { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    }
    const post = await inspectAgyConversationSidecar(ownerHome, sessionId);
    const observedRootIdentity = verifySidecarDirectoryMatch(
      post, expectedPath, previousPath, expectedRootIdentity);
    if (!observedRootIdentity || observedRootIdentity !== wireRootIdentity) {
      throw Object.assign(new Error("Antigravity session/resume sidecar cwd does not match relocated checkout"),
        { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    }
    const updatedByResume = pre.cwd !== expectedPath || pre.metaSha256 !== post.metaSha256 ||
      post.mtimeNs > pre.mtimeNs || post.ctimeNs > pre.ctimeNs;
    if (!updatedByResume) {
      throw Object.assign(new Error("Antigravity session/resume did not write a fresh relocated cwd sidecar"),
        { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    }
    return {
      proven: true,
      observedPath: expectedPath,
      observedRootIdentity,
      source: "agy-connection-and-sidecar",
    };
  };
  verifyRelocatedCwd.beforeResume = async ({ childId, sessionId }) => {
    const pre = await inspectAgyConversationSidecar(ownerHome, sessionId);
    if (!pre || pre.dbExists !== true || pre.metaExists !== true) {
      throw Object.assign(new Error("Antigravity session sidecar is unavailable for relocated resume"),
        { code: "ACP_RELOCATED_CWD_UNPROVEN", beforeContact: true });
    }
    snapshots.set(childId, { sessionId, ...pre });
  };
  verifyRelocatedCwd.afterConfig = async ({ sessionId, expectedPath, previousPath,
    expectedRootIdentity, wireCwd, transport }) => {
    if (!verifyLiveTransportProcessCwd(transport, expectedPath, expectedRootIdentity)) return false;
    const wireRootIdentity = verifyConnectionWireCwd(
      wireCwd, expectedPath, previousPath, expectedRootIdentity);
    if (!wireRootIdentity) return false;
    const post = await inspectAgyConversationSidecar(ownerHome, sessionId);
    const observedRootIdentity = verifySidecarDirectoryMatch(
      post, expectedPath, previousPath, expectedRootIdentity);
    return observedRootIdentity !== null && observedRootIdentity === wireRootIdentity;
  };
  verifyRelocatedCwd.cleanup = (childId) => {
    snapshots.delete(childId);
  };
  return verifyRelocatedCwd;
}

export async function createAgyReadOnlyAdapter({ featureDir, coreDir = path.join(featureDir, "acp"),
  verifyRuntime, createLeasedTransport, createTrustedHostTransport = null,
  discoverCatalog,
  verifyRelocatedCwd = null, canResumeRelocatedChild = null,
  shutdownRuntime, inspectConfinedRestartCleanup, resolveReadOnlyTarget, runtimeRole, ownerHome = homedir() } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof verifyRuntime !== "function" || typeof createLeasedTransport !== "function" ||
      typeof discoverCatalog !== "function" ||
      (verifyRelocatedCwd !== null && typeof verifyRelocatedCwd !== "function") ||
      (canResumeRelocatedChild !== null && typeof canResumeRelocatedChild !== "function") ||
      typeof shutdownRuntime !== "function" || typeof resolveReadOnlyTarget !== "function" ||
      runtimeRole?.roleId !== AGY_ROLE_ID ||
      typeof runtimeRole?.runtimeRevision !== "string") {
    throw new TypeError("Antigravity adapter requires a ready read-only runtime");
  }
  if (typeof ownerHome !== "string" || !path.isAbsolute(ownerHome)) {
    throw new TypeError("Antigravity adapter requires an absolute owner home");
  }
  const sessions = new Map();
  const setSessionEffort = createSessionEffortSetter(sessions, session => ({
    id: session.effortConfigId, defaultValue: session.effectiveEffortId,
  }));
  const ownedTransports = new Set();
  const pendingLaunches = new Set();
  let catalog = null;
  let shuttingDown = false;

  async function launchOwnedTransport(options = undefined, trustedHost = null) {
    if (trustedHost !== null && typeof createTrustedHostTransport !== "function")
      throw Error("Antigravity trusted-host transport is unavailable");
    const pending = Promise.resolve().then(witnessLaunch(() => trustedHost === null ? createLeasedTransport(options)
      : createTrustedHostTransport({ ...options, trustedHost })));
    pendingLaunches.add(pending);
    let launched;
    try { launched = await pending; } finally { pendingLaunches.delete(pending); }
    const transport = launched?.transport;
    if (typeof transport?.reap === "function") {
      const originalReap = transport.reap.bind(transport);
      ownedTransports.add(transport);
      transport.reap = async (...args) => {
        const result = await originalReap(...args);
        if (cleanupProven(result, trustedHost !== null)) ownedTransports.delete(transport);
        return result;
      };
    }
    if (shuttingDown) {
      try { await transport?.reap?.({ allowEscalated: true }); } catch {}
      throw new Error("Antigravity adapter shut down during transport creation");
    }
    return launched;
  }

  // Freshness is mandatory at every call site: discovery passes fresh:true,
  // while the session-open path passes fresh:false and reuses the runtime's
  // short positive-proof window. No default, so the choice cannot go stale.
  let runtimeRevision = runtimeRole.runtimeRevision;

  const verifiedProof = (proof) => proof && proof.eligible && proof.runtimeIdentityVerified === true &&
    proof.confinementVerified === true && /^[a-f0-9]{64}$/.test(proof.runtimeRevision ?? '') ? proof : null;

  // Sandboxed and host-access sessions use separate sign-ins.
  const updateEvidence = (proof, hostAccess) =>
    (hostAccess ? proof.updateIdentity : proof.sandboxUpdateIdentity) ?? null;

  async function runtimeProof({ fresh, acceptChanged = false, hostAccess = null, observeOnly = false }) {
    const observed = await verifyRuntime({ fresh });
    if (hostAccess !== null && observed?.cliPath && observed.runtimeIdentityVerified && observed.confinementVerified &&
        !(hostAccess ? observed.trustedHostReady : observed.egressVerified)) {
      const reason = !hostAccess && observed.credentialHomeReady
        ? "AGY's configured network bridge is unavailable" : agyCliSignInGuidance(hostAccess);
      throw Object.assign(new Error(reason), { beforeContact: true });
    }
    const proof = verifiedProof(observed);
    if (!proof) return null;
    if (observeOnly) return proof;
    if (proof.runtimeRevision !== runtimeRevision) {
      if (!acceptChanged) return null;
      runtimeRevision = proof.runtimeRevision;
      catalog = null;
    }
    return proof;
  }

  const discoverModelOptions = () => runAgyDiscoveryOperation(discoverCurrentModels);

  async function discoverCurrentModels() {
    if (shuttingDown) return { refreshed: false, reason: "Antigravity adapter is shutting down" };
    if (!await runtimeProof({ fresh: true, acceptChanged: true })) {
      return { refreshed: false, reason: "Antigravity runtime changed" };
    }
    const result = await discoverCatalog();
    if (result.runtimeRevision !== runtimeRevision) {
      return { refreshed: false, reason: "Antigravity discovery used a different runtime revision" };
    }
    catalog = { ...result, catalogRevision: createHash("sha256").update(JSON.stringify(
      result.modelOptions.map(({ id, label, effortOptions }) => ({ id, label, effortOptions })),
    )).digest("hex") };
    return { refreshed: true };
  }

  async function readinessCheck(context) {
    const observed = await verifyRuntime({ fresh: context?.fresh === true });
    const proof = verifiedProof(observed);
    const sameRevision = proof !== null && proof.runtimeRevision === runtimeRevision;
    if (proof !== null && !sameRevision) {
      runtimeRevision = proof.runtimeRevision;
      catalog = null;
    }
    const fresh = Boolean(sameRevision && catalog !== null &&
      Date.now() - Date.parse(catalog.modelDiscovery.observedAt) <= MODEL_CATALOG_TTL_MS);
    const usingCli = Boolean(proof?.cliPath);
    const version = usingCli ? proof?.cliVersion ?? null : proof?.serverVersion ?? null;
    return { eligible: Boolean(fresh),
      status: fresh ? "ready" : proof ? "model-discovery-required" : "not-ready",
      reason: fresh ? null : proof ? "Refresh Antigravity models before selection"
        : observed?.reason ?? "Antigravity native server, confinement, or sign-in is unavailable",
      expectedVersion: usingCli ? AGY_TESTED_CLI_VERSION : AGY_TESTED_SERVER_VERSION, installedVersion: version,
      expectedCliVersion: usingCli ? AGY_TESTED_CLI_VERSION : null, installedCliVersion: proof?.cliVersion ?? null,
      runtimeIdentityVerified: proof !== null, confinementVerified: proof !== null,
      runtimeRevision: proof?.runtimeRevision ?? null, updateIdentity: proof?.updateIdentity ?? null,
      sandboxUpdateIdentity: proof?.sandboxUpdateIdentity ?? null,
      catalogRevision: fresh ? catalog.catalogRevision : null,
      modelOptions: fresh
        ? catalog.modelOptions.map(({ id, label, effortOptions }) => ({ id, label, effortOptions }))
        : [],
      modelDiscovery: fresh ? catalog.modelDiscovery : null };
  }

  async function resolveTarget({ targetMode, parentTaskId, checkoutWriterProof }) {
    if (targetMode === "isolated-worktree") return { target: "/workspace" };
    if (targetMode === "current-branch" && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ""))
      return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") throw new Error("Antigravity target mode is invalid");
    const target = await resolveReadOnlyTarget({ parentTaskId });
    if (target !== "/workspace") throw new Error("Antigravity target must be the empty confined workspace");
    return { target };
  }

  // A close whose first cleanup check was inconclusive leaves its entry behind.
  // Once that same transport proves it is empty, the entry must not block a
  // resume. A session nobody closed is never reaped here.
  async function retireClosedSession(childId) {
    const session = sessions.get(childId);
    if (!session) return true;
    if (session.turnSettled || session.cancelIntent !== true && session.transport.closed !== true) return false;
    let cleanup = null;
    try { cleanup = await session.transport.reap({ allowEscalated: true }); } catch {}
    if (!cleanupProven(cleanup, session.accessMode === "trusted-full-host")) return false;
    if (sessions.get(childId) === session) sessions.delete(childId);
    return !sessions.has(childId);
  }

  const staleSession = reason => Object.assign(
    new Error(`Antigravity selection, target, or runtime is stale (${reason})`), { staleReason: reason });

  // Everything that can refuse a session before a transport exists. Resumes run
  // it once before the host records possible contact, and again when opening.
  async function admitSession({ childId, sessionId: resumeSessionId = null, projectRoot = null, targetMode, target,
    worktree, checkoutWriterProof = null, verifyCurrentCheckout = null, selection, trustedHost = null }) {
    if (shuttingDown) throw new Error("Antigravity adapter is shutting down");
    const hostAccess = trustedHost !== null;
    // One unavailable check can be a timed-out probe. Check once more; the
    // approved runtime revision must still match exactly.
    const proof = await runtimeProof({ fresh: false, hostAccess }) ?? await runtimeProof({ fresh: true, hostAccess });
    const chosen = catalog?.modelOptions.find((entry) => entry.id === selection?.modelId) ?? null;
    const isolatedTargetValid = targetMode === "isolated-worktree" &&
      worktree?.lifecycleState === "active" && typeof worktree.path === "string" &&
      path.isAbsolute(worktree.path) && target === worktree.path;
    const directTargetValid = targetMode === "current-branch" && target === projectRoot &&
      target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === "function";
    const hostCwd = targetMode === "read-only" ? projectRoot : target;
    const targetValid = targetMode === "read-only" ? target === "/workspace" &&
      (!hostAccess || typeof hostCwd === "string" && path.isAbsolute(hostCwd)) : isolatedTargetValid || directTargetValid;
    if (!proof) throw staleSession("runtime-unavailable");
    if (!targetValid) throw staleSession("target-changed");
    if (selection?.runtimeRevision !== proof.runtimeRevision) throw staleSession("runtime-changed");
    if (chosen === null) throw staleSession("model-unavailable");
    if (selection.catalogRevision !== catalog.catalogRevision) throw staleSession("catalog-changed");
    if (!chosen.effortOptions.some(option => option.id === selection.effortId)) throw staleSession("effort-unavailable");
    if (!(resumeSessionId === null ? !sessions.has(childId) : await retireClosedSession(childId)))
      throw staleSession("previous-session-open");
    return { proof, chosen, hostAccess, hostCwd, directTargetValid };
  }

  // Nothing has been started yet, so a refused resume says so to the host.
  async function admitOpen(options) {
    try { return await admitSession(options); }
    catch (error) {
      if (options.sessionId != null && error instanceof Error) beforeTransportRefusal(error);
      throw error;
    }
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, projectRoot = null, parentTaskId, targetMode, target, worktree,
    checkoutWriterProof = null, verifyCurrentCheckout = null, relocatedWorkspace = null, selection, onProgress, onOutputChunk,
    onPromptResponse = null, diagnostics = null, trustedHost = null, writerScopeAuthority = null, assignment = null,
    browser = false }) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('Antigravity resume requires a prior sessionId');
    const { proof, chosen, hostAccess, hostCwd, directTargetValid } = await admitOpen({ childId,
      sessionId: resumeSessionId, projectRoot, targetMode, target, worktree, checkoutWriterProof,
      verifyCurrentCheckout, selection, trustedHost });
    if (relocatedWorkspace !== null) {
      if (resumeSessionId === null || !hostAccess || targetMode !== "isolated-worktree" ||
          typeof relocatedWorkspace !== "object" || Array.isArray(relocatedWorkspace) ||
          typeof relocatedWorkspace.expectedPath !== "string" || !path.isAbsolute(relocatedWorkspace.expectedPath) ||
          relocatedWorkspace.expectedPath !== hostCwd ||
          (relocatedWorkspace.previousPath != null &&
            (typeof relocatedWorkspace.previousPath !== "string" || relocatedWorkspace.previousPath === hostCwd))) {
        throw Object.assign(new Error("Antigravity relocated cwd check is invalid for this session"),
          { code: "ACP_RELOCATED_CWD_UNPROVEN", beforeContact: true });
      }
      if (typeof verifyRelocatedCwd !== "function") {
        throw Object.assign(new Error("Antigravity adapter cannot prove relocated cwd on session/resume"),
          { code: "ACP_RELOCATED_CWD_UNPROVEN", beforeContact: true });
      }
    }
    let hostTargetIdentity = null;
    if (hostAccess) {
      try {
        const info = statSync(hostCwd);
        if (!info.isDirectory() || realpathSync(hostCwd) !== hostCwd) throw Error("changed");
        hostTargetIdentity = `${info.dev}:${info.ino}`;
      } catch { throw Error("trusted-host workspace target changed"); }
    }
    const assertTargetCurrent = () => {
      if (hostAccess && targetMode === "isolated-worktree" &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== "function" ||
            writerScopeAuthority.isCurrent() !== true)) throw Error("ACP_WRITER_TARGET_AUTHORIZATION_CHANGED");
      if (hostAccess) {
        try {
          const info = statSync(hostCwd);
          if (!info.isDirectory() || realpathSync(hostCwd) !== hostCwd ||
              `${info.dev}:${info.ino}` !== hostTargetIdentity) throw Error("changed");
        } catch { throw Error("trusted-host workspace target changed"); }
      }
    };
    if (hostAccess) {
      assertTargetCurrent();
      if (directTargetValid) {
        const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
        await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
      }
    }
    if (resumeSessionId !== null && relocatedWorkspace !== null && typeof verifyRelocatedCwd?.beforeResume === "function") {
      await verifyRelocatedCwd.beforeResume({
        childId,
        sessionId: resumeSessionId,
        expectedPath: hostCwd,
        previousPath: relocatedWorkspace.previousPath ?? null,
        expectedRootIdentity: relocatedWorkspace.expectedRootIdentity ?? null,
      });
    }
    let launched;
    try {
      launched = await launchOwnedTransport({ ...(projectRoot === null ? {} : { projectRoot }), childId, ...(priorChildId ? { priorChildId } : {}), parentTaskId, targetMode,
        target: targetMode === "isolated-worktree" ? worktree?.path : target, worktree,
        ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(directTargetValid ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        ...(directTargetValid || hostAccess ? { modelId: selection.modelId, effortId: selection.effortId } : {}),
        ...(hostAccess ? { workspaceClaim: { targetMode, root: hostCwd }, assertTargetCurrent } : {}) }, trustedHost);
    } catch (error) {
      try { verifyRelocatedCwd?.cleanup?.(childId); } catch {}
      throw error;
    }
    const hostStarted = hostAccess && launched?.confined !== true && launched?.hostAccess?.readHost === true &&
      launched.hostAccess.writeHost === true && launched.hostAccess.runHostCommands === true;
    if ((hostAccess ? !hostStarted : !launched?.confined || launched?.networkAvailable !== true) ||
        typeof launched?.transport?.reap !== "function") {
      if (hostAccess && launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
        throw launched.startupError;
      try { await launched?.transport?.reap?.({ allowEscalated: true }); } catch {}
      if (hostAccess) {
        // The launcher detail can contain paths or process output. Surface only known reason codes.
        const launchReason = SAFE_TRUSTED_HOST_LAUNCH_REASONS.has(launched?.reason) ? launched.reason : null;
        const suffix = launchReason === null ? "" : `: ${launchReason}`;
        throw Object.assign(new Error(`Antigravity transport did not confirm trusted host access${suffix}`),
          { code: "AGY_TRUSTED_HOST_LAUNCH_REFUSED", launchReason });
      }
      throw new Error("Antigravity transport was not confined with provider access");
    }
    if (hostAccess) {
      try {
        assertTargetCurrent();
        if (directTargetValid) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
      } catch (error) {
        try { launched.transport.close(); } catch {}
        try { await launched.transport.reap(); } catch {}
        throw error;
      }
    }
    // Trusted-full-host assignment channel (token-gated host socket; OS
    // trust, not isolation). Registered by send interception before the
    // core exists; retired on release below. Confined leases never use
    // this (the helper refuses them), so the tool is unavailable there.
    let sessionAssignment = null;
    const assignmentHolder = { retired: false };
    if (hostAccess && assignment) {
      try {
        const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
        const started = await startAdapterTrustedAssignment({ featureDir, coreDir,
          nodePath: process.execPath,
          assignment, launched, childId, targetMode,
          assertCurrent: () => { if (shuttingDown || assignmentHolder.retired) throw Error('Antigravity session retired'); } });
        if (started === null && assignment.workspaceRefresh)
          throw Error('ACP_WORKSPACE_RECOVERY_NOTICE_UNAVAILABLE');
        if (started !== null) {
          sessionAssignment = started;
          launched = { ...launched, transport: interceptAdapterTrustedAssignment(launched.transport, started) };
        }
      } catch (error) {
        assignmentHolder.retired = true;
        try { await sessionAssignment?.close(); } catch {}
        try { await launched.transport.reap({ allowEscalated: true }); } catch {}
        throw error;
      }
    }
    let core = null;
    let observedWireCwd = null;
    if (resumeSessionId !== null && relocatedWorkspace !== null) {
      launched = { ...launched, transport: wrapResumeCwdObserver(launched.transport, (cwd) => { observedWireCwd = cwd; }) };
    }
    try {
      const { appendSessionUpdate } = await import(pathToFileURL(path.join(coreDir, "core.mjs")).href);
      const updates = [];
      const permissionRoot = targetMode === "isolated-worktree" ? worktree?.path : directTargetValid ? target : null;
      const permissions = hostAccess ? null : createAgyWorktreePermissionController(permissionRoot,
        { projectTools: projectRoot !== null, diagnostics: diagnostics !== null, browser: browser === true,
          toolNetworkDisabled: selection?.toolNetworkDisabled === true,
          ownerMcpServers: launched.transport.ownerMcpServers ?? [], reportOutput: currentAgentOutputFolder(),
          workspaceNativeEdits: directTargetValid });
      const connected = await connect({ coreDir, launched, onPromptResponse,
        permissionDecision: hostAccess ? trustedHostPermission : permissions ? (permission, job) => {
          const choice = permissions.decide(permission, job);
          return choice;
        } : null,
        onSessionUpdate: (update, owner) => {
          permissions?.observe(update, owner);
          const observedAt = new Date().toISOString();
          appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt });
            if (typeof onOutputChunk === "function" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
              return onOutputChunk(update.content.text, owner.jobId);
            }
          if (typeof onProgress === "function" &&
              ["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) {
            onProgress({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: "Agent tool call",
              status: update?.status ?? "observed", observedAt });
          }
        } });
      core = connected.core;
      const { connectionId } = connected;
      await authenticatedHandshake(core, hostAccess);
      let job;
      try { job = resumeSessionId === null ? await core.createSession({ cwd: hostAccess ? hostCwd : targetMode === "read-only" ? target : "/workspace" }) : await core.resumeSession({ sessionId: resumeSessionId, cwd: hostAccess ? hostCwd : targetMode === "read-only" ? target : "/workspace" }); }
      catch (error) { throw sessionError(error, proof.cliPath ? hostAccess : null); }
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core });
      let relocatedCwdProof = null;
      if (resumeSessionId !== null && relocatedWorkspace !== null) {
        const cwdProof = await verifyRelocatedCwd({
          childId,
          sessionId: job.sessionId,
          jobId: job.jobId,
          expectedPath: hostCwd,
          previousPath: relocatedWorkspace.previousPath ?? null,
          expectedRootIdentity: relocatedWorkspace.expectedRootIdentity ?? null,
          wireCwd: observedWireCwd,
          core,
          transport: launched.transport,
        });
        let wireCanonical = null;
        if (typeof observedWireCwd === "string") {
          try { wireCanonical = realpathSync(observedWireCwd); } catch { wireCanonical = null; }
        }
        let observedCanonical = null;
        let observedRootIdentity = null;
        if (typeof cwdProof?.observedPath === "string" && path.isAbsolute(cwdProof.observedPath)) {
          try {
            const info = lstatSync(cwdProof.observedPath);
            observedCanonical = realpathSync(cwdProof.observedPath);
            if (!info.isDirectory() || info.isSymbolicLink() || observedCanonical !== cwdProof.observedPath) {
              observedCanonical = null;
            } else {
              observedRootIdentity = `${info.dev}:${info.ino}`;
            }
          } catch {
            observedCanonical = null;
          }
        }
        const identityMatches = (!cwdProof?.observedRootIdentity || cwdProof.observedRootIdentity === observedRootIdentity) &&
          (!relocatedWorkspace.expectedRootIdentity || observedRootIdentity === relocatedWorkspace.expectedRootIdentity);
        const wireMatches = observedWireCwd === null || wireCanonical === hostCwd;
        if (cwdProof?.proven !== true || observedCanonical !== hostCwd ||
            (relocatedWorkspace.previousPath != null && observedCanonical === relocatedWorkspace.previousPath) ||
            !identityMatches || !wireMatches) {
          throw Object.assign(new Error("Antigravity session/resume did not prove the relocated working directory"),
            { code: "ACP_RELOCATED_CWD_UNPROVEN" });
        }
        assertTargetCurrent();
        relocatedCwdProof = Object.freeze({
          proven: true,
          observedPath: observedCanonical,
          observedRootIdentity,
          previousPath: relocatedWorkspace.previousPath ?? null,
          source: typeof cwdProof.source === "string" && cwdProof.source ? cwdProof.source : "adapter-probe",
        });
      }
      const mode = bounded(selector(job, { id: AGY_MODE_CONFIG_ID, category: "mode" }), 32);
      if (mode === null || mode.id !== catalog.modeConfigId ||
          !mode.options.some((option) => option.value === catalog.modeId)) {
        throw new Error("Antigravity did not advertise the discovered permission-prompt session mode");
      }
      const modeId = catalog.modeId;
      job = await core.setConfigOption(job.jobId, mode.id, modeId);
      const model = bounded(selector(job, { id: AGY_MODEL_CONFIG_ID, category: "model" }), 64);
      if (model === null || model.id !== catalog.modelConfigId ||
          !model.options.some((option) => option.value === selection.modelId)) {
        throw new Error("Antigravity did not advertise the selected model in this session");
      }
      const selected = await selectAgyModelAndEffort(core, job, selection);
      job = selected.job;
      if (Object.hasOwn(chosen, "effortConfigId") && selected.effortConfigId !== chosen.effortConfigId)
        throw Error('Antigravity thinking-level selector changed since discovery');
      if (!exactSelected(job, mode.id, modeId) ||
          !exactSelected(job, model.id, selection.modelId)) {
        throw new Error("Antigravity did not confirm exact permission-prompt mode and model");
      }
      if (relocatedCwdProof !== null) {
        assertTargetCurrent();
        if (launched.transport?.closed === true || launched.transport?.hasExactLiveIdentity?.() === false) {
          throw Object.assign(new Error("Antigravity relocated resume transport did not remain live"),
            { code: "ACP_RELOCATED_CWD_UNPROVEN" });
        }
        if (typeof verifyRelocatedCwd?.afterConfig === "function") {
          const stillHeld = await verifyRelocatedCwd.afterConfig({
            childId,
            sessionId: job.sessionId,
            jobId: job.jobId,
            expectedPath: hostCwd,
            previousPath: relocatedWorkspace.previousPath ?? null,
            expectedRootIdentity: relocatedWorkspace.expectedRootIdentity ?? null,
            wireCwd: observedWireCwd,
            core,
            transport: launched.transport,
          });
          if (stillHeld !== true) {
            throw Object.assign(new Error("Antigravity relocated cwd changed during session configuration"),
              { code: "ACP_RELOCATED_CWD_UNPROVEN" });
          }
        }
      }
      if (shuttingDown) throw new Error("Antigravity adapter shut down during session creation");
      // The artifact this child's measurement is read from.
      //
      // A confined child writes its own trajectory in its own private lease
      // home, and that home holds exactly one conversation, so the home names
      // the artifact. A host-authority child writes into the owner's
      // Antigravity credential home, where every conversation lives; there
      // the session id names this child's own trajectory.
      //
      // The Antigravity conversation is not named after the ACP session id in
      // the private home, so a session id there would name nothing and the
      // measurement would resolve to no artifact at all.
      const usageArtifact = agyUsageArtifactLocator({ hostAccess, usageHome: launched.usageHome,
        ownerHome, sessionId: job.sessionId });
      if (!hostAccess && typeof launched.transport.bindCleanupSession === "function") {
        // A failed observation leaves future crash recovery on hold. The live session remains usable.
        try { await launched.transport.bindCleanupSession({ sessionId: job.sessionId, connectionId }); } catch {}
      }
      sessions.set(childId, { core, transport: launched.transport, jobId: job.jobId,
        assignment: sessionAssignment, assignmentHolder,
        accessMode: hostAccess ? "trusted-full-host" : null,
        // What this process was started from; never rewritten while it lives.
        // A sandboxed session without evidence continues only on equality.
        launchedRuntime: hostAccess ? launchedRuntime(proof, trustedHost)
          : updateEvidence(proof, false) === null ? null
            : launchedRuntime({ ...proof, updateIdentity: updateEvidence(proof, false) }),
        runtimeRevision: proof.runtimeRevision,
        assertTargetCurrent: hostAccess ? assertTargetCurrent : null,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        // The artifact locator for this child's measurement. It is built once
        // here and reused for the turn-end capture, so the settled and the
        // in-progress measurement read exactly the same artifact.
        usageArtifact,
        sessionId: job.sessionId, updates, outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES,
        // The mode this session confirmed. The shared catalog is empty while
        // models are rediscovered after an update, so it cannot be read later.
        active: null, turnSettled: null, cancelIntent: false, modeConfigId: mode.id, modeId,
        modelConfigId: model.id, modelId: selection.modelId,
        effortConfigId: selected.effortConfigId, effectiveEffortId: selected.effectiveEffortId, completedTurns: 0 });
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId, provider: "agy",
        ...(hostAccess ? { accessMode: "trusted-full-host" } : {}),
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        model: selection.modelId,
        observedModelId: selection.modelId,
        ...(selected.effectiveEffortId === selection.effortId ? { observedEffortId: selection.effortId } : {}),
        observedConfigSource: selected.effortConfigId === null
          ? "acp-session-config-echo:model-only" : "acp-session-config-echo:config-options",
        observedConfigAt: new Date().toISOString(),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact ? { usageArtifact } : {}),
        ...(relocatedCwdProof === null ? {} : { relocatedCwdProof }),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      try { assignmentHolder.retired = true; await sessionAssignment?.close(); } catch {}
      try { core?.shutdown(); } catch {}
      try {
        const reaped = await launched.transport.reap({ allowEscalated: true });
        if (!hostAccess && reaped?.status === "CONFIRMED_EMPTY" &&
            (reaped.remainingMembers === undefined || reaped.remainingMembers === 0)) {
          markConfinedAttemptDrained(error);
        }
      } catch {}
      throw error;
    } finally {
      try { verifyRelocatedCwd?.cleanup?.(childId); } catch {}
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Antigravity resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function release(session) {
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    let wireReleased = false;
    try { wireReleased = (await session.core.release(session.jobId)).released === true; } catch {}
    try { session.core.shutdown(); } catch {}
    let cleanup;
    try { cleanup = await session.transport.reap(); }
    catch { cleanup = { status: "UNPROVEN", bridgeRootRemoved: false }; }
    const cleaned = cleanupProven(cleanup, session.accessMode === "trusted-full-host");
    return { wireReleased, complete: wireReleased && cleaned, reconciled: cleaned };
  }

  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, assertPromptRouteNotPaused, captureUsageArtifact, verifyRuntimeUpdate = null }) {
    const session = sessions.get(childId);
    if (shuttingDown || !session || session.sessionId !== sessionId || session.jobId !== jobId ||
        session.turnSettled || session.cancelIntent) {
      throw new Error("Antigravity child is not the exact available session");
    }
    session.cancelResolution = null;
    const operation = (async () => {
      try {
        const hostAccess = session.accessMode === "trusted-full-host";
        const launched = session.launchedRuntime;
        const installed = launched === null || verifyRuntimeUpdate === null ? null
          : await runtimeProof({ fresh: false, hostAccess, observeOnly: true });
        // A process started before an in-place update continues only with the
        // host's proof that the installed runtime is that update of its route.
        if (installed !== null && installed.runtimeRevision !== launched.runtimeRevision
          ? await verifyRuntimeUpdate(installed.runtimeRevision, updateEvidence(installed, hostAccess)) !== true
          : (await runtimeProof({ fresh: false, hostAccess }))?.runtimeRevision !== session.runtimeRevision) throw new Error("Antigravity runtime changed before prompt");
        const observed = session.core.observe(jobId);
        const effortMatches = session.effortConfigId === null
          ? thinkingSelector(observed) === null
          : exactSelected(observed, session.effortConfigId, session.promptEffort?.value ?? session.effectiveEffortId);
        if (!exactSelected(observed, session.modeConfigId, session.modeId) ||
            !exactSelected(observed, session.modelConfigId, session.modelId) ||
            !effortMatches) {
          throw new Error("Antigravity mode, model or thinking level changed before prompt");
        }
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
        }
        session.assertTargetCurrent?.();
        if (session.cancelIntent) throw new Error("Antigravity child was cancelled before prompt");
        const cursor = session.updates.length;
        const localWrites = [];
        if (typeof session.transport.onLocalWrite === "function") {
          session.transport.onLocalWrite((event) => {
            if (event.method === "session/prompt" && typeof onLocalWrite === "function") {
              localWrites.push(Promise.resolve().then(() => onLocalWrite(event)));
            }
          });
        }
        if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
        session.active = session.core.prompt(jobId, text, { allowSilentCompact: true, expectedEffort: session.promptEffort });
        const terminal = await session.active;
        const originalTerminalJson = JSON.stringify(terminal);
        session.active = null;
        session.transport.onLocalWrite?.(null);
        await Promise.all(localWrites);
        const turn = session.updates.slice(cursor).filter((entry) => entry.jobId === jobId);
        const chunks = [];
        let bytes = 0;
        for (const { update } of turn) {
          if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") continue;
          bytes += Buffer.byteLength(update.content.text ?? "");
          if (bytes > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("Antigravity output exceeded the message bound");
          chunks.push(update.content.text);
        }
        const usage = turn.filter(({ update }) => update?.sessionUpdate === "usage_update" &&
          update.cost?.currency === "USD" && Number.isFinite(update.cost?.amount) &&
          update.cost.amount >= 0).at(-1);
        const cost = usage ? { usageUsd: usage.update.cost.amount,
          usageSource: "provider-reported", usageObservedAt: usage.observedAt } : {};
        const usageObservation = turn.filter(({ update }) => update?.sessionUpdate === "usage_update").at(-1);
        if (usageObservation) cost.usageObservation = usageObservation;
        const messages = chunks.length ? [{ actor: "agent", text: chunks.join(""),
          messageId: `m_${randomUUID().replaceAll("-", "")}` }] : [];
        const complete = terminal?.outcome === "SUCCEEDED" &&
          terminal?.completeness === "COMPLETE" && terminal?.admissible === true;
        // The Antigravity harness reports no token split of its own, so the
        // artifact tier reads this child's own trajectory. The adapter only
        // names the artifact; the host resolves the trajectory and parses it.
        // The locator is the one built at session open, so the settled and the
        // in-progress measurement read exactly the same artifact.
        const usageArtifact = session.usageArtifact ?? null;
        // The lease is released before the host persists the result, and the
        // release removes the lease home, so the artifact is read while the
        // home still exists.
        const cancelBeforeCapture = session.cancelIntent === true;
        const usageCaptured = usageArtifact && typeof captureUsageArtifact === "function"
          ? await captureUsageArtifact(usageArtifact) : null;
        const usageEvidence = {
          ...(usageArtifact ? { usageArtifact } : {}),
          ...(usageCaptured ? { usageCaptured } : {}),
        };
        // A cancel that lands while the capture is running must not be
        // swallowed by the success path. The turn is not continued, the
        // session is released, and the caller is told the cancel took
        // effect. Continuing would report a success the owner never asked
        // for and leave a session that refuses every later prompt.
        const cancelledDuringCapture = !cancelBeforeCapture && session.cancelIntent === true;
        if (complete && !shuttingDown && !session.cancelIntent) {
          const next = session.core.continueSession(jobId);
          session.jobId = next.jobId;
          session.completedTurns += 1;
          session.updates.length = 0;
          const result = { turnComplete: true, terminalSummary: terminalSummary(terminal), originalTerminalJson,
            sessionClosed: false, nextJobId: next.jobId, messages, ...cost, ...usageEvidence };
          return result;
        }
        // The agent answered with an error, refusal, limit or an acknowledged
        // deadline and its session is still consistent: keep the process and
        // let the owner's next message continue the same session.
        if (!shuttingDown && !session.cancelIntent && session.core.state === "READY" &&
            typeof session.core.recoverSession === "function") {
          let recovered = null;
          try { recovered = session.core.recoverSession(jobId); } catch { recovered = null; }
          if (recovered) {
            session.jobId = recovered.jobId;
            session.updates.length = 0;
            return { turnComplete: false, sessionClosed: false, sessionRetained: true,
              nextJobId: recovered.jobId, terminalSummary: terminalSummary(terminal), originalTerminalJson, messages, ...cost, ...usageEvidence };
          }
        }
        const closed = await release(session);
        if (closed.reconciled) sessions.delete(childId);
        // A broken wire cannot acknowledge release. The exact local lease
        // can still be proved empty and a later prompt-free resume is safe.
        const brokenWire = terminal?.completeness === "INCOMPLETE" &&
          (terminal.reason === "TRANSPORT_LOST" || terminal.reason === "TRANSPORT_WRITE_FAILED");
        return { turnComplete: false, terminalSummary: terminalSummary(terminal), originalTerminalJson,
          sessionClosed: closed.reconciled, reconciled: closed.reconciled,
          cleanupComplete: brokenWire ? closed.reconciled : closed.complete,
          cancelled: closed.complete && ((terminal?.outcome === "CANCELLED" &&
            terminal?.completeness === "COMPLETE" && terminal?.reason === "CANCELLED_BY_PARENT" &&
            terminal?.stopReason === "CANCEL_REQUESTED") || cancelledDuringCapture),
          messages, ...cost, ...usageEvidence };
      } catch (error) {
        let retainPreWrite = false;
        if (error?.code === "PROMPT_PRE_WRITE_REFUSED" && !shuttingDown && !session.cancelIntent &&
            session.core.state === "READY") {
          try { retainPreWrite = session.core.observe(jobId).phase === "BOUND"; } catch {}
        }
        if (retainPreWrite) {
          session.active = null;
          try { session.transport.onLocalWrite?.(null); } catch {}
          return { turnComplete: false, sessionClosed: false, sessionRetained: true,
            nextJobId: jobId, messages: [], terminalSummary: {
              outcome: "BLOCKED", completeness: "COMPLETE", reason: "PROMPT_PRE_WRITE_REFUSED",
              failure: { code: "PROMPT_PRE_WRITE_REFUSED", method: "session/prompt", deadline: null,
                updatesObserved: 0, replaySafe: false,
                ...(error.transportCause ? { transportCause: error.transportCause } : {}) },
            } };
        }
        try { session.transport.onLocalWrite?.(null); } catch {}
        // A turn that failed after the provider consumed tokens still has a
        // trajectory. It is captured before the release removes the lease
        // home, and attached to the error, so the split is not lost with a
        // turn that already cost tokens.
        try {
          const usageArtifact = session.usageArtifact ?? null;
          if (usageArtifact !== null && typeof captureUsageArtifact === "function") {
            const captured = await captureUsageArtifact(usageArtifact);
            if (captured) {
              error.usageArtifact = usageArtifact;
              error.usageCaptured = captured;
            }
          }
        } catch {}
        const closed = await release(session);
        if (closed.reconciled) sessions.delete(childId);
        session.cancelResolution = { cancelled: false, reconciled: closed.reconciled };
        throw error;
      }
    })();
    const settled = operation.then((result) => ({ cancelled: result.cancelled === true,
      reconciled: result.reconciled === true }),
    () => session.cancelResolution ?? { cancelled: false, reconciled: false });
    session.turnSettled = settled;
    try { return await operation; }
    finally { if (session.turnSettled === settled) session.turnSettled = null; }
  }

  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) {
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    session.cancelIntent = true;
    if (!session.turnSettled) {
      const closed = await release(session);
      if (closed.reconciled) sessions.delete(childId);
      return { cancelled: closed.complete, reconciled: closed.reconciled, jobId, descendants: [] };
    }
    try { if (session.active) session.core.cancel(jobId); } catch {}
    let timer;
    const timeout = Symbol("cancel-timeout");
    const settled = await Promise.race([session.turnSettled,
      new Promise((resolve) => { timer = setTimeout(() => resolve(timeout), 15_000); })]);
    clearTimeout(timer);
    if (settled === timeout) {
      try { await session.transport.reap({ allowEscalated: true }); } catch {}
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    return { cancelled: settled.cancelled === true, reconciled: settled.reconciled === true,
      jobId, descendants: [] };
  }

  async function shutdown({ deadlineMs = 30_000 } = {}) {
    shuttingDown = true;
    const deadline = Date.now() + Math.max(1_000, Math.min(deadlineMs, 60_000));
    const owned = [...sessions.keys()];
    await Promise.all([...sessions.entries()].map(async ([childId, session]) => {
      if (session.active) {
        session.cancelIntent = true;
        try { session.core.cancel(session.jobId); } catch {}
      }
      if (Date.now() >= deadline) return;
      try { await cancel({ childId, sessionId: session.sessionId, jobId: session.jobId }); } catch {}
      if (!sessions.has(childId) || Date.now() >= deadline) return;
      try {
        if (cleanupProven(await session.transport.reap({ allowEscalated: true }),
          session.accessMode === "trusted-full-host")) {
          sessions.delete(childId);
        }
      } catch {}
    }));
    if (pendingLaunches.size > 0 && Date.now() < deadline) {
      let timer;
      await Promise.race([Promise.allSettled([...pendingLaunches]),
        new Promise((resolve) => { timer = setTimeout(resolve, deadline - Date.now()); })]);
      clearTimeout(timer);
    }
    if (Date.now() < deadline) {
      await Promise.all([...ownedTransports].map(async (transport) => {
        try { await transport.reap({ allowEscalated: true }); } catch {}
      }));
    }
    let runtimeCleanup;
    try { runtimeCleanup = await shutdownRuntime(); }
    catch { runtimeCleanup = { confirmedEmpty: false }; }
    return { confirmedEmpty: sessions.size === 0 && ownedTransports.size === 0 &&
        pendingLaunches.size === 0 && runtimeCleanup?.confirmedEmpty === true,
      cleanedChildIds: owned.filter((childId) => !sessions.has(childId)),
      unreconciledChildIds: [...sessions.keys()],
      unreconciledTransportCount: ownedTransports.size,
      pendingLaunchCount: pendingLaunches.size,
      runtimePendingStartupCount: runtimeCleanup?.pendingStartupCount ?? null,
      runtimeActiveLeaseCount: runtimeCleanup?.activeLeaseCount ?? null };
  }

  return Object.freeze({ kind: "agy", label: "Antigravity CLI", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    resumeReconstructedWorkspace: typeof createTrustedHostTransport === "function",
    resumeRelocatedWorkspace: typeof createTrustedHostTransport === "function" && typeof verifyRelocatedCwd === "function",
    ...(typeof canResumeRelocatedChild === "function" ? { canResumeRelocatedChild } : {}),
    trustedHost: typeof createTrustedHostTransport === "function",
    trustedHostTargetModes: typeof createTrustedHostTransport === "function"
      ? ["read-only", "isolated-worktree", "current-branch"] : [],
    readOnlyRole: runtimeRole, readinessCheck, discoverModelOptions, resolveTarget,
    createSession, resumeSession: witnessResume(resumeSession), sendMessage, setSessionEffort, cancel, shutdown,
    verifySessionAdmission: async options => { await admitSession(options); },
    ...(typeof inspectConfinedRestartCleanup === "function" ? {
      inspectConfinedRestartCleanup: request => sessions.has(request?.childId) ? false : inspectConfinedRestartCleanup(request),
    } : {}),
    liveHostRuntime: childId => {
      const session = sessions.get(childId);
      return !shuttingDown && session?.launchedRuntime && !session.cancelIntent
        ? { sessionId: session.sessionId, ...session.launchedRuntime } : null;
    },
    // The runtime revision installed now, with the evidence for this session's
    // own sign-in; null when it cannot be verified. Observing never adopts it.
    installedHostRuntime: async childId => {
      const session = sessions.get(childId);
      const hostAccess = session?.accessMode === "trusted-full-host";
      const proof = !session?.launchedRuntime ? null
        : await runtimeProof({ fresh: false, hostAccess, observeOnly: true });
      return proof === null ? null
        : { runtimeRevision: proof.runtimeRevision, updateIdentity: updateEvidence(proof, hostAccess) };
    },
    // For a session without update evidence, which only equality continues.
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.runtimeRevision,
        installed: (await runtimeProof({ fresh: false, hostAccess: session.accessMode === "trusted-full-host",
          observeOnly: true }))?.runtimeRevision ?? null } : null;
    },
    modeConfigId: AGY_MODE_CONFIG_ID });
}

// Claude Code ACP read-only lifecycle adapter. This module is packaged but is
// NOT registered by host-runtime: an exact installed adapter, CLI identity,
// confinement plan, and the runtime role must be supplied and checked first.
// The canonical ACP core is staged from scripts/acp, not copied into source.
//
// A trusted full-host session is a separate, explicit path: the host passes an
// opaque owner selection, the injected host launcher starts the pinned closure
// as the desktop user, and this adapter keeps its ordinary ACP core, exact
// model/effort checks, output drain, cancellation and reap. A missing launcher,
// refused launch or unadvertised host mode fails the session; it never falls
// back to the confined launcher, and a confined launch never becomes a host one.

import { createSessionEffortSetter } from "./host-agent-config.mjs";
import { beforePromptWriteRefusal, claudeLimitedUntil, isBeforePromptWriteRefusal, isBeforeTransportRefusal, witnessLaunch, witnessResume } from "./host-catalog-lease.mjs";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { currentAgentOutputFolder, OUTPUT_MOUNT } from "./host-output-folder.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validAcpMemoryToolArgs } from "./host-memory-access.mjs";
import { claudeUsageLimitNotice } from "./host-recovery-policy.mjs";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import { launchedRuntime, liveRuntimeCurrent, liveRuntimeHooks } from "./host-trusted-host-access.mjs";

const { adapter: EXPECTED_ADAPTER_VERSION, cli: EXPECTED_CLI_VERSION } = TESTED_ACP_VERSIONS['claude-code'];
const MAX_OUTPUT_BYTES = 64 * 1024;
// A model the CLI offers with no thought-level selector carries exactly this
// one reserved effort id. It must never appear beside real levels, and it
// selects no level at session creation.
const NO_EFFORT_OPTION_ID = "none";
// The same control table as host-claude-runtime.mjs, duplicated so neither
// module imports the other; host-claude-controls.test.mjs compares them. Mode
// is target-specific: read-only stays default, while an admitted isolated
// worktree uses acceptEdits inside the confined /workspace mount.
const SESSION_CONTROLS = Object.freeze([
  Object.freeze({ id: "model", category: "model", pinned: null }),
  Object.freeze({ id: "mode", category: "mode", pinned: Object.freeze({
    readOnly: "default", isolatedWorktree: "acceptEdits", trustedHost: "bypassPermissions" }) }),
  Object.freeze({ id: "effort", category: "thought_level", pinned: null }),
  Object.freeze({ id: "fast", category: "speed", pinned: "off" }),
  Object.freeze({ id: "ultracode", category: "model_config", pinned: null }),
  // Installed Claude ACP exposes this only for owner-configured personas.
  // Preserve the session's current persona; the ACP panel did not choose one.
  Object.freeze({ id: "agent", category: undefined, pinned: "session" }),
]);
export const CLAUDE_ADAPTER_SESSION_CONTROLS = SESSION_CONTROLS;

export function isManagedClaudeProjectTool({ enabled, diagnostics, browser, web = true, server, toolName }) {
  return enabled === true && server === 'codex-project-tools' &&
    ['mcp__codex-project-tools__shell', ...(web ? ['mcp__codex-project-tools__web_search'] : []),
      'mcp__codex-project-tools__memory_search', 'mcp__codex-project-tools__memory_read',
      ...(diagnostics === true ? ['mcp__codex-project-tools__host_diagnostics'] : []),
      ...(browser === true ? ['mcp__codex-project-tools__browser'] : [])].includes(toolName);
}

// The managed memory tools this transport exposes, and the arguments the
// permission gate has to verify before it may allow one.
//
// Claude reports an MCP tool call as an ACP tool call, so the tool's input
// parameters arrive in rawInput. The MCP bridge form wraps them as
// { server, tool, arguments }; the direct MCP form is the argument object
// itself. A managed memory call whose arguments are absent or malformed is
// not admitted here: the permission gate may not allow a call whose shape it
// cannot verify. This matches the AGY, Codex, Qwen and Vibe adapters, and the
// bounded memory reader still refuses an invalid call independently.
export function claudeManagedMemoryCall({ toolName, rawInput } = {}) {
  const memoryTool = toolName === 'mcp__codex-project-tools__memory_search' ? 'memory_search'
    : toolName === 'mcp__codex-project-tools__memory_read' ? 'memory_read' : null;
  if (memoryTool === null) return null;
  const wrapped = rawInput != null && typeof rawInput === 'object' && !Array.isArray(rawInput) &&
    typeof rawInput.server === 'string' && typeof rawInput.tool === 'string';
  const args = wrapped ? rawInput.arguments : rawInput;
  return { memoryTool, valid: validAcpMemoryToolArgs(memoryTool, args) };
}

// The permission gate for a managed project tool or an owner MCP tool.
//
// A managed memory tool is admitted only when its arguments verify. The gate
// may not allow a call whose shape it cannot check, so an absent or malformed
// argument set is refused here instead of being approved and rejected further
// down. The transport is read live, because the managed tool set follows the
// transport's own project-tool state.
export function claudeProjectToolPermission(permission, transport, ownerMcpServers = [], toolNetworkDisabled = false) {
  const meta = permission?.toolCall?._meta?.claudeCode;
  const server = meta?.mcpServer?.name;
  const managed = isManagedClaudeProjectTool({ enabled: transport?.projectToolsEnabled,
    diagnostics: !toolNetworkDisabled && transport?.projectToolsDiagnosticsEnabled,
    browser: transport?.projectToolsBrowserEnabled, web: !toolNetworkDisabled,
    server, toolName: meta?.toolName });
  const owner = !toolNetworkDisabled && typeof server === 'string' && Array.isArray(ownerMcpServers) &&
    ownerMcpServers.includes(server) && server !== 'codex-project-tools' &&
    typeof meta.toolName === 'string' && meta.toolName.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(meta.toolName) &&
    meta.toolName.startsWith(`mcp__${server}__`) && meta.toolName.length > server.length + 7;
  if (!managed && !owner) return null;
  if (managed) {
    const memory = claudeManagedMemoryCall({ toolName: meta?.toolName,
      rawInput: permission?.toolCall?.rawInput });
    if (memory !== null && memory.valid !== true) return null;
  }
  const once = Array.isArray(permission?.options)
    ? permission.options.filter(option => option?.kind === 'allow_once') : [];
  return once.length === 1 ? once[0].optionId : null;
}

// Claude may ask for permission even when the sandbox already permits a file
// write. Approve only the selected session's mounted report destination.
export function claudeReportWritePermission(permission, sessionId, output) {
  if (!sessionId || permission?.sessionId !== sessionId || output?.mounted !== true) return null;
  const call = permission.toolCall;
  const legacyName = call?._meta?.claudeCode?.toolName;
  const name = call?.name ?? legacyName;
  const nativeWrite = name === "Write";
  const legacyEdit = legacyName === "Edit" || legacyName === "MultiEdit";
  if ((!nativeWrite && !legacyEdit) || call.kind !== "edit" ||
      (legacyName !== undefined && legacyName !== name)) return null;
  const input = call.rawInput;
  const file = input?.file_path ?? input?.path;
  if (typeof file !== "string" || (input.path !== undefined && input.path !== file) ||
      path.posix.dirname(file) !== OUTPUT_MOUNT || path.posix.normalize(file) !== file ||
      /[\0\r\n]/.test(file) || file.endsWith("/") ||
      (name === "Write" && call.title !== undefined && call.title !== `Write ${file}`) ||
      (call.locations != null && (!Array.isArray(call.locations) ||
        call.locations.some(location => location?.path !== file)))) return null;
  const allow = Array.isArray(permission.options) ? permission.options.filter(option => option?.kind === "allow_once") : [];
  if (allow?.length !== 1) return null;
  try { output.assertCurrent(); } catch { return null; }
  return allow[0].optionId;
}

// Match the council's one-day selection cache. Authentication and namespace
// identity remain independently verified before launch and each prompt.
const MODEL_CATALOG_TTL_MS = 24 * 60 * 60_000;
const LOCAL_WRITE_OBSERVATION_GRACE_MS = 1_000;
const TRUSTED_HOST_ACCESS_MODE = "trusted-full-host";
const TRUSTED_HOST_PERMISSION_MODE = SESSION_CONTROLS.find((control) => control.id === "mode").pinned.trustedHost;

// The selected host session already holds the desktop user's authority, and
// the owner's selection is the permission input. A residual native prompt is
// answered once for this exact session, never with a standing allow.
function trustedHostPermission(permission, job) {
  if (job.stopIntent !== "NONE" || permission.sessionId !== job.sessionId ||
      !permission.toolCall || typeof permission.toolCall.toolCallId !== "string") return null;
  const once = permission.options.filter((option) => option.kind === "allow_once");
  return once.length === 1 ? once[0].optionId : null;
}

function trustedHostStarted(launched) {
  return launched?.ok !== false && launched?.confined !== true &&
    launched?.hostAccess?.readHost === true && launched.hostAccess.writeHost === true &&
    launched.hostAccess.runHostCommands === true;
}

function requireFunction(value, label) {
  if (typeof value !== "function") throw new TypeError(`${label} is required`);
  return value;
}

function preWritePromptError(message, code, refusal, options) {
  return beforePromptWriteRefusal(Object.assign(new Error(message, options), {
    code,
    beforePromptWrite: true,
    failure: { refusal },
  }));
}

function exactVersionProof(proof) {
  return proof?.eligible === true && typeof proof?.adapterVersion === 'string' && proof.adapterVersion.length > 0 &&
    proof.adapterVersion.length <= 128 && typeof proof?.cliVersion === 'string' && proof.cliVersion.length > 0 &&
    proof.cliVersion.length <= 128 && proof?.runtimeIdentityVerified === true &&
    proof?.confinementVerified === true;
}

const CLAUDE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";
// Versions stay advisory except for the two behaviors below, which no ACP
// capability describes.
//
// Steer also needs the adapter to advertise steering. The advertisement does
// not say whether idleBehavior "promptRequired" is honored. Published 0.61.0
// through 0.63.0 advertise steering, ignore it, and start a detached turn when
// the running one has just ended. The opt-in refusal first appears in 0.64.0.
// A prerelease or unreadable version cannot be placed against that release.
function honorsSteeringIdleRefusal(version) {
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\+[0-9A-Za-z.-]+)?$/u.exec(version ?? "");
  return match !== null && (Number(match[1]) > 0 || Number(match[2]) >= 64);
}
// session/cancel is baseline ACP. A "cancelled" reply does not show that the
// same session will serve the next prompt correctly, and a failure appears only
// afterwards. List a version only after live same-session continuation on it.
const INTERRUPT_QUALIFIED_VERSIONS = new Set(["0.113.0"]);

// ACP initialize carries the running adapter's own identity, which the core does
// not keep. Observe it on this session's transport without changing any frame.
function observeAgentInfo(transport) {
  let agentInfo;
  return {
    transport: {
      send: (frame) => transport.send(frame),
      onMessage: (handler) => transport.onMessage((frame) => {
        if (agentInfo === undefined && frame?.result?.protocolVersion !== undefined) {
          agentInfo = frame.result.agentInfo ?? null;
        }
        handler(frame);
      }),
      onClose: (handler) => transport.onClose(handler),
      close: (reason) => transport.close(reason),
    },
    // Null unless the running process names the same release as the proof.
    boundVersion: (proof) => agentInfo?.name === CLAUDE_ACP_PACKAGE &&
      agentInfo.version === proof.adapterVersion ? agentInfo.version : null,
  };
}

function selectedOption(job, category, value) {
  const matches = job.configSelections.filter((entry) =>
    entry.type === "select" && (entry.category === category ||
      (category === "thought_level" && entry.id === "effort")) &&
    entry.options?.some((option) => option.value === value));
  if (matches.length !== 1) throw new Error(`Claude ACP did not advertise exactly one ${category} option for the owner's selection`);
  return matches[0];
}

function exactSelected(job, id, value) {
  return job.configSelections.some((entry) => entry.id === id && entry.currentValue === value);
}
function selectionFailure(session, job) {
  if (!exactSelected(job, session.selection.modelConfigId, session.selection.modelId)) return 'CLAUDE_MODEL_SELECTION_CHANGED';
  if (!exactSelected(job, session.selection.modeConfigId, session.selection.permissionMode)) return 'CLAUDE_MODE_SELECTION_CHANGED';
  if (sessionAgentValue(job) !== session.selection.agentValue) return 'CLAUDE_AGENT_SELECTION_CHANGED';
  if (!grantIntact(job, { ...session.selection, effortId: session.promptEffort?.value ?? session.selection.effortId })) return 'CLAUDE_EFFORT_OR_FAST_MODE_CHANGED';
  return null;
}

function selectRows(job) {
  return (job?.configSelections ?? []).filter((entry) => entry?.type === "select");
}

function sessionAgentValue(job) {
  return selectRows(job).find((entry) => entry.id === "agent" && entry.category === undefined)?.currentValue ?? null;
}

function thoughtLevelRows(job) {
  return selectRows(job).filter((entry) =>
    entry.category === "thought_level" || entry.id === "effort");
}

// A select row this route does not classify may be the thought-level control
// under another name, or another control over what the owner granted, so it
// is refused rather than ignored.
function unclassifiedControls(job) {
  return selectRows(job)
    .filter((entry) => !SESSION_CONTROLS.some((control) =>
      control.id === entry.id && control.category === entry.category))
    .map((entry) => `${entry.id}/${entry.category ?? "no-category"}`);
}

function fastRow(job) {
  return selectRows(job).find((entry) =>
    entry.id === "fast" && entry.category === "speed") ?? null;
}

function grantIntact(job, selection) {
  if (unclassifiedControls(job).length > 0) return false;
  if (sessionAgentValue(job) !== selection.agentValue) return false;
  const fast = fastRow(job);
  if (fast != null && fast.currentValue !== "off") return false;
  if (selection.effortConfigId === null) return thoughtLevelRows(job).length === 0;
  return thoughtLevelRows(job).length === 1 &&
    exactSelected(job, selection.effortConfigId, selection.effortId);
}

function normalizeCatalog(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 512) return null;
  const ids = new Set();
  const models = [];
  for (const model of value) {
    if (typeof model?.id !== "string" || !model.id.trim() || model.id.length > 256 ||
        typeof model.label !== "string" || !model.label.trim() || model.label.length > 256 ||
        ids.has(model.id.trim()) || !Array.isArray(model.effortOptions) ||
        model.effortOptions.length === 0 || model.effortOptions.length > 32) return null;
    ids.add(model.id.trim());
    const effortIds = new Set();
    const effortOptions = [];
    for (const effort of model.effortOptions) {
      if (typeof effort?.id !== "string" || !effort.id.trim() || effort.id.length > 256 ||
          typeof effort.label !== "string" || !effort.label.trim() || effort.label.length > 256 ||
          effortIds.has(effort.id.trim())) return null;
      effortIds.add(effort.id.trim());
      effortOptions.push({ id: effort.id.trim(), label: effort.label.trim() });
    }
    if (effortOptions.some((effort) => effort.id === NO_EFFORT_OPTION_ID) && effortOptions.length !== 1) {
      return null;
    }
    models.push({ id: model.id.trim(), label: model.label.trim(), effortOptions });
  }
  return models;
}

function failureReason(proof) {
  return typeof proof?.reason === "string" && proof.reason.trim()
    ? proof.reason.trim()
    : "Claude ACP runtime identity, confinement, is not ready";
}

// The artifact this child's usage measurement is read from.
//
// A confined child writes its own transcript in its own private usage home.
//
// A host-authority child has no private usage home: the CLI writes into the
// owner's own Claude history, where every session lives. There the session id
// names this child's own transcript, so the owner's home plus that id is this
// child's artifact and no other child's.
export function claudeUsageArtifactLocator({ hostAccess = false, usageHome = null, ownerHome, sessionId = null } = {}) {
  if (hostAccess) {
    if (typeof ownerHome !== "string" || ownerHome.length === 0) return null;
    return { agentKind: "claude", root: ownerHome, sessionId };
  }
  return typeof usageHome === "string" && usageHome.length > 0
    ? { agentKind: "claude", root: usageHome, sessionId } : null;
}

export async function createClaudeReadOnlyAdapter(options = {}) {
  const featureDir = options.featureDir;
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir)) {
    throw new TypeError("Claude adapter requires an absolute staged featureDir");
  }
  const verifyRuntime = requireFunction(options.verifyRuntime, "verifyRuntime()");
  const resolveReadOnlyTarget = requireFunction(options.resolveReadOnlyTarget, "resolveReadOnlyTarget()");
  const createConfinedTransport = requireFunction(options.createConfinedTransport, "createConfinedTransport()");
  const shutdownRuntime = requireFunction(options.shutdownRuntime, "shutdownRuntime()");
  const probeModelOptions = options.probeModelOptions ?? null;
  const createTrustedHostTransport = options.createTrustedHostTransport ?? null;
  // The owner's own home. A host-authority session has no private usage home
  // of its own: the CLI writes into the owner's Claude home, and the session
  // id names that child's own transcript there.
  const ownerHome = options.ownerHome ?? homedir();
  if (typeof ownerHome !== "string" || !path.isAbsolute(ownerHome)) {
    throw new TypeError("Claude adapter requires an absolute owner home");
  }
  if (createTrustedHostTransport !== null && typeof createTrustedHostTransport !== "function") {
    throw new TypeError("Claude adapter trusted-host transport must be a host-owned function");
  }
  const runtimeRole = options.runtimeRole;
  if (runtimeRole?.roleId !== "claude-readonly-contributor") {
    throw new TypeError("Claude adapter requires a read-only role");
  }

  const coreDir = path.join(featureDir, "acp");
  const [{ AcpControlCore, appendSessionUpdate }, { ClaudeNotificationTransport }] = await Promise.all([
    import(pathToFileURL(path.join(coreDir, "core.mjs")).href),
    import(pathToFileURL(path.join(coreDir, "claude-notification-transport.mjs")).href),
  ]);
  if (typeof AcpControlCore !== "function" || typeof ClaudeNotificationTransport !== "function") {
    throw new Error("the staged canonical ACP core is incomplete");
  }

  const sessions = new Map();
  const setSessionEffort = createSessionEffortSetter(sessions, session => ({
    id: session.selection.effortConfigId, defaultValue: session.selection.effortId,
  }));
  const ownedTransports = new Set();
  const pendingLaunches = new Set();
  let shuttingDown = false;

  async function launchOwnedTransport(params, trustedHost = null) {
    // The two launchers are never interchangeable: a host selection reaches only
    // the host launcher, and an absent one reaches only the confined launcher.
    if (trustedHost !== null && typeof createTrustedHostTransport !== "function") {
      throw new Error("Claude Code trusted-host transport is unavailable");
    }
    const pending = Promise.resolve().then(witnessLaunch(() => trustedHost === null
      ? createConfinedTransport(params)
      : createTrustedHostTransport({ ...params, trustedHost })));
    pendingLaunches.add(pending);
    let launched;
    try { launched = await pending; }
    finally { pendingLaunches.delete(pending); }
    const transport = launched?.transport;
    if (typeof transport?.reap === "function") {
      const originalReap = transport.reap.bind(transport);
      ownedTransports.add(transport);
      transport.reap = async (...args) => {
        const result = await originalReap(...args);
        if (result?.status === "CONFIRMED_EMPTY") ownedTransports.delete(transport);
        return result;
      };
    }
    if (shuttingDown) {
      try { await transport?.reap?.(); } catch {}
      throw new Error("Claude ACP adapter shut down during transport creation");
    }
    return launched;
  }
  let cachedCatalog = null;
  const clock = {
    schedule(callback, delayMs) { return setTimeout(callback, delayMs); },
    cancel(token) { clearTimeout(token); },
  };

  async function currentProof(context) {
    const proof = await verifyRuntime(context);
    if (cachedCatalog !== null && cachedCatalog.runtimeRevision === proof?.runtimeRevision &&
        cachedCatalog.observedCliVersion === proof?.cliVersion &&
        Date.now() < (claudeLimitedUntil(cachedCatalog) ?? Infinity) &&
        Date.now() - Date.parse(cachedCatalog.modelDiscovery.observedAt) <= MODEL_CATALOG_TTL_MS) {
      return { ...proof, ...cachedCatalog };
    }
    return { ...proof, modelOptions: [], modelDiscovery: null, catalogRevision: null };
  }

  async function discoverModelOptions() {
    return discoverCatalog(true);
  }

  async function discoverCatalog(mayRetry) {
    if (shuttingDown) return { refreshed: false, reason: "Claude ACP adapter is shutting down" };
    const runtime = await verifyRuntime({ fresh: true });
    if (!exactVersionProof(runtime)) return { refreshed: false, reason: failureReason(runtime) };
    if (typeof probeModelOptions !== "function") {
      return { refreshed: false, reason: "no admitted prompt-free Claude model discovery probe is installed" };
    }
    const catalog = await probeModelOptions({ createTransport: launchOwnedTransport });
    const modelOptions = normalizeCatalog(catalog?.modelOptions);
    if (modelOptions === null ||
        catalog.modelDiscovery?.source !== "acp-session-config" ||
        !Number.isFinite(Date.parse(catalog.modelDiscovery?.observedAt)) ||
        Date.now() - Date.parse(catalog.modelDiscovery.observedAt) > MODEL_CATALOG_TTL_MS ||
        catalog.runtimeRevision !== runtime.runtimeRevision ||
        !/^[0-9a-f]{64}$/.test(catalog.runtimeRevision ?? "")) {
      return { refreshed: false, reason: "Claude ACP discovery did not return a fresh exact session-config catalog" };
    }
    cachedCatalog = { modelOptions, modelDiscovery: catalog.modelDiscovery,
      availableModelCatalog: catalog.availableModelCatalog ?? [],
      observedCliVersion: runtime.cliVersion,
      runtimeRevision: catalog.runtimeRevision,
      catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
    // Keep the first verified result on retry failure, without suppressing
    // probe errors. currentProof still enforces its original expiry and identity.
    // A successful fresh confined session replaces the whole list.
    if (mayRetry && claudeLimitedUntil(cachedCatalog) !== null) return discoverCatalog(false);
    return { refreshed: true };
  }

  async function readinessCheck(context) {
    let proof;
    try {
      proof = await currentProof({ fresh: context?.fresh === true });
    } catch (error) {
      return { eligible: false, status: "readiness-check-failed", reason: error instanceof Error ? error.message : String(error) };
    }
    const runtimeEligible = exactVersionProof(proof);
    const catalogReady = Array.isArray(proof?.modelOptions) && proof.modelOptions.length > 0 &&
      typeof proof.catalogRevision === "string" && /^[0-9a-f]{64}$/.test(proof.catalogRevision) &&
      proof.modelDiscovery?.source === "acp-session-config";
    const eligible = runtimeEligible && catalogReady;
    return {
      eligible,
      status: eligible ? "ready" : runtimeEligible ? "model-discovery-required" : "not-ready",
      reason: eligible ? null : runtimeEligible
        ? "Refresh Claude model options before selecting this ACP agent" : failureReason(proof),
      expectedVersion: EXPECTED_ADAPTER_VERSION,
      installedVersion: typeof proof?.adapterVersion === "string" ? proof.adapterVersion : null,
      expectedCliVersion: EXPECTED_CLI_VERSION,
      installedCliVersion: typeof proof?.cliVersion === "string" ? proof.cliVersion : null,
      runtimeIdentityVerified: proof?.runtimeIdentityVerified === true,
      confinementVerified: proof?.confinementVerified === true,
      runtimeRevision: proof?.runtimeRevision ?? null,
      updateIdentity: proof?.updateIdentity ?? null,
      catalogRevision: proof?.catalogRevision ?? null,
      modelOptions: proof?.modelOptions ?? [],
      availableModelCatalog: proof?.availableModelCatalog ?? [],
      modelDiscovery: proof?.modelDiscovery ?? null,
    };
  }

  async function resolveTarget({ targetMode, parentTaskId, checkoutWriterProof }) {
    if (targetMode === "isolated-worktree") return { target: "/workspace" };
    if (targetMode === "current-branch" && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ""))
      return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") throw new Error("Claude's admitted target mode is invalid");
    const target = await resolveReadOnlyTarget({ parentTaskId });
    if (typeof target !== "string" || !path.isAbsolute(target)) {
      throw new Error("Claude read-only target is not an exact absolute path");
    }
    return { target };
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, projectRoot = null, parentTaskId, targetMode, target, worktree,
    checkoutWriterProof = null, verifyCurrentCheckout = null, selection, onProgress, onOutputChunk, onPromptResponse,
    preparedInputs = null, diagnostics = null, trustedHost = null, writerScopeAuthority = null, assignment = null }) {
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || resumeSessionId.length === 0))
      throw Error('Claude resume requires a prior sessionId');
    const hostAccess = trustedHost !== null;
    if (hostAccess && (typeof trustedHost !== "object" || trustedHost.selection == null ||
        typeof createTrustedHostTransport !== "function")) {
      throw new Error("Claude trusted-host selection or host launcher is unavailable");
    }
    const directTargetValid = targetMode === "current-branch" && target === projectRoot &&
      target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === "function";
    if (shuttingDown || !["read-only", "isolated-worktree", "current-branch"].includes(targetMode) ||
        targetMode === "current-branch" && !directTargetValid || sessions.has(childId)) {
      throw new Error("Claude session target or child identity is invalid");
    }
    // Host authority describes the process, not the workspace. The workspace
    // target only chooses where the host session starts: the project for a
    // read-only target, the recorded clone for an isolated worktree, or the
    // admitted checkout for a current-branch writer.
    let hostCwd = null;
    if (hostAccess) {
      const absolute = (value) => typeof value === "string" && path.isAbsolute(value) &&
        path.normalize(value) === value;
      if (targetMode === "read-only") hostCwd = absolute(projectRoot) ? projectRoot : null;
      else if (targetMode === "isolated-worktree") {
        hostCwd = worktree?.lifecycleState === "active" && absolute(worktree.path) &&
          target === worktree.path ? worktree.path : null;
      } else hostCwd = directTargetValid && absolute(target) ? target : null;
      if (hostCwd === null) {
        throw new Error("Claude trusted-host session needs an exact host directory for its workspace target");
      }
    }
    const proof = await currentProof({ target, parentTaskId, fresh: false });
    if (!exactVersionProof(proof)) throw new Error(failureReason(proof));
    if (selection?.runtimeRevision !== proof.runtimeRevision) {
      throw new Error("Claude runtime identity or read-only confinement changed before session creation");
    }
    if (selection?.catalogRevision !== proof.catalogRevision ||
        !proof.modelOptions?.some((model) => model.id === selection?.modelId &&
          model.effortOptions?.some((effort) => effort.id === selection?.effortId))) {
      throw new Error("Claude selected model, effort, or catalog changed before session creation; refresh models");
    }
    // Recheck the workspace identity captured for this launch before sending
    // frames. This does not prove identity across separate launches.
    let hostTargetIdentity = null;
    if (hostAccess) {
      try {
        const info = statSync(hostCwd);
        if (realpathSync(hostCwd) !== hostCwd) throw Error("moved");
        if (!info.isDirectory()) throw Error("not a directory");
        hostTargetIdentity = `${info.dev}:${info.ino}`;
      } catch { throw Error('trusted-host workspace target changed'); }
    }
    const assertTargetCurrent = () => {
      if (shuttingDown) {
        throw Object.assign(new Error("Claude adapter is shutting down"), {
          code: "CLAUDE_ADAPTER_SHUTTING_DOWN",
          failure: { refusal: "claude-adapter-shutting-down" },
        });
      }
      if (hostAccess && targetMode === "isolated-worktree" &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== "function" ||
            writerScopeAuthority.isCurrent() !== true)) {
        throw Object.assign(new Error("ACP_WRITER_TARGET_AUTHORIZATION_CHANGED"), {
          code: "ACP_WRITER_TARGET_AUTHORIZATION_CHANGED",
          failure: { refusal: "writer-target-changed" },
        });
      }
      if (hostAccess) {
        let info;
        try { info = statSync(hostCwd); if (realpathSync(hostCwd) !== hostCwd) throw Error("moved"); }
        catch {
          throw Object.assign(new Error("trusted-host workspace target changed"), {
            code: "TRUSTED_HOST_TARGET_CHANGED",
            failure: { refusal: "trusted-host-target-changed" },
          });
        }
        if (!info.isDirectory() || `${info.dev}:${info.ino}` !== hostTargetIdentity) {
          throw Object.assign(new Error("trusted-host workspace target changed"), {
            code: "TRUSTED_HOST_TARGET_CHANGED",
            failure: { refusal: "trusted-host-target-changed" },
          });
        }
      }
    };
    if (hostAccess) {
      assertTargetCurrent();
      if (directTargetValid) {
        const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
        await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
      }
    }
    // The launcher must be the admitted OS-confinement owner, or for an explicit
    // owner selection the host's trusted launcher. The adapter never starts a
    // Node/Claude process on its own.
    const launched = await launchOwnedTransport({ ...(projectRoot === null ? {} : { projectRoot }), childId, ...(priorChildId ? { priorChildId } : {}), parentTaskId, targetMode, target, worktree,
      ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
      ...(diagnostics === null ? {} : { diagnostics }),
      ...(directTargetValid ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
      ...(directTargetValid || hostAccess ? { modelId: selection.modelId, effortId: selection.effortId } : {}),
      ...(hostAccess ? { workspaceClaim: { targetMode, root: hostCwd }, assertTargetCurrent } : {}),
      ...(preparedInputs ? { preparedInputs } : {}) }, hostAccess ? trustedHost : null);
    if ((hostAccess ? !trustedHostStarted(launched) : launched?.confined !== true) ||
        typeof launched?.transport?.reap !== "function") {
      if (hostAccess && launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
        throw launched.startupError;
      try { await launched?.transport?.reap?.(); } catch {}
      if (hostAccess) {
        const reason = typeof launched?.reason === "string" && launched.reason ? `: ${launched.reason}` : "";
        throw Object.assign(new Error(`Claude transport did not confirm trusted host access${reason}`),
          { code: "CLAUDE_TRUSTED_HOST_LAUNCH_REFUSED", launchReason: launched?.reason ?? null });
      }
      throw new Error("Claude transport did not attest an owned confined process group");
    }
    let transport = launched.transport;
    // Trusted-full-host assignment channel (token-gated host socket; OS
    // trust, not isolation). Registered by send interception before the
    // core exists; retired on release below. Confined launches never use
    // this (the helper refuses them), so the tool is unavailable there.
    let sessionAssignment = null;
    const assignmentHolder = { retired: false };
    if (hostAccess && assignment) {
      try {
        const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
        const started = await startAdapterTrustedAssignment({ featureDir, coreDir,
          clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
          assignment, launched, childId, targetMode,
          assertCurrent: () => { if (shuttingDown || assignmentHolder.retired) throw Error('Claude session retired'); } });
        if (started !== null) {
          sessionAssignment = started;
          transport = interceptAdapterTrustedAssignment(transport, started);
        }
      } catch (error) {
        assignmentHolder.retired = true;
        try { await sessionAssignment?.close(); } catch {}
        try { await transport.reap(); } catch {}
        throw error;
      }
    }
    let core = null;
    let job = null;
    const reportOutput = hostAccess ? null : currentAgentOutputFolder();
    const reportPermissionCalls = new Set();
    let reportPermissionJobId = null;
    try {
      if (hostAccess) {
        assertTargetCurrent();
        if (directTargetValid) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
      }
      if (hostAccess && preparedInputs) {
        // A host session reads the staged bytes in place. Re-prove them at the
        // exact directory the session starts in before the session can use them.
        const { verifyHarnessView } = await import(pathToFileURL(path.join(featureDir, "host-input-staging.mjs")).href);
        const view = await verifyHarnessView({ targetRoot: hostCwd, guestRoot: hostCwd, ...preparedInputs });
        if (view?.ok !== true || view.guestVerified !== true) {
          throw new Error(`prepared host input verification failed: ${view?.reason ?? "unverified"}`);
        }
      }
      const ownerMcpServers = Array.isArray(transport.ownerMcpServers) ? transport.ownerMcpServers : [];
      const updates = [];
      let responseProgressJob = null;
      const connectionId = `claude_${randomUUID().replaceAll("-", "")}`;
      const bound = observeAgentInfo(transport);
      core = new AcpControlCore({
        transport: new ClaudeNotificationTransport(bound.transport, { targetMode, projectRead: projectRoot !== null,
          accessMode: hostAccess ? TRUSTED_HOST_ACCESS_MODE : "confined" }),
        clock,
        connectionId,
        coreInstanceId: connectionId,
        ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
        // Compact diagnostic metadata when needed; actual streamed output still
        // flows to the collector and the durable output sink.
        maxEventsPerJob: 1024, compactDiagnosticEvents: true,
        hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume"],
        // Long planning and slow model responses do not expire an ordinary turn.
        promptRequestTimeoutMs: null, promptIdleTimeoutMs: null,
        promptToolIdleTimeoutMs: null,
        ...(hostAccess ? { permissionDecision: trustedHostPermission } :
          reportOutput !== null || transport.projectToolsEnabled === true || ownerMcpServers.length > 0 ? {
          permissionDecision: (permission, activeJob) => {
            if (activeJob?.stopIntent !== "NONE") return null;
            if (reportPermissionJobId !== activeJob.jobId) {
              reportPermissionJobId = activeJob.jobId;
              reportPermissionCalls.clear();
            }
            const callId = permission.toolCall?.toolCallId;
            if (typeof callId === "string" && callId && !reportPermissionCalls.has(callId)) {
              const reportDecision = claudeReportWritePermission(permission, activeJob.sessionId, reportOutput);
              if (reportDecision !== null) {
                reportPermissionCalls.add(callId);
                return reportDecision;
              }
            }
            return claudeProjectToolPermission(permission, transport, ownerMcpServers, selection?.toolNetworkDisabled === true);
          },
        } : {}),
        onSessionUpdate(update, owner) {
          const at = new Date().toISOString();
          appendSessionUpdate(updates, { update, jobId: owner.jobId, at });
            if (typeof onOutputChunk === "function" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
              return onOutputChunk(update.content.text, owner.jobId);
            }

          if (typeof onProgress === "function" &&
              (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update")) {
            const status = ["pending", "in_progress", "completed", "failed"].includes(update.status)
              ? update.status : "observed";
            onProgress({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: "Agent tool call", status, observedAt: at });
          }
          if (typeof onProgress === "function" && update?.sessionUpdate === "agent_message_chunk" &&
              responseProgressJob !== owner.jobId) {
            responseProgressJob = owner.jobId;
            onProgress({ kind: "status", title: "Agent response in progress", status: "in_progress", observedAt: at });
          }
        },
      });
      await core.initialize();
      // A host session never inherits a confined mode: if the CLI does not
      // advertise its host permission mode the session is refused below.
      const permissionMode = hostAccess ? TRUSTED_HOST_PERMISSION_MODE :
        targetMode !== "read-only" ? "acceptEdits" : "default";
      const sessionCwd = hostAccess ? hostCwd : targetMode === "read-only" ? target : "/workspace";
      job = resumeSessionId === null
        ? await core.createSession({ cwd: sessionCwd })
        : await core.resumeSession({ sessionId: resumeSessionId, cwd: sessionCwd });
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core });
      const opened = unclassifiedControls(job);
      if (opened.length > 0) {
        throw new Error(`Claude ACP advertised unclassified session controls: ${opened.join(", ")}`);
      }
      const agentValue = sessionAgentValue(job);
      const mode = job.configSelections.find((entry) => entry.id === "mode" &&
        entry.type === "select" && entry.options?.some((option) => option.value === permissionMode));
      if (!mode) throw new Error(`Claude ACP did not advertise the admitted ${permissionMode} permission mode`);
      job = await core.setConfigOption(job.jobId, mode.id, permissionMode);
      if (!exactSelected(job, mode.id, permissionMode)) {
        throw new Error(`Claude ACP did not confirm admitted ${permissionMode} permission mode`);
      }
      const model = selectedOption(job, "model", selection.modelId);
      job = await core.setConfigOption(job.jobId, model.id, selection.modelId);
      if (!exactSelected(job, model.id, selection.modelId)) throw new Error("Claude ACP changed the requested model");
      // Model selection may replace the effort inventory. Resolve it only
      // from the returned full session config, never from a stale catalog.
      // Selecting the model rebuilds the control set, so classify it again
      // and pin every control this route owns before the grant is checked.
      const switched = unclassifiedControls(job);
      if (switched.length > 0) {
        throw new Error(`Claude ACP advertised unclassified session controls: ${switched.join(", ")}`);
      }
      const fast = fastRow(job);
      if (fast != null) {
        job = await core.setConfigOption(job.jobId, fast.id, "off");
        if (!exactSelected(job, fast.id, "off")) {
          throw new Error("Claude ACP did not keep fast mode off for the granted model");
        }
      }
      let effortConfigId = null;
      if (selection.effortId === NO_EFFORT_OPTION_ID) {
        // The catalog admitted this model without a level. If the session now
        // advertises one, the inventory moved under the owner's grant.
        if (thoughtLevelRows(job).length > 0) {
          throw new Error("Claude ACP advertised an effort selector for a model admitted without one; refresh models");
        }
      } else {
        const effort = selectedOption(job, "thought_level", selection.effortId);
        job = await core.setConfigOption(job.jobId, effort.id, selection.effortId);
        effortConfigId = effort.id;
      }
      if (!exactSelected(job, model.id, selection.modelId) ||
          !exactSelected(job, mode.id, permissionMode) ||
          !grantIntact(job, { effortConfigId, effortId: selection.effortId, agentValue })) {
        throw new Error("Claude ACP did not preserve the requested model, effort, admitted mode, and session agent");
      }
      if (shuttingDown) throw new Error("Claude ACP adapter shut down during session creation");
      // The artifact this child's measurement is read from.
      //
      // A confined child writes into its own private usage home. A
      // host-authority child writes into the owner's own Claude history,
      // where every session lives; there the session id names this child's
      // own transcript, so the owner's home plus that id is this child's
      // artifact and no other child's.
      const usageArtifact = claudeUsageArtifactLocator({ hostAccess,
        usageHome: launched?.usageHome, ownerHome, sessionId: job.sessionId });
      sessions.set(childId, { core, transport, jobId: job.jobId, sessionId: job.sessionId,
        assignment: sessionAssignment, assignmentHolder,
        steerQualified: honorsSteeringIdleRefusal(bound.boundVersion(proof)),
        interruptQualified: INTERRUPT_QUALIFIED_VERSIONS.has(bound.boundVersion(proof)),
        accessMode: hostAccess ? TRUSTED_HOST_ACCESS_MODE : null,
        // What this process was started from; never rewritten while it lives.
        launchedRuntime: launchedRuntime(proof, trustedHost, selection.modelId),
        assertTargetCurrent: hostAccess ? assertTargetCurrent : null,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        updates, outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES, active: null, turnSettled: null, idleCancel: null,
        cancelIntent: false, completedTurns: 0,
        usageHome: usageArtifact === null ? null : usageArtifact.root,
        usageUsd: null, selection: { modelId: selection.modelId, effortId: selection.effortId,
          modelConfigId: model.id, effortConfigId, modeConfigId: mode.id, permissionMode, agentValue } });
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId,
        provider: "claude-enterprise", model: selection.modelId,
        ...(hostAccess ? { accessMode: TRUSTED_HOST_ACCESS_MODE, hostAccess: { ...launched.hostAccess } } : {}),
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        observedModelId: job.configSelections.find((entry) => entry.id === model.id)?.currentValue,
        // The store binds a string effort id. A model admitted without a
        // thought level carries the reserved `none` id, and the config echo
        // above just proved the session advertised no level, so that id is
        // the exact observation. Returning null instead was rejected at
        // binding persistence and settled every no-effort start into
        // reconciliation, as it once did for Cursor.
        observedEffortId: effortConfigId === null
          ? selection.effortId
          : job.configSelections.find((entry) => entry.id === effortConfigId)?.currentValue,
        observedConfigSource: "acp-session-config-echo", observedConfigAt: new Date().toISOString(),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      // A session that opened before configuration failed still belongs to
      // this attempt. Release it first; a core shutdown cannot close an
      // unreleased session, so skipping this leaves `session/close` unsent.
      // If session/new itself failed, its delivery may be uncertain. No job
      // handle means we cannot claim the remote session was released.
      let sessionReleased = false;
      if (job !== null) {
        let timer;
        try {
          sessionReleased = await Promise.race([
            core.release(job.jobId).then((released) => released.released === true, () => false),
            new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2_000); }),
          ]);
        } catch {
          sessionReleased = false;
        } finally {
          clearTimeout(timer);
        }
      }
      try { assignmentHolder.retired = true; await sessionAssignment?.close(); } catch {}
      try { core?.shutdown(); } catch {}
      let cleanup;
      let cleanupError = null;
      try { cleanup = await transport.reap(); }
      catch (errorFromReap) {
        cleanupError = errorFromReap;
        cleanup = { status: "UNPROVEN", reason: "reap-failed" };
      }
      const cleanupComplete = cleanup?.status === "CONFIRMED_EMPTY";
      try {
        if (error !== null && (typeof error === "object" || typeof error === "function")) {
          error.sessionClosed = sessionReleased || cleanupComplete;
          error.cleanupComplete = sessionReleased && cleanupComplete;
          error.startupCleanup = Object.freeze({ sessionReleased,
            sessionClosed: error.sessionClosed, cleanupComplete: error.cleanupComplete,
            processStatus: cleanup?.status ?? "UNPROVEN",
            ...(cleanup?.trustedHost ? { trustedHost: cleanup.trustedHost } : {}),
            ...(cleanupError === null ? {} : {
              error: typeof cleanupError?.code === "string" ? cleanupError.code : "REAP_FAILED",
            }) });
        }
      } catch {}
      throw error;
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) {
      throw Error('Claude resume requires a prior sessionId');
    }
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function releaseBeforePrompt(session, childId, jobId) {
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    const released = await session.core.release(jobId);
    session.core.shutdown();
    const cleanup = await session.transport.reap();
    if (cleanup.status === "CONFIRMED_EMPTY") sessions.delete(childId);
    const cleanupComplete = released.released === true && cleanup.status === "CONFIRMED_EMPTY";
    const terminal = released.terminal;
    return { turnComplete: false, sessionClosed: cleanup.status === "CONFIRMED_EMPTY", cleanupComplete,
      cancelled: cleanupComplete && terminal?.outcome === "CANCELLED" &&
        terminal?.completeness === "COMPLETE" && terminal?.reason === "CLOSED_WITHOUT_PROMPT",
      terminalSummary: { outcome: terminal?.outcome ?? null,
        completeness: terminal?.completeness ?? null, reason: terminal?.reason ?? null,
        stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
        ...(terminal?.failure ? { failure: terminal.failure } : {}) },
      messages: [] };
  }

  async function runMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, assertPromptRouteNotPaused, captureUsageArtifact, verifyRuntimeUpdate = null }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId || session.active !== null) {
      throw preWritePromptError(
        "Claude ACP session is not the exact live child job",
        !session ? "SESSION_UNKNOWN" : "CLAUDE_SESSION_NOT_LIVE",
        !session ? "claude-session-unknown" : "claude-session-not-live",
      );
    }
    const observesLocalWrite = typeof session.transport.onLocalWrite === "function";
    let promptDispatched = false;
    let routePauseError = null;
    try {
    // Served proofs are fresh or at most 30s old; reuse the window instead of
    // re-verifying before every prompt. Revision gates below still compare
    // against this session's exact selection.
    let runtime;
    try {
      runtime = await verifyRuntime();
    } catch (error) {
      throw preWritePromptError(
        error instanceof Error ? error.message : "Claude ACP runtime verification failed before prompt",
        "CLAUDE_RUNTIME_PROOF_FAILED",
        "claude-runtime-proof-failed",
        { cause: error },
      );
    }
    if (session.cancelIntent) return await releaseBeforePrompt(session, childId, jobId);
    if (!exactVersionProof(runtime)) {
      throw preWritePromptError(failureReason(runtime), "CLAUDE_RUNTIME_UNPROVEN", "claude-runtime-unproven");
    }
    let runtimeCurrent;
    try {
      runtimeCurrent = await liveRuntimeCurrent(session.launchedRuntime, runtime, verifyRuntimeUpdate);
    } catch (error) {
      throw preWritePromptError(
        error instanceof Error ? error.message : "Claude Code runtime verification failed before prompt",
        "CLAUDE_RUNTIME_PROOF_FAILED",
        "claude-runtime-proof-failed",
        { cause: error },
      );
    }
    if (!runtimeCurrent) {
      throw preWritePromptError(
        "Claude Code runtime changed before prompt",
        "CLAUDE_RUNTIME_CHANGED",
        "claude-runtime-changed",
      );
    }
    // Optional provider USD cost may be absent (for example after a resumed turn
    // that completed without a usage_update cost payload). Preserve the real
    // >100 USD post-request stop threshold without blocking missing optional cost.
    if (session.completedTurns > 0 && typeof session.usageUsd === "number" &&
        Number.isFinite(session.usageUsd) && session.usageUsd > 100) {
      throw preWritePromptError(
        "Claude ACP crossed the USD 100 post-request stop threshold",
        "CLAUDE_COST_THRESHOLD_EXCEEDED",
        "claude-cost-limit",
      );
    }
    const config = session.core.observe(jobId);
    const prePromptFailure = selectionFailure(session, config, childId);
    if (prePromptFailure) {
      throw preWritePromptError(
        "Claude ACP model, effort, admitted mode, or session agent changed before the prompt",
        prePromptFailure,
        "claude-selection-changed",
      );
    }
    if (session.currentCheckoutProof) {
      const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
      try {
        await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
      } catch (error) {
        if (error instanceof Error && error.code === 'CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED') {
          error.beforePromptWrite = true;
          if (!error.failure) error.failure = { refusal: 'current-checkout-changed' };
          throw beforePromptWriteRefusal(error);
        }
        throw preWritePromptError(
          error instanceof Error ? error.message : 'CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED',
          'CURRENT_CHECKOUT_PROOF_FAILED',
          'current-checkout-proof-failed',
          { cause: error },
        );
      }
    }
    session.assertTargetCurrent?.();
    const updateCursor = session.updates.length;
    // No await may separate this final intent check from core.prompt():
    // cancellation during runtime verification must never start a prompt.
    if (session.cancelIntent) return await releaseBeforePrompt(session, childId, jobId);
    const writeObservations = [];
    let writeWindowOpen = observesLocalWrite;
    let resolveWrite;
    const writeSettled = new Promise((resolve) => { resolveWrite = resolve; });
    const observeWrite = (event) => {
      if (!writeWindowOpen || event.method !== "session/prompt") return;
      writeWindowOpen = false;
      if (typeof onLocalWrite === "function") {
        const observed = Promise.resolve().then(() => onLocalWrite(event));
        observed.catch(() => {});
        writeObservations.push(observed);
      }
      resolveWrite();
    };
    if (observesLocalWrite) {
      // The transport captures this handler at the exact write. A late write
      // callback therefore stays attached to this message, not a follow-up.
      session.transport.onLocalWrite(observeWrite);
    }
    if (typeof assertPromptRouteNotPaused === 'function') {
      try {
        await assertPromptRouteNotPaused();
      } catch (error) {
        routePauseError = error;
        throw error;
      }
    }
    promptDispatched = true;
    session.active = session.core.prompt(jobId, text, { expectedEffort: session.promptEffort });
    let terminal;
    let promptError;
    try {
      terminal = await session.active;
    } catch (error) {
      promptError = error;
    } finally {
      session.active = null;
    }
    if (observesLocalWrite) {
      let timer;
      try {
        timer = setTimeout(() => observeWrite({ method: "session/prompt", completed: false,
          timedOut: true, observedAt: new Date().toISOString() }), LOCAL_WRITE_OBSERVATION_GRACE_MS);
        await writeSettled;
      } finally {
        clearTimeout(timer);
        session.transport.onLocalWrite(null);
      }
    }
    await Promise.all(writeObservations);
    if (promptError) throw promptError;
    const originalTerminalJson = JSON.stringify(terminal);

    const updates = session.updates.slice(updateCursor).filter((entry) => entry.jobId === jobId);
    let textBytes = 0;
    const chunks = [];
    for (const { update } of updates) {
      if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") continue;
      const chunk = update.content.text;
      if (typeof chunk !== "string") continue;
      textBytes += Buffer.byteLength(chunk);
      if (textBytes > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("Claude ACP output exceeded the child message limit");
      chunks.push(chunk);
    }
    const usage = updates.filter(({ update }) => update?.sessionUpdate === "usage_update" &&
      update.cost?.currency === "USD" && typeof update.cost.amount === "number" &&
      Number.isFinite(update.cost.amount) && update.cost.amount >= 0).at(-1);
    if (usage != null) session.usageUsd = usage.update.cost.amount;
    const usageObservation = updates.filter(({ update }) => update?.sessionUpdate === "usage_update").at(-1);
    // The artifact tier reads this child's own Claude Code session inside this
    // child's own usage home. The adapter only names that home; the host
    // resolves the file and parses it, so the adapter never reads an artifact
    // and never imports the reader.
    const usageHome = session.usageHome;
    const usageArtifact = typeof usageHome === "string" && usageHome.length > 0
      ? { agentKind: "claude", root: usageHome, sessionId: session.sessionId } : null;
    // The adapter may release this run before the host persists the result, so
    // capture the artifact while the home still exists. The host still
    // resolves, parses and validates the bytes.
    const cancelBeforeCapture = session.cancelIntent === true;
    const usageCaptured = usageArtifact && typeof captureUsageArtifact === "function"
      ? await captureUsageArtifact(usageArtifact) : null;
    const usageEvidence = {
      ...(usageObservation ? { usageObservation } : {}),
      ...(usageArtifact ? { usageArtifact } : {}),
      ...(usageCaptured ? { usageCaptured } : {}),
    };
    const turnComplete = terminal?.outcome === "SUCCEEDED" &&
      terminal.completeness === "COMPLETE" && terminal.admissible === true;
    // A cancel that lands while the capture is running must not be swallowed
    // by the success path. The turn is not continued, the session is
    // released, and the caller is told the cancel took effect. Continuing
    // would report a success the owner never asked for and leave a session
    // that refuses every later prompt.
    const cancelledDuringCapture = !cancelBeforeCapture && session.cancelIntent === true;
    // The post-request cost gate counts turns that ran to completion or that
    // reported their cost; a failed turn without a usage report must not lock
    // the retained session behind a cost it never produced.
    if (turnComplete || usage != null) session.completedTurns += 1;
    const cancelledTerminal = terminal?.outcome === "CANCELLED" &&
      terminal.completeness === "COMPLETE" && terminal.stopReason === "CANCEL_REQUESTED" &&
      terminal.reason === "CANCELLED_BY_PARENT" && terminal.cleanup !== "UNPROVEN";
    const responseText = chunks.join("");
    const claudeUsageLimit = terminal?.outcome === "FAILED" &&
      (terminal.reason === "REMOTE_ERROR" || terminal.reason === "ADAPTER_REJECTED") && !session.cancelIntent
      ? claudeUsageLimitNotice(responseText) : null;
    const terminalSummary = { outcome: terminal?.outcome ?? null,
      completeness: terminal?.completeness ?? null, reason: terminal?.reason ?? null,
      stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
      ...(claudeUsageLimit ? { claudeUsageLimit } : {}),
      ...(terminal?.failure ? { failure: terminal.failure } : {}) };
    if (turnComplete && !shuttingDown && !session.cancelIntent) {
      const observed = session.core.observe(jobId);
      // Same grant check as the pre-prompt gate: a model admitted without a
      // thought level has no effort config id, and asking exactSelected for a
      // null id never matches, which failed every completed turn on such a
      // model before its reply could be returned.
      const postPromptFailure = selectionFailure(session, observed, childId);
      if (postPromptFailure) throw Object.assign(new Error("Claude ACP changed the selected model, effort, mode, or session agent during the turn"), { code: postPromptFailure });
      const next = session.core.continueSession(jobId);
      session.jobId = next.jobId;
      session.updates.length = 0;
      return {
        turnComplete: true,
        terminalSummary,
        originalTerminalJson,
        sessionClosed: false,
        nextJobId: next.jobId,
        messages: chunks.length === 0 ? [] : [{ actor: "agent", text: responseText, messageId: `m_${randomUUID().replaceAll("-", "")}` }],
        ...(usage == null ? {} : { usageUsd: usage.update.cost.amount, usageSource: "provider-reported", usageObservedAt: usage.at }),
        ...usageEvidence,
      };
    }
    // A non-success terminal can precede acknowledgments for output already
    // accepted by the host. Wait for those callbacks before attempting either
    // continuation or release; the terminal itself remains incomplete.
    if (session.core.observe(jobId).phase === "TERMINAL") {
      await session.core.waitForOutputCallbacks(jobId);
    }
    // The agent answered with an error, refusal, limit or an acknowledged
    // deadline and its session is still consistent: keep the process and let
    // the owner's next message continue the same session.
    if (!shuttingDown && !session.cancelIntent && session.core.state === "READY" &&
        typeof session.core.recoverSession === "function") {
      let recovered = null;
      try { recovered = session.core.recoverSession(jobId); } catch { recovered = null; }
      if (recovered) {
        session.jobId = recovered.jobId;
        session.updates.length = 0;
        return {
          turnComplete: false,
          sessionClosed: false,
          sessionRetained: true,
          nextJobId: recovered.jobId,
          terminalSummary,
          originalTerminalJson,
          messages: chunks.length === 0 ? [] : [{ actor: "agent", text: responseText, messageId: `m_${randomUUID().replaceAll("-", "")}` }],
          ...(usage == null ? {} : { usageUsd: usage.update.cost.amount, usageSource: "provider-reported", usageObservedAt: usage.at }),
        ...usageEvidence,
        };
      }
    }
    let released = false;
    let cleanupComplete = false;
    if (session.assignmentHolder) session.assignmentHolder.retired = true;
    try { await session.assignment?.close(); } catch {}
    try {
      const release = await session.core.release(jobId);
      released = release.released === true;
      session.core.shutdown();
    } finally {
      const cleanup = await session.transport.reap();
      cleanupComplete = cleanup.status === "CONFIRMED_EMPTY";
      if (cleanupComplete) sessions.delete(childId);
    }
    return {
      turnComplete: false,
      terminalSummary,
      originalTerminalJson,
      sessionClosed: cleanupComplete,
      cleanupComplete: released && cleanupComplete,
      cancelled: (cancelledTerminal || cancelledDuringCapture) && released && cleanupComplete,
      messages: chunks.length === 0 ? [] : [{ actor: "agent", text: responseText, messageId: `m_${randomUUID().replaceAll("-", "")}` }],
      ...(usage == null ? {} : { usageUsd: usage.update.cost.amount, usageSource: "provider-reported", usageObservedAt: usage.at }),
      ...usageEvidence,
    };
    } catch (error) {
      if (!promptDispatched) {
        if (observesLocalWrite) {
          try { session.transport.onLocalWrite(null); } catch {}
        }
        // Only failures observed strictly before calling core.prompt() may
        // carry the unforgeable pre-write brand. Never alter a host-origin
        // route/authority revocation object thrown by assertPromptRouteNotPaused.
        if (error !== routePauseError && error instanceof Error && !isBeforePromptWriteRefusal(error)) {
          try {
            if (typeof error.code !== "string" || !/^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)) {
              error.code = "CLAUDE_PRE_PROMPT_CHECK_FAILED";
            }
            if (!error.failure || typeof error.failure !== "object") {
              error.failure = { refusal: "claude-pre-prompt-failed" };
            }
            error.beforePromptWrite = true;
          } catch {}
          beforePromptWriteRefusal(error);
        }
      }
      // A turn that failed after the provider consumed tokens still has a
      // split. It is captured before the release removes the child's home
      // and attached to the error, so the host can persist the cost of a
      // turn that already cost tokens.
      if (promptDispatched) {
        try {
          const usageHome = session.usageHome;
          if (typeof usageHome === "string" && usageHome.length > 0 &&
              typeof captureUsageArtifact === "function" && error && typeof error === "object") {
            const captured = await captureUsageArtifact({ agentKind: "claude", root: usageHome, sessionId: session.sessionId });
            if (captured) {
              error.usageArtifact = { agentKind: "claude", root: usageHome, sessionId: session.sessionId };
              error.usageCaptured = captured;
            }
          }
        } catch {}
      }
      // An overflow, protocol error, or continuation failure must not strand
      // the admitted adapter process. Failure remains unreconciled if reap
      // cannot prove the exact process group empty.
      let released = false;
      let stopped = false;
      if (session.assignmentHolder) session.assignmentHolder.retired = true;
      try { await session.assignment?.close(); } catch {}
      try { released = (await session.core.release(jobId))?.released === true; } catch {}
      try { session.core.shutdown(); } catch {}
      try {
        stopped = (await session.transport.reap()).status === "CONFIRMED_EMPTY";
        if (stopped) sessions.delete(childId);
      } catch {}
      try {
        if (error !== null && typeof error === "object") {
          error.sessionClosed = stopped;
          error.cleanupComplete = released && stopped;
          if (session.accessMode === "trusted-full-host") {
            error.hostCleanup = { scope: "owned-process-group", ownedProcessGroupEmpty: stopped,
              completeHostScope: false, descendantsOutsideScope: "not-observed" };
          }
        }
      } catch {}
      throw error;
    }
  }

  async function sendMessage(params) {
    const session = sessions.get(params.childId);
    if (shuttingDown || !session || session.turnSettled !== null || session.cancelIntent) {
      const [code, refusal] = shuttingDown
        ? ["CLAUDE_ADAPTER_SHUTTING_DOWN", "claude-adapter-shutting-down"]
        : !session
          ? ["SESSION_UNKNOWN", "claude-session-unknown"]
          : session.cancelIntent
            ? ["CLAUDE_SESSION_CANCELLING", "claude-session-cancelling"]
            : ["CLAUDE_TURN_ALREADY_ACTIVE", "claude-turn-already-active"];
      throw preWritePromptError("Claude ACP child already has a live turn or no session", code, refusal);
    }
    const operation = runMessage(params);
    const settled = operation.then(
      (result) => ({ cancelled: result.cancelled === true, reconciled: result.cleanupComplete === true }),
      () => ({ cancelled: false, reconciled: false }),
    );
    session.turnSettled = settled;
    try {
      return await operation;
    } finally {
      if (session.turnSettled === settled) session.turnSettled = null;
    }
  }

  function activeTurn({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    return !shuttingDown && session?.sessionId === sessionId && session?.jobId === jobId &&
      session.active && !session.cancelIntent ? session : null;
  }

  function turnControls(request) {
    const session = activeTurn(request);
    if (!session) return null;
    // The core reports what this connection advertised and can do right now.
    const controls = session.core.turnControls(request.jobId);
    return { steer: controls.steer && session.steerQualified,
      interrupt: controls.interrupt && session.interruptQualified &&
        !session.interruptWithdrawn && !session.pendingSteers };
  }

  async function steerMessage(request) {
    await request.assertPromptRouteNotPaused();
    const session = activeTurn(request);
    // A missing steering advertisement or qualification sends nothing.
    if (!turnControls(request)?.steer) return { notDispatched: true };
    // A steer ends Interrupt for the life of this live Claude ACP 0.113.0
    // session, not only for its turn. session/cancel can answer "cancelled"
    // while Claude Code still runs the steered message, unseen by the host. A
    // later unsteered turn's interrupt has also been followed by a failed
    // prompt after a steered turn that ended normally. No ACP frame shows when
    // the session is clear of a steer. An unconfirmed delivery counts as one;
    // a refusal that injected nothing does not. Steer and Queue stay available.
    session.pendingSteers = (session.pendingSteers ?? 0) + 1;
    let result;
    try {
      result = await session.core.steerPrompt(request.jobId, request.text);
    } catch (error) {
      session.interruptWithdrawn = true;
      throw error;
    } finally {
      session.pendingSteers -= 1;
    }
    if (result.outcome !== "injected") return { notDispatched: true };
    session.interruptWithdrawn = true;
    return { steered: true };
  }

  async function cancelTurn(request) {
    const session = activeTurn(request);
    if (!turnControls(request)?.interrupt) return { sent: false };
    const terminal = session.active;
    session.core.cancel(request.jobId);
    const result = await terminal;
    return { sent: true, cancelled: result.reason === "CANCELLED_BY_PARENT" &&
      result.outcome === "CANCELLED" && result.completeness === "COMPLETE" &&
      result.stopReason === "CANCEL_REQUESTED" && result.cleanup !== "UNPROVEN" };
  }

  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) {
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    session.cancelIntent = true;
    if (session.turnSettled === null) {
      if (session.idleCancel !== null) return await session.idleCancel;
      const operation = (async () => {
        try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
        try { await session.assignment?.close(); } catch {}
        let wireReleased = false;
        let coreClosed = false;
        try {
          const released = await session.core.release(jobId);
          wireReleased = released.released === true && released.releaseMode === "wire";
          session.core.shutdown();
          coreClosed = true;
        } catch {
          // Even a failed ACP close must not bypass exact process/network reap.
        }
        let cleanup;
        try { cleanup = await session.transport.reap(); } catch {}
        const reconciled = cleanup?.status === "CONFIRMED_EMPTY";
        if (reconciled) sessions.delete(childId);
        return { cancelled: wireReleased && coreClosed && reconciled,
          reconciled, jobId, descendants: [] };
      })();
      session.idleCancel = operation;
      try {
        return await operation;
      } finally {
        if (session.idleCancel === operation) session.idleCancel = null;
      }
    }
    try {
      if (session.active !== null) session.core.cancel(jobId);
    } catch {
      // A terminal race is not proof that the requested cancellation won.
    }
    let timer;
    const timedOut = Symbol("cancel-timeout");
    const settled = await Promise.race([
      session.turnSettled,
      new Promise((resolve) => { timer = setTimeout(() => resolve(timedOut), 15_000); }),
    ]);
    clearTimeout(timer);
    if (settled === timedOut) {
      // The ACP cancellation notification is advisory. Force the exact owned
      // process group empty, but do not claim an ACP terminal we did not see.
      try { await session.transport.reap(); } catch {}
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
      if (session.assignmentHolder) session.assignmentHolder.retired = true;
      try { await session.assignment?.close(); } catch {}
      if (session.active !== null) {
        session.cancelIntent = true;
        try { session.core.cancel(session.jobId); } catch {}
      }
      if (Date.now() >= deadline) return;
      try { await cancel({ childId, sessionId: session.sessionId, jobId: session.jobId }); } catch {}
      if (!sessions.has(childId) || Date.now() >= deadline) return;
      try {
        if ((await session.transport.reap()).status === "CONFIRMED_EMPTY") sessions.delete(childId);
      } catch {}
    }));
    if (pendingLaunches.size > 0 && Date.now() < deadline) {
      let timer;
      await Promise.race([Promise.allSettled([...pendingLaunches]),
        new Promise((resolve) => { timer = setTimeout(resolve, deadline - Date.now()); })]);
      clearTimeout(timer);
    }
    if (Date.now() < deadline) await Promise.all([...ownedTransports].map(async (transport) => {
      try { await transport.reap(); } catch {}
    }));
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

  // Publish only this active job's latest ACP usage observation. The host
  // validates the numbers and merges them with the child's artifact sample.
  function liveUsage({ childId } = {}) {
    const session = sessions.get(childId);
    if (!session?.active) return null;
    const entry = session.updates.findLast((value) => value.jobId === session.jobId &&
      value.update?.sessionUpdate === "usage_update");
    if (!entry) return null;
    return { usageObservation: { at: entry.at, update: {
      sessionUpdate: "usage_update", used: entry.update.used, size: entry.update.size,
    } } };
  }

  // Prove that the exact idle live session sees host-staged prompt files at the
  // path and bytes the host recorded. A sandboxed session is attested through
  // its own guest namespace; a trusted-host session reads the host path itself.
  async function attestRetainedInputs({ childId, sessionId, targetRoot, preparedInputs } = {}) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.active !== null)
      throw new Error("Claude ACP session is not the exact idle live child");
    const staging = await import(pathToFileURL(path.join(featureDir, "host-input-staging.mjs")).href);
    if (session.accessMode === TRUSTED_HOST_ACCESS_MODE) {
      const view = await staging.verifyHarnessView({ targetRoot, guestRoot: targetRoot, ...preparedInputs });
      if (view?.ok !== true || view.guestVerified !== true)
        throw new Error(`retained host input verification failed: ${view?.reason ?? "unverified"}`);
      return view;
    }
    return staging.attestPreparedInputView(session.transport?.identity?.pid, targetRoot, preparedInputs);
  }

  return Object.freeze({
    kind: "claude-code",
    label: "Claude Code",
    resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    // Advertised only when the host injected its trusted launcher. The host
    // still owns route qualification, the owner selection and the grant.
    trustedHost: typeof createTrustedHostTransport === "function",
    trustedHostTargetModes: typeof createTrustedHostTransport === "function"
      ? ["read-only", "isolated-worktree", "current-branch"] : [],
    readOnlyRole: runtimeRole,
    // The route proves its guest namespace before a prepared-input dispatch
    // may use staged bytes, so the service may stage inputs for it.
    preparedInputs: true,
    attestRetainedInputs,
    readinessCheck,
    discoverModelOptions,
    resolveTarget,
    createSession,
    resumeSession: witnessResume(resumeSession),
    sendMessage,
    setSessionEffort,
    turnControls,
    steerMessage,
    cancelTurn,
    liveUsage,
    cancel, shutdown,
    ...liveRuntimeHooks({ liveSession: childId => shuttingDown ? null : sessions.get(childId),
      observe: async () => {
        const runtime = await verifyRuntime();
        return exactVersionProof(runtime) ? runtime : null;
      } }),
  });
}

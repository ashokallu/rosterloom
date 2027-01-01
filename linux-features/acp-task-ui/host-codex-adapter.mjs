// Codex ACP adapter. Runtime readiness and selected target access
// remain separate host decisions; this module's presence alone admits neither.
import { createSessionEffortSetter } from "./host-agent-config.mjs";
import { validAcpMemoryToolArgs } from './host-memory-access.mjs';
import { isBeforeTransportRefusal, isCodexSessionInUse, markCodexResumeScope, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CODEX_RUNTIME_VERSIONS } from "./host-codex-runtime.mjs";
import { launchedRuntime, liveRuntimeCurrent, liveRuntimeHooks } from "./host-trusted-host-access.mjs";

const MAX_OUTPUT_BYTES = 64 * 1024;
const MODEL_CATALOG_TTL_MS = 10 * 60_000;
function modelSelection(job) {
  const selections = job.configSelections.filter((entry) => entry.category === "model" &&
    entry.type === "select" && Array.isArray(entry.options));
  if (selections.length !== 1 || selections[0].options.length === 0 ||
      selections[0].options.length > 64) {
    throw new Error("Codex ACP did not advertise one bounded model selector");
  }
  return selections[0];
}

function effortSelection(job) {
  const selections = job.configSelections.filter((entry) => entry.category === "thought_level" &&
    entry.type === "select" && Array.isArray(entry.options));
  if (selections.length !== 1 || selections[0].options.length === 0 ||
      selections[0].options.length > 32) {
    throw new Error("Codex ACP did not advertise one bounded reasoning-effort selector");
  }
  return selections[0];
}

function modeSelection(job, expectedMode = "read-only") {
  return job.configSelections.find((entry) => entry.id === "mode" && entry.type === "select" &&
    entry.options?.some((option) => option.value === expectedMode));
}

function fastModeSelection(job) {
  const entry = job.configSelections.find((option) => option.id === "fast-mode" &&
    option.type === "select" && Array.isArray(option.options));
  if (!entry) return null;
  const off = entry.options.find((option) => option.value === "off");
  const on = entry.options.find((option) => option.value === "fast") ??
    entry.options.find((option) => option.value === "on");
  return off && on ? { id: entry.id, on, off } : null;
}

function exactSelected(job, id, value) {
  return job.configSelections.some((entry) => entry.id === id && entry.currentValue === value);
}

function normalizeFastModeValue(selection) {
  if (selection == null || typeof selection !== "object") return "off";
  if (selection.fastModeId != null) {
    if (selection.fastModeId !== "on" && selection.fastModeId !== "off") {
      throw new Error("Codex ACP fast-mode selection must be 'on' or 'off'");
    }
    return selection.fastModeId;
  }
  if (typeof selection.fastModeEnabled === "boolean") return selection.fastModeEnabled ? "on" : "off";
  if (typeof selection.fastMode === "boolean") return selection.fastMode ? "on" : "off";
  if (typeof selection.fastMode === "string" && (selection.fastMode === "on" || selection.fastMode === "off")) {
    return selection.fastMode;
  }
  if (selection.fastMode != null && typeof selection.fastMode !== "boolean" && typeof selection.fastMode !== "string") {
    throw new Error("Codex ACP fast-mode selection is malformed");
  }
  return "off";
}

function terminalSummary(terminal) {
  return { outcome: terminal?.outcome ?? null, completeness: terminal?.completeness ?? null,
    reason: terminal?.reason ?? null, stopReason: terminal?.stopReason ?? null,
    cleanup: terminal?.cleanup ?? null, ...(terminal?.failure ? { failure: terminal.failure } : {}) };
}

function buildCore(AcpControlCore, transport, onSessionUpdate = null, permissionDecision = null, onUnexpectedOutput = null, onPromptResponse = null) {
  const id = `codex_${randomUUID().replaceAll("-", "")}`;
  return new AcpControlCore({ transport, connectionId: id, coreInstanceId: id,
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume", "session.list", "session.fork"],
    requireTextResponse: true, recoverPreWriteRefusals: true, sessionStartTimeoutMs: 120_000, promptRequestTimeoutMs: null, promptIdleTimeoutMs: null, promptToolIdleTimeoutMs: null,
    // Every tool call and update is its own evidence event, so the core's
    // 256-event default faulted long agentic turns and lost the session.
    maxEventsPerJob: 4096, compactDiagnosticEvents: true,
    clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
    ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
    ...(onSessionUpdate ? { onSessionUpdate } : {}), ...(permissionDecision ? { permissionDecision } : {}),
    ...(onUnexpectedOutput ? { onUnexpectedOutput } : {}) });
}

export function projectToolPermission(permission, job, updates, approved, allowHostDiagnostics, ownerMcpServers = null, allowBrowser = false) {
  const id = permission.toolCall?.toolCallId;
  if (job.stopIntent !== "NONE" || permission._meta?.is_mcp_tool_approval !== true ||
      permission.toolCall?.kind !== "execute" || permission.sessionId !== job.sessionId ||
      typeof id !== "string" || approved.has(id)) return null;
  let call = null;
  for (const row of updates) {
    if (row.jobId !== job.jobId || row.update?.toolCallId !== id) continue;
    call = { ...call, ...row.update };
  }
  const server = call?.rawInput?.server;
  const managed = server === "codex-project-tools" &&
    (["shell", "web_search", ...(allowHostDiagnostics ? ["host_diagnostics"] : []),
      ...(allowBrowser === true ? ["browser"] : [])].includes(call.rawInput?.tool) ||
      validAcpMemoryToolArgs(call.rawInput?.tool, call.rawInput?.arguments));
  const ownerConfigured = Array.isArray(ownerMcpServers) && ownerMcpServers.includes(server) &&
    server !== "codex-project-tools" && typeof call.rawInput?.tool === "string" &&
    call.rawInput.tool.length > 0 && call.rawInput.tool.length <= 128;
  if (call?.kind !== "execute" || call.status !== "in_progress" || call._meta?.is_mcp_tool_call !== true ||
      (!managed && !ownerConfigured) ||
      permission.toolCall.rawInput !== undefined &&
        JSON.stringify(permission.toolCall.rawInput) !== JSON.stringify(call.rawInput)) return null;
  const once = permission.options.filter(option => option.kind === "allow_once");
  if (once.length !== 1) return null;
  approved.add(id);
  return once[0].optionId;
}

function trustedHostPermission(permission, job) {
  if (job.stopIntent !== "NONE" || permission.sessionId !== job.sessionId ||
      !permission.toolCall || typeof permission.toolCall.toolCallId !== "string") return null;
  const once = permission.options.filter(option => option.kind === "allow_once");
  return once.length === 1 ? once[0].optionId : null;
}

export async function probeCodexModelOptions({ featureDir, coreDir = path.join(featureDir, "acp"), verifyRuntime,
  createConfinedTransport } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof coreDir !== "string" || !path.isAbsolute(coreDir) ||
      typeof verifyRuntime !== "function" || typeof createConfinedTransport !== "function") {
    throw new TypeError("Codex ACP model probe requires a staged feature and confined runtime");
  }
  const proof = await verifyRuntime({ fresh: true });
  if (!proof.prerequisitesVerified) throw new Error(proof.reason);
  return probeVerifiedModelOptions({ featureDir, coreDir, createConfinedTransport, proof });
}

// Not exported: callers outside this module cannot supply a proof.
async function probeVerifiedModelOptions({ featureDir, coreDir, createConfinedTransport, proof }) {
  const [{ AcpControlCore, appendSessionUpdate }, { CodexNotificationTransport }] = await Promise.all([
    import(pathToFileURL(path.join(coreDir, "core.mjs")).href),
    import(pathToFileURL(path.join(coreDir, "codex-notification-transport.mjs")).href),
  ]);
  const launched = await createConfinedTransport();
  const core = buildCore(AcpControlCore, new CodexNotificationTransport(launched.transport));
  let job = null;
  let wireReleased = false;
  try {
    await core.initialize();
    job = await core.createSession({ cwd: "/workspace" });
    const mode = modeSelection(job);
    if (!mode || !exactSelected(job, mode.id, "read-only")) {
      throw new Error("Codex ACP did not start in its requested read-only mode");
    }
    const model = modelSelection(job);
    const modelOptions = [];
    for (const choice of model.options) {
      job = await core.setConfigOption(job.jobId, model.id, choice.value);
      if (!exactSelected(job, model.id, choice.value) ||
          !exactSelected(job, mode.id, "read-only")) {
        throw new Error("Codex ACP changed its model or read-only mode during catalog discovery");
      }
      const effort = effortSelection(job);
      const fast = fastModeSelection(job);
      const fastModeOptions = fast ? [
        { id: "off", label: fast.off.name },
        { id: "on", label: fast.on.name },
      ] : [];
      modelOptions.push({ id: choice.value, label: choice.name,
        effortOptions: effort.options.map((option) => ({ id: option.value, label: option.name })),
        ...(fast ? { supportsFastMode: true, fastModeOptions } : { supportsFastMode: false }) });
    }
    const release = await core.release(job.jobId);
    wireReleased = release.released === true;
    core.shutdown();
    const cleanup = await launched.transport.reap();
    if (!wireReleased || cleanup.status !== "CONFIRMED_EMPTY" || cleanup.networkDenied > 32 ||
        cleanup.networkAccepted > 32 || cleanup.networkTotal > 64) {
      throw new Error("Codex ACP model probe process or network cleanup is unproven: " +
        JSON.stringify({ wireReleased, status: cleanup.status,
          remainingMembers: cleanup.remainingMembers, networkClosed: cleanup.networkClosed,
          networkAccepted: cleanup.networkAccepted, networkDenied: cleanup.networkDenied,
          networkTotal: cleanup.networkTotal, authorities: cleanup.networkAuthorities,
          deniedAuthorities: cleanup.networkDeniedAuthorities }));
    }
    return { modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString(),
        connectCount: cleanup.networkAccepted, authorities: cleanup.networkAuthorities,
        blockedConnectCount: cleanup.networkDenied,
        blockedAuthorities: cleanup.networkDeniedAuthorities,
        billing: "unverified" },
      runtimeRevision: proof.runtimeRevision };
  } catch (error) {
    try { if (job) await core.release(job.jobId); } catch {}
    try { core.shutdown(); } catch {}
    try { await launched.transport.reap(); } catch {}
    throw error;
  }
}

// The artifact this child's usage measurement is read from.
//
// A confined child writes its own Codex session inside its own private usage
// home.
//
// A host-authority child has no private usage home: the CLI writes into the
// owner's own Codex history, where every session lives. There the session id
// names this child's own rollout, so the owner's home plus that id is this
// child's artifact and no other child's.
export function codexUsageArtifactLocator({ hostAccess = false, usageHome = null, ownerHome, sessionId = null } = {}) {
  if (hostAccess) {
    if (typeof ownerHome !== "string" || ownerHome.length === 0 ||
        typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) return null;
    return { agentKind: "codex", root: ownerHome, sessionId };
  }
  return typeof usageHome === "string" && usageHome.length > 0
    ? { agentKind: "codex", root: usageHome, sessionId } : null;
}

function supportsSteeringIdleRefusal(version) {
  if (typeof version !== "string") return false;
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\+[0-9A-Za-z.-]+)?$/u.exec(version);
  return match !== null && (Number(match[1]) > 2 ||
    (Number(match[1]) === 2 && Number(match[2]) >= 12));
}


export async function createCodexReadOnlyAdapter({ featureDir, coreDir = path.join(featureDir, "acp"), verifyRuntime,
  createConfinedTransport, createTrustedHostTransport = null, verifyRelocatedCwd = null,
  shutdownRuntime, resolveReadOnlyTarget,
  runtimeRole, ownerHome: ownerHomeOption = null } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof verifyRuntime !== "function" || typeof createConfinedTransport !== "function" ||
      createTrustedHostTransport !== null && typeof createTrustedHostTransport !== "function" ||
      (verifyRelocatedCwd !== null && typeof verifyRelocatedCwd !== "function") ||
      typeof shutdownRuntime !== "function" ||
      typeof resolveReadOnlyTarget !== "function" ||
      runtimeRole?.roleId !== "codex-readonly-contributor" ||
      typeof runtimeRole?.runtimeRevision !== "string") {
    throw new TypeError("Codex ACP adapter requires a configured runtime role");
  }
  // The owner's own home. A host-authority session has no private usage home
  // of its own: the CLI writes into the owner's Codex history, and the session
  // id names that child's own rollout there.
  const ownerHome = ownerHomeOption ?? homedir();
  if (typeof ownerHome !== "string" || !path.isAbsolute(ownerHome)) {
    throw new TypeError("Codex ACP adapter requires an absolute owner home");
  }
  const [{ AcpControlCore, appendSessionUpdate }, { CodexNotificationTransport }] = await Promise.all([
    import(pathToFileURL(path.join(coreDir, "core.mjs")).href),
    import(pathToFileURL(path.join(coreDir, "codex-notification-transport.mjs")).href),
  ]);
  const sessions = new Map();
  const setSessionEffort = createSessionEffortSetter(sessions, session => ({
    id: session.effortConfigId, defaultValue: session.effortId,
  }));
  const ownedTransports = new Set();
  const pendingLaunches = new Set();
  const openingProfileHomes = new Set();
  const ownedProfileHomes = new Set();
  const unconfirmedHostChildren = new Set();
  let catalog = null;
  let discoveriesStarted = 0, publishedDiscovery = 0;
  let shuttingDown = false;
  let runtimeRevision = runtimeRole.runtimeRevision;

  async function launchOwnedTransport(options = undefined, trustedHost = null, profileHome = null) {
    if (trustedHost !== null && typeof createTrustedHostTransport !== "function")
      throw new Error("Codex ACP trusted-host transport is unavailable");
    const pending = Promise.resolve().then(witnessLaunch(() => trustedHost === null
      ? createConfinedTransport(options)
      : createTrustedHostTransport({ ...options, trustedHost })));
    pendingLaunches.add(pending);
    let launched;
    try { launched = await pending; }
    finally { pendingLaunches.delete(pending); }
    const transport = launched?.transport;
    if (typeof transport?.reap === "function") {
      const originalReap = transport.reap.bind(transport);
      ownedTransports.add(transport);
      if (profileHome !== null) ownedProfileHomes.add(profileHome);
      transport.reap = async (...args) => {
        const result = await originalReap(...args);
        if (result?.status === "CONFIRMED_EMPTY") {
          ownedTransports.delete(transport);
          if (profileHome !== null) ownedProfileHomes.delete(profileHome);
        }
        return result;
      };
    }
    if (shuttingDown) {
      try { await transport?.reap?.(); } catch {}
      throw new Error("Codex ACP adapter shut down during transport creation");
    }
    return launched;
  }

  async function observeWriterScope(session) {
    if (!session?.writerScopeController) return null;
    try {
      return await session.writerScopeController.observe();
    } catch {
      return { schema: 1, scopeId: session.writerScopeController.snapshot()?.scopeId ?? null,
        scopeDigest: session.writerScopeController.snapshot()?.scopeDigest ?? null,
        closed: false, completeScope: false, authoritative: false, reason: "observation-unavailable" };
    }
  }

  // Freshness is mandatory at every call site: discovery passes fresh:true,
  // while the session-open path passes fresh:false and reuses the runtime's
  // short positive-proof window. No default, so the choice cannot go stale.
  const verifiedProof = (proof) => proof?.prerequisitesVerified &&
    /^[a-f0-9]{64}$/.test(proof.runtimeRevision ?? '') ? proof : null;

  async function runtimeProof({ fresh, acceptChanged = false }) {
    const proof = verifiedProof(await verifyRuntime({ fresh }));
    if (!proof) return null;
    if (proof.runtimeRevision !== runtimeRevision) {
      if (!acceptChanged) return null;
      runtimeRevision = proof.runtimeRevision;
      catalog = null;
    }
    return proof;
  }

  async function discoverModelOptions() {
    if (shuttingDown) return { refreshed: false, reason: "Codex ACP adapter is shutting down" };
    const discovery = ++discoveriesStarted;
    const proof = await runtimeProof({ fresh: true, acceptChanged: true });
    if (!proof) return { refreshed: false, reason: "Codex ACP runtime is unavailable" };
    const result = await probeVerifiedModelOptions({ featureDir, coreDir,
      createConfinedTransport: launchOwnedTransport, proof });
    if (result.runtimeRevision !== runtimeRevision) {
      return { refreshed: false, reason: "Codex ACP model discovery used a different runtime revision" };
    }
    // A refresh that started later has already published what it observed.
    if (discovery < publishedDiscovery) return { refreshed: true };
    publishedDiscovery = discovery;
    catalog = { ...result, catalogRevision: createHash("sha256")
      .update(JSON.stringify(result.modelOptions)).digest("hex") };
    return { refreshed: true };
  }

  async function readinessCheck(context) {
    const observation = await verifyRuntime({ fresh: context?.fresh === true });
    const proof = verifiedProof(observation);
    const sameRevision = proof !== null && proof.runtimeRevision === runtimeRevision;
    if (proof !== null && !sameRevision) {
      runtimeRevision = proof.runtimeRevision;
      catalog = null;
    }
    const catalogReady = Boolean(sameRevision && catalog &&
      Date.now() - Date.parse(catalog.modelDiscovery.observedAt) <= MODEL_CATALOG_TTL_MS);
    const unavailableReason = {
      login: "Codex CLI sign-in could not be verified for ACP. Check the CLI account and retry.",
      confinement: "Codex ACP could not verify its local isolation. Retry the runtime check.",
      source: "Codex ACP could not verify the packaged integration files.",
    }[observation?.failureStage] ?? "Codex ACP could not verify the installed CLI and adapter. Retry the runtime check.";
    return { eligible: catalogReady,
      status: catalogReady ? "ready" : proof ? "model-discovery-required" : "not-ready",
      reason: catalogReady ? null : proof ? "Refresh Codex ACP models before selection" : unavailableReason,
      expectedVersion: CODEX_RUNTIME_VERSIONS.adapter, installedVersion: proof?.adapterVersion ?? null,
      expectedCliVersion: CODEX_RUNTIME_VERSIONS.cli, installedCliVersion: proof?.cliVersion ?? null,
      runtimeIdentityVerified: Boolean(proof), confinementVerified: Boolean(proof),
      runtimeRevision: proof?.runtimeRevision ?? null, updateIdentity: proof?.updateIdentity ?? null,
      catalogRevision: catalogReady ? catalog.catalogRevision : null,
      modelOptions: catalogReady ? catalog.modelOptions : [],
      modelDiscovery: catalogReady ? catalog.modelDiscovery : null };
  }

  async function resolveTarget({ targetMode, parentTaskId, checkoutWriterProof }) {
    if (targetMode === "isolated-worktree") return { target: "/workspace" };
    if (targetMode === "current-branch" && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ""))
      return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") throw new Error("Codex ACP target mode is invalid");
    const target = await resolveReadOnlyTarget({ parentTaskId });
    if (target !== "/workspace") throw new Error("Codex ACP target must be the empty confined workspace");
    return { target };
  }

  async function openSession(options) {
    const profileHome = options.trustedHost == null ? options.priorChildId ?? options.childId : null;
    if (typeof profileHome !== "string" || !profileHome) return openOwnedSession(options);
    if (openingProfileHomes.has(profileHome) || ownedProfileHomes.has(profileHome)) {
      throw Object.assign(new Error("Codex native profile is already in use by a live session"),
        { code: "CODEX_NATIVE_PROFILE_BUSY" });
    }
    openingProfileHomes.add(profileHome);
    try {
      return await openOwnedSession(options, profileHome);
    } catch (error) {
      if (ownedProfileHomes.has(profileHome)) {
        throw Object.assign(new Error(error?.message ?? "Codex session open failed", { cause: error }),
          { code: error?.code, cleanupUnconfirmed: true });
      }
      throw error;
    } finally {
      openingProfileHomes.delete(profileHome);
    }
  }

  async function openOwnedSession({ childId, sessionId: resumeSessionId = null, forkFromSessionId = null, priorChildId = null, projectRoot = null, parentTaskId, targetMode, target, worktree,
    checkoutWriterProof = null, verifyCurrentCheckout = null, relocatedWorkspace = null,
    selection, onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse, preparedInputs = null,
    diagnostics = null, writerScopeAuthority = null, trustedHost = null, assignment = null }, profileHome = null) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('Codex resume requires a prior sessionId');
    if (forkFromSessionId !== null && (typeof forkFromSessionId !== 'string' || !forkFromSessionId || resumeSessionId !== null)) throw Error('Codex fork requires exactly one source sessionId');
    const hostAccess = trustedHost !== null;
    if (shuttingDown) throw new Error("Codex ACP adapter is shutting down");
    const proof = await runtimeProof({ fresh: false });
    const isolatedTargetValid = targetMode === "isolated-worktree" &&
      worktree?.lifecycleState === "active" && typeof worktree.path === "string" &&
      path.isAbsolute(worktree.path) && target === worktree.path;
    const directTargetValid = targetMode === "current-branch" && target === projectRoot &&
      target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === "function";
    const trustedTargetValid = hostAccess && (targetMode === "read-only"
      ? typeof projectRoot === "string" && path.isAbsolute(projectRoot)
      : isolatedTargetValid || directTargetValid);
    const targetValid = hostAccess ? trustedTargetValid :
      targetMode === "read-only" ? target === "/workspace" : isolatedTargetValid || directTargetValid;
    const fastModeId = normalizeFastModeValue(selection);
    const selectedModelEntry = catalog && catalog.modelOptions.find((model) => model.id === selection?.modelId);
    const fastModeSupported = Boolean(selectedModelEntry?.supportsFastMode);
    if (!fastModeSupported && fastModeId === "on") {
      throw new Error("Codex ACP fast-mode is not advertised for the selected model");
    }
    if (!proof || !["read-only", "isolated-worktree", "current-branch"].includes(targetMode) || !targetValid ||
        sessions.has(childId) ||
        !catalog || selection?.catalogRevision !== catalog.catalogRevision ||
        selection?.runtimeRevision !== proof.runtimeRevision ||
        !selectedModelEntry ||
        !selectedModelEntry.effortOptions.some((effort) => effort.id === selection.effortId)) {
      throw new Error("Codex ACP selection, target, or runtime is stale");
    }
    if (fastModeSupported && selectedModelEntry.fastModeOptions && selectedModelEntry.fastModeOptions.length) {
      if (!selectedModelEntry.fastModeOptions.some((opt) => opt.id === fastModeId)) {
        throw new Error("Codex ACP selected fast-mode is not advertised for this model");
      }
    }
    const trustedCwd = targetMode === "read-only" ? projectRoot : target;
    if (relocatedWorkspace !== null) {
      if (resumeSessionId === null || !hostAccess || targetMode !== "isolated-worktree" ||
          typeof relocatedWorkspace !== "object" || Array.isArray(relocatedWorkspace) ||
          typeof relocatedWorkspace.expectedPath !== "string" || !path.isAbsolute(relocatedWorkspace.expectedPath) ||
          relocatedWorkspace.expectedPath !== trustedCwd ||
          (relocatedWorkspace.previousPath != null &&
            (typeof relocatedWorkspace.previousPath !== "string" || relocatedWorkspace.previousPath === trustedCwd))) {
        throw Object.assign(new Error("Codex ACP relocated cwd parameters are invalid for this session"),
          { code: "ACP_RELOCATED_CWD_UNPROVEN", beforeContact: true });
      }
    }
    // P3 trusted-host identity: capture dev:ino at launch, re-verify in assert.
    let hostTargetIdentity = null;
    if (hostAccess && typeof trustedCwd === "string" && path.isAbsolute(trustedCwd)) {
      try {
        const info = statSync(trustedCwd);
        if (realpathSync(trustedCwd) !== trustedCwd) throw Error("moved");
        if (!info.isDirectory()) throw Error("not a directory");
        hostTargetIdentity = `${info.dev}:${info.ino}`;
      } catch { throw Error('trusted-host workspace target changed'); }
    }
    const assertTargetCurrent = () => {
      if (hostAccess && targetMode === "isolated-worktree" &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== "function" ||
            writerScopeAuthority.isCurrent() !== true)) throw Error("ACP_WRITER_TARGET_AUTHORIZATION_CHANGED");
      if (hostAccess && typeof trustedCwd === "string") {
        let info;
        try { info = statSync(trustedCwd); if (realpathSync(trustedCwd) !== trustedCwd) throw Error("moved"); }
        catch { throw new Error("trusted-host workspace target changed"); }
        if (!info.isDirectory() || `${info.dev}:${info.ino}` !== hostTargetIdentity) throw Error("trusted-host workspace target changed");
      }
    };
    if (hostAccess) {
      assertTargetCurrent();
      if (directTargetValid) {
        const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
        await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
      }
    }
    let launched = await launchOwnedTransport({ ...(projectRoot === null ? {} : { projectRoot }), childId, ...(priorChildId ? { priorChildId } : {}), parentTaskId, targetMode,
      target: targetMode === "isolated-worktree" ? worktree.path : target, worktree,
      ...(writerScopeAuthority === null ? {} : { writerScopeAuthority }),
      ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
      ...(diagnostics === null ? {} : { diagnostics }),
      ...(directTargetValid ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
      ...(preparedInputs ? {preparedInputs} : {}),
      ...(hostAccess ? { workspaceClaim: { targetMode, root: trustedCwd }, assertTargetCurrent } : {}),
      ...(directTargetValid || hostAccess ? { modelId: selection.modelId, effortId: selection.effortId } : {}) },
    trustedHost, profileHome);
    if (hostAccess && launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
      throw launched.startupError;
    if (hostAccess && typeof launched?.transport?.reap === "function") unconfirmedHostChildren.add(childId);
    const trustedHostStarted = hostAccess && launched?.confined !== true &&
      launched?.hostAccess?.runHostCommands === true &&
      launched?.hostAccess?.readHost === true && launched?.hostAccess?.writeHost === true;
    if ((hostAccess ? !trustedHostStarted : !launched?.confined) ||
        typeof launched?.transport?.reap !== "function") {
      try { await launched?.transport?.reap?.(); } catch {}
      throw new Error(hostAccess ? "Codex ACP transport did not confirm trusted host access" :
        "Codex ACP transport was not confined");
    }
    // One writer per native profile: a fork reuses the source child's home,
    // so it must not start while another live session owns that exact home.
    if (forkFromSessionId !== null && typeof launched.usageHome === "string" &&
        [...sessions.values()].some((live) => live.usageHome === launched.usageHome)) {
      try { await launched.transport.reap(); } catch {}
      throw Object.assign(new Error("Codex native profile is already in use by a live session"),
        { code: "CODEX_NATIVE_PROFILE_BUSY" });
    }
    if (hostAccess) {
      try {
        assertTargetCurrent();
        if (directTargetValid) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
        if (preparedInputs) {
          const { verifyHarnessView } = await import('./host-input-staging.mjs');
          const verified = await verifyHarnessView({ sourceRoot: projectRoot, targetRoot: trustedCwd,
            manifest: preparedInputs.manifest, staged: preparedInputs.staged });
          if (!verified.ok) throw Error(`ACP_HOST_INPUTS_CHANGED: ${verified.reason}`);
        }
      } catch (error) {
        try { launched.transport.close(); } catch {}
        try { await launched.transport.reap(); } catch {}
        throw error;
      }
    }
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
          assertCurrent: () => { if (shuttingDown || assignmentHolder.retired) throw Error('Codex session retired'); } });
        if (started === null && assignment.workspaceRefresh)
          throw Error('ACP_WORKSPACE_RECOVERY_NOTICE_UNAVAILABLE');
        if (started !== null) {
          sessionAssignment = started;
          launched = { ...launched, transport: interceptAdapterTrustedAssignment(launched.transport, started) };
        }
      } catch (error) {
        assignmentHolder.retired = true;
        try { await sessionAssignment?.close(); } catch {}
        try { await launched.transport.reap(); } catch {}
        throw error;
      }
    }
    const writerScopeController = launched.writerScopeController ?? null;
    let core = null;
    try {
      const updates = [];
      if (!hostAccess && targetMode === "isolated-worktree" &&
          (!writerScopeController || typeof writerScopeController.release !== "function" ||
           typeof writerScopeController.observe !== "function" ||
           typeof writerScopeController.snapshot !== "function")) {
        throw Error("ACP_WRITER_SCOPE_UNAVAILABLE");
      }
      const projectApprovals = new Set();
      const allowHostDiagnostics = launched.transport.projectToolsEnabled === true &&
        launched.transport.projectToolsDiagnosticsEnabled === true;
      let approvalJobId = null;
      core = buildCore(AcpControlCore, new CodexNotificationTransport(launched.transport), (update, owner) => {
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
      }, hostAccess ? trustedHostPermission :
        launched.transport.projectToolsEnabled === true ? (permission, job) => {
          if (approvalJobId !== job.jobId) { projectApprovals.clear(); approvalJobId = job.jobId; }
          return projectToolPermission(permission, job, updates, projectApprovals, allowHostDiagnostics,
            launched.transport.ownerMcpServers, launched.transport.projectToolsBrowserEnabled === true);
        } : null, typeof onUnexpectedOutput === "function" ? onUnexpectedOutput : null, onPromptResponse);
      if (writerScopeController !== null) {
        const released = await writerScopeController.release();
        if (released?.ok !== true || released?.writeCompleted !== true ||
            released?.intentRecorded !== true || released?.authoritative !== false) {
          throw Error("ACP_WRITER_SCOPE_RELEASE_UNCONFIRMED");
        }
      }
      await core.initialize();
      const modeValue = hostAccess ? "agent-full-access" :
        targetMode === "read-only" ? "read-only" : "agent";
      const wireCwd = hostAccess ? trustedCwd : targetMode === "read-only" ? target : "/workspace";
      let job = forkFromSessionId !== null
        ? await core.forkSession({ sessionId: forkFromSessionId, cwd: wireCwd })
        : resumeSessionId === null
        ? await core.createSession({ cwd: wireCwd })
        : await core.resumeSession({ sessionId: resumeSessionId, cwd: wireCwd });
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core });
      let relocatedCwdProof = null;
      if (resumeSessionId !== null && relocatedWorkspace !== null) {
        const observedWireCwd = job.resumeCwd ?? null;
        let observedCanonical = null;
        let observedRootIdentity = null;
        try {
          const info = lstatSync(trustedCwd);
          observedCanonical = realpathSync(trustedCwd);
          if (!info.isDirectory() || info.isSymbolicLink() || observedCanonical !== trustedCwd) {
            observedCanonical = null;
          } else {
            observedRootIdentity = `${info.dev}:${info.ino}`;
          }
        } catch {
          observedCanonical = null;
        }
        let wireCanonical = null;
        if (typeof observedWireCwd === "string" && path.isAbsolute(observedWireCwd)) {
          try { wireCanonical = realpathSync(observedWireCwd); } catch { wireCanonical = null; }
        }
        let probeSource = observedWireCwd !== null ? "wire-cwd" : null;
        if (typeof verifyRelocatedCwd === "function") {
          const cwdProof = await verifyRelocatedCwd({
            childId,
            sessionId: job.sessionId,
            jobId: job.jobId,
            expectedPath: trustedCwd,
            previousPath: relocatedWorkspace.previousPath ?? null,
            expectedRootIdentity: relocatedWorkspace.expectedRootIdentity ?? null,
            wireCwd: observedWireCwd,
            core,
          });
          let probeCanonical = null;
          if (typeof cwdProof?.observedPath === "string" && path.isAbsolute(cwdProof.observedPath)) {
            try { probeCanonical = realpathSync(cwdProof.observedPath); } catch { probeCanonical = null; }
          }
          if (cwdProof?.proven !== true || probeCanonical !== trustedCwd ||
              (cwdProof.observedRootIdentity && cwdProof.observedRootIdentity !== observedRootIdentity)) {
            throw Object.assign(new Error("Codex ACP session/resume probe did not prove the relocated working directory"),
              { code: "ACP_RELOCATED_CWD_UNPROVEN" });
          }
          probeSource = typeof cwdProof.source === "string" && cwdProof.source ? cwdProof.source : "adapter-probe";
        }
        if (probeSource === null || observedCanonical !== trustedCwd ||
            (relocatedWorkspace.previousPath != null && observedCanonical === relocatedWorkspace.previousPath) ||
            (relocatedWorkspace.expectedRootIdentity && observedRootIdentity !== relocatedWorkspace.expectedRootIdentity) ||
            (observedWireCwd !== null && wireCanonical !== trustedCwd)) {
          throw Object.assign(new Error("Codex ACP session/resume did not prove the relocated working directory"),
            { code: "ACP_RELOCATED_CWD_UNPROVEN" });
        }
        assertTargetCurrent();
        relocatedCwdProof = Object.freeze({
          proven: true,
          observedPath: observedCanonical,
          observedRootIdentity,
          previousPath: relocatedWorkspace.previousPath ?? null,
          source: probeSource,
        });
      }
      const mode = modeSelection(job, modeValue);
      if (!mode || !exactSelected(job, mode.id, modeValue)) {
        throw new Error(`Codex ACP did not echo its requested ${modeValue} mode`);
      }
      const model = modelSelection(job);
      if (!model.options.some((option) => option.value === selection.modelId)) {
        throw new Error("Codex ACP did not advertise the selected model in this session");
      }
      job = await core.setConfigOption(job.jobId, model.id, selection.modelId);
      const effort = effortSelection(job);
      if (!effort.options.some((option) => option.value === selection.effortId)) {
        throw new Error("Codex ACP did not advertise the selected effort for this model");
      }
      job = await core.setConfigOption(job.jobId, effort.id, selection.effortId);
      let fastModeConfigId = null;
      let appliedFastModeId = "off";
      const fastJobSide = fastModeSelection(job);
      if (fastJobSide) {
        appliedFastModeId = fastJobSide[fastModeId].value;
        job = await core.setConfigOption(job.jobId, fastJobSide.id, appliedFastModeId);
        fastModeConfigId = fastJobSide.id;
        if (!exactSelected(job, fastModeConfigId, appliedFastModeId)) {
          throw new Error("Codex ACP did not confirm exact fast-mode");
        }
      } else if (fastModeId === "on") {
        throw new Error("Codex ACP fast-mode is not advertised for the selected model in this session");
      }
      if (!exactSelected(job, model.id, selection.modelId) ||
          !exactSelected(job, effort.id, selection.effortId) ||
          !exactSelected(job, mode.id, modeValue) ||
          (fastModeConfigId !== null && !exactSelected(job, fastModeConfigId, appliedFastModeId))) {
        throw new Error(`Codex ACP did not confirm exact model/effort and ${modeValue} mode`);
      }
      if (shuttingDown) throw new Error("Codex ACP adapter shut down during session creation");
      // A refresh may have finished while this session was starting. Other
      // models may change; this one and its runtime may not.
      if (runtimeRevision !== proof.runtimeRevision || !catalog?.modelOptions.some((entry) => entry.id === selection.modelId &&
          entry.effortOptions.some((option) => option.id === selection.effortId)))
        throw new Error("Codex ACP selection, target, or runtime is stale");
      // The artifact this child's measurement is read from. A host-authority
      // session has no private home, so this names the owner's own history
      // and the session id that picks this child's rollout out of it.
      const usageArtifact = codexUsageArtifactLocator({ hostAccess, usageHome: launched?.usageHome,
        ownerHome, sessionId: job.sessionId });
      sessions.set(childId, { core, transport: launched.transport, jobId: job.jobId,
        // What this process was started from; never rewritten while it lives.
        runtimeRevision: proof.runtimeRevision,
        // Without update evidence, and in a sandbox, only equality continues it.
        launchedRuntime: hostAccess && proof.updateIdentity != null ? launchedRuntime(proof, trustedHost) : null,
        assignment: sessionAssignment, assignmentHolder,
        writerScopeController,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        assertTargetCurrent: hostAccess ? assertTargetCurrent : null,
        accessMode: hostAccess ? "trusted-full-host" : "read-only",
        sessionId: job.sessionId, updates, outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES, active: null, turnSettled: null,
        // The initialize flag advertises the extension. Stable releases
        // starting at 2.12.0 also support its idle refusal option.
        strictSteering: supportsSteeringIdleRefusal(proof.adapterVersion),
        cancelIntent: false, modelConfigId: model.id, effortConfigId: effort.id,
        fastModeConfigId, fastModeId: appliedFastModeId,
        modeConfigId: mode.id, modeValue, modelId: selection.modelId,
        effortId: selection.effortId, completedTurns: 0,
        // The child's own usage home on the host. It is the only place the
        // host may look for this child's Codex session artifact.
        usageHome: typeof launched.usageHome === "string" ? launched.usageHome : null,
        usageArtifact });
      return { sessionId: job.sessionId, jobId: job.jobId,
        connectionId: core.connectionId,
        provider: "chatgpt", model: selection.modelId,
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        ...(writerScopeController === null ? {} : {
          writerScopeGeneration: writerScopeController.snapshot(),
          observeWriterScope: () => writerScopeController.observe(),
          releaseWriterScopeObservation: () => writerScopeController.releaseObservation(),
        }),
        observedModelId: selection.modelId, observedEffortId: selection.effortId,
        observedFastModeId: fastModeId,
        accessMode: hostAccess ? "trusted-full-host" : "read-only",
        observedConfigSource: "acp-session-config-echo",
        observedConfigAt: new Date().toISOString(),
        // The child's own usage artifact, published at session open so the
        // host can read it while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        ...(relocatedCwdProof === null ? {} : { relocatedCwdProof }),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }),
        ...(forkFromSessionId === null ? {} : { forked: true, forkedFromSessionId: forkFromSessionId }) };
    } catch (error) {
      let localCleanupComplete = true;
      const refusedTrustedResume = hostAccess && targetMode === 'read-only' &&
        resumeSessionId !== null && isCodexSessionInUse(error);
      try { assignmentHolder.retired = true; await sessionAssignment?.close(); } catch { localCleanupComplete = false; }
      try {
        // The core keeps a terminal job for the failed bind. Close only the
        // local transport; never release a session owned by the other client.
        if (refusedTrustedResume) launched.transport.close();
        else core?.shutdown();
      } catch { localCleanupComplete = false; }
      try { await writerScopeController?.retire?.(); } catch {}
      try {
        const cleanup = await launched.transport.reap();
        if (localCleanupComplete && refusedTrustedResume &&
            cleanup?.status === 'CONFIRMED_EMPTY' && cleanup.wireStatus === 'CONFIRMED_EMPTY' && cleanup.scopeReceipt)
          markCodexResumeScope(error, cleanup.scopeReceipt);
      } catch {}
      throw error;
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Codex resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  // Branch a native conversation into a new child. The source session is
  // never prompted or rebound; the branch binds only the forked sessionId
  // returned by the agent on a freshly launched connection.
  async function forkSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Codex fork requires a source sessionId');
    if (typeof options?.childId !== 'string' || !options.childId) throw Error('Codex fork requires a branch childId');
    return openSession({ ...options, sessionId: null, forkFromSessionId: options.sessionId });
  }

  // Find native sessions for one exact scope. Scope is the launch binding for
  // the supplied project/checkout plus the verified runtime revision; the
  // confined wire cwd "/workspace" alone never proves it, so an explicit
  // absolute projectRoot and a valid target are required and every returned
  // entry must match the wire cwd of this scoped connection.
  async function listNativeSessions({ projectRoot = null, targetMode, target, worktree = null,
    checkoutWriterProof = null, verifyCurrentCheckout = null, trustedHost = null, cursor = null,
    recordedSessionIds = null, recordedSessions = null, sessionHome = null,
    sessionHomeChildId = null, sessionHomeIdentity = null,
    expectedRuntimeRevision = null } = {}) {
    if (shuttingDown) throw new Error("Codex ACP adapter is shutting down");
    if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
      throw new Error("Codex native session list requires an exact project root");
    }
    const hostAccess = trustedHost !== null;
    // A confined profile is shared: its "/workspace" cwd cannot prove which
    // project a native session belongs to. That route is held until the
    // caller supplies the exact Desktop-recorded session IDs for this
    // project/profile/checkout, and only those IDs may be returned.
    let recorded = null;
    if (recordedSessionIds !== null) {
      if (!Array.isArray(recordedSessionIds) || recordedSessionIds.length > 512 ||
          recordedSessionIds.some((id) => typeof id !== "string" || !id || id.length > 512)) {
        throw new Error("Codex native session list recorded session IDs are invalid");
      }
      recorded = new Set(recordedSessionIds);
    }
    if (!hostAccess && recorded === null && recordedSessions === null) {
      throw Object.assign(new Error("Codex confined native session list is held until Desktop-recorded session IDs for this exact scope are supplied"),
        { code: "CODEX_NATIVE_LIST_HELD" });
    }
    // Each recorded session names the exact per-child home it was written
    // in. A confined history query is launched per verified home, never
    // against a shared or newly created empty home.
    let recordedEntries = null;
    if (recordedSessions !== null) {
      if (!Array.isArray(recordedSessions) || recordedSessions.length > 512 ||
          recordedSessions.some((entry) => !entry || typeof entry.sessionId !== "string" ||
            !entry.sessionId || entry.sessionId.length > 512)) {
        throw new Error("Codex native session list recorded sessions are invalid");
      }
      recordedEntries = recordedSessions.map((entry) => ({
        sessionId: entry.sessionId,
        sessionHome: entry.sessionHome ?? sessionHome,
        sessionHomeChildId: entry.sessionHomeChildId ?? sessionHomeChildId,
        sessionHomeIdentity: entry.sessionHomeIdentity ?? sessionHomeIdentity,
      }));
      recorded = new Set(recordedEntries.map((entry) => entry.sessionId));
    } else if (recorded !== null) {
      recordedEntries = [...recorded].map((sessionId) => ({
        sessionId, sessionHome, sessionHomeChildId, sessionHomeIdentity }));
    }
    const isolatedTargetValid = targetMode === "isolated-worktree" &&
      worktree?.lifecycleState === "active" && typeof worktree.path === "string" &&
      path.isAbsolute(worktree.path) && target === worktree.path;
    const directTargetValid = targetMode === "current-branch" && target === projectRoot &&
      target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === "function";
    const trustedTargetValid = hostAccess && (targetMode === "read-only"
      ? path.isAbsolute(projectRoot)
      : isolatedTargetValid || directTargetValid);
    const targetValid = hostAccess ? trustedTargetValid :
      targetMode === "read-only" ? target === "/workspace" : isolatedTargetValid || directTargetValid;
    const proof = await runtimeProof({ fresh: false });
    if (expectedRuntimeRevision !== null && proof?.runtimeRevision !== expectedRuntimeRevision) {
      throw Object.assign(new Error("The recorded Codex runtime profile no longer matches"),
        { code: "CODEX_NATIVE_LIST_HELD" });
    }
    if (!proof || !["read-only", "isolated-worktree", "current-branch"].includes(targetMode) || !targetValid) {
      throw new Error("Codex native session list scope, target, or runtime is stale");
    }
    const exactCheckout = targetMode === "read-only" ? projectRoot : target;
    const trustedCwd = targetMode === "read-only" ? projectRoot : target;
    const wireCwd = hostAccess ? trustedCwd : "/workspace";
    if (hostAccess && directTargetValid) {
      const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
      await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
    }
    // Group recorded entries by their exact verified home. Confined homes
    // without a verified absolute home, home child, and recorded identity
    // are unavailable groups, never a launch against an empty home.
    const homeGroups = new Map();
    if (hostAccess) {
      homeGroups.set("host", { entries: recordedEntries ?? [], home: null });
    } else {
      for (const entry of recordedEntries ?? []) {
        const key = JSON.stringify([entry.sessionHome, entry.sessionHomeChildId, entry.sessionHomeIdentity]);
        if (!homeGroups.has(key)) homeGroups.set(key, { entries: [], home: entry });
        homeGroups.get(key).entries.push(entry);
      }
    }
    const homeUsable = (home) => hostAccess || (home !== null &&
      typeof home.sessionHome === "string" && path.isAbsolute(home.sessionHome) &&
      typeof home.sessionHomeChildId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(home.sessionHomeChildId) &&
      typeof home.sessionHomeIdentity === "string" &&
      /^[0-9]+:[0-9]+$/u.test(home.sessionHomeIdentity));
    let unavailableHomeCount = 0;
    const queryable = [...homeGroups.values()].filter((group) => {
      if (homeUsable(group.home)) return true;
      unavailableHomeCount += 1;
      return false;
    });
    if (!hostAccess && queryable.length === 0) {
      throw Object.assign(new Error("Codex confined native session list is held until each recorded session's verified session home is supplied"),
        { code: "CODEX_NATIVE_LIST_HELD" });
    }
    const allSessions = [];
    let allOutOfScope = 0;
    let singleNextCursor = null;
    let queried = 0;
    let firstError = null;
    for (const group of queryable) {
      const groupIds = new Set(group.entries.map((entry) => entry.sessionId));
      let launched;
      try {
        launched = await launchOwnedTransport({ projectRoot, targetMode,
          target: targetMode === "isolated-worktree" ? worktree.path : target, worktree,
          ...(directTargetValid && !hostAccess ? {} : directTargetValid ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
          ...(hostAccess ? { workspaceClaim: { targetMode, root: trustedCwd } } : {
            historyReadOnly: true, sessionHome: group.home.sessionHome,
            sessionHomeChildId: group.home.sessionHomeChildId,
            sessionHomeIdentity: group.home.sessionHomeIdentity }) }, trustedHost);
      } catch (error) { unavailableHomeCount += 1; firstError ??= error; continue; }
      const trustedHostStarted = hostAccess && launched?.confined !== true &&
        launched?.hostAccess?.runHostCommands === true &&
        launched?.hostAccess?.readHost === true && launched?.hostAccess?.writeHost === true;
      if ((hostAccess ? !trustedHostStarted : !launched?.confined) ||
          typeof launched?.transport?.reap !== "function") {
        try { await launched?.transport?.reap?.(); } catch {}
        unavailableHomeCount += 1;
        firstError ??= new Error(hostAccess ? "Codex ACP transport did not confirm trusted host access" :
          "Codex ACP transport was not confined");
        continue;
      }
      let core = null;
      let pageQueried = false;
      const sessionsBefore = allSessions.length;
      try {
        core = buildCore(AcpControlCore, new CodexNotificationTransport(launched.transport));
        await core.initialize();
        const allowed = hostAccess ? recorded : groupIds;
        const outstanding = allowed === null ? null : new Set(allowed);
        let pageCursor = queryable.length === 1 ? cursor : null;
        const seenCursors = new Set();
        // Continue scanning the same verified home when its first page
        // omits a recorded session. Bound the inventory work per home.
        for (let pageIndex = 0; pageIndex < 8; pageIndex += 1) {
          if (pageCursor !== null) seenCursors.add(pageCursor);
          const page = await core.listSessions({ cwd: wireCwd,
            ...(pageCursor !== null ? { cursor: pageCursor } : {}) });
          if (!pageQueried) { queried += 1; pageQueried = true; }
          for (const entry of page.sessions) {
            if (entry.cwd !== wireCwd || (allowed !== null && !allowed.has(entry.sessionId))) {
              allOutOfScope += 1;
            } else if (outstanding === null || outstanding.delete(entry.sessionId)) {
              allSessions.push(Object.freeze({ ...entry, projectRoot, checkout: exactCheckout }));
            }
          }
          pageCursor = page.nextCursor;
          if (outstanding === null || outstanding.size === 0 || pageCursor === null ||
              seenCursors.has(pageCursor)) break;
        }
        if (queryable.length === 1 && (outstanding === null || outstanding.size > 0) &&
            !seenCursors.has(pageCursor)) singleNextCursor = pageCursor;
        if (outstanding?.size && pageCursor !== null) unavailableHomeCount += 1;
        core.shutdown(); core = null;
        const cleanup = await launched.transport.reap();
        if (cleanup.status !== "CONFIRMED_EMPTY") {
          throw new Error("Codex native session list cleanup is unproven");
        }
      } catch (error) {
        allSessions.length = sessionsBefore;
        if (pageQueried) queried -= 1;
        try { core?.shutdown(); } catch {}
        try { await launched.transport.reap(); } catch {}
        unavailableHomeCount += 1;
        firstError ??= error;
      }
    }
    if (queried === 0 && firstError !== null) throw firstError;
    return Object.freeze({ sessions: Object.freeze(allSessions), nextCursor: singleNextCursor,
      outOfScopeCount: allOutOfScope, unavailableHomeCount, runtimeRevision: proof.runtimeRevision,
      scope: Object.freeze({ projectRoot, checkout: exactCheckout, targetMode }) });
  }

  function retainedCompactAvailable({ childId, sessionId, jobId, runtimeRevision: launchedRevision, text, dispatching = false }) {
    const session = sessions.get(childId);
    return Boolean(!shuttingDown && typeof text === "string" && text.trim() === "/compact" &&
      session && session.sessionId === sessionId && session.jobId === jobId &&
      session.runtimeRevision === launchedRevision && !session.active &&
      (!session.turnSettled || dispatching) && !session.cancelIntent && ownedTransports.has(session.transport) &&
      session.transport.hasExactLiveIdentity?.() === true);
  }

  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout,
    assertPromptRouteNotPaused, captureUsageArtifact, retainedCompactRevision, verifyRuntimeUpdate = null }) {
    const session = sessions.get(childId);
    if (shuttingDown || !session || session.sessionId !== sessionId || session.jobId !== jobId ||
        session.turnSettled || session.cancelIntent) {
      throw new Error("Codex ACP child is not the exact available session");
    }
    const operation = (async () => {
      try {
        const retainedCompact = retainedCompactRevision !== undefined;
        const compactBinding = { childId, sessionId, jobId, runtimeRevision: retainedCompactRevision, text };
        if (retainedCompact) {
          if (!retainedCompactAvailable(compactBinding)) throw new Error("The original Codex ACP process is no longer available for compaction");
          if (!verifiedProof(await verifyRuntime({ fresh: false }))) throw new Error("Codex ACP runtime is unavailable before compaction");
        } else {
          const launched = session.launchedRuntime;
          const installed = launched === null ? null : verifiedProof(await verifyRuntime({ fresh: false }));
          const updated = installed !== null && installed.runtimeRevision !== launched.runtimeRevision;
          if (updated ? !await liveRuntimeCurrent(launched, installed, verifyRuntimeUpdate)
            : (await runtimeProof({ fresh: false }))?.runtimeRevision !== session.runtimeRevision) throw new Error("Codex ACP runtime changed before prompt");
        }
        const observed = session.core.observe(jobId);
        if (!exactSelected(observed, session.modelConfigId, session.modelId) ||
            !exactSelected(observed, session.effortConfigId, session.promptEffort?.value ?? session.effortId) ||
            !exactSelected(observed, session.modeConfigId, session.modeValue) ||
            (session.fastModeConfigId != null && !exactSelected(observed, session.fastModeConfigId, session.fastModeId))) {
          throw new Error("Codex ACP model, effort, or mode changed before prompt");
        }
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
        }
        session.assertTargetCurrent?.();
        if (session.cancelIntent) throw new Error("Codex ACP child was cancelled before prompt");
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
        if (retainedCompact && (shuttingDown || session.cancelIntent || !ownedTransports.has(session.transport) ||
          session.transport.hasExactLiveIdentity?.() !== true))
          throw new Error("The original Codex ACP process is no longer available for compaction");
        session.active = session.core.prompt(jobId, text, { allowSilentCompact: true, expectedEffort: session.promptEffort });
        const terminal = await session.active;
        const originalTerminalJson = JSON.stringify(terminal);
        session.active = null;
        session.transport.onLocalWrite?.(null);
        await Promise.all(localWrites);
        const chunks = [];
        let bytes = 0;
        for (const { update } of session.updates.slice(cursor)) {
          if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") continue;
          bytes += Buffer.byteLength(update.content.text ?? "");
          if (bytes > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("Codex ACP output exceeded the message bound");
          chunks.push(update.content.text);
        }
        const messages = chunks.length ? [{ actor: "agent", text: chunks.join(""),
          messageId: `m_${randomUUID().replaceAll("-", "")}` }] : [];
        // Codex ACP reports the last request total on the wire and no cost.
        // The raw observation is handed to the host, which owns parsing and
        // validation for every agent.
        const usageObservation = session.updates.slice(cursor)
          .filter(({ update, jobId: owner }) => owner === jobId && update?.sessionUpdate === "usage_update").at(-1);
        const usageEvidence = usageObservation ? { usageObservation } : {};
        // The artifact tier reads this child's own Codex session: inside this
        // child's own usage home, or inside the owner's own history when the
        // child runs with host authority. The adapter only names that artifact;
        // the host resolves the file and parses it, so the adapter never reads
        // an artifact and never imports the reader.
        const usageArtifact = session.usageArtifact ?? null;
        if (usageArtifact !== null) {
          usageEvidence.usageArtifact = usageArtifact;
        }
        // The adapter may release this run before the host persists the
        // result, so capture the artifact while the home still exists. The
        // host still resolves, parses and validates the bytes.
        const cancelBeforeCapture = session.cancelIntent === true;
        if (usageEvidence.usageArtifact && typeof captureUsageArtifact === "function") {
          usageEvidence.usageCaptured = await captureUsageArtifact(usageEvidence.usageArtifact);
        }
        const complete = terminal?.outcome === "SUCCEEDED" &&
          terminal?.completeness === "COMPLETE" && terminal?.admissible === true;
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
          return { turnComplete: true, terminalSummary: terminalSummary(terminal), originalTerminalJson,
            sessionClosed: false, nextJobId: next.jobId, messages, ...usageEvidence };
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
              nextJobId: recovered.jobId, terminalSummary: terminalSummary(terminal), originalTerminalJson, messages,
              ...usageEvidence };
          }
        }
        if (session.assignmentHolder) session.assignmentHolder.retired = true;
        try { await session.assignment?.close(); } catch {}
        const released = await session.core.release(jobId);
        session.core.shutdown();
        const cleanup = await session.transport.reap();
        const writerScopeLifecycle = await observeWriterScope(session);
        if (cleanup.status === "CONFIRMED_EMPTY") sessions.delete(childId);
        const hostMode = session.accessMode === "trusted-full-host";
        const cleaned = released.released === true && cleanup.status === "CONFIRMED_EMPTY" && !hostMode;
        return { turnComplete: false, terminalSummary: terminalSummary(terminal), originalTerminalJson,
          sessionClosed: cleanup.status === "CONFIRMED_EMPTY", cleanupComplete: cleaned,
          ...(hostMode ? { hostCleanup: { scope: "owned-process-group", ownedProcessGroupEmpty: cleanup.status === "CONFIRMED_EMPTY",
            completeHostScope: false, descendantsOutsideScope: "not-observed" } } : {}),
          cancelled: cleaned && ((terminal?.outcome === "CANCELLED" &&
            terminal?.completeness === "COMPLETE" &&
            terminal?.reason === "CANCELLED_BY_PARENT" &&
            terminal?.stopReason === "CANCEL_REQUESTED") || cancelledDuringCapture),
          messages, ...(writerScopeLifecycle === null ? {} : { writerScopeLifecycle }), ...usageEvidence };
      } catch (error) {
        let retainPreWrite = false;
        if (error?.code === "PROMPT_PRE_WRITE_REFUSED" && !shuttingDown && !session.cancelIntent &&
            session.core.state === "READY") {
          try { retainPreWrite = session.core.observe(jobId).phase === "BOUND"; } catch {}
        }
        if (retainPreWrite) {
          // No broker lease was activated and no prompt was written. Keep the
          // bound session for an owner-directed follow-up; never replay it.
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
        // A turn that failed after the provider consumed tokens still has a
        // split. It is captured before the release removes the child's home
        // and attached to the error, so the host can persist the cost of a
        // turn that already cost tokens.
        try {
          const usageArtifact = session.usageArtifact ?? null;
          if (usageArtifact !== null &&
              typeof captureUsageArtifact === "function" && error && typeof error === "object") {
            const captured = await captureUsageArtifact(usageArtifact);
            if (captured) {
              error.usageArtifact = usageArtifact;
              error.usageCaptured = captured;
            }
          }
        } catch {}
        if (session.assignmentHolder) session.assignmentHolder.retired = true;
        try { await session.assignment?.close(); } catch {}
        try { await session.core.release(jobId); } catch {}
        try { session.core.shutdown(); } catch {}
        try {
          const stopped = (await session.transport.reap()).status === "CONFIRMED_EMPTY";
          if (stopped) sessions.delete(childId);
          if (session.accessMode === "trusted-full-host" && error && typeof error === "object")
            error.hostCleanup = { scope: "owned-process-group", ownedProcessGroupEmpty: stopped,
              completeHostScope: false, descendantsOutsideScope: "not-observed" };
        } catch {}
        if (error && typeof error === "object") {
          const writerScopeLifecycle = await observeWriterScope(session);
          if (writerScopeLifecycle !== null) error.writerScopeLifecycle = writerScopeLifecycle;
        }
        throw error;
      }
    })();
    const settled = operation.then((result) => ({ cancelled: result.cancelled === true,
      reconciled: result.cleanupComplete === true, ...(result.hostCleanup ? { hostCleanup: result.hostCleanup } : {}) }),
      (error) => ({ cancelled: false, reconciled: false, ...(error?.hostCleanup ? { hostCleanup: error.hostCleanup } : {}) }));
    session.turnSettled = settled;
    try { return await operation; }
    finally { if (session.turnSettled === settled) session.turnSettled = null; }
  }

  function activeTurn({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    return !shuttingDown && session?.sessionId === sessionId && session?.jobId === jobId &&
      session.active && !session.cancelIntent ? session : null;
  }

  function turnControls(request) {
    const session = activeTurn(request);
    if (!session) return null;
    const controls = session.core.turnControls(request.jobId);
    return { interrupt: controls.interrupt, steer: session.strictSteering && controls.steer };
  }

  async function steerMessage(request) {
    await request.assertPromptRouteNotPaused();
    const session = activeTurn(request);
    if (!session?.strictSteering) return { notDispatched: true };
    const result = await session.core.steerPrompt(request.jobId, request.text);
    return result.outcome === "injected" ? { steered: true } : { notDispatched: true };
  }

  async function cancelTurn(request) {
    const session = activeTurn(request);
    if (!session?.core.turnControls(request.jobId).interrupt) return { sent: false };
    const terminal = session.active;
    session.core.cancel(request.jobId);
    const result = await terminal;
    // This terminal reason is produced only by the original prompt's
    // validated "cancelled" reply after this core requested cancellation.
    return { sent: true, cancelled: result.reason === "CANCELLED_BY_PARENT" };
  }

  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) {
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    session.cancelIntent = true;
    if (!session.turnSettled) {
      let wireReleased = false;
      try { wireReleased = (await session.core.release(jobId)).released === true; } catch {}
      try { session.core.shutdown(); } catch {}
      const cleanup = await session.transport.reap();
      const writerScopeLifecycle = await observeWriterScope(session);
      const transportStopped = cleanup.status === "CONFIRMED_EMPTY";
      const hostMode = session.accessMode === "trusted-full-host";
      const reconciled = transportStopped && !hostMode;
      if (transportStopped) sessions.delete(childId);
      return { cancelled: wireReleased && reconciled, reconciled, jobId, descendants: [],
        ...(hostMode ? { hostCleanup: { scope: "owned-process-group", ownedProcessGroupEmpty: transportStopped,
          completeHostScope: false, descendantsOutsideScope: "not-observed" } } : {}),
        ...(writerScopeLifecycle === null ? {} : { writerScopeLifecycle }) };
    }
    try { if (session.active) session.core.cancel(jobId); } catch {}
    let timer;
    const timeout = Symbol("cancel-timeout");
    const settled = await Promise.race([session.turnSettled,
      new Promise((resolve) => { timer = setTimeout(() => resolve(timeout), 15_000); })]);
    clearTimeout(timer);
    if (settled === timeout) {
      try { await session.transport.reap(); } catch {}
      const writerScopeLifecycle = await observeWriterScope(session);
      return { cancelled: false, reconciled: false, jobId, descendants: [],
        ...(writerScopeLifecycle === null ? {} : { writerScopeLifecycle }) };
    }
    const writerScopeLifecycle = await observeWriterScope(session);
    return { cancelled: settled.cancelled === true, reconciled: settled.reconciled === true,
      jobId, descendants: [], ...(settled.hostCleanup ? { hostCleanup: settled.hostCleanup } : {}),
      ...(writerScopeLifecycle === null ? {} : { writerScopeLifecycle }) };
  }

  async function shutdown({ deadlineMs = 30_000 } = {}) {
    shuttingDown = true;
    const deadline = Date.now() + Math.max(1_000, Math.min(deadlineMs, 60_000));
    const owned = [...sessions.keys()];
    await Promise.all([...sessions.entries()].map(async ([childId, session]) => {
      if (session.assignmentHolder) session.assignmentHolder.retired = true;
      try { await session.assignment?.close(); } catch {}
      if (session.active) {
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
    const ownedProcessesConfirmedEmpty = sessions.size === 0 && ownedTransports.size === 0 &&
      pendingLaunches.size === 0 && runtimeCleanup?.confirmedEmpty === true;
    return { confirmedEmpty: ownedProcessesConfirmedEmpty && unconfirmedHostChildren.size === 0,
      ownedProcessesConfirmedEmpty,
      cleanedChildIds: owned.filter((childId) => !sessions.has(childId) && !unconfirmedHostChildren.has(childId)),
      unreconciledChildIds: [...new Set([...sessions.keys(), ...unconfirmedHostChildren])],
      unreconciledTransportCount: ownedTransports.size,
      pendingLaunchCount: pendingLaunches.size,
      runtimePendingStartupCount: runtimeCleanup?.pendingStartupCount ?? null,
      runtimeActiveLeaseCount: runtimeCleanup?.activeLeaseCount ?? null };
  }

  return Object.freeze({ kind: "codex-acp", label: "Codex CLI", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    resumeReconstructedWorkspace: typeof createTrustedHostTransport === "function",
    resumeRelocatedWorkspace: typeof createTrustedHostTransport === "function",
    trustedHost: typeof createTrustedHostTransport === "function",
    trustedHostTargetModes: typeof createTrustedHostTransport === "function"
      ? ["read-only", "isolated-worktree", "current-branch"] : [],
    preparedInputs: true,
    readOnlyRole: runtimeRole, readinessCheck, discoverModelOptions, resolveTarget,
    createSession, resumeSession: witnessResume(resumeSession), forkSession, listNativeSessions, sendMessage, retainedCompactAvailable, setSessionEffort, turnControls, steerMessage, cancelTurn, cancel, shutdown,
    ...liveRuntimeHooks({ liveSession: childId => shuttingDown ? null : sessions.get(childId),
      observe: async () => verifiedProof(await verifyRuntime({ fresh: false })) }),
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.runtimeRevision,
        installed: verifiedProof(await verifyRuntime({ fresh: false }))?.runtimeRevision ?? null } : null;
    } });
}

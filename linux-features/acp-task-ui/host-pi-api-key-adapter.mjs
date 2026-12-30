// Pi ACP adapter for API-key providers.

import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { witnessLaunch, witnessResume } from "./host-catalog-lease.mjs";
import { PI_PENDING_DISCOVERY_REASON, PI_PENDING_READINESS_REASON, PI_READINESS_STATUS, PI_WRITE_STATE,
  TIMED_OUT, aggregatePiReadiness, boundedText, createPiMultiReadOnlyAdapter, positiveDeadline,
  readinessShell, settleWithin } from "./host-pi-adapter.mjs";
import { acceptablePiApiKeyCliVersion, createPiApiKeyCandidateRuntime, piProductionOutputTokens } from "./host-pi-api-key-runtime.mjs";

import { discoverInstalledPiProviders, isValidPiProviderId, PI_API_KEY_PROVIDERS, resolvePiProvider } from "./host-pi-api-key-providers.mjs";
import { discoverPiProviderInventory } from "./host-pi-provider-catalog.mjs";
import { resolveSystemExecutable } from "./host-system-runtime.mjs";
import { launchPiTrustedHostInstance, PI_TRUSTED_HOST_ACCESS_MODE, PI_TRUSTED_HOST_TARGET_MODES,
  piTrustedHostCleanupComplete, piTrustedHostTurnCleanup, piUsageArtifactLocator } from "./host-pi-trusted-host.mjs";
import { PI_TESTED_ADAPTER_VERSION as ADAPTER_VERSION, PI_TESTED_CLI_VERSION as TESTED_CLI_VERSION } from "./host-pi-system.mjs";

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_PRODUCTION_INPUT_BYTES = 64 * 1024;
// One-day model-list lease, matching the OpenCode and Claude routes. Only
// the advertised list is cached; runtime identity is checked separately
// when a session runs.
const CATALOG_TTL_MS = 24 * 60 * 60_000;
const ROUTE_READINESS_CACHE_MS = 5 * 60 * 60_000;
const ROLES = Object.freeze(Object.fromEntries(PI_API_KEY_PROVIDERS.map(provider => [provider.id, provider])));
const STATUS = PI_READINESS_STATUS;
const WRITE_STATE = PI_WRITE_STATE;
// Observed credential evidence from the provider-free proof. The projection reads
// only the owner's literal key, and none of these messages carries the key.
const API_KEY_MISSING = "Pi literal API key is not available for this provider";
const API_KEY_SOURCE_CHANGED = "Pi API-key source changed before projection";
const API_KEY_FILE_MISSING = /ENOENT[\s\S]*auth\.json/;
const API_KEY_AUTH_REJECTION = /\b(?:401|403)\b|unauthori[sz]ed|forbidden|invalid (?:api )?(?:key|credentials?)|authentication (?:failed|required)/i;
const DISCOVERY_AUTH_REASON = "Pi model discovery reported an authentication failure";

// Maps only the projection's own credential messages to a state. Every other
// proof failure, including a malformed or unsafe store, stays unavailable.
function apiKeyCredentialState(reason) {
  if (typeof reason !== "string") return null;
  if (reason === API_KEY_MISSING) {
    return { status: STATUS.AUTH_FAILED, reason: "Pi's stored API key is not available for this provider" };
  }
  if (API_KEY_FILE_MISSING.test(reason)) {
    return { status: STATUS.AUTH_FAILED, reason: "Pi's stored credential file is missing" };
  }
  if (reason === API_KEY_SOURCE_CHANGED) {
    return { status: STATUS.CHECK_FAILED, reason: "Pi's stored credential changed during the check; retry" };
  }
  return null;
}

// A probe refusal is classified by its message only; the text is never echoed.
function isDiscoveryAuthFailure(error) {
  const text = String(error?.message ?? error);
  return API_KEY_AUTH_REJECTION.test(text) || text === API_KEY_MISSING || API_KEY_FILE_MISSING.test(text);
}

function exactProof(proof, providerId, role, expectedRevision = null) {
  return proof?.eligible === true && typeof proof?.adapterVersion === 'string' &&
    proof.adapterVersion.length > 0 && proof.adapterVersion.length <= 128 &&
    acceptablePiApiKeyCliVersion(proof?.cliVersion) && proof?.providerId === providerId &&
    proof?.roleId === role.roleId && proof?.runtimeIdentityVerified === true &&
    proof?.confinementVerified === true && proof?.providerEgressVerified === true &&
    /^[0-9a-f]{64}$/.test(proof?.runtimeRevision ?? "") &&
    (expectedRevision == null || proof.runtimeRevision === expectedRevision);
}

function exactOption(job, id, value) {
  const found = job.configSelections.filter((entry) => entry.id === id && entry.type === "select" &&
    entry.options?.some((item) => item.value === value));
  if (found.length !== 1) throw new Error(`Pi ACP did not advertise exactly one ${id} option`);
  return found[0];
}

function echoed(job, id, value) {
  return job.configSelections.some((entry) => entry.id === id && entry.currentValue === value);
}

function freshObservedAt(observedAt) {
  const age = Date.now() - Date.parse(observedAt);
  return Number.isFinite(age) && age >= -5_000 && age <= CATALOG_TTL_MS;
}

// Matches the runtime's MAX_ACP_MODELS and the host inventory's 512-model
// bound. The earlier 64 rejected OpenRouter's whole 366-model catalog, so its
// admitted route never left model-discovery-required in the installed panel.
const MAX_CATALOG_MODELS = 512;

function boundedCatalog(value, providerId) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CATALOG_MODELS) return null;
  const seen = new Set();
  const output = [];
  for (const model of value) {
    if (typeof model?.id !== "string" || !model.id.startsWith(`${providerId}/`) ||
        model.id.length <= providerId.length + 1 || model.id.length > 256 ||
        !/^[A-Za-z0-9._~:/-]+$/.test(model.id) ||
        model.id.split("/").some((part) => !part || part === "." || part === "..") ||
        seen.has(model.id) || typeof model.label !== "string" ||
        !model.label.trim() || model.label.length > 256 ||
        !Array.isArray(model.effortOptions) || model.effortOptions.length === 0 ||
        model.effortOptions.length > 32) return null;
    const efforts = new Set();
    for (const effort of model.effortOptions) {
      if (typeof effort?.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(effort.id) ||
          efforts.has(effort.id) || typeof effort.label !== "string" ||
          !effort.label.trim() || effort.label.length > 256) return null;
      efforts.add(effort.id);
    }
    seen.add(model.id);
    const effortOptions = model.effortOptions.map(({ id, label }) => ({ id, label }));
    output.push({ id: model.id, label: model.label, effortOptions });
  }
  return output;
}

export async function createPiApiKeyReadOnlyAdapter(options = {}) {
  const providerId = options.providerId ?? "deepseek";
  const role = options.role ?? ROLES[providerId] ?? resolvePiProvider(providerId, { home: options.ownerHome });
  if (typeof options.featureDir !== "string" || !path.isAbsolute(options.featureDir) ||
      typeof options.verifyRuntime !== "function" || typeof options.createConfinedInstance !== "function" ||
      typeof options.probeModelOptions !== "function" || typeof options.shutdownRuntime !== "function" ||
      !role) {
    throw new TypeError("Pi adapter requires exact staged source and runtime functions");
  }
  const readOnlyRole = Object.freeze({ roleId: role.roleId });
  const expectedRuntimeRevision = options.followRuntimeUpdates === true ? null : options.runtimeRevision;
  const candidateRole = options.worktreeRole;
  const worktreeRole = candidateRole?.agentKind === "pi" &&
    candidateRole.providerId === providerId &&
    candidateRole.roleId === role.worktreeRoleId
    ? Object.freeze({ ...candidateRole }) : null;
  // The owner's own home. A host-authority session has no private usage home
  // of its own: the CLI writes into the owner's Pi home, and the session id
  // names that child's own session file there.
  const ownerHome = options.ownerHome ?? os.homedir();
  if (typeof ownerHome !== "string" || !path.isAbsolute(ownerHome)) {
    throw new TypeError("Pi API-key adapter requires an absolute owner home");
  }
  const hostRoute = typeof options.createTrustedHostTransport === "function" &&
    typeof options.trustedHostRuntimeDescriptor === "function" &&
    typeof options.trustedHostPreflight === "function";
  const [{ AcpControlCore, appendSessionUpdate }, { PiCompatTransport }] = await Promise.all([
    import(pathToFileURL(path.join(options.featureDir, "acp/core.mjs")).href),
    hostRoute ? import(pathToFileURL(path.join(options.featureDir, "acp/pi-compat-transport.mjs")).href) :
      Promise.resolve({ PiCompatTransport: null }),
  ]);
  const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (timer) => clearTimeout(timer) };
  const sessions = new Map();
  const pendingInstances = new Set();
  const unconfirmedHostChildren = new Set();
  let cached = null;
  // Concurrent readers share one provider-free proof and one metadata probe.
  let proofInFlight = null;
  // The latest model probe was refused for authentication; a successful probe clears it.
  let discoveryAuthFailed = false;
  const readinessDeadlineMs = positiveDeadline(options.readinessDeadlineMs);

  async function cleanupUnbound(instance) {
    if (!instance || typeof instance.cleanup !== "function") return false;
    pendingInstances.add(instance);
    try {
      const cleanup = await instance.cleanup();
      const complete = piTrustedHostCleanupComplete(cleanup, instance.hostAccess != null);
      if (complete) pendingInstances.delete(instance);
      return complete;
    } catch { return false; }
  }

  async function drainPendingInstances() {
    for (const instance of pendingInstances) {
      if (!await cleanupUnbound(instance)) return false;
    }
    return true;
  }

  // One provider-free proof serves every concurrent caller. A caller that joins a
  // running proof gets that proof's result; no second runtime is launched.
  function sharedProof(fresh) {
    if (!proofInFlight) {
      proofInFlight = Promise.resolve().then(() => options.verifyRuntime({ fresh }))
        .finally(() => { proofInFlight = null; });
    }
    return proofInFlight;
  }

  async function currentProof({ fresh = false } = {}) {
    const proof = await sharedProof(fresh === true);
    if (cached && cached.runtimeRevision === proof?.runtimeRevision &&
        freshObservedAt(cached.modelDiscovery.observedAt)) {
      return { ...proof, ...cached };
    }
    return { ...proof, modelOptions: [], modelDiscovery: null, catalogRevision: null };
  }

  let discoveryInFlight = null;
  async function discoverModelOptions({ startupTreeDigest = null, force = false } = {}) {
    if (!discoveryInFlight) discoveryInFlight = (async () => {
      // A fresh lease short-circuits: re-probing on every check is what
      // kept the picker in "Loading models...". Identity, confinement, and
      // the sealed revision are still re-verified by currentProof; only the
      // expensive metadata probe is skipped, and the proof is reused below
      // so a stale lease pays one verification instead of two.
      try {
        const current = await currentProof({ fresh: force });
        if (exactProof(current, providerId, role, expectedRuntimeRevision) && !discoveryAuthFailed &&
            current.modelDiscovery && freshObservedAt(current.modelDiscovery.observedAt)) {
          return { refreshed: true, reason: "Pi catalog is fresh; refresh skipped" };
        }
        return await performDiscovery(current, startupTreeDigest);
      } catch {
        return await performDiscovery(null, startupTreeDigest);
      }
    })().finally(() => {
      discoveryInFlight = null;
    });
    // The caller waits a bounded time only. A held probe keeps running, and later
    // callers join it rather than starting another metadata launch.
    const inFlight = discoveryInFlight;
    const outcome = await settleWithin(readinessDeadlineMs, () => inFlight);
    if (outcome === TIMED_OUT) return { refreshed: false, reason: PI_PENDING_DISCOVERY_REASON, state: "pending" };
    return "error" in outcome ? { refreshed: false, reason: "Pi model discovery failed" } : outcome.value;
  }

  async function performDiscovery(existing = null, startupTreeDigest = null) {
    const proof = existing ?? await sharedProof(true);
    if (!exactProof(proof, providerId, role, expectedRuntimeRevision)) {
      // Identity, confinement, or the sealed revision changed: the previous
      // list is unservable and must go, even if its lease has not expired.
      cached = null;
      return { refreshed: false, reason: proof?.reason ?? "Pi runtime is unavailable" };
    }
    // A failed metadata probe invalidates nothing by itself: the previous
    // snapshot keeps serving (still lease- and revision-gated at read time)
    // until a fresh probe succeeds. Identity failures above stay fail-closed.
    let observed;
    try {
      observed = await options.probeModelOptions({ proof, ...(startupTreeDigest ? { startupTreeDigest } : {}) });
    } catch (error) {
      // Only the classification is kept: the raw provider text is never echoed.
      if (isDiscoveryAuthFailure(error)) {
        discoveryAuthFailed = true;
        return { refreshed: false, reason: `${DISCOVERY_AUTH_REASON}; previous catalog retained` };
      }
      return { refreshed: false, reason: "Pi ACP metadata probe failed; previous catalog retained" };
    }
    const advertised = boundedCatalog(observed?.modelOptions, providerId);
    if (!advertised || observed?.providerId !== providerId ||
        observed?.acpConfigEchoVerified !== true || observed?.cleanupComplete !== true ||
        observed?.providerEgress?.connectAuthority !== role.authority ||
        observed.providerEgress.acceptedConnections !== 0 ||
        observed.providerEgress.rejectedAuthorities !== 0 ||
        observed.providerEgress.closed !== true ||
        observed.providerEgress.socketRemoved !== true ||
        observed?.modelDiscovery?.source !== "acp-session-config" ||
        !freshObservedAt(observed.modelDiscovery.observedAt) ||
        observed.runtimeRevision !== proof.runtimeRevision) {
      return { refreshed: false, reason: "Pi ACP model discovery did not match the running provider" };
    }
    const modelOptions = advertised;
    discoveryAuthFailed = false;
    cached = { modelOptions, modelDiscovery: observed.modelDiscovery,
      runtimeRevision: proof.runtimeRevision,
      catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
    return { refreshed: true };
  }

  function readinessFromProof(proof) {
    const exact = exactProof(proof, providerId, role, expectedRuntimeRevision);
    const cleanupPending = pendingInstances.size > 0 ||
      [...sessions.values()].some((session) => session.cancelIntent && !session.cleaned);
    // Observed evidence only: a discovery refusal on an exact proof, or the
    // projection's own credential message on an inexact one. Anything else is a gap.
    const credential = exact || cleanupPending ? null : apiKeyCredentialState(proof.reason);
    const authFailed = !cleanupPending && (exact ? discoveryAuthFailed : credential?.status === STATUS.AUTH_FAILED);
    const catalogReady = exact && !!proof.catalogRevision && proof.modelOptions?.length > 0 &&
      proof.modelOptions.every((model) => model.id.startsWith(`${providerId}/`));
    const eligible = !cleanupPending && !authFailed && catalogReady;
    const status = eligible ? STATUS.READY : cleanupPending ? STATUS.CLEANUP_REQUIRED
      : authFailed ? STATUS.AUTH_FAILED
        : credential?.status === STATUS.CHECK_FAILED ? STATUS.CHECK_FAILED
          : exact ? STATUS.MODEL_DISCOVERY_REQUIRED : STATUS.UNAVAILABLE;
    const reason = eligible ? null : cleanupPending ? "Pi prior child cleanup needs reconciliation"
        : authFailed ? (exact ? DISCOVERY_AUTH_REASON : credential.reason)
          : credential?.status === STATUS.CHECK_FAILED ? credential.reason
            : boundedText(proof.reason, "Pi API-key read-only role or model discovery is incomplete");
    return readinessShell(status, reason, {
      eligible, timedOut: false, expectedCliVersion: TESTED_CLI_VERSION,
      installedVersion: proof.adapterVersion ?? null, installedCliVersion: proof.cliVersion ?? null,
      cliDriftWarning: proof.cliDriftWarning === true,
      runtimeIdentityVerified: proof.runtimeIdentityVerified === true,
      confinementVerified: proof.confinementVerified === true,
      runtimeRevision: proof.runtimeRevision ?? null, catalogRevision: proof.catalogRevision ?? null,
      modelOptions: proof.modelOptions ?? [], modelDiscovery: proof.modelDiscovery ?? null });
  }

  function pendingReadiness() {
    return readinessShell(STATUS.PENDING, PI_PENDING_READINESS_REASON);
  }

  let readinessObservation = null;
  let readinessProbe = null;
  // Bounded: a held proof answers as pending, and later readers join the same proof.
  async function readinessCheck(context) {
    const fresh = context?.fresh === true;
    readinessObservation = null;
    const work = (async () => {
      await drainPendingInstances();
      return readinessFromProof(await currentProof({ fresh }));
    })().catch(error => readinessShell(STATUS.CHECK_FAILED, boundedText(
      `Pi readiness check failed: ${error?.message ?? error}`, "Pi readiness check failed")));
    readinessProbe = work;
    void work.then(ready => { if (readinessProbe === work) readinessObservation = ready; });
    const outcome = await settleWithin(readinessDeadlineMs, () => work);
    if (outcome === TIMED_OUT) return pendingReadiness();
    return outcome.value;
  }

  async function resolveTarget({ targetMode, checkoutWriterProof }) {
    if (targetMode === "isolated-worktree" && worktreeRole) return { target: "/workspace" };
    if (targetMode === "current-branch" && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ""))
      return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") throw new Error("Pi does not support the selected target");
    return { target: "/workspace" };
  }

  async function release(session) {
    if (session.cleaned) return true;
    if (session.cleanupPending) return session.cleanupPending;
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    session.cancelIntent = true;
    session.cleanupPending = (async () => {
      try { await session.core.release(session.jobId); } catch {}
      try { session.core.shutdown(); } catch {}
      let cleanup;
      try { cleanup = await session.instance.cleanup(); } catch { return false; }
      session.lastCleanup = cleanup;
      const complete = piTrustedHostCleanupComplete(cleanup, session.hostAccess != null);
      if (complete) {
        session.cleaned = true;
        sessions.delete(session.childId);
      }
      return complete;
    })();
    try { return await session.cleanupPending; }
    finally { session.cleanupPending = null; }
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, loadSessionId = null, priorChildId = null, projectRoot = null, targetMode, target, worktree,
    checkoutWriterProof = null, verifyCurrentCheckout = null, selection, onProgress, onOutputChunk, onAvailableCommands,
    parentTaskId = null, writerScopeAuthority = null, diagnostics = null, trustedHost = null, assignment = null }) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('Pi resume requires a prior sessionId');
    if (loadSessionId !== null && (typeof loadSessionId !== 'string' || !loadSessionId)) throw Error('Pi load requires a prior sessionId');
    if (resumeSessionId !== null && loadSessionId !== null) throw Error('Pi resume and load are mutually exclusive');
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (!await drainPendingInstances()) throw new Error("Pi prior unbound cleanup is unproven");
    const hostMode = trustedHost !== null;
    if (hostMode && !hostRoute) throw new Error("Pi trusted-host route is unavailable");
    const maxOutputTokens = role?.outputTokens ?? piProductionOutputTokens(providerId);
    const isolatedTargetValid = targetMode === "isolated-worktree" && worktreeRole &&
      worktree?.lifecycleState === "active" && typeof worktree.path === "string" &&
      path.isAbsolute(worktree.path) && (target === worktree.path || hostMode && target === "/workspace");
    const directTargetValid = targetMode === "current-branch" &&
      target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === "function";
    const targetValid = targetMode === "read-only" ? target === "/workspace" : isolatedTargetValid || directTargetValid;
    if (!targetValid || sessions.has(childId))
      throw new Error("Pi child target or identity is invalid");
    // Bounded like every other readiness read: a held proof is a pending check,
    // never a silent wait and never a dispatch.
    const proofOutcome = await settleWithin(readinessDeadlineMs, () => currentProof({ fresh: false }));
    if (proofOutcome === TIMED_OUT) {
      throw new Error("Pi selected provider check has not finished; retry after it completes");
    }
    if ("error" in proofOutcome) throw proofOutcome.error;
    const proof = proofOutcome.value;
    const selectedModel = proof.modelOptions?.find((model) => model.id === selection?.modelId);
    const selectedEffort = selectedModel?.effortOptions.find((effort) =>
      effort.id === selection?.effortId);
    if (!exactProof(proof, providerId, role, expectedRuntimeRevision) || selection?.runtimeRevision !== proof.runtimeRevision ||
        selection?.catalogRevision !== proof.catalogRevision ||
        typeof selection?.modelId !== "string" || !selection.modelId.startsWith(`${providerId}/`) ||
        !selectedEffort) {
      throw new Error("Pi runtime or selected catalog changed");
    }
    let instance, sessionCwd = "/workspace", hostAccess = null;
    if (hostMode) {
      const launched = await launchPiTrustedHostInstance({ trustedHost, selection, providerId,
        targetMode, target, projectRoot, worktree, checkoutWriterProof, verifyCurrentCheckout,
        writerScopeAuthority, childId, parentTaskId, diagnostics,
        createTrustedHostTransport: options.createTrustedHostTransport,
        trustedHostRuntimeDescriptor: options.trustedHostRuntimeDescriptor,
        trustedHostPreflight: options.trustedHostPreflight, PiCompatTransport });
      ({ instance, sessionCwd, hostAccess } = launched);
      unconfirmedHostChildren.add(childId);
    } else {
      instance = await witnessLaunch(options.createConfinedInstance)({ ...(projectRoot === null ? {} : { projectRoot }), targetMode, target, worktree,
        ...(childId ? { childId } : {}),
        ...(priorChildId ? { priorChildId } : {}),
        ...(directTargetValid ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        ...(writerScopeAuthority === null ? {} : { writerScopeAuthority }),
        ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        parentTaskId,
        modelId: selection.modelId, effortId: selection.effortId });
    }
    if (!instance?.transport || typeof instance.cleanup !== "function" ||
        (!hostMode && (typeof instance.attestContainment !== "function" ||
          instance.selectionCatalog?.maxOutputTokens !== maxOutputTokens))) {
      await cleanupUnbound(instance);
      throw new Error(hostMode ? "Pi runtime did not supply an owned host instance" :
        "Pi runtime did not supply an owned confined instance");
    }
    const writerScopeController = hostMode ? null : instance.writerScopeController ?? null;
    if (writerScopeController !== null &&
        ['release', 'observe', 'releaseObservation', 'snapshot', 'retire'].some(key =>
          typeof writerScopeController[key] !== 'function')) {
      await cleanupUnbound(instance);
      throw Error('Pi writer scope is unavailable');
    }
    let core = null;
    let sessionAssignment = null;
    const assignmentHolder = { retired: false };
    try {
      if (writerScopeController !== null) {
        const released = await writerScopeController.release();
        if (released?.ok !== true || released?.writeCompleted !== true ||
            released?.intentRecorded !== true || released?.authoritative !== false)
          throw Error('Pi writer scope release is unconfirmed');
      }
      if (!hostMode) {
        const containment = await instance.attestContainment();
        const expectedWorkspace = targetMode === "current-branch" ? "current-checkout" : targetMode === "isolated-worktree" ? "isolated-worktree" : projectRoot ? "project-readonly" : "empty-readonly";
        const expectedMounted = targetMode !== "read-only" || projectRoot != null;
        const expectedTools = targetMode !== "read-only" ? "workspace-write" : projectRoot ? "project-read" : "denied";
        if (containment?.workspace !== expectedWorkspace || containment?.repositoryMounted !== expectedMounted ||
            containment?.tools !== expectedTools || containment?.directNetwork !== "unavailable" ||
            containment?.maxOutputTokens !== maxOutputTokens) {
          throw new Error("Pi API-key containment changed before session creation");
        }
      }
      const updates = [];
      // Trusted-full-host assignment channel (token-gated host socket; OS
      // trust, not isolation). Registered by send interception before the
      // core exists; retired on release below. Confined launches never use
      // this (the helper refuses them), so the tool is unavailable there.
      if (hostMode && assignment) {
        const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
        const started = await startAdapterTrustedAssignment({ featureDir: options.featureDir,
          coreDir: path.join(options.featureDir, 'acp'),
          clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
          assignment, launched: { transport: instance.transport, confined: false }, childId, targetMode,
          assertCurrent: () => { if (assignmentHolder.retired) throw Error('Pi session retired'); } });
        if (started !== null) {
          sessionAssignment = started;
          instance.transport = interceptAdapterTrustedAssignment(instance.transport, started);
        }
      }
      const connectionId = `pi_${randomUUID().replaceAll("-", "")}`;
      core = new AcpControlCore({ transport: instance.transport, clock, connectionId,
        coreInstanceId: connectionId,
        hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume", "session.load"],
        promptRequestTimeoutMs: null,
        promptIdleTimeoutMs: null, promptToolIdleTimeoutMs: null,
        maxEventsPerJob: 4096, compactDiagnosticEvents: true,
        onPostResponseAvailableCommands: typeof onAvailableCommands === "function" ? (update, owner) => {
          const session = sessions.get(childId);
          if (session?.core === core && session.jobId === owner.jobId &&
              session.sessionId === owner.sessionId && !session.cancelIntent) {
            onAvailableCommands(update, owner);
          }
        } : undefined,
        onSessionUpdate(update, owner) {
          appendSessionUpdate(updates, { update, jobId: owner.jobId,
            at: new Date().toISOString() });
          if (update?.sessionUpdate === "available_commands_update" && typeof onAvailableCommands === "function") {
            try { onAvailableCommands(update, owner); } catch { /* Menu state never disturbs the turn. */ }
          }
          if (typeof onOutputChunk === "function" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
            return onOutputChunk(update.content.text, owner.jobId);
          }

          if (typeof onProgress === "function" && ["tool_call", "tool_call_update"].includes(update?.sessionUpdate))
            onProgress({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: "Pi agent tool call",
              status: update.status ?? "observed", observedAt: new Date().toISOString() });
        },
      });
      const _init = await core.initialize();
      const _effective = new Set(Array.isArray(_init?.capabilities) ? _init.capabilities : []);
      const _useLoad = resumeSessionId !== null && loadSessionId === null && !_effective.has("session.resume") && _effective.has("session.load");
      let job = resumeSessionId === null ? (loadSessionId === null
        ? await core.createSession({ cwd: sessionCwd })
        : await core.loadSession({ sessionId: loadSessionId, cwd: sessionCwd }))
        : _useLoad
          ? await core.loadSession({ sessionId: resumeSessionId, cwd: sessionCwd })
          : await core.resumeSession({ sessionId: resumeSessionId, cwd: sessionCwd });
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core });
      const model = exactOption(job, "model", selection.modelId);
      job = await core.setConfigOption(job.jobId, model.id, selection.modelId);
      const effort = exactOption(job, "thought_level", selection.effortId);
      job = await core.setConfigOption(job.jobId, effort.id, selection.effortId);
      if (!echoed(job, model.id, selection.modelId) || !echoed(job, effort.id, selection.effortId))
        throw new Error("Pi ACP did not echo the owner's model and effort");
      instance.assertTargetCurrent?.();
      // The child's own usage artifact, published at session open so the host
      // can read this child's measurement while the turn is still running. A
      // host-authority session has no private home, so its locator names the
      // owner's home and this child's own session id inside it.
      const usageArtifact = piUsageArtifactLocator({ hostAccess: hostMode,
        usageHome: instance?.usageHome, ownerHome, sessionId: job.sessionId });
      sessions.set(childId, { childId, core, instance, targetMode, runtimeRevision: proof.runtimeRevision,
        assignment: sessionAssignment, assignmentHolder,
        writerScopeController, hostAccess, usageArtifact,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        jobId: job.jobId, sessionId: job.sessionId,
        updates, outputLimit: 16 * 1024 * 1024, active: null, settled: null, cancelIntent: false,
        cleanupPending: null, cleaned: false, lastCleanup: null, turnCount: 0,
        modelId: selection.modelId, effortId: selection.effortId,
        verificationStatus: selectedEffort.verificationStatus });
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId,
        provider: providerId, model: selection.modelId,
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        verificationStatus: selectedEffort.verificationStatus,
        ...(hostMode ? { accessMode: PI_TRUSTED_HOST_ACCESS_MODE, hostAccess: { ...hostAccess } } : {}),
        ...(writerScopeController === null ? {} : {
          writerScopeGeneration: writerScopeController.snapshot(),
          observeWriterScope: () => writerScopeController.observe(),
          releaseWriterScopeObservation: () => writerScopeController.releaseObservation(),
        }),
        observedModelId: selection.modelId, observedEffortId: selection.effortId,
        observedConfigSource: "acp-session-config-echo", observedConfigAt: new Date().toISOString(),
        // The child's own usage artifact, published at session open so the host
        // can read this child's measurement while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        ...(resumeSessionId === null ? (loadSessionId === null ? {} : { resumed: true, viaLoad: true, resumedFromSessionId: loadSessionId })
          : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      try { assignmentHolder.retired = true; await sessionAssignment?.close(); } catch {}
      try { core?.shutdown(); } catch {}
      await cleanupUnbound(instance);
      throw error;
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Pi resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function loadSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Pi load requires a prior sessionId');
    return openSession({ ...options, loadSessionId: options.sessionId, sessionId: null });
  }

  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, captureUsageArtifact, assertPromptRouteNotPaused }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId ||
        session.settled || session.cancelIntent) throw new Error("Pi child is not the exact idle session");
    session.terminalObserved = false;
    session.cancelAfterTerminal = false;
    if (typeof text !== "string" || !text.trim() ||
        Buffer.byteLength(text, "utf8") > MAX_PRODUCTION_INPUT_BYTES) {
      throw new Error("Pi API-key prompt input or turn bound is exceeded");
    }
    const operation = (async () => {
      try {
        // Served proofs are fresh or at most 30s old; reuse the window instead of
        // re-verifying before every prompt. Revision gates below still compare
        // against this session's exact selection.
        const proof = await options.verifyRuntime();
        if (!exactProof(proof, providerId, role, session.runtimeRevision) || session.cancelIntent) throw new Error("Pi API-key runtime changed or child cancelled before prompt");
        const observed = session.core.observe(jobId);
        if (!echoed(observed, "model", session.modelId) ||
            !echoed(observed, "thought_level", session.effortId))
          throw new Error("Pi model or effort changed before prompt");
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
        }
        session.instance.assertTargetCurrent?.();
        if (session.cancelIntent || session.cleaned || sessions.get(childId) !== session)
          throw new Error("Pi child cancelled before prompt");
        const cursor = session.updates.length;
        if (typeof onLocalWrite === "function") session.instance.transport.onLocalWrite((event) => {
          Promise.resolve().then(() => onLocalWrite(event)).catch(() => {});
        });
        if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
        session.active = session.core.prompt(jobId, text);
        session.turnCount += 1;
        const terminal = await session.active;
        session.terminalObserved = true;
        const originalTerminalJson = JSON.stringify(terminal);
        session.active = null;
        session.instance.transport.onLocalWrite(null);

        const updates = session.updates.slice(cursor).filter((entry) => entry.jobId === jobId);
        const chunks = updates.filter(({ update }) => update?.sessionUpdate === "agent_message_chunk" &&
          update.content?.type === "text" && typeof update.content.text === "string")
          .map(({ update }) => update.content.text);
        if (Buffer.byteLength(chunks.join("")) > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("Pi response exceeded its message bound");
        const usage = updates.filter(({ update }) => update?.sessionUpdate === "usage_update" &&
          update.cost?.currency === "USD" && Number.isFinite(update.cost?.amount) && update.cost.amount >= 0).at(-1);
        const messages = chunks.length ? [{ actor: "agent", text: chunks.join(""),
          messageId: `m_${randomUUID().replaceAll("-", "")}` }] : [];
        const cost = usage ? { usageUsd: usage.update.cost.amount,
          usageSource: "provider-reported", usageObservedAt: usage.at } : {};
        const usageObservation = updates.filter(({ update }) => update?.sessionUpdate === "usage_update").at(-1);
        if (usageObservation) cost.usageObservation = usageObservation;
        // The artifact tier reads this child's own Pi session. A confined
        // session keeps it inside this child's own sandbox home; a
        // host-authority session keeps it in the owner's home, named by this
        // child's own session id. The adapter only names it; the host
        // resolves the file and parses it.
        if (session.usageArtifact) cost.usageArtifact = session.usageArtifact;
        // The adapter may release this run before the host persists the
        // result, so capture the artifact while the home still exists. The
        // host still resolves, parses and validates the bytes.
        if (cost.usageArtifact && typeof captureUsageArtifact === "function") {
          cost.usageCaptured = await captureUsageArtifact(cost.usageArtifact);
        }
        const terminalSummary = { outcome: terminal?.outcome ?? null,
          completeness: terminal?.completeness ?? null, reason: terminal?.reason ?? null,
          stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
          ...(terminal?.failure ? { failure: terminal.failure } : {}),
          verificationStatus: session.verificationStatus };
        const retained = { turnComplete: terminal?.outcome === 'SUCCEEDED' && terminal?.completeness === 'COMPLETE' && terminal?.admissible === true,
          nextJobId: null, terminalSummary, originalTerminalJson };
        if (terminal?.outcome === "SUCCEEDED" && terminal?.completeness === "COMPLETE" &&
            terminal?.admissible === true) {
          const next = session.core.continueSession(jobId);
          session.jobId = next.jobId;
          session.updates.length = 0;
          return { turnComplete: true, sessionClosed: false, nextJobId: next.jobId,
            messages, terminalSummary, originalTerminalJson, ...cost };
        }
        // The agent answered with an error, refusal, limit or an acknowledged
        // deadline and its session is still consistent: keep the process and
        // let the owner's next message continue the same session.
        if ((!session.cancelIntent || session.cancelAfterTerminal) && session.core.state === "READY" &&
            typeof session.core.recoverSession === "function") {
          let recovered = null;
          try { recovered = session.core.recoverSession(jobId); } catch { recovered = null; }
          if (recovered) {
            session.jobId = recovered.jobId;
            session.updates.length = 0;
            return { turnComplete: false, sessionClosed: false, sessionRetained: true,
              nextJobId: recovered.jobId, messages, terminalSummary, originalTerminalJson, ...cost };
          }
        }
        const cleanupComplete = await release(session);
        return { turnComplete: false, ...piTrustedHostTurnCleanup(session, cleanupComplete),
          cancelled: cleanupComplete && terminal?.outcome === "CANCELLED" &&
            terminal?.completeness === "COMPLETE" && terminal?.reason === "CANCELLED_BY_PARENT",
          messages, terminalSummary, originalTerminalJson, ...cost };
      } catch (error) {
        session.instance.transport.onLocalWrite(null);
        await release(session);
        if (session.lastCleanup?.hostCleanup && error && typeof error === "object") {
          try { error.hostCleanup = session.lastCleanup.hostCleanup; } catch {}
        }
        throw error;
      }
    })();
    const settled = operation.then((result) => ({ cancelled: result.cancelled === true,
      reconciled: result.reconciled === true || result.cleanupComplete === true,
      ...(result.hostCleanup ? { hostCleanup: result.hostCleanup } : {}) }),
    (error) => ({ cancelled: false, reconciled: false,
      ...(error?.hostCleanup ? { hostCleanup: error.hostCleanup } : {}) }));
    session.settled = settled;
    try { return await operation; }
    finally {
      if (session.settled === settled) session.settled = null;
    }
  }

  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId)
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    session.cancelAfterTerminal = session.settled != null && session.terminalObserved === true;
    session.cancelIntent = true;
    if (!session.settled) {
      const cleanupComplete = await release(session);
      return { cancelled: cleanupComplete,
        reconciled: session.hostAccess ? false : cleanupComplete, jobId, descendants: [],
        ...(session.hostAccess ? { hostCleanup: session.lastCleanup?.hostCleanup ?? null } : {}) };
    }
    if (session.active) { try { session.core.cancel(jobId); } catch {} }
    let timer;
    const result = await Promise.race([session.settled,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ cancelled: false, reconciled: false }), 15_000); })]);
    clearTimeout(timer);
    return { ...result, jobId, descendants: [] };
  }

  async function shutdown() {
    const children = [...sessions.values()];
    const childIds = children.map((session) => session.childId);
    for (const session of children) {
      session.cancelIntent = true;
      if (session.active) { try { session.core.cancel(session.jobId); } catch {} }
    }
    for (const session of children) {
      if (session.settled) {
        let timer;
        await Promise.race([session.settled,
          new Promise((resolve) => { timer = setTimeout(resolve, 15_000); })]);
        clearTimeout(timer);
      }
      for (let attempt = 0; attempt < 3 && !session.cleaned; attempt += 1)
        await release(session);
    }
    for (let attempt = 0; attempt < 3 && pendingInstances.size > 0; attempt += 1)
      await drainPendingInstances();
    let runtimeResult = null;
    try { runtimeResult = await options.shutdownRuntime(); } catch {}
    for (const session of [...sessions.values()]) await release(session);
    await drainPendingInstances();
    const ownedProcessesConfirmedEmpty = runtimeResult?.confirmedEmpty === true &&
      sessions.size === 0 && pendingInstances.size === 0;
    const confirmedEmpty = ownedProcessesConfirmedEmpty && unconfirmedHostChildren.size === 0;
    return { confirmedEmpty, ownedProcessesConfirmedEmpty,
      cleanedChildIds: childIds.filter((id) => !sessions.has(id) && !unconfirmedHostChildren.has(id)),
      remainingChildIds: [...new Set([...sessions.keys(), ...unconfirmedHostChildren])], pendingInstances: pendingInstances.size,
      runtimeConfirmedEmpty: runtimeResult?.confirmedEmpty === true,
      remainingRuntimeInstances: runtimeResult?.remainingOwnedInstances ?? null };
  }

  return Object.freeze({ kind: "pi", label: "Pi", resumeNeedsSessionHome: true, toolNetworkIsolation: true, readOnlyRole, worktreeRole,
    trustedHost: hostRoute, trustedHostTargetModes: hostRoute ? [...PI_TRUSTED_HOST_TARGET_MODES] : [],
    readinessCheck, readinessSnapshot: () => readinessObservation, discoverModelOptions, resolveTarget, createSession, resumeSession: witnessResume(resumeSession), loadSession: witnessResume(loadSession), sendMessage, cancel, shutdown,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.runtimeRevision,
        installed: (await options.verifyRuntime())?.runtimeRevision ?? null } : null;
    },
    hasLiveChild: (childId) => sessions.has(childId) });
}

// Merge subscription and API-key provider routes into one Pi adapter.
// A single inventory/discovery cohort shares its pinned-tree reads. Each
// route still performs its own provider-free launch and confinement proof;
// no digest survives this cohort or replaces a later child-launch check.
function sharedPiDiscoveryTreeDigest() {
  const trees = new Map();
  return (root, digest) => {
    if (!trees.has(root)) trees.set(root, Promise.resolve().then(() => digest(root)));
    return trees.get(root);
  };
}

export async function createPiExtendedMultiReadOnlyAdapter({ featureDir,
  subscriptionRoutes = [], apiKeyRoutes = [], routeReadinessDeadlineMs = 15_000,
  initialInventoryWaitMs = 150, onStartupRouteProfile = null,
  createTrustedHostTransport = null, ownerHome = null,
  providerInventoryDiscovery = null, providerInventoryEnv = null,
  createCandidateRuntime = createPiApiKeyCandidateRuntime } = {}) {
  const staticApiKeyRoutes = apiKeyRoutes.filter(r => PI_API_KEY_PROVIDERS.some(p => p.id === r.providerId));
  const hasDuplicateStatic = staticApiKeyRoutes.length > PI_API_KEY_PROVIDERS.length;
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      !Array.isArray(subscriptionRoutes) || !Array.isArray(apiKeyRoutes) ||
      subscriptionRoutes.length + apiKeyRoutes.length === 0 ||
      subscriptionRoutes.length > 2 || hasDuplicateStatic || apiKeyRoutes.length > 64 ||
      !Number.isInteger(routeReadinessDeadlineMs) || routeReadinessDeadlineMs < 1 ||
      routeReadinessDeadlineMs > 15_000 || !Number.isInteger(initialInventoryWaitMs) ||
      initialInventoryWaitMs < 1 || initialInventoryWaitMs > 1000) {
    throw new TypeError("Pi extended adapter requires exact staged routes");
  }
  const providerIds = [
    ...subscriptionRoutes.map((route) => route?.providerId),
    ...apiKeyRoutes.map((route) => route?.providerId),
  ];
  if (providerIds.some((id) => typeof id !== "string") ||
      new Set(providerIds).size !== providerIds.length ||
      apiKeyRoutes.some((route) => {
        const role = route.role ?? ROLES[route.providerId] ?? resolvePiProvider(route.providerId, { home: ownerHome });
        const expectedRoleId = role?.roleId ?? route.runtime?.prerequisite?.roleId;
        return !expectedRoleId ||
          route.runtime?.prerequisite?.providerId !== route.providerId ||
          route.runtime.prerequisite.roleId !== expectedRoleId ||
          !/^[0-9a-f]{64}$/.test(route.runtimeRevision ?? "");
      })) {
    throw new TypeError("Pi API-key route identity differs");
  }
  const allRoutes = [...subscriptionRoutes, ...apiKeyRoutes];
  const observedRevisions = new Map(allRoutes.map(route => [route.providerId, route.runtimeRevision]));
  const routeRevision = () => createHash("sha256").update(JSON.stringify(
    allRoutes.map((route) => ({
      providerId: route.providerId,
      authority: (route.role?.authority ?? ROLES[route.providerId]?.authority ??
        resolvePiProvider(route.providerId, { home: ownerHome })?.authority ??
        route.runtime?.prerequisite?.authority),
      runtimeRevision: observedRevisions.get(route.providerId),
    })).sort((a, b) => a.providerId.localeCompare(b.providerId)))).digest("hex");
  let revision = routeRevision();
  const byProvider = new Map();
  const byChild = new Map();
  const adapters = new Set();
  for (const route of subscriptionRoutes) {
    const subscribed = await createPiMultiReadOnlyAdapter({ featureDir,
      routes: [route], createTrustedHostTransport, ownerHome });
    adapters.add(subscribed);
    byProvider.set(route.providerId, subscribed);
  }
  for (const route of apiKeyRoutes) {
    const role = route.role ?? ROLES[route.providerId] ?? resolvePiProvider(route.providerId, { home: ownerHome });
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir,
      providerId: route.providerId, runtimeRevision: route.runtimeRevision, followRuntimeUpdates: true,
      verifyRuntime: route.runtime.verifyRuntime,
      createConfinedInstance: route.runtime.createConfinedInstance,
      probeModelOptions: route.runtime.probeModelOptions,
      shutdownRuntime: route.runtime.shutdown,
      worktreeRole: route.worktreeRole,
      role,
      createTrustedHostTransport,
      ...(ownerHome === null ? {} : { ownerHome }),
      trustedHostRuntimeDescriptor: route.runtime.trustedHostRuntimeDescriptor,
      trustedHostPreflight: route.runtime.trustedHostPreflight });
    adapters.add(adapter);
    byProvider.set(route.providerId, adapter);
  }
  let draining = false;
  const routeChecks = new WeakMap();
  const profiledRoutes = new WeakSet();
  const profileRoute = (phase, providerId, outcome = null) => {
    try { if (typeof onStartupRouteProfile === 'function') onStartupRouteProfile(phase, providerId, outcome); }
    catch { /* optional diagnostics */ }
  };
  const readOnlyRole = Object.freeze({ roleId: "pi-extended-readonly-contributor" });
  const inventoryDiscoveryEnabled = providerInventoryDiscovery ??
    (typeof ownerHome === "string" && path.isAbsolute(ownerHome) &&
      ownerHome === (process.env.HOME ?? os.homedir()));
  let inventoryDiscovery = null;
  function refreshProviderInventory(force = false) {
    if (!inventoryDiscoveryEnabled) return Promise.resolve(null);
    if (inventoryDiscovery) return inventoryDiscovery;
    inventoryDiscovery = (async () => {
      try {
        const env = providerInventoryEnv && typeof providerInventoryEnv === "object"
          ? providerInventoryEnv : process.env;
        const cliPath = await resolveSystemExecutable("pi", { home: ownerHome, env });
        return await discoverPiProviderInventory({ cliPath, home: ownerHome, env, force });
      } catch { return null; }
    })().finally(() => { inventoryDiscovery = null; });
    return inventoryDiscovery;
  }
  // Informational only. It starts after the first readiness paint so ordinary
  // startup keeps using bottled local configuration reads and never waits on Pi.
  async function addSubscriptionRoute(route) {
    if (draining) throw new Error("Pi ACP host is shutting down");
    if (byProvider.has(route?.providerId)) return false;
    // The one-provider constructor verifies its immutable authority and role.
    const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [route], createTrustedHostTransport, ownerHome });
    if (draining || byProvider.has(route.providerId)) {
      // No instance has been launched by construction, so avoid shutting down
      // a runtime another accepted concurrent route may already own.
      return false;
    }
    adapters.add(adapter);
    byProvider.set(route.providerId, adapter);
    allRoutes.push(route);
    observedRevisions.set(route.providerId, route.runtimeRevision);
    revision = routeRevision();
    void refreshProviderInventory();
    return true;
  }

  async function addApiKeyRoute(route, { isCurrent = () => true } = {}) {
    if (draining) throw new Error("Pi ACP host is shutting down");
    if (!isCurrent() || byProvider.has(route?.providerId)) return false;
    // Mirror the constructor's API-key branch exactly: API-key routes need
    // the API-key single-route adapter, not the subscription wrapper.
    const role = route.role ?? ROLES[route.providerId] ?? resolvePiProvider(route.providerId, { home: ownerHome });
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir,
      providerId: route.providerId, runtimeRevision: route.runtimeRevision, followRuntimeUpdates: true,
      verifyRuntime: route.runtime.verifyRuntime,
      createConfinedInstance: route.runtime.createConfinedInstance,
      probeModelOptions: route.runtime.probeModelOptions,
      shutdownRuntime: route.runtime.shutdown,
      worktreeRole: route.worktreeRole,
      role,
      createTrustedHostTransport,
      ...(ownerHome === null ? {} : { ownerHome }),
      trustedHostRuntimeDescriptor: route.runtime.trustedHostRuntimeDescriptor,
      trustedHostPreflight: route.runtime.trustedHostPreflight });
    if (draining || !isCurrent() || byProvider.has(route.providerId)) {
      return false;
    }
    adapters.add(adapter);
    byProvider.set(route.providerId, adapter);
    allRoutes.push(route);
    observedRevisions.set(route.providerId, route.runtimeRevision);
    revision = routeRevision();
    void refreshProviderInventory();
    return true;
  }

  const dynamicallyDiscoveredProviderIds = new Set();
  let inFlightDiscoveryPromise = null;
  const inFlightProviderVerifications = new Map();
  const pendingProviderVerifications = new Set();
  const desiredProviderSignatures = new Map();
  const retiredAdapters = new Set();
  let candidateCleanupUnconfirmed = false;
  const providerSignature = p => JSON.stringify({ id: p.id, roleId: p.roleId,
    authority: p.authority, modelConfig: p.modelConfig ?? null });

  function startProviderVerification(p) {
    const signature = providerSignature(p);
    const existing = inFlightProviderVerifications.get(p.id);
    if (existing?.signature === signature) return existing.promise;
    const entry = { signature, promise: null };
    inFlightProviderVerifications.set(p.id, entry);
    const current = () => !draining && inFlightProviderVerifications.get(p.id) === entry &&
      desiredProviderSignatures.get(p.id) === signature;
    entry.promise = Promise.resolve().then(async () => {
      let runtime, installed = false;
      try {
        runtime = createCandidateRuntime({
          featureDir,
          home: ownerHome,
          providerId: p.id,
          role: p,
        });
        const proof = await runtime.verifyRuntime();
        if (proof?.eligible && current()) {
          const route = {
            providerId: p.id,
            role: p,
            runtimeRevision: proof.runtimeRevision,
            runtime,
            worktreeRole: { agentKind: "pi", providerId: p.id, roleId: p.worktreeRoleId },
          };
          const added = await addApiKeyRoute(route, { isCurrent: current });
          if (added) {
            dynamicallyDiscoveredProviderIds.add(p.id);
            installed = true;
          }
        }
      } catch {}
      finally {
        if (!installed && runtime) {
          try { if ((await runtime.shutdown())?.confirmedEmpty !== true) candidateCleanupUnconfirmed = true; }
          catch { candidateCleanupUnconfirmed = true; }
        }
        if (inFlightProviderVerifications.get(p.id) === entry) inFlightProviderVerifications.delete(p.id);
      }
    });
    pendingProviderVerifications.add(entry.promise);
    void entry.promise.finally(() => pendingProviderVerifications.delete(entry.promise)).catch(() => {});
    return entry.promise;
  }

  async function ensureInstalledRoutes({ selectedProviderId = null } = {}) {
    if (draining || !ownerHome) return;

    if (!inFlightDiscoveryPromise) {
      inFlightDiscoveryPromise = (async () => {
        try {
          const discovered = await discoverInstalledPiProviders(ownerHome);
          const discoveredMap = new Map(discovered.map((p) => [p.id, p]));
          desiredProviderSignatures.clear();
          for (const p of discovered) desiredProviderSignatures.set(p.id, providerSignature(p));
          let routeTableChanged = false;

          // 1. Reconcile removed dynamic providers
          for (const providerId of [...dynamicallyDiscoveredProviderIds]) {
            const currentP = discoveredMap.get(providerId);
            if (!currentP) {
              // Provider was removed by owner: reconcile active routing table
              const adapter = byProvider.get(providerId);
              dynamicallyDiscoveredProviderIds.delete(providerId);
              byProvider.delete(providerId);
              if (adapter) { adapters.delete(adapter); retiredAdapters.add(adapter); }
              const routeIdx = allRoutes.findIndex((r) => r.providerId === providerId);
              if (routeIdx !== -1) allRoutes.splice(routeIdx, 1);
              observedRevisions.delete(providerId);
              routeTableChanged = true;
              // Retain old adapter in byChild for already-running children
            }
          }

          // 2. Discover newly added providers or update changed endpoints
          for (const p of discovered) {
            if (draining) break;
            if (!byProvider.has(p.id)) {
              startProviderVerification(p);
            } else {
              // Provider exists: check if endpoint / authority or model config changed
              const isDynamic = dynamicallyDiscoveredProviderIds.has(p.id);
              const isKnownStatic = PI_API_KEY_PROVIDERS.some((kp) => kp.id === p.id);
              if (isDynamic || isKnownStatic) {
                const activeRoute = allRoutes.find((r) => r.providerId === p.id);
                const activeAuthority = activeRoute?.role?.authority ?? activeRoute?.runtime?.prerequisite?.authority ?? ROLES[p.id]?.authority;
                const authorityChanged = Boolean(activeRoute && activeAuthority !== p.authority);
                const configChanged = Boolean(activeRoute && JSON.stringify(activeRoute.role?.modelConfig ?? null) !== JSON.stringify(p.modelConfig ?? null));
                if (authorityChanged || configChanged) {
                  // A confirmed new endpoint or model config invalidates the old route for new dispatches.
                  // Remove the stale route from the active routing table immediately so new dispatches
                  // cannot use the stale binding if verification fails. Existing children in byChild remain intact.
                  const oldAdapter = byProvider.get(p.id);
                  byProvider.delete(p.id);
                  if (oldAdapter) { adapters.delete(oldAdapter); retiredAdapters.add(oldAdapter); }
                  const rIdx = allRoutes.findIndex((r) => r.providerId === p.id);
                  if (rIdx !== -1) allRoutes.splice(rIdx, 1);
                  observedRevisions.delete(p.id);
                  routeTableChanged = true;
                  startProviderVerification(p);
                }
              }
            }
          }

          if (routeTableChanged) {
            revision = routeRevision();
          }
        } catch {}
        finally {
          inFlightDiscoveryPromise = null;
        }
      })();
    }

    // Join in-flight discovery
    await inFlightDiscoveryPromise;

    // Await verification: if selectedProviderId is specified, wait only for that provider;
    // otherwise wait for all running verifications.
    if (selectedProviderId) {
      const entry = desiredProviderSignatures.has(selectedProviderId)
        ? inFlightProviderVerifications.get(selectedProviderId) : null;
      if (entry) await entry.promise;
    } else {
      await Promise.allSettled([...inFlightProviderVerifications.values()].map(entry => entry.promise));
    }
  }

  async function routeReadiness(adapter, { refresh = false, fresh = false, startupTreeDigest = null, providerId = null } = {}) {
    let state = routeChecks.get(adapter);
    if (!state) {
      state = { pending: null, pendingFresh: false, checkingSince: null, refreshRequested: false, revision: null, retryAfter: 0, cached: null };
      routeChecks.set(adapter, state);
    }
    const wantFresh = refresh || fresh === true;
    if (wantFresh && state.pending && !state.pendingFresh) {
      await state.pending.catch(() => {});
    }
    const cached = state.cached;
    const cacheCurrent = cached && Date.now() >= cached.observedAt &&
      Date.now() - cached.observedAt < ROUTE_READINESS_CACHE_MS;
    // The multiplexer is a catalog projection. Session creation independently
    // rechecks the selected provider; unrelated providers need no new probe.
    if (!wantFresh && cacheCurrent) return { ready: cached.ready, refreshed: false };
    if (refresh) state.refreshRequested = true;
    if (!state.pending) {
      state.pendingFresh = wantFresh;
      if (state.checkingSince === null) state.checkingSince = Date.now();
      const profile = providerId !== null && !profiledRoutes.has(adapter);
      if (profile) { profiledRoutes.add(adapter); profileRoute('begin', providerId); }
      // Keep the operation until it settles, including after a caller times out.
      // Repeated panel refreshes must not multiply confinement/catalog probes.
      state.pending = Promise.resolve().then(async () => {
        if (draining) return { ready: readinessShell(STATUS.SHUTTING_DOWN, "Pi ACP host is shutting down"), refreshed: false };
        let ready = await adapter.readinessCheck({ fresh: state.pendingFresh || state.refreshRequested });
        const verified = ready.runtimeIdentityVerified === true &&
          ready.confinementVerified === true && /^[0-9a-f]{64}$/.test(ready.runtimeRevision ?? "");
        const recordRevision = value => {
          const id = providerId ?? [...byProvider].find(([, item]) => item === adapter)?.[0];
          if (id && value.runtimeIdentityVerified === true && value.confinementVerified === true &&
              /^[0-9a-f]{64}$/.test(value.runtimeRevision ?? '') &&
              observedRevisions.get(id) !== value.runtimeRevision) {
            observedRevisions.set(id, value.runtimeRevision);
            revision = routeRevision();
          }
        };
        if (verified) recordRevision(ready);
        if (state.revision !== ready.runtimeRevision) {
          state.revision = ready.runtimeRevision;
          state.retryAfter = 0;
        }
        const cold = !ready.eligible && ready.status === "model-discovery-required";
        let refreshed = false;
        if (!draining && verified && (state.refreshRequested || (cold && Date.now() >= state.retryAfter))) {
          state.retryAfter = Date.now() + 2 * routeReadinessDeadlineMs;
          // Discovery checks the runtime and collects ACP metadata without
          // prompting a model or renewing auth.
          const discovery = await adapter.discoverModelOptions({ startupTreeDigest, force: state.refreshRequested });
          refreshed = discovery.refreshed === true;
          if (refreshed && !draining) {
            state.retryAfter = 0;
            ready = await adapter.readinessCheck();
            recordRevision(ready);
          } else if (discovery.state === "pending") {
            // Discovery is still running: the route is checking, not refresh-required.
            ready = { ...ready, status: STATUS.PENDING, eligible: false, timedOut: true,
              reason: PI_PENDING_DISCOVERY_REASON, modelOptions: [], catalogRevision: null, modelDiscovery: null };
          } else if (typeof discovery.reason === "string") {
            // A refusal that discovery observed is re-read, so the status reflects it.
            const observed = await adapter.readinessCheck();
            recordRevision(observed);
            ready = observed.status === STATUS.AUTH_FAILED ? observed : { ...observed, reason: discovery.reason };
          }
        }
        state.cached = ready.eligible === true ? { ready, observedAt: Date.now() } : null;
        if (ready.status !== STATUS.PENDING) state.checkingSince = null;
        return { ready, refreshed };
      }).catch(() => {
        state.cached = null;
        state.checkingSince = null;
        return { ready: readinessShell(STATUS.CHECK_FAILED, "Pi provider readiness check failed"), refreshed: false };
      }).then(result => {
        state.lastReadiness = result.ready;
        if (profile) profileRoute('settled', providerId, result.ready?.eligible ? 'success' :
          result.ready?.timedOut ? 'timeout' : result.ready?.status === STATUS.CHECK_FAILED ? 'failure' : 'not-ready');
        return result;
      }).finally(() => {
        state.pending = null;
        state.pendingFresh = false;
        state.refreshRequested = false;
      });
    }
    let timer;
    try {
      return await Promise.race([state.pending, new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ready: !wantFresh && cacheCurrent ? cached.ready
          : readinessShell(STATUS.PENDING, PI_PENDING_READINESS_REASON), refreshed: false }), routeReadinessDeadlineMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  // The selected route alone is read, under the wrapper's own deadline. A late
  // answer is joined by the next reader instead of starting another launch.
  async function boundedRouteRead(adapter) {
    const outcome = await settleWithin(routeReadinessDeadlineMs, () => adapter.readinessCheck());
    if (outcome === TIMED_OUT) return readinessShell(STATUS.PENDING, PI_PENDING_READINESS_REASON);
    return "error" in outcome ? readinessShell(STATUS.CHECK_FAILED, "Pi provider readiness check failed") : outcome.value;
  }

  function pendingRouteReadiness(adapter) {
    const started = routeChecks.get(adapter)?.checkingSince;
    const timedOut = Number.isFinite(started) && Date.now() - started >= routeReadinessDeadlineMs;
    return readinessShell(STATUS.PENDING, timedOut ? PI_PENDING_READINESS_REASON :
      "Pi provider readiness check is in progress", { timedOut });
  }

  function projectRouteReadiness(entries) {
    return aggregatePiReadiness({ entries, runtimeRevision: revision, expectedVersion: ADAPTER_VERSION,
      expectedCliVersion: TESTED_CLI_VERSION, acceptCliVersion: acceptablePiApiKeyCliVersion });
  }

  function readinessSnapshot() {
    if (draining) return null;
    return projectRouteReadiness([...byProvider].map(([providerId, adapter]) => {
      const state = routeChecks.get(adapter);
      const ready = state?.lastReadiness;
      const settled = !state?.pending && ready?.reason === PI_PENDING_READINESS_REASON
        ? adapter.readinessSnapshot?.() : null;
      return { providerId, expectedRevision: null,
        ready: settled ?? (ready && ready.status !== STATUS.PENDING && (!state.pending || ready.eligible)
          ? ready : pendingRouteReadiness(adapter)) };
    }));
  }

  async function readinessCheck(context) {
    if (draining) return { eligible: false, status: STATUS.SHUTTING_DOWN, writeState: WRITE_STATE.UNAVAILABLE,
      reason: "Pi ACP host is shutting down", modelOptions: [] };
    // Start reconciliation in the background for readiness so newly discovered
    // providers do not block the initial paint.
    ensureInstalledRoutes().catch(() => {});
    // Return a first paint quickly while unfinished checks continue and are
    // reused by later inventory reads. Ready siblings need not wait for the
    // slowest provider's full readiness deadline.
    const fresh = context?.fresh === true;
    const entries = [...byProvider].map(([providerId, adapter]) =>
      ({ providerId, expectedRevision: null, ready: pendingRouteReadiness(adapter) }));
    const startupTreeDigest = sharedPiDiscoveryTreeDigest();
    const checks = [...byProvider].map(async ([providerId, adapter], index) => {
      try { entries[index].ready = (await routeReadiness(adapter, { fresh, startupTreeDigest, providerId })).ready; }
      catch { entries[index].ready = readinessShell(STATUS.CHECK_FAILED, "Pi readiness check failed"); }
    });
    await settleWithin(Math.min(initialInventoryWaitMs, routeReadinessDeadlineMs), () => Promise.all(checks));
    const result = projectRouteReadiness(entries);
    void refreshProviderInventory();
    return result;
  }

  async function discoverModelOptions() {
    if (draining) return { refreshed: false, reason: "Pi ACP host is shutting down" };
    const inventory = refreshProviderInventory(true);
    await ensureInstalledRoutes();
    const routes = [...adapters];
    const startupTreeDigest = sharedPiDiscoveryTreeDigest();
    const results = await Promise.all(routes.map((adapter) =>
      routeReadiness(adapter, { refresh: true, startupTreeDigest,
        providerId: [...byProvider].find(([, value]) => value === adapter)?.[0] ?? null })));
    await inventory;
    const refreshed = results.some(result => result.refreshed === true || result.ready?.eligible === true);
    const failures = results.flatMap((result, index) => result.ready?.eligible === true ? [] :
      [...byProvider].filter(([, adapter]) => adapter === routes[index]).map(([provider]) =>
        `${provider}: ${(result.ready?.reason ?? "model discovery is pending").slice(0, 240)}`));
    return { refreshed, ...(!refreshed ? { reason: "Pi model discovery unavailable" +
      (failures.length ? ` (${failures.join("; ").slice(0, 700)})` : "") } : {}) };
  }

  async function createSession(request) {
    if (draining) throw new Error("Pi ACP host is shutting down");
    const modelId = request?.selection?.modelId;
    const providerId = typeof modelId === "string" ? modelId.split("/")[0] : null;
    await ensureInstalledRoutes({ selectedProviderId: providerId });
    const adapter = byProvider.get(providerId);
    if (!adapter || byChild.has(request?.childId)) throw new Error("Pi child provider is unavailable");
    // Only the selected route is read here. A held sibling cannot delay this child,
    // and the selected adapter re-verifies its own identity before any session starts.
    let scoped = await boundedRouteRead(adapter);
    if (request.selection.runtimeRevision === revision &&
        scoped.runtimeIdentityVerified === true && scoped.confinementVerified === true &&
        !scoped.modelOptions?.some((model) => model.id === modelId &&
          model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      // Refresh through shared readiness, not a direct discovery: a failed
      // refresh arms the backoff the next check honors instead of re-probing the
      // same unchanged catalog within this session start. Discovery re-verifies
      // the selected route before launching metadata-only ACP; it cannot renew
      // auth or read proof.
      await routeReadiness(adapter, { refresh: true });
      scoped = await boundedRouteRead(adapter);
    }
    // A pending check and an observed credential failure have their own wording:
    // neither means the provider is missing, and neither assumes a sign-in.
    if (scoped.status === STATUS.PENDING) {
      throw new Error("Pi selected provider check has not finished; retry after it completes");
    }
    if (scoped.status === STATUS.AUTH_FAILED) throw new Error("Pi selected provider credential is not ready");
    if (!scoped.eligible) throw new Error("Pi selected provider route is no longer available");
    if (request.selection.runtimeRevision !== revision || !scoped.modelOptions.some((model) => model.id === modelId &&
        model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw new Error("Pi selected model, effort, or runtime changed before session creation");
    }
    const created = await adapter.createSession({ ...request, selection: {
      ...request.selection, runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision,
    } });
    byChild.set(request.childId, adapter);
    return created;
  }

  async function scopedAdapterFor(request) {
    const modelId = request?.selection?.modelId;
    const providerId = typeof modelId === "string" ? modelId.split("/")[0] : null;
    await ensureInstalledRoutes({ selectedProviderId: providerId });
    const adapter = byProvider.get(providerId);
    if (!adapter || byChild.has(request?.childId)) throw new Error("Pi child provider is unavailable");
    let scoped = await boundedRouteRead(adapter);
    if (request.selection.runtimeRevision === revision &&
        scoped.runtimeIdentityVerified === true && scoped.confinementVerified === true &&
        !scoped.modelOptions?.some((model) => model.id === modelId &&
          model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      await routeReadiness(adapter, { refresh: true });
      scoped = await boundedRouteRead(adapter);
    }
    if (scoped.status === STATUS.PENDING) {
      throw new Error("Pi selected provider check has not finished; retry after it completes");
    }
    if (scoped.status === STATUS.AUTH_FAILED) throw new Error("Pi selected provider credential is not ready");
    if (!scoped.eligible) throw new Error("Pi selected provider route is no longer available");
    if (request.selection.runtimeRevision !== revision || !scoped.modelOptions.some((model) => model.id === modelId &&
        model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw new Error("Pi selected model, effort, or runtime changed before session creation");
    }
    return { adapter, scoped };
  }

  async function resumeSession(request) {
    if (typeof request?.sessionId !== 'string' || !request.sessionId) throw Error('Pi resume requires a prior sessionId');
    if (draining) throw new Error("Pi ACP host is shutting down");
    const { adapter, scoped } = await scopedAdapterFor(request);
    const created = await adapter.resumeSession({ ...request, selection: {
      ...request.selection, runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision,
    } });
    byChild.set(request.childId, adapter);
    return created;
  }

  async function loadSession(request) {
    if (typeof request?.sessionId !== 'string' || !request.sessionId) throw Error('Pi load requires a prior sessionId');
    if (draining) throw new Error("Pi ACP host is shutting down");
    const { adapter, scoped } = await scopedAdapterFor(request);
    const created = await adapter.loadSession({ ...request, selection: {
      ...request.selection, runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision,
    } });
    byChild.set(request.childId, adapter);
    return created;
  }

  async function sendMessage(request) {
    const adapter = byChild.get(request?.childId);
    if (!adapter) throw new Error("Pi child has no exact live provider route");
    try {
      const result = await adapter.sendMessage(request);
      if (result.sessionClosed === true) byChild.delete(request.childId);
      return result;
    } catch (error) {
      if (typeof adapter.hasLiveChild === "function" &&
          !adapter.hasLiveChild(request.childId)) byChild.delete(request.childId);
      throw error;
    }
  }

  async function cancel(request) {
    const adapter = byChild.get(request?.childId);
    if (!adapter) return { cancelled: false, reconciled: false,
      jobId: request?.jobId, descendants: [] };
    const result = await adapter.cancel(request);
    if (result.reconciled === true || (typeof adapter.hasLiveChild === "function" &&
        !adapter.hasLiveChild(request.childId))) byChild.delete(request.childId);
    return result;
  }

  async function shutdown() {
    draining = true;
    if (inFlightDiscoveryPromise) await inFlightDiscoveryPromise.catch(() => {});
    await Promise.allSettled([...pendingProviderVerifications]);
    const outcomes = await Promise.all([...new Set([...adapters, ...retiredAdapters])].map((adapter) => adapter.shutdown()));
    const cleanedChildIds = outcomes.flatMap((result) => result.cleanedChildIds ?? []);
    for (const childId of cleanedChildIds) byChild.delete(childId);
    return { confirmedEmpty: !candidateCleanupUnconfirmed && outcomes.every((result) => result.confirmedEmpty === true) &&
        byChild.size === 0,
      ownedProcessesConfirmedEmpty: !candidateCleanupUnconfirmed && outcomes.every((result) => result.confirmedEmpty === true ||
        result.ownedProcessesConfirmedEmpty === true),
      cleanedChildIds, remainingChildIds: [...new Set([...byChild.keys(), ...outcomes.flatMap(result => result.remainingChildIds ?? [])])],
      pendingInstances: outcomes.reduce((total, result) =>
        total + (result.pendingInstances ?? 0), 0) };
  }

  const writerRoles = [...adapters].map((adapter) => adapter.worktreeRole).filter((role) =>
    role !== null && typeof role === "object" && typeof role.roleId === "string");
  const mergedWorktreeRole = writerRoles.length === 0 ? null :
    Object.freeze({ agentKind: "pi", roleId: "pi-worktree-contributor" });

  const hostRoute = [...byProvider.values()].every(adapter => adapter.trustedHost === true);
  return Object.freeze({ kind: "pi", label: "Pi", resumeNeedsSessionHome: true, toolNetworkIsolation: true, readOnlyRole,
    trustedHost: hostRoute, trustedHostTargetModes: hostRoute ? [...PI_TRUSTED_HOST_TARGET_MODES] : [],
    readinessCheck, readinessSnapshot, discoverModelOptions, addSubscriptionRoute, addApiKeyRoute,
    worktreeRole: mergedWorktreeRole,
    ensureInstalledRoutes,
    resolveTarget: request => {
      if (request.targetMode === 'read-only') return { target: '/workspace' };
      const providerId = request.selection?.modelId?.split('/')[0];
      const adapter = byProvider.get(providerId);
      if (!adapter) throw Error('Pi selected writer provider is unavailable');
      return adapter.resolveTarget(request);
    },
    createSession, resumeSession: witnessResume(resumeSession), loadSession: witnessResume(loadSession), sendMessage, cancel, shutdown,
    sessionRuntime: async childId => byChild.has(childId) ? byChild.get(childId).sessionRuntime(childId) : null });
}

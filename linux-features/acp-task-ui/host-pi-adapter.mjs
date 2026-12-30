// Pi ACP child adapter for a selected provider and access mode.

import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { witnessLaunch, witnessResume } from "./host-catalog-lease.mjs";
import { acceptablePiSubscriptionCliVersion } from "./host-pi-runtime.mjs";
import { launchPiTrustedHostInstance, PI_TRUSTED_HOST_ACCESS_MODE, PI_TRUSTED_HOST_TARGET_MODES,
  piTrustedHostCleanupComplete, piTrustedHostTurnCleanup, piUsageArtifactLocator } from "./host-pi-trusted-host.mjs";
import { PI_TESTED_ADAPTER_VERSION as ADAPTER_VERSION, PI_TESTED_CLI_VERSION as CLI_VERSION } from "./host-pi-system.mjs";

const MAX_OUTPUT_BYTES = 64 * 1024;
// One-day model-list lease, matching the OpenCode and Claude routes. Only
// the advertised list is cached: every check revalidates runtime identity
// and confinement before serving it, and
// child creation re-verifies the exact model/effort live against ACP.
const CATALOG_TTL_MS = 24 * 60 * 60_000;
const ROLES = Object.freeze({
  xai: Object.freeze({ roleId: "pi-104-xai-readonly-contributor",
    authority: "api.x.ai:443" }),
  meta: Object.freeze({ roleId: "pi-104-meta-readonly-contributor",
    authority: "api.meta.ai:443" }),
});

// Readiness vocabulary shared with the UI and the route wrapper. `pending` is a
// provider check that has not finished within its deadline: it is neither a
// failure nor evidence of a sign-in problem. `auth-failed` is an observed
// credential failure. `unavailable` is a real runtime or provider gap.
export const PI_READINESS_STATUS = Object.freeze({
  READY: "ready",
  MODEL_DISCOVERY_REQUIRED: "model-discovery-required",
  AUTH_FAILED: "auth-failed",
  CLEANUP_REQUIRED: "cleanup-required",
  PENDING: "pending",
  UNAVAILABLE: "unavailable",
  CHECK_FAILED: "readiness-check-failed",
  SHUTTING_DOWN: "shutting-down",
});
const STATUS = PI_READINESS_STATUS;
// Write capability follows readiness: a pending check is "checking", never
// "unavailable", and a verified route that lacks a catalog "needs-refresh".
export const PI_WRITE_STATE = Object.freeze({
  AVAILABLE: "available",
  CHECKING: "checking",
  NEEDS_REFRESH: "needs-refresh",
  UNKNOWN: "unknown",
  UNAVAILABLE: "unavailable",
});
const WRITE_STATE = PI_WRITE_STATE;
const WRITE_STATE_BY_STATUS = Object.freeze({
  [STATUS.READY]: WRITE_STATE.AVAILABLE,
  [STATUS.PENDING]: WRITE_STATE.CHECKING,
  [STATUS.MODEL_DISCOVERY_REQUIRED]: WRITE_STATE.NEEDS_REFRESH,
  [STATUS.AUTH_FAILED]: WRITE_STATE.UNAVAILABLE,
  [STATUS.CLEANUP_REQUIRED]: WRITE_STATE.UNAVAILABLE,
  [STATUS.UNAVAILABLE]: WRITE_STATE.UNAVAILABLE,
  [STATUS.CHECK_FAILED]: WRITE_STATE.UNKNOWN,
  [STATUS.SHUTTING_DOWN]: WRITE_STATE.UNAVAILABLE,
});
// The first match wins when routes of one agent disagree. A pending route
// outranks an unavailable sibling: the agent is not known to be unavailable
// while a check is still running.
const STATUS_PRECEDENCE = [STATUS.PENDING, STATUS.MODEL_DISCOVERY_REQUIRED, STATUS.AUTH_FAILED,
  STATUS.CLEANUP_REQUIRED, STATUS.UNAVAILABLE, STATUS.CHECK_FAILED];
const WRITE_STATE_PRECEDENCE = [WRITE_STATE.AVAILABLE, WRITE_STATE.CHECKING,
  WRITE_STATE.NEEDS_REFRESH, WRITE_STATE.UNKNOWN, WRITE_STATE.UNAVAILABLE];
const DEFAULT_READINESS_DEADLINE_MS = 10_000;
// Pending is a check that has not finished within its deadline. It is neither a
// failure nor a sign-in problem, and nothing from it is dispatchable.
export const PI_PENDING_READINESS_REASON = "Pi provider readiness check is pending (timed out); it is still running";
export const PI_PENDING_DISCOVERY_REASON = "Pi model discovery is pending (timed out); it is still running";
const PENDING_REASON = PI_PENDING_READINESS_REASON;
const DISCOVERY_AUTH_REASON = "Pi model discovery reported an authentication failure";
const MISSING_CREDENTIAL_REASON = "Pi's stored sign-in file is missing";
// Observed credential evidence only. The runtime boundary reports a stored
// OAuth credential that is missing, expired, or inside its bounded-turn margin
// without calling the provider. Discovery reports explicit authentication
// rejections. Any other proof failure remains unavailable.
const CREDENTIAL_NOT_READY = /OAuth credential is not ready for a bounded turn/;
const MISSING_CREDENTIAL_FILE = /ENOENT[\s\S]*auth\.json/;
const AUTH_REJECTION = /\b(?:401|403)\b|unauthori[sz]ed|forbidden|invalid (?:api )?(?:key|credentials?)|authentication (?:failed|required)/i;
export const TIMED_OUT = Symbol("pi-readiness-timed-out");

export function positiveDeadline(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_READINESS_DEADLINE_MS;
}

// Resolves to { value } or { error }, or to TIMED_OUT when the deadline wins.
// The work keeps running after a timeout; shared in-flight operations keep the
// next caller from starting another provider-free launch.
export async function settleWithin(deadlineMs, work) {
  let timer = null;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), deadlineMs); });
  try {
    return await Promise.race([
      Promise.resolve().then(work).then((value) => ({ value }), (error) => ({ error })),
      deadline,
    ]);
  } finally { clearTimeout(timer); }
}

export function boundedText(value, fallback) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, 700) : fallback;
}

function isCredentialFailure(reason) {
  return typeof reason === "string" && (CREDENTIAL_NOT_READY.test(reason) || MISSING_CREDENTIAL_FILE.test(reason));
}

function credentialFailureReason(reason) {
  return MISSING_CREDENTIAL_FILE.test(reason) ? MISSING_CREDENTIAL_REASON
    : boundedText(reason, "Pi's stored credential is not ready");
}

function isDiscoveryAuthFailure(error) {
  const text = String(error?.message ?? error);
  return AUTH_REJECTION.test(text) || CREDENTIAL_NOT_READY.test(text);
}

export function readinessShell(status, reason, fields = {}) {
  return { eligible: false, status, reason, timedOut: status === STATUS.PENDING,
    writeState: WRITE_STATE_BY_STATUS[status] ?? WRITE_STATE.UNKNOWN,
    expectedVersion: ADAPTER_VERSION, installedVersion: null,
    expectedCliVersion: CLI_VERSION, installedCliVersion: null,
    runtimeIdentityVerified: false, confinementVerified: false,
    runtimeRevision: null, catalogRevision: null, modelOptions: [], modelDiscovery: null, ...fields };
}

// A null expected revision marks an entry whose adapter already enforces its own
// exact identity; the aggregate then requires only a well-formed revision.
function routeVerified(route, ready) {
  const expected = route.runtimeRevision;
  return ready?.runtimeIdentityVerified === true && ready?.confinementVerified === true &&
    (expected === null ? /^[0-9a-f]{64}$/.test(ready?.runtimeRevision ?? "") : ready?.runtimeRevision === expected);
}

function routeAvailable(route, ready) {
  return routeVerified(route, ready) && ready.eligible === true &&
    Number.isFinite(Date.parse(ready.modelDiscovery?.observedAt)) &&
    ready.modelOptions?.length > 0 && ready.modelOptions.every((model) =>
      model.id.startsWith(`${route.providerId}/`));
}

function routeState(route, ready) {
  if (routeAvailable(route, ready)) return STATUS.READY;
  const status = typeof ready?.status === "string" ? ready.status : STATUS.UNAVAILABLE;
  // Only a route that proves its identity may ask for a catalog refresh.
  if (status === STATUS.READY || (status === STATUS.MODEL_DISCOVERY_REQUIRED && !routeVerified(route, ready))) {
    return STATUS.UNAVAILABLE;
  }
  return status;
}

function routeReason(state, ready) {
  const fallback = {
    [STATUS.PENDING]: PENDING_REASON,
    [STATUS.MODEL_DISCOVERY_REQUIRED]: "model discovery is required for this route",
    [STATUS.AUTH_FAILED]: "Pi's stored credential is not ready",
    [STATUS.CLEANUP_REQUIRED]: "Pi prior child cleanup needs reconciliation",
    [STATUS.CHECK_FAILED]: "Pi readiness check failed",
  }[state] ?? "runtime identity or confinement unverified";
  return boundedText(ready?.reason, fallback);
}

function firstOf(precedence, values) {
  return precedence.find((value) => values.includes(value)) ?? null;
}

// The one agent-level readiness contract, shared by the subscription and API-key
// wrappers. A pending, unverified, or unavailable route is reported as itself and
// is never folded into a generic refresh state.
export function aggregatePiReadiness({ entries, runtimeRevision, expectedVersion = ADAPTER_VERSION,
  expectedCliVersion = CLI_VERSION, acceptCliVersion = acceptablePiSubscriptionCliVersion }) {
  const routes = entries.map(({ providerId, expectedRevision = null, ready }) => {
    const route = { providerId, runtimeRevision: expectedRevision };
    const state = routeState(route, ready);
    const eligible = state === STATUS.READY;
    return { providerId, route, ready, state, eligible, timedOut: state === STATUS.PENDING && ready?.timedOut === true,
      writeState: WRITE_STATE_BY_STATUS[state] ?? WRITE_STATE.UNKNOWN,
      reason: eligible ? null : routeReason(state, ready) };
  });
  const available = routes.filter((entry) => entry.eligible);
  const observedTimes = available.map(({ ready }) => Date.parse(ready.modelDiscovery.observedAt));
  const observedAt = observedTimes.length ? new Date(Math.min(...observedTimes)).toISOString() : null;
  const modelOptions = observedAt === null ? [] : available.flatMap(({ ready }) => ready.modelOptions);
  const eligible = modelOptions.length > 0;
  // The revision binds exactly the dispatchable catalog. A pending or failed
  // sibling changes it, so a stale selection is refused rather than honored.
  const catalogRevision = eligible
    ? createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") : null;
  // Runtime proof is independent of catalog freshness, so the host may keep its
  // one-day catalog while a verified route awaits rediscovery.
  const runtimeVerified = routes.some(({ route, ready }) => routeVerified(route, ready));
  const routeGaps = routes.filter((entry) => !entry.eligible).map((entry) => ({
    providerId: entry.providerId, modelId: null, reason: entry.reason, state: entry.state }));
  const status = eligible ? STATUS.READY
    : firstOf(STATUS_PRECEDENCE, routes.map((entry) => entry.state)) ?? STATUS.UNAVAILABLE;
  const writeState = eligible ? WRITE_STATE.AVAILABLE
    : firstOf(WRITE_STATE_PRECEDENCE, routes.map((entry) => entry.writeState)) ?? WRITE_STATE.UNAVAILABLE;
  const headline = status === STATUS.MODEL_DISCOVERY_REQUIRED ? "Refresh Pi's provider models"
    : routes.find((entry) => entry.state === status)?.reason ?? "Pi provider routes are unavailable";
  // Name only routes whose state differs from the headline, so a single blocked
  // route is not repeated inside its own summary.
  const others = routeGaps.filter((gap) => gap.state !== status)
    .map((gap) => `${gap.providerId}: ${gap.reason}`).join("; ");
  return {
    eligible, status, writeState,
    reason: eligible ? null : `${headline}${others ? ` (${others.slice(0, 700)})` : ""}`,
    timedOut: routes.some((entry) => entry.timedOut),
    routeStates: routes.map(({ providerId, state, eligible: ok, timedOut, writeState: routeWrite, reason }) => ({
      providerId, state, eligible: ok, timedOut, writeState: routeWrite, reason })),
    routeGaps,
    expectedVersion, installedVersion: runtimeVerified
      ? routes.find(({ route, ready }) => routeVerified(route, ready))?.ready.installedVersion ?? null : null,
    expectedCliVersion,
    installedCliVersion: routes.find(({ ready }) => acceptCliVersion(ready.installedCliVersion))
      ?.ready.installedCliVersion ?? null,
    runtimeIdentityVerified: runtimeVerified, confinementVerified: runtimeVerified,
    runtimeRevision, catalogRevision, modelOptions,
    modelDiscovery: eligible ? { source: "acp-session-config", observedAt } : null,
  };
}

function exactProof(proof, providerId, role, expectedRevision = null) {
  return proof?.eligible === true && typeof proof?.adapterVersion === 'string' &&
    proof.adapterVersion.length > 0 && proof.adapterVersion.length <= 128 &&
    acceptablePiSubscriptionCliVersion(proof?.cliVersion) && proof?.providerId === providerId &&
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

function boundedCatalog(value, providerId) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null;
  const seen = new Set();
  const output = [];
  for (const model of value) {
    if (typeof model?.id !== "string" || !model.id.startsWith(`${providerId}/`) ||
        model.id.length <= providerId.length + 1 || model.id.length > 256 ||
        !/^[A-Za-z0-9._/-]+$/.test(model.id) ||
        model.id.split("/").some((part) => part === "." || part === "..") ||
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
    output.push({ id: model.id, label: model.label,
      effortOptions: model.effortOptions.map(({ id, label }) => ({ id, label })) });
  }
  return output;
}

export async function createPiReadOnlyAdapter(options = {}) {
  const providerId = options.providerId ?? "xai";
  const role = ROLES[providerId];
  if (typeof options.featureDir !== "string" || !path.isAbsolute(options.featureDir) ||
      typeof options.verifyRuntime !== "function" || typeof options.createConfinedInstance !== "function" ||
      typeof options.probeModelOptions !== "function" || typeof options.shutdownRuntime !== "function" ||
      !role) {
    throw new TypeError("Pi adapter requires exact staged source and runtime functions");
  }
  const readOnlyRole = Object.freeze({ roleId: role.roleId });
  const hostRoute = typeof options.createTrustedHostTransport === "function" &&
    typeof options.trustedHostRuntimeDescriptor === "function" &&
    typeof options.trustedHostPreflight === "function";
  // The owner's own home. A host-authority session has no private usage home
  // of its own: the CLI writes into the owner's Pi home, and the session id
  // names that child's own session file there.
  const ownerHome = options.ownerHome ?? os.homedir();
  if (typeof ownerHome !== "string" || !path.isAbsolute(ownerHome)) {
    throw new TypeError("Pi adapter requires an absolute owner home");
  }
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
  // Concurrent readiness checks share one runtime proof, so a held proof does
  // not multiply provider-free launches while the UI keeps asking.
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

  function sharedProof() {
    if (!proofInFlight) {
      proofInFlight = Promise.resolve().then(() => options.verifyRuntime({ fresh: false }))
        .finally(() => { proofInFlight = null; });
    }
    return proofInFlight;
  }

  async function currentProof({ fresh = false } = {}) {
    const proof = fresh ? await options.verifyRuntime({ fresh: true }) : await sharedProof();
    if (cached && cached.runtimeRevision === proof?.runtimeRevision &&
        freshObservedAt(cached.modelDiscovery.observedAt)) {
      return { ...proof, ...cached };
    }
    return { ...proof, modelOptions: [], modelDiscovery: null, catalogRevision: null };
  }

  let discoveryInFlight = null;
  function discoverModelOptions({ startupTreeDigest = null } = {}) {
    if (!discoveryInFlight) discoveryInFlight = (async () => {
      // A fresh lease short-circuits: re-probing on every check is what
      // kept the picker in "Loading models...". Identity, confinement, and
      // the sealed revision are still re-verified by currentProof; only the
      // expensive metadata probe is skipped, and the proof is reused below
      // so a stale lease pays one verification instead of two.
      try {
        const current = await currentProof();
        if (exactProof(current, providerId, role, options.runtimeRevision) && !discoveryAuthFailed &&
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
    return discoveryInFlight;
  }

  async function performDiscovery(existing = null, startupTreeDigest = null) {
    const proof = existing ?? await options.verifyRuntime({ fresh: true });
    if (!exactProof(proof, providerId, role, options.runtimeRevision)) {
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
    const exact = exactProof(proof, providerId, role, options.runtimeRevision);
    const cleanupPending = pendingInstances.size > 0 ||
      [...sessions.values()].some((session) => session.cancelIntent && !session.cleaned);
    const catalogReady = exact && !!proof.catalogRevision && proof.modelOptions?.length > 0 &&
      proof.modelOptions.every((model) => model.id.startsWith(`${providerId}/`));
    // Observed evidence only: a discovery refusal on an exact proof, or the
    // runtime's credential boundary on an inexact one. Anything else is a gap.
    const authFailed = !cleanupPending && (exact ? discoveryAuthFailed : isCredentialFailure(proof.reason));
    const eligible = !cleanupPending && !authFailed && catalogReady;
    const status = eligible ? STATUS.READY : cleanupPending ? STATUS.CLEANUP_REQUIRED
      : authFailed ? STATUS.AUTH_FAILED : exact ? STATUS.MODEL_DISCOVERY_REQUIRED : STATUS.UNAVAILABLE;
    const reason = eligible ? null : cleanupPending ? "Pi prior child cleanup needs reconciliation"
      : authFailed ? (exact ? DISCOVERY_AUTH_REASON : credentialFailureReason(proof.reason))
        : boundedText(proof.reason, "Pi read-only role or model discovery is incomplete");
    return readinessShell(status, reason, {
      eligible, timedOut: false,
      installedVersion: proof.adapterVersion ?? null, installedCliVersion: proof.cliVersion ?? null,
      runtimeIdentityVerified: proof.runtimeIdentityVerified === true,
      confinementVerified: proof.confinementVerified === true,
      runtimeRevision: proof.runtimeRevision ?? null, catalogRevision: proof.catalogRevision ?? null,
      modelOptions: proof.modelOptions ?? [], modelDiscovery: proof.modelDiscovery ?? null });
  }

  // A held check is pending, not failed: it is neither an unavailable provider nor
  // a sign-in problem, and nothing from it is dispatchable.
  function pendingReadiness() {
    return readinessShell(STATUS.PENDING, PENDING_REASON);
  }

  let readinessObservation = null;
  let readinessProbe = null;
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
    if (targetMode === 'isolated-worktree') return { target: '/workspace' };
    if (targetMode === 'current-branch' && providerId === 'xai' && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ''))
      return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") throw new Error("Pi is not admitted for branch or worktree writes");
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

  async function openSession({ childId, sessionId: resumeSessionId = null, loadSessionId = null, priorChildId = null, projectRoot = null, targetMode, target, worktree = null,
    checkoutWriterProof = null, verifyCurrentCheckout = null, selection, onProgress, onOutputChunk, onPromptResponse, onAvailableCommands,
    parentTaskId = null, writerScopeAuthority = null, diagnostics = null, trustedHost = null, assignment = null }) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('Pi resume requires a prior sessionId');
    if (loadSessionId !== null && (typeof loadSessionId !== 'string' || !loadSessionId)) throw Error('Pi load requires a prior sessionId');
    if (resumeSessionId !== null && loadSessionId !== null) throw Error('Pi resume and load are mutually exclusive');
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (!await drainPendingInstances()) throw new Error("Pi prior unbound cleanup is unproven");
    const hostMode = trustedHost !== null;
    if (hostMode && !hostRoute) throw new Error("Pi trusted-host route is unavailable");
    const direct = targetMode === 'current-branch', writable = targetMode === 'isolated-worktree' || direct;
    const directValid = direct && target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function';
    const sandboxTarget = directValid || targetMode === 'isolated-worktree' &&
      worktree?.lifecycleState === 'active' && path.isAbsolute(worktree?.path ?? '') &&
      ["/workspace", worktree.path].includes(target) ? '/workspace' : !writable ? target : null;
    if (!['read-only', 'isolated-worktree', 'current-branch'].includes(targetMode) || sandboxTarget !== "/workspace" || sessions.has(childId))
      throw new Error("Pi child target or identity is invalid");
    const proof = await currentProof({ fresh: false });
    if (!exactProof(proof, providerId, role, options.runtimeRevision) || selection?.runtimeRevision !== proof.runtimeRevision ||
        selection?.catalogRevision !== proof.catalogRevision ||
        typeof selection?.modelId !== "string" || !selection.modelId.startsWith(`${providerId}/`) ||
        !proof.modelOptions?.some((model) => model.id === selection.modelId &&
          model.effortOptions.some((effort) => effort.id === selection.effortId))) {
      throw new Error("Pi runtime or selected catalog changed");
    }
    let instance, sessionCwd = sandboxTarget, hostAccess = null;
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
      instance = await witnessLaunch(options.createConfinedInstance)({ childId, ...(priorChildId ? { priorChildId } : {}), targetMode, worktree,
        projectRoot: targetMode === 'isolated-worktree' ? worktree?.path : projectRoot,
        ...(directValid ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        ...(writerScopeAuthority === null ? {} : { writerScopeAuthority }),
        ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        parentTaskId,
        target: sandboxTarget, modelId: selection.modelId, effortId: selection.effortId });
    }
    if (!instance?.transport || typeof instance.cleanup !== "function" ||
        (!hostMode && typeof instance.attestContainment !== "function")) {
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
        if (containment?.workspace !== (direct ? 'current-checkout' : writable ? 'isolated-worktree' : projectRoot ? "project-readonly" : "empty-readonly") || containment?.repositoryMounted !== (writable || projectRoot != null) ||
            containment?.tools !== (writable ? 'project-write' : projectRoot ? "project-read" : "denied") || containment?.directNetwork !== "unavailable") {
          throw new Error("Pi read-only containment changed before session creation");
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
        ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
        coreInstanceId: connectionId,
        hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume", "session.load"],
        promptRequestTimeoutMs: null, promptIdleTimeoutMs: null, promptToolIdleTimeoutMs: null,
        // Every tool call and update is its own evidence event, so the core's
        // 256-event default faulted long agentic turns and lost the session.
        maxEventsPerJob: 4096, compactDiagnosticEvents: true,
        onSessionUpdate(update, owner) {
          appendSessionUpdate(updates, { update, jobId: owner.jobId,
            at: new Date().toISOString() });
          // The session slash menu consumes published command lists; the
          // host catalog replaces the previous list for this session binding.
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
      sessions.set(childId, { childId, core, instance, runtimeRevision: proof.runtimeRevision, jobId: job.jobId, sessionId: job.sessionId,
        assignment: sessionAssignment, assignmentHolder,
        writerScopeController, hostAccess, usageArtifact,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        updates, outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES, active: null, settled: null, cancelIntent: false,
        cleanupPending: null, cleaned: false, lastCleanup: null,
        modelId: selection.modelId, effortId: selection.effortId,
        verificationStatus: proof.modelOptions.find((entry) => entry.id === selection.modelId)
          .effortOptions.find((entry) => entry.id === selection.effortId).verificationStatus });
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId,
        provider: providerId, model: selection.modelId,
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        ...(hostMode ? { accessMode: PI_TRUSTED_HOST_ACCESS_MODE, hostAccess: { ...hostAccess } } : {}),
        ...(writerScopeController === null ? {} : {
          writerScopeGeneration: writerScopeController.snapshot(),
          observeWriterScope: () => writerScopeController.observe(),
          releaseWriterScopeObservation: () => writerScopeController.releaseObservation(),
        }),
        verificationStatus: proof.modelOptions.find((entry) => entry.id === selection.modelId)
          .effortOptions.find((entry) => entry.id === selection.effortId).verificationStatus,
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
    const operation = (async () => {
      try {
        // Served proofs are fresh or at most 30s old; reuse the window instead of
        // re-verifying before every prompt. Revision gates below still compare
        // against this session's exact selection.
        const proof = await options.verifyRuntime();
        if (!exactProof(proof, providerId, role, session.runtimeRevision) || session.cancelIntent) throw new Error("Pi runtime changed or child cancelled before prompt");
        const observed = session.core.observe(jobId);
        if (!echoed(observed, "model", session.modelId) ||
            !echoed(observed, "thought_level", session.effortId))
          throw new Error("Pi model or effort changed before prompt");
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          if (session.cancelIntent) throw new Error("Pi child was cancelled before prompt");
        }
        session.instance.assertTargetCurrent?.();
        if (session.cancelIntent) throw new Error("Pi child was cancelled before prompt");
        const cursor = session.updates.length;
        if (typeof onLocalWrite === "function") session.instance.transport.onLocalWrite((event) => {
          Promise.resolve().then(() => onLocalWrite(event)).catch(() => {});
        });
        if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
        session.active = session.core.prompt(jobId, text);
        const terminal = await session.active;
        session.active = null;
        session.terminalObserved = true;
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
        // resolves the file and parses it, so the adapter never reads an
        // artifact and never imports the reader.
        if (session.usageArtifact) cost.usageArtifact = session.usageArtifact;
        // The adapter may release this run before the host persists the
        // result, so capture the artifact while the home still exists. The
        // host still resolves, parses and validates the bytes.
        if (cost.usageArtifact && typeof captureUsageArtifact === "function") {
          cost.usageCaptured = await captureUsageArtifact(cost.usageArtifact);
        }
        const terminalSummary = { outcome: terminal?.outcome ?? null,
          completeness: terminal?.completeness ?? null, admissible: terminal?.admissible === true, reason: terminal?.reason ?? null,
          stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
          ...(terminal?.failure ? { failure: terminal.failure } : {}),
          verificationStatus: session.verificationStatus };
        const originalTerminalJson = JSON.stringify(terminal);
        if (terminal?.outcome === "SUCCEEDED" && terminal?.completeness === "COMPLETE" &&
            terminal?.admissible === true) {
          const next = session.core.continueSession(jobId);
          session.jobId = next.jobId;
          session.updates.length = 0;
          const result = { turnComplete: true, sessionClosed: false, nextJobId: next.jobId, messages, terminalSummary, originalTerminalJson, ...cost };
          return result;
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
    finally { if (session.settled === settled) session.settled = null; }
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

  return Object.freeze({ kind: "pi", label: "Pi", resumeNeedsSessionHome: true, toolNetworkIsolation: true, readOnlyRole,
    trustedHost: hostRoute,
    trustedHostTargetModes: hostRoute ? [...PI_TRUSTED_HOST_TARGET_MODES] : [],
    readinessCheck, discoverModelOptions, resolveTarget, createSession, resumeSession: witnessResume(resumeSession), loadSession: witnessResume(loadSession), sendMessage, cancel, shutdown,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.runtimeRevision,
        installed: (await options.verifyRuntime())?.runtimeRevision ?? null } : null;
    },
    hasLiveChild: (childId) => sessions.has(childId) });
}

function exactRoutes(routes) {
  if (!Array.isArray(routes) || routes.length < 1 || routes.length > Object.keys(ROLES).length)
    throw new TypeError("Pi requires one or two provider routes");
  const seen = new Set();
  return routes.map((route) => {
    const providerId = route?.providerId;
    const role = ROLES[providerId];
    if (!role || seen.has(providerId) || route.runtime?.prerequisite?.providerId !== providerId ||
        route.runtime.prerequisite.roleId !== role.roleId ||
        !/^[0-9a-f]{64}$/.test(route.runtimeRevision ?? "")) {
      throw new TypeError("Pi route runtime or provider identity differs");
    }
    seen.add(providerId);
    return route;
  }).sort((left, right) => left.providerId.localeCompare(right.providerId));
}

export function piMultiRuntimeRevision(routes) {
  const exact = exactRoutes(routes);
  return createHash("sha256").update(JSON.stringify(exact.map((route) => ({
    providerId: route.providerId,
    authority: ROLES[route.providerId].authority,
    runtimeRevision: route.runtimeRevision,
  })))).digest("hex");
}

// One Pi agent with independently selected subscription providers.
// A model catalog is never permission to swap another route's credential or
// network authority; every child remains bound to its original provider.
export async function createPiMultiReadOnlyAdapter({ featureDir, routes, readinessDeadlineMs,
  createTrustedHostTransport = null, ownerHome = null } = {}) {
  const exact = exactRoutes(routes);
  const runtimeRevision = piMultiRuntimeRevision(exact);
  const deadlineMs = positiveDeadline(readinessDeadlineMs);
  const byProvider = new Map();
  const byChild = new Map();
  let draining = false;
  for (const route of exact) {
    const adapter = await createPiReadOnlyAdapter({ featureDir,
      providerId: route.providerId, runtimeRevision: route.runtimeRevision, readinessDeadlineMs: deadlineMs,
      verifyRuntime: route.runtime.verifyRuntime,
      createConfinedInstance: route.runtime.createConfinedInstance,
      probeModelOptions: route.runtime.probeModelOptions,
      shutdownRuntime: route.runtime.shutdown,
      createTrustedHostTransport,
      trustedHostRuntimeDescriptor: route.runtime.trustedHostRuntimeDescriptor,
      trustedHostPreflight: route.runtime.trustedHostPreflight,
      ...(ownerHome === null ? {} : { ownerHome }) });
    byProvider.set(route.providerId, adapter);
  }
  const readOnlyRole = Object.freeze({ roleId: "pi-multi-readonly-contributor" });
  const worktreeRole = Object.freeze({ agentKind: "pi", roleId: "pi-worktree-contributor" });

  async function readinessCheck(context) {
    if (draining) return { eligible: false, status: STATUS.SHUTTING_DOWN, writeState: WRITE_STATE.UNAVAILABLE,
      reason: "Pi ACP host is shutting down", modelOptions: [] };
    // Each route is bounded by its own deadline, so one held provider cannot
    // delay the others. Identity and confinement are judged per route: a token
    // nearing its expiry window drops that provider alone, named in routeGaps.
    const checkContext = { fresh: context?.fresh === true };
    const entries = await Promise.all(exact.map(async (route) => {
      let ready;
      try { ready = await byProvider.get(route.providerId).readinessCheck(checkContext); }
      catch { ready = readinessShell(STATUS.CHECK_FAILED, "Pi readiness check failed"); }
      return { providerId: route.providerId, expectedRevision: route.runtimeRevision, ready };
    }));
    return aggregatePiReadiness({ entries, runtimeRevision });
  }

  async function discoverModelOptions(options = {}) {
    if (draining) return { refreshed: false, reason: "Pi ACP host is shutting down" };
    const results = await Promise.all(exact.map(async (route) => {
      const outcome = await settleWithin(deadlineMs, () => byProvider.get(route.providerId).discoverModelOptions(options));
      if (outcome === TIMED_OUT) {
        return { refreshed: false, reason: PI_PENDING_DISCOVERY_REASON };
      }
      return "error" in outcome ? { refreshed: false } : outcome.value ?? { refreshed: false };
    }));
    return { refreshed: results.some((result) => result.refreshed === true),
      ...(results.every((result) => result.refreshed !== true)
        ? { reason: "No Pi provider returned a fresh ACP catalog" } : {}) };
  }

  async function createSession(request) {
    if (draining) throw new Error("Pi ACP host is shutting down");
    const modelId = request?.selection?.modelId;
    const providerId = typeof modelId === "string" ? modelId.split("/")[0] : null;
    const route = byProvider.get(providerId);
    if (!route || byChild.has(request?.childId))
      throw new Error("Pi child or provider route is unavailable");
    let scoped = await route.readinessCheck();
    let rediscovered = false;
    // The host can retain a one-day catalog while this route's metadata lease
    // is ten minutes. Refresh metadata before a new child, never its login.
    // The route verifier checks current source/auth/confinement before probing.
    if (request.selection.runtimeRevision === runtimeRevision &&
        !scoped.eligible && scoped.status === STATUS.MODEL_DISCOVERY_REQUIRED &&
        scoped.runtimeIdentityVerified === true && scoped.confinementVerified === true) {
      const outcome = await settleWithin(deadlineMs, () => route.discoverModelOptions());
      rediscovered = outcome !== TIMED_OUT && !("error" in outcome) && outcome.value?.refreshed === true;
      scoped = await route.readinessCheck();
    }
    // A pending check or an observed credential failure has its own wording:
    // neither means the provider is missing, and no sign-in is assumed.
    if (scoped.status === STATUS.PENDING) {
      throw new Error("Pi selected provider check has not finished; retry after it completes");
    }
    if (scoped.status === STATUS.AUTH_FAILED) throw new Error("Pi selected provider credential is not ready");
    const combined = await readinessCheck();
    if (!combined.eligible || request.selection.runtimeRevision !== combined.runtimeRevision ||
        (!rediscovered && request.selection.catalogRevision !== combined.catalogRevision) ||
        !combined.modelOptions.some((model) => model.id === modelId &&
          model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw new Error("Pi selected provider, model, effort, or catalog changed before session creation");
    }
    if (!scoped.eligible) throw new Error("Pi selected provider route is no longer available");
    const created = await route.createSession({ ...request, selection: {
      ...request.selection, runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision,
    } });
    byChild.set(request.childId, route);
    return created;
  }

  async function scopedRouteFor(request) {
    const modelId = request?.selection?.modelId;
    const providerId = typeof modelId === "string" ? modelId.split("/")[0] : null;
    const route = byProvider.get(providerId);
    if (!route || byChild.has(request?.childId))
      throw new Error("Pi child or provider route is unavailable");
    let scoped = await route.readinessCheck();
    let rediscovered = false;
    if (request.selection.runtimeRevision === runtimeRevision &&
        !scoped.eligible && scoped.status === STATUS.MODEL_DISCOVERY_REQUIRED &&
        scoped.runtimeIdentityVerified === true && scoped.confinementVerified === true) {
      const outcome = await settleWithin(deadlineMs, () => route.discoverModelOptions());
      rediscovered = outcome !== TIMED_OUT && !("error" in outcome) && outcome.value?.refreshed === true;
      scoped = await route.readinessCheck();
    }
    if (scoped.status === STATUS.PENDING) {
      throw new Error("Pi selected provider check has not finished; retry after it completes");
    }
    if (scoped.status === STATUS.AUTH_FAILED) throw new Error("Pi selected provider credential is not ready");
    const combined = await readinessCheck();
    if (!combined.eligible || request.selection.runtimeRevision !== combined.runtimeRevision ||
        (!rediscovered && request.selection.catalogRevision !== combined.catalogRevision) ||
        !combined.modelOptions.some((model) => model.id === modelId &&
          model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw new Error("Pi selected provider, model, effort, or catalog changed before session creation");
    }
    if (!scoped.eligible) throw new Error("Pi selected provider route is no longer available");
    return { route, scoped };
  }

  async function resumeSession(request) {
    if (typeof request?.sessionId !== 'string' || !request.sessionId) throw Error('Pi resume requires a prior sessionId');
    if (draining) throw new Error("Pi ACP host is shutting down");
    const { route, scoped } = await scopedRouteFor(request);
    const useLoad = typeof route.resumeSession !== 'function' || route.resumeSession === undefined;
    const created = useLoad
      ? await route.loadSession({ ...request, selection: {
          ...request.selection, runtimeRevision: scoped.runtimeRevision,
          catalogRevision: scoped.catalogRevision,
        } })
      : await route.resumeSession({ ...request, selection: {
          ...request.selection, runtimeRevision: scoped.runtimeRevision,
          catalogRevision: scoped.catalogRevision,
        } });
    byChild.set(request.childId, route);
    return created;
  }

  async function loadSession(request) {
    if (typeof request?.sessionId !== 'string' || !request.sessionId) throw Error('Pi load requires a prior sessionId');
    if (draining) throw new Error("Pi ACP host is shutting down");
    const { route, scoped } = await scopedRouteFor(request);
    const created = await route.loadSession({ ...request, selection: {
      ...request.selection, runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision,
    } });
    byChild.set(request.childId, route);
    return created;
  }

  async function sendMessage(request) {
    const route = byChild.get(request?.childId);
    if (!route) throw new Error("Pi child has no exact live provider route");
    try {
      const result = await route.sendMessage(request);
      if (result.sessionClosed === true) byChild.delete(request.childId);
      return result;
    } catch (error) {
      if (!route.hasLiveChild(request.childId)) byChild.delete(request.childId);
      throw error;
    }
  }

  async function cancel(request) {
    const route = byChild.get(request?.childId);
    if (!route) return { cancelled: false, reconciled: false,
      jobId: request?.jobId, descendants: [] };
    const result = await route.cancel(request);
    if (result.reconciled === true || !route.hasLiveChild(request.childId))
      byChild.delete(request.childId);
    return result;
  }

  async function shutdown() {
    draining = true;
    const outcomes = await Promise.all([...byProvider.values()].map((adapter) => adapter.shutdown()));
    const cleanedChildIds = outcomes.flatMap((result) => result.cleanedChildIds ?? []);
    for (const childId of cleanedChildIds) byChild.delete(childId);
    return { confirmedEmpty: outcomes.every((result) => result.confirmedEmpty === true) && byChild.size === 0,
      ownedProcessesConfirmedEmpty: outcomes.every((result) => result.confirmedEmpty === true ||
        result.ownedProcessesConfirmedEmpty === true),
      cleanedChildIds, remainingChildIds: [...new Set([...byChild.keys(), ...outcomes.flatMap(result => result.remainingChildIds ?? [])])],
      pendingInstances: outcomes.reduce((total, result) => total + (result.pendingInstances ?? 0), 0) };
  }

  const hostRoute = [...byProvider.values()].every(adapter => adapter.trustedHost === true);
  return Object.freeze({ kind: "pi", label: "Pi", resumeNeedsSessionHome: true, toolNetworkIsolation: true, readOnlyRole, worktreeRole,
    trustedHost: hostRoute, trustedHostTargetModes: hostRoute ? [...PI_TRUSTED_HOST_TARGET_MODES] : [],
    readinessCheck, readinessSnapshot: () => readinessObservation, discoverModelOptions,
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

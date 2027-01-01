import { PI_API_KEY_PROVIDERS } from "./host-pi-api-key-providers.mjs";
import { setTimeout as wait } from "node:timers/promises";
// ACP child-task host runtime entry (Electron main process).
//
// Staged outside the ASAR at `.codex-linux/features/acp-task-ui/host-runtime.mjs`.
// The main-bundle route loader imports exactly this file; everything below is
// host-side only and performs no provider call.
//
// It wires two staged siblings in the same directory:
//   * `child-task-store.mjs`      - the separately owned passive record store,
//                                    staged as the single canonical copy. This
//                                    file never reimplements it.
//   * `host-child-task-service.mjs` - the gates and adapter seam.
//
// If either sibling is missing the runtime fails closed: every route answers
// with an error and no child task is created, continued, or claimed.

import { fileURLToPath, pathToFileURL } from "node:url";
import { appendFile, lstat, mkdir, open, readFile, realpath, rename, stat } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { promisify } from 'node:util';
import { catalogSelectionRefused } from './host-catalog-lease.mjs';
import { createPlanApprovalStore } from './host-plan-approval-store.mjs';
import { readRoutePausePolicy } from './host-route-pause-policy.mjs';
import { claudeRefreshDiagnostic, recordRouteTiming, recordTrustedHostRouteCheck } from './host-route-timing.mjs';
import { ACP_AGENT_KINDS, readProjectAgentSettings } from './host-agent-config.mjs';
import { resolveSystemExecutable } from './host-system-runtime.mjs';
import { createConfiguredTrustedHostRoutes, readTrustedHostConfig } from './host-trusted-host-config.mjs';
import { assertTrustedWorkspaceIdentity, attestIsolatedWorkspaceClaim, createTrustedHostActiveRegistry, createTrustedHostRoutes, trustedHostBrowserAccess } from './host-trusted-host-access.mjs';
import { registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { createTrustedHostScopeManager, isTrustedHostScopeReceipt } from './host-trusted-host-scopes.mjs';
import { createCouncilStartupTiming } from './host-startup-timing.mjs';
import { loadStagedMemoryReader } from './host-memory-access.mjs';
import { createProductionCouncil } from './host-council-production.mjs';
import { createProductionCouncilRoutes } from './host-council-production-routes.mjs';
import { hasDurableResume } from './child-task-store.mjs';

function canConfirmTrustedHostScopeRetired(registry, childId, proof, { allowUnbound = false, brokerCleanupConfirmed = false } = {}) {
  if (!isTrustedHostScopeReceipt(proof) || proof.childId !== childId ||
      (!proof.bindingDigest && !allowUnbound) || proof.scopeEmpty !== true)
    return false;
  const entry = registry.list().find(item => item.sessionId === childId);
  return !entry || (entry.state === 'cleanup-unconfirmed' &&
    (entry.settledReason !== 'broker-cleanup-unconfirmed' || brokerCleanupConfirmed === true));
}

// The host receives the folder approval as `true`, or, only when the caller
// asks for it with `wantGeneration: true`, a well-formed sha256 generation.
// Anything else is refused, so a truthy non-digest value never approves.
export function planFolderApprovalForHost(check) {
  return (params, folder) => {
    if (typeof check !== "function") return false;
    const approved = check(params, folder);
    if (approved === true) return true;
    return folder?.wantGeneration === true && typeof approved === "string" &&
      /^sha256:[a-f0-9]{64}$/.test(approved) ? approved : false;
  };
}

export function confirmTrustedHostScopeRetired(registry, childId, proof, settings) {
  if (!canConfirmTrustedHostScopeRetired(registry, childId, proof, settings)) return false;
  return !registry.list().some(item => item.sessionId === childId) || registry.resolveUnconfirmed(childId).ok === true;
}

export async function retryTrustedHostMcpStartupCleanup({ registry, scopes, childId, retryCleanup } = {}) {
  if (typeof retryCleanup !== 'function' || !scopes) return false;
  try {
    if (await retryCleanup() !== true) return false;
    const proof = await scopes.recoverOwned(childId) ?? await scopes.recover(childId);
    return confirmTrustedHostScopeRetired(registry, childId, proof,
      { allowUnbound: true, brokerCleanupConfirmed: true });
  } catch { return false; }
}

const STORE_MODULE = "child-task-store-v2.mjs";
// Providers whose desktop CLI usage the grant-gated native
// acp_check_provider_usage tool may read. Keep in step with that tool's
// agent_kind enum and the renderer usage route.
export const CODEX_PROVIDER_USAGE_KINDS = Object.freeze(['claude-code', 'agy', 'muse', 'grok-build', 'mcode']);
// These adapters implement checkout-bound native execution. The host checks
// the actual checkout and the owner's selected mode at dispatch time.
const CURRENT_CHECKOUT_SOURCE_KINDS = new Set(['agy', 'claude-code', 'codex-acp', 'deepseek',
  'grok-build', 'mcode', 'mimo', 'muse', 'opencode', 'pi', 'qwen-code']);
export function currentCheckoutSourceCapability(kind) {
  return CURRENT_CHECKOUT_SOURCE_KINDS.has(kind) ? Object.freeze({
    roleId: 'current-checkout-source-capability',
  }) : null;
}
export async function verifySystemTrustedHostSelection(selection, runtime, kind) {
  const name = kind === 'codex-acp' ? 'codex' : kind === 'claude-code' ? 'claude' :
    kind === 'grok-build' ? 'grok' : kind === 'agy' ? 'agy' : null;
  const selected = selection?.snapshot?.();
  if (!name || !selected || selected.agentKind !== kind || typeof runtime?.trustedHostRuntimeDescriptor !== 'function')
    return { ok: false, reason: `${name ?? 'agent'}-runtime-identity-unavailable` };
  let observed;
  try { observed = await runtime.trustedHostRuntimeDescriptor({ fresh: false }); }
  catch { return { ok: false, reason: `${name}-runtime-identity-unavailable` }; }
  if (!observed?.ok || observed.descriptor?.runtimeDigest !== selected.runtimeDigest)
    return { ok: false, reason: `${name}-runtime-changed-refresh-routes` };
  return { ok: true };
}
export const verifyCodexTrustedHostSelection = (selection, runtime) =>
  verifySystemTrustedHostSelection(selection, runtime, 'codex-acp');

// The composer Send waits on the grant's trusted-host route refresh. The
// renderer abandons a preparation once its own budget expires, so the host has
// to settle inside a smaller window of its own. This bound is well under the
// renderer's council budget and comfortably over a legitimate runtime probe.
export const TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS = 20_000;

// A user-visible caller gets a bounded refresh. The bound covers the whole
// refresh, so a runtime probe that never answers fails the caller with its own
// reason instead of holding the composer Send open until the renderer
// abandons the preparation. The refresh itself keeps running: the generation
// guard rejects a late registration, so a superseded answer cannot bind a
// route.
export async function boundedTrustedHostRouteRefresh(refresh, deadlineMs, onTimeout = null) {
  let timer;
  let timedOut = false;
  try {
    const result = await Promise.race([
      Promise.resolve().then(refresh),
      new Promise(resolve => {
        timer = setTimeout(() => { timedOut = true; resolve({ ok: false, timedOut: true,
          reason: 'trusted-host runtime check did not settle' }); }, deadlineMs);
        timer.unref?.();
      }),
    ]);
    if (timedOut && typeof onTimeout === 'function') {
      try { onTimeout(); } catch { /* Diagnostics are advisory. */ }
    }
    return result;
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally { clearTimeout(timer); }
}

// What a dispatch learns from a route check. The bound above reports a thrown
// probe as a failed one, so callers must repeat failures rather than wait for a
// throw. A check that ran out of time is marked: repeating it would join the
// same unanswered probe and hold the caller for a second full window.
export function modelRouteRefreshOutcome(result, revision) {
  return { ok: result?.ok === true, revision, ...(result?.timedOut === true ? { timedOut: true } : {}) };
}

// Waiting for an older flight is bounded by the window the caller can afford.
// The flight itself keeps running, but the caller stops waiting for it and
// starts its own attempt instead, so a probe that never answers cannot hold a
// caller open indefinitely. Without a bound the wait is unbounded.
function boundedFlightWait(promise, deadlineMs) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0) {
    return Promise.resolve(promise).then(() => true, () => true);
  }
  return new Promise(resolve => {
    let done = false;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish(false), deadlineMs);
    timer.unref?.();
    Promise.resolve(promise).then(() => finish(true), () => finish(true));
  });
}

// An explicit refresh of a trusted-host route waits for the flight that is
// already running and then starts one fresh attempt. Callers that arrive
// while the same flight runs share that attempt, so a refresh never probes
// the runtime twice and never waits for a flight it did not ask for.
//
// The wait for the older flight is bounded when the caller names a deadline.
// A caller on a user-visible path passes one, so a runtime probe that never
// answers fails that caller with its own reason instead of stalling it.
function createTrustedHostRouteRefreshFollowUps() {
  const followUps = new Map();
  return function followUp(kind, running, start, { deadlineMs = null } = {}) {
    // Key the attempt on the flight, not only the kind. A start() that
    // re-enters with a different flight must not be handed this attempt,
    // or the attempt waits on itself and that kind never refreshes.
    let flights = followUps.get(kind);
    if (!flights) {
      flights = new Map();
      followUps.set(kind, flights);
    }
    const pending = flights.get(running);
    if (pending) return pending;
    const attempt = (async () => {
      // Recheck after the older attempt settles, unless the caller's own
      // deadline expires first. The older flight is superseded by the
      // generation guard, so its late answer cannot register a route. If the
      // wait itself timed out, the caller is already gone: starting a new
      // attempt would spawn another stuck probe with no waiter, so fail
      // without starting it.
      const settled = await boundedFlightWait(running.promise, deadlineMs);
      if (!settled) return { ok: false, reason: 'trusted-host runtime check did not settle' };
      return start();
    })();
    flights.set(running, attempt);
    attempt.catch(() => {}).finally(() => {
      if (flights.get(running) === attempt) flights.delete(running);
      if (flights.size === 0 && followUps.get(kind) === flights) followUps.delete(kind);
    });
    return attempt;
  };
}

// Refreshing discovery after an installed CLI or adapter changes must also
// refresh its separately pinned trusted-host route. Existing selections keep
// their old binding; only a subsequent selection can use the replacement.
export async function refreshHarnessTrustedHostRuntimeRoute({ kind, runtime, routes, mayRegister, onStage, fresh = false } = {}) {
  const claudeFailure = (stage, reason) => {
    const verificationFailure = claudeRefreshDiagnostic(stage, reason);
    return { ok: false, reason: verificationFailure.reason, verificationFailure };
  };
  const isClaude = kind === 'claude-code';
  onStage?.('descriptor');
  if (typeof runtime?.trustedHostRuntimeDescriptor !== 'function') {
    return isClaude ? claudeFailure('descriptor', 'runtime-unavailable') : { ok: false, reason: 'runtime-unavailable' };
  }
  let result;
  try {
    result = await runtime.trustedHostRuntimeDescriptor({ fresh: fresh === true });
  } catch (error) {
    if (!isClaude) throw error;
    return claudeFailure('descriptor', 'proof-failed');
  }
  if (isClaude) {
    if (!result?.ok) {
      const failure = result?.verificationFailure;
      return claudeFailure(failure?.stage ?? 'descriptor', failure?.reason ?? 'proof-failed');
    }
    if (result.descriptor?.agentKind !== kind) return claudeFailure('descriptor', 'runtime-identity-changed');
    if (typeof mayRegister === 'function' && !mayRegister()) return claudeFailure('registration', 'route-retired');
  } else if (!result?.ok || result.descriptor?.agentKind !== kind ||
      (typeof mayRegister === 'function' && !mayRegister())) {
    return { ok: false, reason: 'runtime-unavailable' };
  }
  const existing = routes.list().find(route => route.kind === kind && route.routeId === `${kind}-trusted-host`);
  if (kind !== 'deepseek' && existing?.launchReady === true &&
      existing.runtimeDigest === result.descriptor.runtimeDigest) return { ok: true, state: 'ready', route: existing };
  onStage?.('registration');
  if (!isClaude) return registerTrustedHostRuntimeRoute({ routes, descriptor: result.descriptor,
    replaceExisting: existing !== undefined, mayRegister });
  try {
    const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: result.descriptor,
      replaceExisting: existing !== undefined, mayRegister });
    if (registered.ok) return registered;
    switch (registered.reason) {
      case 'registration-retired': return claudeFailure('registration', 'route-retired');
      case 'runtime-was-altered': return claudeFailure('registration', 'runtime-identity-changed');
      case 'descriptor-not-host-minted': return claudeFailure('registration', 'proof-failed');
      case 'route-registry-unavailable':
      case 'route-registration-refused': return claudeFailure('registration', 'route-registration-refused');
      default: return claudeFailure('registration', 'executable-refused');
    }
  } catch {
    return claudeFailure('registration', 'route-registration-refused');
  }
}

const CLAUDE_REFRESH_STAGE_LABELS = {
  installation: 'system installation', settings: 'local settings', credential: 'local credentials',
  source: 'adapter source integrity', confinement: 'sandbox confinement', auth: 'sandboxed sign-in',
  descriptor: 'runtime identity', registration: 'route registration', 'grant-refresh': 'grant preparation',
};
const CLAUDE_REFRESH_REASON_LABELS = {
  deadline: 'the refresh exceeded the Send deadline',
  timeout: 'the verification command timed out',
  'transient-execution': 'the verification command was temporarily unavailable',
  'execution-failed': 'the verification command failed',
  'not-signed-in': 'Claude is not signed in inside the sandbox',
  'invalid-response': 'verification returned an unexpected response',
  'proof-failed': 'the required proof could not be established',
  'runtime-unavailable': 'the runtime is unavailable',
  'runtime-identity-changed': 'the verified runtime identity changed',
  'route-retired': 'the refresh was superseded or the host is closing',
  'route-registration-refused': 'the host refused route registration',
  'executable-refused': 'the executable failed trusted-host verification',
};

export async function prepareClaudeTrustedHostRefresh({ refresh, getStage, rootDir,
  deadlineMs = TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS } = {}) {
  const started = performance.now();
  let timedOutAt = null;
  const result = await boundedTrustedHostRouteRefresh(refresh, deadlineMs, () => {
    timedOutAt = getStage?.() ?? 'grant-refresh';
  });
  const failure = result?.verificationFailure;
  const diagnostic = result?.ok === true ? null
    : claudeRefreshDiagnostic(timedOutAt ?? failure?.stage, timedOutAt ? 'deadline' : failure?.reason);
  if (rootDir) recordRouteTiming(rootDir, 'claude-trusted-host', 'grant-refresh', performance.now() - started,
    { reason: diagnostic?.reason ?? 'completed', failedStage: diagnostic?.stage });
  if (!diagnostic) return null;
  return {
    ok: false,
    code: 'claude_trusted_host_refresh_failed',
    error: `Claude trusted-host runtime could not be refreshed during ${CLAUDE_REFRESH_STAGE_LABELS[diagnostic.stage]}: ${CLAUDE_REFRESH_REASON_LABELS[diagnostic.reason] ?? CLAUDE_REFRESH_REASON_LABELS['proof-failed']}.`,
    verificationFailure: diagnostic,
  };
}

const DEEPSEEK_TRUSTED_HOST_ROUTE_IDS = ['deepseek-trusted-host', 'deepseek-teamwork-trusted-host'];

export function createDeepSeekTrustedHostRouteRefresh({ routes, getRuntime, onSettled = () => {},
  deadlineMs = TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS }) {
  const observations = new Map();

  async function refresh(teamworkModes = [false, true], { fresh = false } = {}) {
    const wantFresh = fresh === true;
    let runtime = getRuntime();
    if (typeof runtime?.trustedHostRuntimeDescriptors !== 'function') return { ok: false };
    if (wantFresh) {
      // Wait for an active cold probe on the same runtime before requesting
      // fresh descriptors, rather than coalescing onto cached startup state.
      const pendingCold = teamworkModes.map(mode => observations.get(mode))
        .filter(observation => observation?.runtime === runtime && observation.result === null &&
          observation.fresh !== true);
      if (pendingCold.length > 0) await Promise.allSettled(pendingCold.map(observation => observation.promise));
      runtime = getRuntime();
      if (typeof runtime?.trustedHostRuntimeDescriptors !== 'function') return { ok: false };
    }
    const missing = teamworkModes.filter(mode => {
      const observation = observations.get(mode);
      return observation?.runtime !== runtime || observation?.result !== null ||
        (wantFresh && observation?.fresh !== true);
    });
    if (missing.length > 0) {
      const probeRuntime = runtime;
      const batch = Promise.resolve().then(() =>
        probeRuntime.trustedHostRuntimeDescriptors({ fresh: wantFresh, teamworkModes: missing }));
      for (const mode of missing) {
        const observation = { runtime: probeRuntime, result: null, promise: null, fresh: wantFresh };
        const mayRegister = () => getRuntime() === probeRuntime && observations.get(mode) === observation;
        observation.promise = batch.then(descriptors => {
          const result = descriptors.get(mode);
          if (mayRegister() && result?.ok === false && result.code === 'deepseek_dependency_verifier_stopping')
            return { ok: false, reason: 'the prior dependency verifier has not exited', code: result.code };
          if (!mayRegister() || result?.ok !== true || result.descriptor?.agentKind !== 'deepseek')
            return { ok: false, reason: 'runtime-unavailable' };
          observation.launchDigest = result.launchDigest;
          return registerTrustedHostRuntimeRoute({ routes, descriptor: result.descriptor,
            routeId: DEEPSEEK_TRUSTED_HOST_ROUTE_IDS[Number(mode)], replaceExisting: true,
            mayRegister: () => mayRegister() && observation.launchDigest === probeRuntime.trustedHostLaunchDigest });
        }).catch(() => ({ ok: false, reason: 'runtime-unavailable' })).then(result => {
          observation.result = result;
          if (mayRegister()) onSettled(result);
          return result;
        });
        observations.set(mode, observation);
      }
    }
    const results = await Promise.all(teamworkModes.map(mode => observations.get(mode).promise));
    return results.find(result => !result.ok) ?? { ok: true };
  }

  async function prepareGrant(params) {
    const selections = Array.isArray(params?.trustedHosts) ? params.trustedHosts
      .filter(entry => entry?.agentKind === 'deepseek') : [];
    if (params?.trustedHost != null && Array.isArray(params.agentKinds) &&
        params.agentKinds.length === 1 && params.agentKinds[0] === 'deepseek')
      selections.push(params.trustedHost);
    const runtime = getRuntime();
    const modes = [false, true].filter(mode => {
      const id = DEEPSEEK_TRUSTED_HOST_ROUTE_IDS[Number(mode)];
      return selections.some(entry => entry.accessMode === 'trusted-full-host' && entry.routeId === id);
    });
    const routeReady = mode => {
      const observation = observations.get(mode);
      // Launch re-observes the dependency closure. Drift makes the registered
      // observation stale even while the runtime and route objects are unchanged.
      return observation?.runtime === runtime && observation?.result?.ok === true &&
        observation.launchDigest === runtime.trustedHostLaunchDigest &&
        observation.result.route === routes.get(DEEPSEEK_TRUSTED_HOST_ROUTE_IDS[Number(mode)]);
    };
    if (modes.length > 0) await runtime?.recheckTrustedHostProfile?.();
    const needsRefresh = modes.filter(mode => !routeReady(mode));
    if (!needsRefresh.length) return null;

    if (typeof runtime?.trustedHostRuntimeDescriptors !== 'function')
      return { ok: false, code: 'trusted_host_runtime_unavailable', error: 'DeepSeek trusted-host runtime is unavailable' };
    // The composer keeps the original Send pending. This waiter cannot create
    // an intent, submit the prompt, or attach a late submission to the flight.
    let timedOut = false;
    const result = await boundedTrustedHostRouteRefresh(() => refresh(needsRefresh), deadlineMs,
      () => { timedOut = true; });
    if (result.ok === true && getRuntime() === runtime && modes.every(routeReady)) return null;
    if (result.code === 'deepseek_dependency_verifier_stopping')
      return { ok: false, code: result.code,
        error: 'The DeepSeek dependency verifier is stopping. Retry Send after it exits. If it stays stuck, restart the Desktop app.' };
    return timedOut
      ? { ok: false, code: 'trusted_host_verification_pending',
        error: 'DeepSeek trusted-host verification is still running. Retry Send when the route is ready.' }
      : { ok: false, code: 'trusted_host_verification_failed',
        error: 'DeepSeek trusted-host runtime could not be refreshed. Check the route and retry Send.' };
  }

  return { refresh, prepareGrant };
}

export function currentCheckoutOriginProof({ agentKind, checkout, selection } = {}) {
  if (!CURRENT_CHECKOUT_SOURCE_KINDS.has(agentKind) || !path.isAbsolute(checkout?.checkoutRoot ?? '') ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(checkout?.head ?? '') ||
      typeof selection?.modelId !== 'string' || !selection.modelId ||
      typeof selection?.effortId !== 'string' || !selection.effortId)
    throw Error('CURRENT_CHECKOUT_ORIGIN_INVALID');
  return { verified: true, checkoutPath: checkout.checkoutRoot, headCommit: checkout.head,
    writerId: createHash('sha256').update(JSON.stringify([agentKind, selection.modelId, selection.effortId])).digest('hex') };
}
// Grant-lifecycle diagnostics live beside the child-task records. Each line
// records identifiers or host-bound default scope, never prompt or credential
// contents. Rotate once at 1 MiB so the file cannot grow without bound.
const GRANT_DIAGNOSTICS_FILE = "grant-diagnostics.jsonl";
const GRANT_DIAGNOSTICS_MAX_BYTES = 1024 * 1024;

export function createGrantDiagnosticsSink(filePath, { maxBytes = GRANT_DIAGNOSTICS_MAX_BYTES } = {}) {
  let queue = Promise.resolve();
  return function record(event) {
    if (event === null || typeof event !== "object") return;
    let line;
    try { line = JSON.stringify(event) + "\n"; } catch { return; }
    if (line.length > 8 * 1024) return;
    queue = queue.then(async () => {
      await mkdir(path.dirname(filePath), { recursive: true });
      let size = 0;
      try { size = (await stat(filePath)).size; } catch { size = 0; }
      if (size + line.length > maxBytes) await rename(filePath, filePath + ".1");
      await appendFile(filePath, line, { mode: 0o600 });
    }).catch(() => { /* diagnostics never block or fail a grant */ });
    return queue;
  };
}
const CLAUDE_CANDIDATE_MODULE = "host-claude-candidate.mjs";
const CLAUDE_RUNTIME_MODULE = "host-claude-runtime.mjs";
const CLAUDE_ADAPTER_MODULE = "host-claude-adapter.mjs";
const CREDENTIAL_EXPIRY_MODULE = "host-credential-expiry.mjs";
const OPENCODE_RUNTIME_MODULE = "host-opencode-runtime.mjs";
const OPENCODE_ADAPTER_MODULE = "host-opencode-adapter.mjs";
const OPENCODE_OAUTH_RUNTIME_MODULE = "host-opencode-oauth-runtime.mjs";
const OPENCODE_EXTENDED_ADAPTER_MODULE = "host-opencode-extended-adapter.mjs";
const GROK_RUNTIME_MODULE = "host-grok-runtime.mjs";
const GROK_ADAPTER_MODULE = "host-grok-adapter.mjs";
const AGY_RUNTIME_MODULE = "host-agy-runtime.mjs";
const AGY_ADAPTER_MODULE = "host-agy-adapter.mjs";
const CODEX_RUNTIME_MODULE = "host-codex-runtime.mjs";
const CODEX_ADAPTER_MODULE = "host-codex-adapter.mjs";
export const OPENCODE_OAUTH_ROUTES = Object.freeze([
  Object.freeze({ providerId: "opencode", authority: "opencode.ai:443" }),
  Object.freeze({ providerId: "xai", authority: "api.x.ai:443" }),
  Object.freeze({ providerId: "openai", authority: "chatgpt.com:443" }),
]);
const PI_RUNTIME_MODULE = "host-pi-runtime.mjs";
const PI_ADAPTER_MODULE = "host-pi-adapter.mjs";
const MUSE_RUNTIME_MODULE = "host-muse-runtime.mjs";
const MUSE_ADAPTER_MODULE = "host-muse-adapter.mjs";
const VIBE_RUNTIME_MODULE = "host-vibe-runtime.mjs";
const VIBE_ADAPTER_MODULE = "host-vibe-adapter.mjs";
const PI_API_KEY_RUNTIME_MODULE = "host-pi-api-key-runtime.mjs";
const PI_API_KEY_ADAPTER_MODULE = "host-pi-api-key-adapter.mjs";
const PI_ROUTES = Object.freeze([
  Object.freeze({ providerId: "xai", roleId: "pi-104-xai-readonly-contributor",
    enabled: false, auth: "xai-oauth", authority: "api.x.ai:443" }),
  Object.freeze({ providerId: "meta", roleId: "pi-104-meta-readonly-contributor",
    enabled: false, auth: "meta-oauth", authority: "api.meta.ai:443" }),
]);
// Keep disabled provider routes for an explicit owner re-enable.
// Runtime startup, refresh and auth optics all consume these same flags.
export function acpProviderRoutes(kind, { includeDisabled = false } = {}) {
  const routes = kind === "opencode" ? OPENCODE_OAUTH_ROUTES : kind === "pi" ? PI_ROUTES : [];
  return routes.filter(route => includeDisabled || route.enabled !== false);
}
export function disabledAcpProviderIds(kind) {
  const disabled = acpProviderRoutes(kind, { includeDisabled: true }).filter(route => route.enabled === false)
    .map(route => route.providerId);
  // Retired OpenAI routes can leave credentials behind in either harness.
  return kind === "pi" ? [...disabled, "openai"] : disabled;
}
const PI_API_KEY_ROUTES = PI_API_KEY_PROVIDERS;
const DISABLED_CANDIDATES = Object.freeze([
  { kind: "mcode", label: "MiniMax Code", module: "host-mcode-candidate.mjs", describe: "describeMcodeCandidate" },
  { kind: "qwen-code", label: "Qwen Code", module: "host-qwen-candidate.mjs", describe: "describeQwenCandidate" },
  { kind: "codex-acp", label: "Codex CLI", module: "host-codex-candidate.mjs",
    describe: "describeCodexCandidate" },
  { kind: "opencode", label: "OpenCode", module: "host-opencode-candidate.mjs",
    describe: "describeOpenCodeCandidate" },
  { kind: "grok-build", label: "Grok Build", module: "host-grok-candidate.mjs",
    describe: "describeGrokCandidate" },
  { kind: "pi", label: "Pi", module: "host-pi-candidate.mjs",
    describe: "describePiCandidate" },
  { kind: "muse", label: "Muse", module: "host-muse-candidate.mjs",
    describe: "describeMuseCandidate" },
  { kind: "agy", label: "Antigravity CLI", module: "host-agy-candidate.mjs",
    describe: "describeAgyCandidate" },
  { kind: "deepseek", label: "DeepSeek Harness", module: "host-deepseek-candidate.mjs",
    describe: "describeDeepSeekCandidate" },
  { kind: "mimo", label: "MiMo Code", module: "host-mimo-candidate.mjs",
    describe: "describeMimoCandidate" },
  // Vibe ACP is a distinct harness from the `mistral` Desktop model provider.
  // Discovery uses the user's system-installed Vibe executable.
  { kind: "vibe", label: "Mistral Vibe", module: "host-vibe-candidate.mjs",
    describe: "describeVibeCandidate" },
]);
const STATE_SUBDIR = path.join("codex-desktop", "acp-child-tasks");
// Desktop never starts Google OAuth. The owner runs the confined Connect
// action from a terminal. Runtime readiness is checked locally afterward.
const AGY_CONNECT_UNAVAILABLE = "AGY Connect is an owner terminal action: run scripts/acp/agy-owner-connect.mjs to sign in";
const AGY_CONNECT_ADMITTED = "AGY is ready; rerun the owner Connect action if its credential expires";
export function parseOpenCodeCliModelIds(output) {
  if (typeof output !== "string" || output.length > 128 * 1024) {
    throw new Error("OpenCode returned an invalid or oversized model listing");
  }
  const ids = new Set();
  for (const line of output.split(/\r?\n/)) {
    const id = line.trim();
    if (!id || !/^[A-Za-z0-9._~:/-]+$/.test(id) || !id.includes("/") ||
        id.split("/").some((segment) => !segment || segment === "." || segment === "..")) continue;
    ids.add(id);
  }
  if (ids.size === 0 || ids.size > 512) throw new Error("OpenCode returned an empty or oversized model listing");
  return { models: [...ids].sort((a, b) => a.localeCompare(b, "en"))
    .map((id) => ({ id, label: id })), observedAt: new Date().toISOString() };
}

// Each configured provider gets one advertised model to open its ACP
// catalog. The authority comes from current discovery, never a static map.
export function openCodeBootstrapRoutes(models, providerRoutes = null) {
  const authorities = new Map();
  if (Array.isArray(providerRoutes)) {
    for (const entry of providerRoutes) {
      const provider = entry?.id ?? entry?.providerId ?? entry?.provider;
      const modelProvider = typeof entry?.modelId === "string" ? entry.modelId.split("/")[0] : null;
      const id = typeof provider === "string" ? provider : modelProvider;
      if (typeof id === "string" && typeof entry?.authority === "string")
        authorities.set(id, entry.authority);
    }
  } else if (providerRoutes && typeof providerRoutes === "object") {
    for (const [id, value] of Object.entries(providerRoutes)) {
      if (typeof value === "string") authorities.set(id, value);
      else if (typeof value?.authority === "string") authorities.set(id, value.authority);
    }
  }
  const found = new Set(), routes = [];
  for (const entry of models ?? []) {
    const modelId = entry?.id, provider = typeof modelId === 'string' ? modelId.split('/')[0] : '';
    const authority = authorities.get(provider);
    if (!authority || found.has(provider)) continue;
    found.add(provider); routes.push({ modelId, authority });
  }
  return routes;
}

// Ask the user's installed CLI for its own catalog. The normal command can
// consult OpenCode's local background service and configuration, which an
// empty sandbox home cannot reproduce. This is model listing only: disable
// automatic updates and model fetching, and never start a prompt or login.
export async function systemOpenCodeModels(home, env, { projectRoot = null } = {}) {
  const binary = await resolveSystemExecutable('opencode', { home, env });
  const cwd = typeof projectRoot === 'string' && path.isAbsolute(projectRoot) ? projectRoot : home;
  const modelEnv = { ...env, HOME: home,
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' };
  // Model discovery must see the same user/project provider configuration as
  // an ordinary OpenCode launch. A launcher-level project-config disable must
  // not hide an owner-configured provider from the route catalog. Projectless
  // (null) has no project, so the CLI must not read home project config.
  if (projectRoot === null) {
    modelEnv.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
    modelEnv.OPENCODE_CONFIG_PROJECT_DISABLE = '1';
  } else {
    delete modelEnv.OPENCODE_DISABLE_PROJECT_CONFIG;
    delete modelEnv.OPENCODE_CONFIG_PROJECT_DISABLE;
  }
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)(binary, ['models'], { cwd, timeout: 15_000,
      maxBuffer: 128 * 1024, env: modelEnv }));
  } catch (error) {
    const code = error?.code;
    const signal = error?.signal;
    let reason = 'process error';
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reason = 'output exceeded the limit';
    else if (error?.killed === true && signal === 'SIGTERM') reason = 'timed out';
    else if (typeof signal === 'string' && /^SIG[A-Z0-9]+$/.test(signal)) reason = `terminated by ${signal}`;
    else if (Number.isInteger(code)) reason = `exit status ${code}`;
    else if (typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code)) reason = code;
    throw Error(`OpenCode system model listing failed: ${reason}`);
  }
  return parseOpenCodeCliModelIds(stdout).models;
}

export function parseGrokCliModels(output) {
  if (typeof output !== "string" || output.length > 32 * 1024) {
    throw new Error("Grok Build returned an invalid or oversized model listing");
  }
  const models = [];
  const ids = new Set();
  let inModels = false;
  let defaultModelId = null;
  for (const raw of output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "Available models:") { inModels = true; continue; }
    if (!inModels || !line) continue;
    const match = line.match(/^([*-])\s+([A-Za-z0-9][A-Za-z0-9._/-]{0,127})(?:\s+\(default\))?$/);
    if (!match || ids.has(match[2])) {
      throw new Error("Grok Build returned a malformed or duplicated model listing");
    }
    ids.add(match[2]);
    models.push({ id: match[2], label: match[2] });
    if (match[1] === "*") {
      if (defaultModelId !== null) throw new Error("Grok Build returned multiple default models");
      defaultModelId = match[2];
    }
  }
  if (models.length === 0 || models.length > 32 || defaultModelId === null) {
    throw new Error("Grok Build returned an empty or oversized model listing");
  }
  return { models, defaultModelId, observedAt: new Date().toISOString() };
}

async function grokCliCatalog() {
  const { querySystemGrokModels } = await import('./host-grok-auth.mjs');
  return parseGrokCliModels(await querySystemGrokModels());
}

const ROUTES = Object.freeze([
  "reconcileSession",
  "recordCouncilStartupReady", "eligibleAgents", "checkProjectlessAgent", "checkProjectlessAgentWithRefresh", "refreshAgentModels", "refreshAgentAuth", "setAgentAuthAutomatic", "readAgentAuthStatus", "trustedHostRoutes", "commitOwnerDirectSend", "send", "startGrantedChild", "sendGrantedFollowUp", "findNativeSessions", "branchNativeSession", "inspectLinkedReplacement", "startLinkedReplacement", "closeFailedTurn", "list", "read", "previewReply", "sessionSlashCommands", "cancel", "interruptTurn",
  "validateFolder", "prepareGrant", "grantCommit", "abortGrant", "revokeGrant", "readPlanAutoApproval", "setPlanAutoApproval", "disablePlanAutoApproval", "readAutopilotMode", "setAutopilotMode", "readModelWaitPreferences", "setModelWaitPreference", "readAutoCompactPreferences", "setAutoCompactPreference",
  "readTaskCouncil", "revokeTaskCouncil", "inspectWorkflowReadiness", "readContextOccupancy",
  "readQueuedFollowUpText", "editQueuedFollowUp", "deleteQueuedFollowUp",
  "codexGrant", "codexGrantChanges", "codexRefreshAgentModels", "codexStartupStatus", "codexCheckFailedTurns", "codexList", "codexRead", "codexContextOccupancy", "codexPeek", "codexSend", "codexCancel", "codexManageQueued", "codexAutopilot",
  "codexHostDiagnosticsGrant", "codexHostDiagnostics", "codexHostDiagnosticsRevoke",
  "codexPrepareTransfer", "codexDispatchTransfer", "codexReadTransfer", "codexSettleTransfer",
]);

const openCodeProjectContextStorage = new AsyncLocalStorage();

function openCodeRegisteredProjectRoot(arg) {
  if (arg != null && Object.hasOwn(arg, 'projectRoot') && arg.projectRoot !== undefined) {
    return arg.projectRoot;
  }
  const stored = openCodeProjectContextStorage.getStore();
  return stored?.hasProjectRoot ? stored.projectRoot : undefined;
}

// Agent facades expose their current route set through accessor properties
// (`inventoryModelIds`, `trustedHost`, ...). Spreading a facade into a
// registration object reads those accessors once and freezes the first
// project's metadata for every later caller, so registration copies the
// property descriptors and overrides only the methods it wraps.
function copyLiveAdapterFields(adapter, overrides = {}) {
  const copy = {};
  const overridden = new Set(Object.keys(overrides));
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(adapter))) {
    if (descriptor.enumerable && !overridden.has(key))
      Object.defineProperty(copy, key, descriptor);
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(copy, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return copy;
}

export function createOpenCodeRegisteredAdapter(adapter, {
  getCliCatalog = null,
  refreshCliCatalog = null,
  resolveAdapter = null,
  describeUnavailable = null,
} = {}) {
  const readCliForProject = (projectRoot) => getCliCatalog
    ? (projectRoot === undefined ? getCliCatalog() : getCliCatalog(projectRoot)) ?? null
    : null;

  return copyLiveAdapterFields(adapter, {
    readinessCheck: async (context) => {
      const projectRoot = openCodeRegisteredProjectRoot(context);
      // Readiness materializes the first route for its project; discovery and
      // session start still wait for that materialization through the facade.
      const targetAdapter = resolveAdapter
        ? await resolveAdapter(projectRoot, { forDiscovery: false, forReadiness: true })
        : adapter;
      const disabled = disabledAcpProviderIds("opencode");
      const enabled = model => !disabled.includes(model.id.split("/")[0]);
      const cli = readCliForProject(projectRoot);
      if (!targetAdapter) {
        let unavailable = null;
        try { unavailable = describeUnavailable?.(projectRoot) ?? null; } catch { /* optional detail */ }
        return {
          eligible: false,
          status: typeof unavailable?.status === "string" && unavailable.status
            ? unavailable.status : "not-ready",
          reason: typeof unavailable?.reason === "string" && unavailable.reason
            ? unavailable.reason
            : projectRoot === null
              ? "OpenCode has no ready provider route without a project"
              : "OpenCode has no ready provider route for this project",
          modelOptions: [],
          availableModelCatalog: cli ? cli.models.filter(enabled) : [],
          availableModelCatalogObservedAt: cli?.observedAt ?? null,
        };
      }
      const readiness = await targetAdapter.readinessCheck(context);
      const listed = cli ? new Set(cli.models.map(model => model.id)) : null;
      const modelOptions = (readiness.modelOptions ?? []).filter(model => enabled(model) &&
        (getCliCatalog === null || cli === null || listed.has(model.id)));
      const availableModelCatalog = cli ? cli.models.filter(enabled) :
        getCliCatalog === null ? modelOptions.map(({ id, label }) => ({ id, label })) :
          Array.isArray(readiness.availableModelCatalog) ? readiness.availableModelCatalog.filter(enabled) : [];
      return { ...readiness, eligible: readiness.eligible === true && modelOptions.length > 0, modelOptions,
        availableModelCatalog,
        availableModelCatalogObservedAt: cli?.observedAt ?? readiness.modelDiscovery?.observedAt ?? null };
    },
    discoverModelOptions: async (options) => {
      const projectRoot = openCodeRegisteredProjectRoot(options);
      if (refreshCliCatalog) {
        const cli = readCliForProject(projectRoot);
        const cliFresh = cli != null && Number.isFinite(Date.parse(cli.observedAt)) &&
          Date.now() - Date.parse(cli.observedAt) < 24 * 60 * 60_000;
        // Automatic (non-forced) discovery must not churn the informational
        // CLI snapshot on every cache hit: a transient CLI list would filter
        // the still-verified ACP catalog and demote a selected model to
        // CLI-listed only. Only a forced (manual/exact) refresh or a missing
        // or day-old snapshot fetches the listing.
        if (options?.forceRefresh === true || !cliFresh) {
          try { await refreshCliCatalog(projectRoot); }
          catch { return { refreshed: false, reason: 'OpenCode CLI model listing is unavailable' }; }
        }
      }
      const targetAdapter = resolveAdapter
        ? await resolveAdapter(projectRoot, { forDiscovery: true })
        : adapter;
      if (!targetAdapter) {
        return { refreshed: false, reason: projectRoot === null
          ? 'OpenCode has no ready provider route without a project'
          : 'OpenCode has no ready provider route for this project' };
      }
      return targetAdapter.discoverModelOptions(options);
    },
    createSession: async (request) => {
      const provider = request?.selection?.modelId?.split("/")[0];
      if (disabledAcpProviderIds("opencode").includes(provider))
        throw catalogSelectionRefused(provider === "openai"
          ? "OpenCode OpenAI provider is disabled; use Codex CLI"
          : "OpenCode Grok provider is disabled; use Grok Build");
      const projectRoot = openCodeRegisteredProjectRoot(request);
      const targetAdapter = resolveAdapter ? await resolveAdapter(projectRoot, { forDiscovery: false }) : adapter;
      if (!targetAdapter || typeof targetAdapter.createSession !== "function")
        throw catalogSelectionRefused("OpenCode selected provider route is unavailable before session creation");
      const cli = readCliForProject(projectRoot);
      if (getCliCatalog !== null && cli && !cli.models.some(model => model.id === request?.selection?.modelId))
        throw catalogSelectionRefused("OpenCode no longer lists the selected model; refresh its models");
      const readinessContext = projectRoot === undefined
        ? { modelId: request?.selection?.modelId }
        : { modelId: request?.selection?.modelId, projectRoot };
      const readiness = await targetAdapter.readinessCheck(readinessContext);
      const exact = readiness.modelOptions?.find((model) =>
        model.id === request?.selection?.modelId);
      if (!exact) throw catalogSelectionRefused("OpenCode selected provider route is unavailable before session creation");
      return targetAdapter.createSession({ ...request, selection: {
        ...request.selection,
        runtimeRevision: readiness.runtimeRevision,
        catalogRevision: readiness.catalogRevision,
      } });
    },
  });
}

// The generated gate is an executable input, not a source directory or a
// caller-supplied digest. Open without following links or waiting on a FIFO,
// and reject replacement or growth while its bounded bytes are read.
export async function readScopeGateDigestBytes(file) {
  if (!path.isAbsolute(file ?? "") || path.normalize(file) !== file)
    throw Error("ACP_SCOPE_GATE_INPUT_UNSAFE");
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    const parent = path.dirname(file), parentBefore = await lstat(parent, { bigint: true });
    const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : null;
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > 4n * 1024n * 1024n ||
        (before.mode & 0o7777n) !== 0o555n || (uid !== null && before.uid !== 0n && before.uid !== uid) ||
        !parentBefore.isDirectory() || await realpath(file) !== file)
      throw Error("ACP_SCOPE_GATE_INPUT_UNSAFE");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true }), named = await lstat(file, { bigint: true });
    const parentAfter = await lstat(parent, { bigint: true });
    const fields = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
    if (BigInt(offset) !== before.size || !named.isFile() ||
        fields.some(field => before[field] !== after[field] || before[field] !== named[field]) ||
        !parentAfter.isDirectory() || ['dev', 'ino', 'mode', 'uid', 'gid'].some(field => parentBefore[field] !== parentAfter[field]) ||
        await realpath(file) !== file) throw Error("ACP_SCOPE_GATE_INPUT_CHANGED");
    return bytes.subarray(0, offset);
  } finally { await handle?.close(); }
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function versionOrNull(value) {
  return typeof value === "string" && value.trim() && value.length <= 128
    ? value.trim() : null;
}

function unavailableCandidate(spec) {
  return {
    kind: spec.kind, label: spec.label, eligible: false,
    status: "metadata-unavailable",
    reason: `${spec.label} candidate metadata is missing or invalid in this build. ACP calls remain disabled.`,
    expectedVersion: null, installedVersion: null, cliInstalledVersion: null,
    components: { adapter: { expectedVersion: null, installedVersion: null },
      cli: { expectedVersion: null, installedVersion: null } },
    modelOptions: [], capabilities: { readOnly: false, isolatedWorktree: false,
      currentBranch: false },
  };
}

async function loadDisabledCandidate(featureDir, spec) {
  try {
    const module = await import(pathToFileURL(path.join(featureDir, spec.module)).href);
    if (typeof module?.[spec.describe] !== "function") throw new Error("descriptor export missing");
    const candidate = await module[spec.describe]();
    if (candidate?.kind !== spec.kind || candidate.eligible !== false ||
        candidate.label !== spec.label || typeof candidate.status !== "string" ||
        !candidate.status.trim() || typeof candidate.reason !== "string" ||
        !candidate.reason.trim() || candidate.reason.length > 1000 ||
        candidate.components === null || typeof candidate.components !== "object") {
      throw new Error("descriptor shape invalid");
    }
    const componentVersion = (component, field) => {
      if (component === null || typeof component !== "object") throw new Error(`${field} missing`);
      if (component.expectedVersion != null && versionOrNull(component.expectedVersion) === null)
        throw new Error(`${field} expected version invalid`);
      if (component.installedVersion != null && versionOrNull(component.installedVersion) === null)
        throw new Error(`${field} installed version invalid`);
      return { expectedVersion: versionOrNull(component.expectedVersion),
        installedVersion: versionOrNull(component.installedVersion) };
    };
    return {
      kind: spec.kind, label: spec.label, eligible: false,
      status: candidate.status.trim(), reason: candidate.reason.trim(),
      expectedVersion: versionOrNull(candidate.expectedVersion),
      installedVersion: versionOrNull(candidate.installedVersion),
      cliInstalledVersion: versionOrNull(candidate.cliInstalledVersion),
      components: {
        adapter: componentVersion(candidate.components.adapter, "adapter"),
        cli: componentVersion(candidate.components.cli, "CLI"),
        ...(candidate.components.server === undefined ? {}
          : { server: componentVersion(candidate.components.server, "server") }),
      },
      modelOptions: [], capabilities: { readOnly: false, isolatedWorktree: false,
        currentBranch: false },
    };
  } catch {
    return unavailableCandidate(spec);
  }
}

// Child records live in XDG state, never inside the app directory: the app
// directory is replaced wholesale by candidate promotion.
export function resolveChildTaskRootDir(env = process.env, homedir = os.homedir) {
  const explicit = firstNonEmpty(env.CODEX_LINUX_ACP_CHILD_TASK_ROOT);
  if (explicit !== null) {
    return explicit;
  }
  const stateHome = firstNonEmpty(env.XDG_STATE_HOME);
  if (stateHome !== null) {
    return path.join(stateHome, STATE_SUBDIR);
  }
  const home = firstNonEmpty(env.HOME, typeof homedir === "function" ? homedir() : null);
  if (home === null) {
    return null;
  }
  return path.join(home, ".local", "state", STATE_SUBDIR);
}

// The activity panel remains useful while ACP is off. Read saved summaries
// without creating a router, starting adapters, or claiming live status.
export async function createStoredAcpActivityReader({ featureDir = path.dirname(fileURLToPath(import.meta.url)),
  rootDir = resolveChildTaskRootDir(), storeFactory = null } = {}) {
  if (!path.isAbsolute(featureDir) || !path.isAbsolute(rootDir ?? ""))
    throw new TypeError("Stored ACP activity requires absolute feature and state paths");
  const factory = storeFactory ?? (await import(pathToFileURL(path.join(featureDir, STORE_MODULE)).href)).createChildTaskStore;
  if (typeof factory !== "function") throw new TypeError("Stored ACP activity store is unavailable");
  const store = factory({ rootDir });
  const fields = ["childId", "parentTaskId", "agentKind", "targetMode", "accessMode", "status", "label",
    "currentPurpose", "reopenedFromChildId", "resumedFromChildId", "resumeSuccessorConsumesSource",
    "createdAt", "messageTiming", "originTurnId", "turnIds", "continuity", "modelId", "effortId",
    "observedModelId", "observedEffortId", "currentEffortId", "effortCounts",
    "branch", "usageUsd", "usageSource", "usageObservedAt", "usageTokens", "usageSpeed", "progress", "lastActivity",
    "historyHead", "hostMessages", "agentReplies", "cleanupReconciliation"];
  function savedChild(child, detail = false) {
    const permitted = detail ? fields.concat(["messages", "activity", "historyTruncated", "totalMessages", "totalActivity",
      "reconciliationReason", "durableOutput"]) : fields;
    const item = Object.fromEntries(permitted.filter(key => child[key] !== undefined).map(key => [key, child[key]]));
    item.target = child.targetMode === "isolated-worktree" ? null : child.target ?? null;
    item.resumed = hasDurableResume(child);
    item.activityState = "unknown";
    item.activityObservedAt = null;
    item.resumeUnavailable = true;
    item.council = { version: 1, bounded: true, assignments: child.councilAssignments ?? [] };
    if (child.worktree != null) {
      item.worktree = { ...child.worktree, sourcePath: null, path: null };
      item.worktreeVerification = ["invalid", "removed"].includes(child.worktree.lifecycleState)
        ? "unavailable" : "deferred";
    }
    return item;
  }
  const validParent = value => typeof value === "string" && /^[A-Za-z0-9:._-]{1,256}$/.test(value);
  return Object.freeze({
    async list(params) {
      const parentTaskId = params?.conversationId;
      if (!validParent(parentTaskId))
        return { ok: false, error: "a valid parent conversation is required" };
      try {
        const result = await store.list({ parentTaskId });
        if (!Array.isArray(result?.children)) throw new Error("invalid stored session list");
        const children = result.children.filter(child => child && child.parentTaskId === parentTaskId).map(child => savedChild(child));
        return { ok: true, json: { children, storedOnly: true } };
      } catch {
        return { ok: false, error: "Stored ACP activity could not be listed" };
      }
    },
    async read(params) {
      const parentTaskId = params?.conversationId, childId = params?.childId;
      if (!validParent(parentTaskId) || typeof childId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(childId))
        return { ok: false, error: "a valid task and child are required" };
      try {
        const record = typeof store.readSnapshot === "function"
          ? await store.readSnapshot({ childId, waitMs: 2000 })
          : await store.read({ childId });
        const child = record?.child;
        if (!child || child.parentTaskId !== parentTaskId) return { ok: false, error: "saved session not found for this task" };
        return { ok: true, json: { child: savedChild(child, true), storedOnly: true } };
      } catch (error) {
        if (error?.code === "STORE_BUSY") {
          return { ok: false, code: "STORE_BUSY", error: "the ACP journal is busy; the previous snapshot is retained" };
        }
        return { ok: false, error: "Saved session details could not be read" };
      }
    },
  });
}

// Keep a slot until the real operation settles. A renderer deadline cannot
// cancel verification or establish cleanup. Individual families may publish
// only their own verified adapter as they settle.
async function runStartupFamilies(jobs, concurrency = 4) {
  let next = 0;
  const failures = [];
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      try { await job(); } catch (error) { failures.push(error); }
    }
  }));
  if (failures.length) throw new AggregateError(failures, "ACP startup family initialization failed");
}

export const DESKTOP_ACP_LAUNCH_GAP_MS = 20_000;

export function createDesktopStartupPacer(now = () => performance.now(), waitForDelay = wait) {
  const drain = new AbortController();
  let nextLaunchAt = -Infinity;
  let queued = 0;
  let active = null;
  const remaining = () => Math.max(0, Math.ceil(nextLaunchAt - now()));
  const launch = job => {
    nextLaunchAt = now() + DESKTOP_ACP_LAUNCH_GAP_MS;
    const result = Promise.resolve().then(job);
    active = result.then(() => {}, () => {}).finally(() => { active = null; });
    return result;
  };

  return {
    // Defer when busy so the picker can wait outside the model RPC timeout.
    tryBackgroundLaunch(job) {
      const delay = remaining();
      if (drain.signal.aborted || queued || active || delay) return { retryAfterMs: Math.max(delay, 1000) };
      return { result: launch(job) };
    },
    async run(jobs) {
      queued += jobs.length;
      let unstarted = jobs.length;
      const started = [], failures = [];
      try {
        for (const job of jobs) {
          while (!drain.signal.aborted) {
            const delay = remaining();
            if (active) await active;
            else if (delay > 0) await waitForDelay(delay, undefined, { signal: drain.signal });
            else break;
          }
          if (drain.signal.aborted) break;
          queued--;
          unstarted--;
          started.push(launch(job).catch(error => { failures.push(error); }));
        }
      } catch (error) {
        if (!drain.signal.aborted) failures.push(error);
      } finally {
        queued -= unstarted;
      }
      await Promise.all(started);
      if (failures.length) throw new AggregateError(failures, "ACP startup family initialization failed");
    },
    stop() { drain.abort(); return active; },
  };
}

export async function createAcpChildTaskRouter(options = {}) {
  const startupPacer = options.paceDesktopStartup === true ? createDesktopStartupPacer() : null;
  const featureDir = firstNonEmpty(options.featureDir) ?? path.dirname(fileURLToPath(import.meta.url));
  const rootDir = options.rootDir ?? resolveChildTaskRootDir(options.env ?? process.env);
  if (rootDir == null) {
    return unavailableRouter("no writable state directory is available for ACP child tasks");
  }

  const runtimeEnv = options.env ?? process.env;
  const ownerHome = firstNonEmpty(runtimeEnv.HOME) ?? os.homedir();
  // A first route materialization can fail transiently (a CLI hiccup, a proof
  // that has not settled, or a failed adapter build). Retry it on a bounded,
  // backing-off cooldown instead of spawning the provider CLI on every poll.
  const OPENCODE_ROUTE_RETRY_MAX_COOLDOWN_MS = 60_000;
  const openCodeRouteRetryCooldownMs = Number.isSafeInteger(options.openCodeRouteRetryCooldownMs) &&
    options.openCodeRouteRetryCooldownMs >= 0 &&
    options.openCodeRouteRetryCooldownMs <= OPENCODE_ROUTE_RETRY_MAX_COOLDOWN_MS
    ? options.openCodeRouteRetryCooldownMs : 5_000;
  if (options.readOnlyDiagnostics !== true && options.supervisorInternal !== true && runtimeEnv.CODEX_LINUX_ACP_SUPERVISOR === "1") {
    try {
      const supervisor = await import(pathToFileURL(path.join(featureDir, "host-session-supervisor.mjs")).href);
      return await supervisor.getSessionSupervisor({ featureDir, rootDir, env: runtimeEnv,
        nodePath: runtimeEnv.CODEX_LINUX_ACP_SUPERVISOR_NODE ?? "/usr/bin/node",
        projectRoot: options.projectRoot ?? null, startupPriorityKinds: options.startupPriorityKinds,
        enableAuthRefresh: options.enableAuthRefresh === true, paceDesktopStartup: options.paceDesktopStartup === true,
        allowBackground: runtimeEnv.CODEX_LINUX_ACP_BACKGROUND_SESSIONS === "1" });
    } catch (error) { return unavailableRouter("ACP supervisor unavailable; no fallback writer was started: " + describe(error)); }
  }

  let storeModule;
  try {
    storeModule = await import(pathToFileURL(path.join(featureDir, STORE_MODULE)).href);
  } catch (error) {
    return unavailableRouter(
      "the ACP child-task record store is not staged: " + describe(error),
    );
  }
  const storeFactory = storeModule?.createChildTaskStore;
  if (typeof storeFactory !== "function") {
    return unavailableRouter("the staged ACP child-task record store does not export createChildTaskStore");
  }

  let readCredentialExpiry = async () => null;
  try {
    const expiryModule = await import(pathToFileURL(path.join(featureDir,
      CREDENTIAL_EXPIRY_MODULE)).href);
    if (typeof expiryModule?.readRouteCredentialExpiry === "function") {
      readCredentialExpiry = (kind) => expiryModule.readRouteCredentialExpiry(kind, {
        featureDir, disabledProviders: disabledAcpProviderIds(kind) });
    }
  } catch (error) {
    // A deadline is owner optics, never an admission input.
    console.warn("ACP credential expiry reporting is unavailable: " + describe(error));
  }

  let serviceModule;
  try {
    serviceModule = await import(pathToFileURL(path.join(featureDir, "host-child-task-service.mjs")).href);
  } catch (error) {
    return unavailableRouter("the ACP child-task host service is not staged: " + describe(error));
  }
  const createHost = serviceModule?.createAcpChildTaskHost;
  if (typeof createHost !== "function") {
    return unavailableRouter("the staged ACP child-task host service does not export createAcpChildTaskHost");
  }

  // The owner's route pause policy lives in the user's config home and is
  // owner-specific configuration, never a shipped default. It is read at
  // every decision, so changing it takes effect without rebuilding or
  // reinstalling the package. An unreadable or malformed policy holds every
  // route instead of being read as "nothing is paused".
  const readOwnerRoutePausePolicy = () => readRoutePausePolicy({ env: runtimeEnv });
  const readAgentSettings = root => readProjectAgentSettings(root, { requireFile: options.requireProjectAgentConfig === true });
  const readProjectAgentConfig = async root => (await readAgentSettings(root)).agentStates;
  let initialAgentStates = null, initialCouncilPresent = false;
  const initialEligibilityOnDemand = startupPacer !== null && typeof options.projectRoot === 'string';
  if (Object.hasOwn(options, 'projectRoot')) {
    try {
      if (options.projectRoot === null) {
        initialAgentStates = Object.freeze(Object.fromEntries(ACP_AGENT_KINDS.map(kind => [kind, 'disabled'])));
      } else {
        const settings = await readAgentSettings(options.projectRoot);
        initialAgentStates = settings.agentStates;
        initialCouncilPresent = settings.councilPresent;
      }
    }
    catch {
      // A broken project config must not take down stored-session access.
      // Inventory and grant requests reread it and return the exact error.
      console.warn('ACP agent configuration could not be read at startup; check the project council agents.json.');
      initialAgentStates = Object.freeze(Object.fromEntries(ACP_AGENT_KINDS.map(kind => [kind, 'disabled'])));
    }
  }
  // Credential maintenance is user-wide, while agent choices belong to each
  // project. One project's inventory must not overwrite another's choices.
  const projectAgentStates = new Map();
  let observedScopedAgentConfig = Object.hasOwn(options, 'projectRoot');
  if (observedScopedAgentConfig) projectAgentStates.set(options.projectRoot, {
    agentStates: initialAgentStates, eligibilityOnDemand: initialEligibilityOnDemand,
  });

  let claudeCandidate;
  try {
    if (startupPacer || initialAgentStates !== null && initialAgentStates['claude-code'] !== 'enabled')
      claudeCandidate = { ...unavailableCandidate({ kind: 'claude-code', label: 'Claude Code' }),
        status: 'not-ready', reason: 'Agent is not enabled in this project' };
    else {
      const candidateModule = await import(pathToFileURL(path.join(featureDir, CLAUDE_CANDIDATE_MODULE)).href);
      if (typeof candidateModule?.describeClaudeCandidate !== "function") {
        return unavailableRouter("the staged Claude ACP candidate metadata is incomplete");
      }
      claudeCandidate = await candidateModule.describeClaudeCandidate();
    }
  } catch (error) {
    return unavailableRouter("the Claude ACP candidate metadata could not be read: " + describe(error));
  }

  let claudeRuntime = null;
  let claudeRole = null;
  const claudeRuntimes = [];

  let host;
  let trustedHostRoutes = null;
  let createTrustedHostTransport, configureTrustedHostRoutes, configureHarnessTrustedHostRoute;
  let getClaudeRouteRefreshStage;
  let deepSeekRouteRefresh;
  const openCodeProjectStates = new Map();
  const openCodeRuntimes = [];
  const openCodeChildAdapters = new Map();
  const openCodeTrackedAdapters = new WeakMap();
  let openCodeAdapter = null;
  let startupOpenCodeState = null;

  const openCodeProjectKey = root =>
    root === null ? "\0acp-projectless" :
    typeof root === 'string' && path.isAbsolute(root) ? path.resolve(root) : ownerHome;

  const resolveOpenCodeInputRoot = (projectRoot = undefined) =>
    projectRoot === undefined ? options.projectRoot : projectRoot;

  function getOpenCodeState(projectRoot = undefined) {
    const resolved = resolveOpenCodeInputRoot(projectRoot);
    const key = openCodeProjectKey(resolved);
    let state = openCodeProjectStates.get(key);
    if (!state) {
      state = {
        key,
        projectRoot: resolved ?? null,
        cliCatalog: null,
        cliRefresh: null,
        routes: [],
        oauthRoutes: [],
        providerDiscovery: null,
        routeRefresh: null,
        routesInitialized: false,
        routeFailure: null,
        routeRetryAt: 0,
        routeNotice: null,
        extendedAdapter: null,
        adapterCreation: null,
      };
      openCodeProjectStates.set(key, state);
    }
    return state;
  }

  function findOpenCodeState(projectRoot = undefined) {
    return openCodeProjectStates.get(openCodeProjectKey(resolveOpenCodeInputRoot(projectRoot))) ?? null;
  }

  // A failed first materialization keeps the reason and a bounded retry window
  // on the project state. A poll during the window reports the recorded failure
  // instead of spawning the provider CLI again; the failure is forgotten only
  // after routes and their adapter are fully ready.
  function noteOpenCodeRouteFailure(state, status, reason) {
    const attempts = (state.routeFailure?.attempts ?? 0) + 1;
    const retryMs = Math.min(OPENCODE_ROUTE_RETRY_MAX_COOLDOWN_MS,
      openCodeRouteRetryCooldownMs * 2 ** Math.min(attempts - 1, 8));
    state.routeFailure = Object.freeze({ status, reason: String(reason ?? "").slice(0, 1000),
      attempts, observedAt: Date.now() });
    state.routeRetryAt = Date.now() + retryMs;
    state.routeNotice = null;
  }

  function noteOpenCodeRouteNotice(state, status, reason) {
    state.routeFailure = null;
    state.routeRetryAt = 0;
    state.routeNotice = Object.freeze({ status, reason: String(reason ?? "").slice(0, 1000) });
  }

  function clearOpenCodeRouteFailure(state) {
    state.routeFailure = null;
    state.routeRetryAt = 0;
    state.routeNotice = null;
  }

  function openCodeRouteRetryRemainingMs(state) {
    return state.routeRetryAt > Date.now() ? state.routeRetryAt - Date.now() : 0;
  }

  // Readiness surfaces the exact first-check outcome instead of reporting a
  // genuine provider absence for a transient materialization failure.
  function openCodeRouteStatusDetail(projectRoot) {
    const state = findOpenCodeState(projectRoot);
    if (!state) return null;
    if (state.routeFailure) {
      const retryMs = openCodeRouteRetryRemainingMs(state);
      return { status: state.routeFailure.status,
        reason: retryMs > 0
          ? `${state.routeFailure.reason}; retrying in ${Math.max(1, Math.ceil(retryMs / 1000))}s`
          : state.routeFailure.reason };
    }
    if (state.routes.length + state.oauthRoutes.length > 0) return null;
    return state.routeNotice
      ? { status: state.routeNotice.status, reason: state.routeNotice.reason } : null;
  }

  const getOpenCodeCliCatalog = (root = options.projectRoot) =>
    findOpenCodeState(root)?.cliCatalog ?? null;

  const refreshOpenCodeCliCatalog = async (projectRoot = options.projectRoot) => {
    const state = getOpenCodeState(projectRoot);
    if (!state.cliRefresh) {
      const refresh = Promise.resolve().then(async () => {
        const models = typeof options.loadOpenCodeModels === 'function'
          ? await options.loadOpenCodeModels({ projectRoot: state.projectRoot })
          : await systemOpenCodeModels(ownerHome, runtimeEnv, { projectRoot: state.projectRoot });
        state.cliCatalog = { models, observedAt: new Date().toISOString() };
        return models;
      }).finally(() => { state.cliRefresh = null; });
      state.cliRefresh = refresh;
    }
    return state.cliRefresh;
  };

  async function loadOpenCodeCliListing(projectRoot = options.projectRoot) {
    const state = getOpenCodeState(projectRoot);
    const cli = state.cliCatalog;
    const cliFresh = cli != null && Number.isFinite(Date.parse(cli.observedAt)) &&
      Date.now() - Date.parse(cli.observedAt) < 24 * 60 * 60_000;
    if (!cliFresh) {
      await refreshOpenCodeCliCatalog(projectRoot);
    }
    return { source: 'current-cli-list', observedAt: state.cliCatalog.observedAt,
      models: state.cliCatalog.models };
  }

  function wrapProjectExtendedAdapterForChildTracking(rawAdapter) {
    if (!rawAdapter) return null;
    if (openCodeTrackedAdapters.has(rawAdapter)) return openCodeTrackedAdapters.get(rawAdapter);
    const wrapCreate = typeof rawAdapter.createSession === 'function'
      ? async (request) => {
          const opened = await rawAdapter.createSession(request);
          if (request?.childId) openCodeChildAdapters.set(request.childId, rawAdapter);
          return opened;
        }
      : undefined;
    const wrapped = copyLiveAdapterFields(rawAdapter,
      wrapCreate ? { createSession: wrapCreate } : {});
    openCodeTrackedAdapters.set(rawAdapter, wrapped);
    return wrapped;
  }

  async function ensureProjectOpenCodeExtendedAdapter(state) {
    if (state.extendedAdapter) return state.extendedAdapter;
    if (state.routes.length + state.oauthRoutes.length === 0) return null;
    if (!state.adapterCreation) {
      state.adapterCreation = (async () => {
        const module = await import(pathToFileURL(path.join(featureDir,
          OPENCODE_EXTENDED_ADAPTER_MODULE)).href);
        const adapter = await module.createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir, ownerHome,
          existingRoutes: state.routes, oauthRoutes: state.oauthRoutes, createTrustedHostTransport,
          getConfiguredProviderIds: () => state.providerDiscovery?.providerOptions ?? null });
        state.extendedAdapter = adapter;
        return adapter;
      })().finally(() => { state.adapterCreation = null; });
    }
    return state.adapterCreation;
  }

  function currentOpenCodeFacadeAdapter() {
    const stored = openCodeProjectContextStorage.getStore();
    if (stored?.hasProjectRoot) {
      return findOpenCodeState(stored.projectRoot)?.extendedAdapter ?? null;
    }
    return (startupOpenCodeState ?? findOpenCodeState(undefined))?.extendedAdapter ?? null;
  }

  function createOpenCodeFacade(initialExtendedAdapter) {
    const baseFacade = {
      kind: 'opencode',
      label: initialExtendedAdapter.label ?? 'OpenCode',
      resumeNeedsSessionHome: initialExtendedAdapter.resumeNeedsSessionHome ?? true,
      get trustedHost() {
        return currentOpenCodeFacadeAdapter()?.trustedHost ??
          [...openCodeProjectStates.values()].some(state => state.extendedAdapter?.trustedHost === true);
      },
      get trustedHostTargetModes() {
        return this.trustedHost ? ['read-only', 'isolated-worktree', 'current-branch'] : [];
      },
      readOnlyRole: initialExtendedAdapter.readOnlyRole,
      worktreeRole: initialExtendedAdapter.worktreeRole,
      get inventoryModelIds() {
        return currentOpenCodeFacadeAdapter()?.inventoryModelIds ?? [];
      },
      get inventoryRuntimeRevision() {
        return currentOpenCodeFacadeAdapter()?.inventoryRuntimeRevision ?? null;
      },
      providerOptions: () => currentOpenCodeFacadeAdapter()?.providerOptions?.() ?? [],
      resolveTarget: (arg) => (currentOpenCodeFacadeAdapter() ?? initialExtendedAdapter).resolveTarget(arg),
      resumeSession: async (request) => {
        const hasExplicit = request != null && Object.hasOwn(request, 'projectRoot') && request.projectRoot !== undefined;
        const projectRoot = hasExplicit ? request.projectRoot : openCodeProjectContextStorage.getStore()?.projectRoot;
        let projectAdapter = findOpenCodeState(projectRoot)?.extendedAdapter ?? null;
        if (!projectAdapter && projectRoot === undefined) {
          const storedRoot = openCodeProjectContextStorage.getStore()?.projectRoot;
          projectAdapter = (storedRoot != null ? findOpenCodeState(storedRoot)?.extendedAdapter : null) ??
            startupOpenCodeState?.extendedAdapter ?? null;
        }
        if (!projectAdapter || typeof projectAdapter.resumeSession !== 'function') {
          throw new Error("OpenCode child has no exact live route");
        }
        const opened = await projectAdapter.resumeSession(request);
        if (request?.childId) openCodeChildAdapters.set(request.childId, projectAdapter);
        return opened;
      },
      sendMessage: async (request) => {
        const adapter = openCodeChildAdapters.get(request?.childId) ?? null;
        if (!adapter) throw new Error("OpenCode child has no exact live route");
        try {
          const result = await adapter.sendMessage(request);
          if (result?.sessionClosed === true) openCodeChildAdapters.delete(request.childId);
          return result;
        } catch (error) {
          if (/no exact live route/.test(error?.message ?? '')) openCodeChildAdapters.delete(request?.childId);
          throw error;
        }
      },
      cancel: async (request) => {
        const adapter = openCodeChildAdapters.get(request?.childId) ?? null;
        if (!adapter) return { cancelled: false, reconciled: false, jobId: request?.jobId, descendants: [] };
        const result = await adapter.cancel(request);
        if (result?.reconciled === true) openCodeChildAdapters.delete(request?.childId);
        return result;
      },
      // The project adapter that opened the session is the one that can judge it.
      sessionRuntime: async childId => openCodeChildAdapters.has(childId)
        ? openCodeChildAdapters.get(childId).sessionRuntime(childId) : null,
      shutdown: async () => {
        const adapters = [...openCodeProjectStates.values()]
          .map(state => state.extendedAdapter)
          .filter(entry => typeof entry?.shutdown === 'function');
        const outcomes = await Promise.all(adapters.map(entry => entry.shutdown()));
        return {
          confirmedEmpty: outcomes.every(result => result?.confirmedEmpty === true) &&
            outcomes.every(result => !(result?.unconfirmedChildIds?.length > 0)),
          cleanedChildIds: outcomes.flatMap(result => result?.cleanedChildIds ?? []),
          unconfirmedChildIds: outcomes.flatMap(result => result?.unconfirmedChildIds ?? []),
          adapterOutcomes: outcomes,
        };
      },
    };
    return createOpenCodeRegisteredAdapter(baseFacade, {
      getCliCatalog: getOpenCodeCliCatalog,
      refreshCliCatalog: refreshOpenCodeCliCatalog,
      describeUnavailable: openCodeRouteStatusDetail,
      resolveAdapter: async (projectRoot, { forDiscovery = false, forReadiness = false } = {}) => {
        const explicitProjectless = projectRoot === null;
        const materialize = forDiscovery || forReadiness || explicitProjectless;
        const state = findOpenCodeState(projectRoot) ??
          (materialize ? getOpenCodeState(projectRoot) : null);
        if (!state) return null;
        // A first materialization may be running for another caller. Await it
        // before reading the adapter so concurrent readiness, discovery, and
        // session callers observe one settled route set instead of a partial
        // "not ready" snapshot.
        if (state.routeRefresh) await state.routeRefresh;
        if (state.adapterCreation) await state.adapterCreation.catch(() => null);
        if (!state.routesInitialized && materialize) {
          const retryMs = openCodeRouteRetryRemainingMs(state);
          if (retryMs > 0) {
            if (forDiscovery) {
              throw catalogSelectionRefused(state.routeFailure?.reason ??
                "OpenCode route refresh is unavailable");
            }
            return wrapProjectExtendedAdapterForChildTracking(state.extendedAdapter);
          }
          const refreshed = await refreshOpenCodeRoutes(projectRoot);
          if (refreshed?.refreshed !== true && forDiscovery) {
            throw catalogSelectionRefused(refreshed?.reason ?? "OpenCode route refresh is unavailable");
          }
          if (state.adapterCreation) await state.adapterCreation.catch(() => null);
        }
        return wrapProjectExtendedAdapterForChildTracking(state.extendedAdapter);
      },
    });
  }

  function openCodeRouteBinding(route) {
    const descriptor = route?.route;
    return JSON.stringify({
      authority: route?.authority ?? null,
      baseURL: descriptor?.baseURL ?? null,
      credentialSource: descriptor?.credentialSource ?? "stored",
      env: [...(descriptor?.env ?? [])].sort(),
      npm: descriptor?.npm ?? null,
      dynamic: descriptor?.dynamic === true,
    });
  }
  const refreshOpenCodeRoutes = async (projectRoot = options.projectRoot) => {
    const state = getOpenCodeState(projectRoot);
    if (state.routeRefresh !== null) return state.routeRefresh;
    state.routeRefresh = (async () => {
      let runtimeModule;
      try {
        runtimeModule = await import(pathToFileURL(path.join(featureDir, OPENCODE_RUNTIME_MODULE)).href);
      } catch (error) {
        const reason = "OpenCode route runtime is unavailable: " + describe(error);
        noteOpenCodeRouteFailure(state, "runtime-unavailable", reason);
        return { refreshed: false, status: "runtime-unavailable", reason };
      }
      let models;
      try { models = await refreshOpenCodeCliCatalog(projectRoot); }
      catch (error) {
        const reason = "OpenCode CLI model listing is unavailable; keep the previous routes: " + describe(error);
        noteOpenCodeRouteFailure(state, "models-missing", reason);
        return { refreshed: false, status: "models-missing", reason };
      }
      const discovery = await runtimeModule.discoverOpenCodeProviderRoutes({
        featureDir, home: ownerHome, projectRoot: resolveOpenCodeInputRoot(projectRoot), env: runtimeEnv, models,
      });
      if (discovery.status === "models-missing" || discovery.status === "models-invalid") {
        noteOpenCodeRouteFailure(state, discovery.status,
          discovery.reason ?? "OpenCode provider discovery is unavailable");
        return { refreshed: false, status: discovery.status, discovery,
          reason: discovery.reason };
      }
      state.providerDiscovery = discovery;
      const rejected = [];
      const nextRoutes = [];
      const nextBindings = new Map(discovery.routes.map((route) => [route.modelId, route]));
      const observedModelIds = new Set(discovery.status === "empty"
        ? [] : models.map((model) => model.id));
      const staleRoutes = state.routes.filter((current) => {
        const next = nextBindings.get(current.modelId);
        return current.projectKey !== state.key || !next || openCodeRouteBinding(current) !== openCodeRouteBinding(next);
      });
      const staleOauthRoutes = state.oauthRoutes.filter((route) =>
        route.projectKey !== state.key || !observedModelIds.has(route.modelId));
      // A confirmed endpoint or credential-binding change retires the old
      // route before proof. Active children keep their adapter reference.
      if (state.extendedAdapter && typeof state.extendedAdapter.retireRoutes === "function" &&
          staleRoutes.length + staleOauthRoutes.length > 0) {
        await state.extendedAdapter.retireRoutes([...staleRoutes, ...staleOauthRoutes]
          .map((route) => route.modelId));
      }
      if (discovery.status !== "empty") {
        const results = new Array(discovery.routes.length);
        const jobs = [];
        discovery.routes.forEach((route, index) => {
          const current = state.routes.find((entry) =>
            entry.modelId === route.modelId && entry.projectKey === state.key);
          if (current && openCodeRouteBinding(current) === openCodeRouteBinding(route)) {
            results[index] = { route: current };
            return;
          }
          jobs.push(async () => {
            try {
              const runtime = runtimeModule.createOpenCode2012RouteRuntime({ featureDir,
                modelId: route.modelId, route: route.route, rootDir,
                getListedModelIds: () => state.cliCatalog?.models.map(model => model.id) ?? [] });
              openCodeRuntimes.push(runtime);
              const proof = await runtime.verifyRuntime({ fresh: true });
              if (!proof.eligible) throw new Error(proof.reason ?? "the confined OpenCode runtime is unavailable");
              results[index] = { route: { modelId: route.modelId, projectKey: state.key, runtime, providerWide: true,
                authority: route.authority, runtimeRevision: proof.runtimeRevision,
                ...(route.route ? { route: route.route } : {}) } };
            } catch (error) {
              results[index] = { error: `${route.modelId}: ${describe(error)}` };
            }
          });
        });
        // Changed routes are independent, so prove them with the same bounded
        // sibling concurrency as startup instead of blocking Send serially.
        await runStartupFamilies(jobs, 2);
        for (const result of results) {
          if (result?.route) nextRoutes.push(result.route);
          else if (result?.error) rejected.push(result.error);
        }
      }
      const modelIds = new Set(discovery.status === "empty" ? [] : models.map((model) => model.id));
      const nextOauth = state.oauthRoutes.filter((route) =>
        route.projectKey === state.key && modelIds.has(route.modelId));
      if (discovery.status !== "empty") {
        for (const route of acpProviderRoutes("opencode")) {
          const selected = models.find((model) => model.id?.startsWith(`${route.providerId}/`));
          if (!selected) continue;
          if (nextOauth.some((entry) => entry.modelId === selected.id)) continue;
          try {
            const module = await import(pathToFileURL(path.join(featureDir, OPENCODE_OAUTH_RUNTIME_MODULE)).href);
            const runtime = module.createOpenCodeCurrentOauthRuntime({ featureDir,
              providerId: route.providerId, modelId: selected.id, home: ownerHome, env: runtimeEnv,
              loadWriteTarget: childId => host.loadRecordedWriteTarget(childId),
              dbPath: path.join(ownerHome, ".local/share/opencode/opencode.db"),
              loadCliListing: () => loadOpenCodeCliListing(projectRoot) });
            openCodeRuntimes.push(runtime);
            const proof = await runtime.verifyRuntime({ fresh: true });
            if (proof?.eligible !== true) throw new Error(proof?.reason ?? "OpenCode OAuth runtime is unavailable");
            nextOauth.push({ providerId: route.providerId, modelId: selected.id, projectKey: state.key,
              authority: route.authority, runtime, runtimeRevision: proof.runtimeRevision });
          } catch (error) { rejected.push(`${route.providerId}: ${describe(error)}`); }
        }
      }
      state.routes.splice(0, state.routes.length, ...nextRoutes);
      state.oauthRoutes.splice(0, state.oauthRoutes.length, ...nextOauth);
      const routeCount = state.routes.length + state.oauthRoutes.length;
      if (routeCount > 0) {
        if (state.extendedAdapter && typeof state.extendedAdapter.replaceRoutes === "function") {
          await state.extendedAdapter.replaceRoutes({ existingRoutes: nextRoutes, oauthRoutes: nextOauth,
            configuredProviderIds: discovery.providerOptions });
        } else if (!state.extendedAdapter) {
          // The first route set for this project builds its adapter before the
          // state is marked initialized, so a concurrent caller cannot observe
          // a "ready" route set with a missing adapter.
          await ensureProjectOpenCodeExtendedAdapter(state);
        }
        state.routesInitialized = true;
        clearOpenCodeRouteFailure(state);
      } else if (discovery.status === "empty") {
        // The owner genuinely has no configured provider models. This is a
        // settled absence, not a materialization failure: report it plainly
        // and do not keep spawning the CLI while it stays absent.
        state.routesInitialized = true;
        clearOpenCodeRouteFailure(state);
      } else if (rejected.length > 0) {
        noteOpenCodeRouteFailure(state, "provider-proof-failed",
          "OpenCode provider routes did not pass their confined proof: " + rejected.join("; "));
      } else {
        // Configured providers exist, but none has an admitted route in this
        // build. Retrying the CLI cannot change that; keep the exact reason
        // visible and let an explicit refresh retry it.
        state.routesInitialized = true;
        const providerReasons = (discovery.providers ?? [])
          .map((provider) => provider.reason).filter(Boolean);
        noteOpenCodeRouteNotice(state, discovery.status,
          discovery.reason ?? (providerReasons.length
            ? "no configured OpenCode provider has an admitted route: " + providerReasons.join("; ")
            : "no configured OpenCode provider has a supported route"));
      }
      const hostRuntime = state.routes[0]?.runtime ?? state.oauthRoutes[0]?.runtime;
      if (hostRuntime && configureHarnessTrustedHostRoute) {
        try { await configureHarnessTrustedHostRoute('opencode', hostRuntime, { explicitRefresh: true }); }
        catch (error) { console.warn('OpenCode trusted-host route remains unavailable: ' + describe(error)); }
      }
      return { refreshed: true, status: discovery.status, discovery,
        ...(rejected.length ? { rejected } : {}) };
    })().catch((error) => {
      const reason = "OpenCode route materialization failed: " + describe(error);
      noteOpenCodeRouteFailure(state, "refresh-failed", reason);
      return { refreshed: false, status: "refresh-failed", reason };
    })
      .finally(() => { state.routeRefresh = null; });
    return state.routeRefresh;
  };
  let codexRuntime = null;
  let trustedHostCodexRuntime = null;
  let codexRole = null;
  const codexRuntimes = [];
  let grokRuntime = null;
  let grokRuntimeReady = null;
  const deepSeekRuntimes = [];
  let deepSeekRuntime = null;
  let qwenRuntime = null;
  let mcodeRuntime = null;
  let mcodeAdapterRegistered = false;
  const mimoRuntimes = [];
  let mimoRuntime = null;
  let vibeTrustedRuntime = null;
  let agyRuntime = null;
  let agyRole = null;
  const agyRuntimes = [];
  let grokAdapter = null;
  let grokRecheck = null;
  let grokRecheckDraining = false;
  const grokRuntimes = [];
  const piRoutes = [];
  const piApiKeyRoutes = [];
  const piRuntimes = [];
  const museRuntimes = [];
  let museRoute = null;
  const subscriptionControllers = new Map();
  const subscriptionRuntimes = new Map();
  let piAdapter = null;
  let piRefresh = null;
  let piRefreshDraining = false;
  let authRefresh = null;
  const TRUSTED_HOST_KINDS = ['codex-acp', 'agy', 'claude-code', 'deepseek',
    'grok-build', 'mcode', 'mimo', 'muse', 'opencode', 'pi', 'qwen-code', 'vibe'];
  let trustedHostRuntimeForKind, refreshTrustedHostRouteForKind, isTrustedHostRouteCurrent;
  let pendingFamilies = null;
  const providerUsageChecks = new Map();
  const deferredAuthRechecks = new Set();
  let authMaintenanceRequested = options.supervisorInternal !== true;

  // Only the Desktop bootstrap enables maintenance. CLI inventories and paid
  // qualification backends must not acquire implicit OAuth side effects.
  if (options.enableAuthRefresh === true && options.readOnlyDiagnostics !== true) {
    try {
      const module = await import(pathToFileURL(path.join(featureDir, 'host-auth-refresh.mjs')).href);
      authRefresh = await module.createHostAuthRefresh({ coreDir: options.coreDir,
        readExpiry: readCredentialExpiry,
        canRefresh: async kind => ['mcode', 'grok-build'].includes(kind) &&
          (!observedScopedAgentConfig || [...projectAgentStates.values()].some(scope =>
            scope?.agentStates?.[kind] === 'enabled' && (!scope.eligibilityOnDemand || host?.hasAgentAdapter(kind)))),
        afterRefresh: kind => {
          if (!host) return { ok: false, error: 'ACP_STARTUP_PENDING' };
          if (pendingFamilies?.has(kind)) {
            deferredAuthRechecks.add(kind);
            return { ok: false, error: 'ACP_STARTUP_PENDING' };
          }
          return kind === 'grok-build' ? recheckGrokLogin({ kind }) : recheckMcodeLogin();
        },
      });
    } catch { console.warn('ACP auth maintenance is unavailable; use the owner terminal login'); }
  }
  let disabledCandidates, startupJobs;
  const startupKinds = ['mimo', 'mcode', 'qwen-code', 'deepseek', 'claude-code', 'codex-acp',
    'agy', 'grok-build', 'opencode', 'pi', 'muse', 'vibe'];
  const startupTiming = options.readOnlyDiagnostics === true ? () => false :
    createCouncilStartupTiming(rootDir, options.startupStartedAt);
  const profiledInventoryKinds = new Set();
  function beginStartupInventoryProfile(kind) {
    if (options.readOnlyDiagnostics === true || !startupKinds.includes(kind) || profiledInventoryKinds.has(kind)) return null;
    profiledInventoryKinds.add(kind);
    startupTiming('inventory-begin', kind);
    return (phase, outcome) => startupTiming(phase, kind, outcome);
  }
  const order = Array.isArray(options.startupPriorityKinds) ? options.startupPriorityKinds : [];
  // Default-enabled agents are available to check, not selected for startup.
  // Only an existing selection in a project without a council can warm here.
  pendingFamilies = new Set(initialEligibilityOnDemand && initialCouncilPresent ? [] :
    startupKinds.filter(kind => (initialAgentStates === null || initialAgentStates[kind] === 'enabled') &&
      (!initialEligibilityOnDemand || order.includes(kind))));
  let startupRevision = 0, startupDraining = false;
  let trustedHostRoutesRevision = 0;
  let trustedHostCheckCount = 0;
  const activeTrustedHostChecks = new Map();
  function waitForTrustedHostCheck(agent, trigger, operation) {
    const check = ++trustedHostCheckCount;
    const started = performance.now();
    const trace = (stage, result = null) => {
      if (options.readOnlyDiagnostics !== true) recordTrustedHostRouteCheck(rootDir, {
        agent, trigger, check, stage, result, elapsedMs: performance.now() - started,
      });
    };
    return boundedTrustedHostRouteRefresh(async () => {
      const running = activeTrustedHostChecks.get(agent) ?? 0;
      activeTrustedHostChecks.set(agent, running + 1);
      if (running === 0) trustedHostRoutesRevision++;
      trace('begin');
      try {
        const result = await operation(trace);
        trace('settled', result?.ok === true ? 'ready' : 'held');
        return result;
      } catch (error) {
        trace('settled', 'error');
        throw error;
      } finally {
        const remaining = activeTrustedHostChecks.get(agent) - 1;
        if (remaining > 0) activeTrustedHostChecks.set(agent, remaining);
        else {
          activeTrustedHostChecks.delete(agent);
          trustedHostRoutesRevision++;
        }
      }
    }, TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS, () => trace('wait-deadline', 'timeout'));
  }
  try {
    disabledCandidates = await Promise.all(DISABLED_CANDIDATES.map((spec) =>
      !startupPacer && (initialAgentStates === null || initialAgentStates[spec.kind] === 'enabled')
        ? loadDisabledCandidate(featureDir, spec)
        : { ...unavailableCandidate(spec), status: 'not-ready', reason: 'Agent is not enabled in this project' }));
    startupJobs = [
      async () => {
        const index = disabledCandidates.findIndex(row => row.kind === 'mimo');
        try {
          const module = await import(pathToFileURL(path.join(featureDir, 'host-mimo-runtime.mjs')).href);
          const runtime = module.createMimoRuntime({ featureDir, coreDir: options.coreDir });
          mimoRuntimes.push(runtime);
          const proof = await runtime.verifyRuntime();
          if (proof.eligible) mimoRuntime = runtime;
          else if (index >= 0) disabledCandidates[index] = { ...disabledCandidates[index], reason: proof.reason };
        } catch (error) {
          if (error.code !== 'ENOENT' && index >= 0) disabledCandidates[index] = {
            ...disabledCandidates[index], status: 'prerequisite-mismatch', reason: 'MiMo runtime could not be verified' };
        }
      },
      async () => {
        const index = disabledCandidates.findIndex(row => row.kind === 'mcode');
        try {
          const module = await import(pathToFileURL(path.join(featureDir, 'host-mcode-runtime.mjs')).href);
          if (authRefresh) await authRefresh.refresh('mcode', { automatic: true });
          if (startupDraining) return;
          mcodeRuntime = module.createMcodeRuntime({ featureDir, coreDir: options.coreDir });
          deepSeekRuntimes.push(mcodeRuntime);
          const proof = await mcodeRuntime.verifyRuntime();
          if (!proof.eligible) {
            if (index >= 0) disabledCandidates[index] = { ...disabledCandidates[index], reason: proof.reason };
            mcodeRuntime = null;
          }
        } catch (error) {
          if (error.code !== 'ENOENT' && index >= 0) disabledCandidates[index] = {
            ...disabledCandidates[index], status: 'prerequisite-mismatch', reason: 'Mcode runtime could not be verified' };
        }
      },
      async () => {
        const index = disabledCandidates.findIndex(row => row.kind === 'qwen-code');
        try {
          const module = await import(pathToFileURL(path.join(featureDir, 'host-qwen-runtime.mjs')).href);
          qwenRuntime = module.createQwenRuntime({ featureDir, coreDir: options.coreDir });
          deepSeekRuntimes.push(qwenRuntime);
          const proof = await qwenRuntime.verifyRuntime();
          if (!proof.eligible) {
            if (index >= 0) disabledCandidates[index] = { ...disabledCandidates[index], reason: proof.reason };
            qwenRuntime = null;
          }
        } catch (error) {
          if (error.code !== 'ENOENT' && index >= 0) disabledCandidates[index] = {
            ...disabledCandidates[index], status: 'prerequisite-mismatch', reason: 'Qwen runtime could not be verified' };
        }
      },
      async (jobOptions = {}) => {
        const index = disabledCandidates.findIndex(row => row.kind === 'deepseek');
        try {
          const module = await import(pathToFileURL(path.join(featureDir, 'host-deepseek-runtime.mjs')).href);
          deepSeekRuntime = module.createDeepSeekRuntime({ featureDir, writerScopeRootDir: rootDir });
          deepSeekRuntimes.push(deepSeekRuntime);
          // Start passive route verification before adapter discovery so that
          // model selection and the closure walk can proceed independently.
          // Cold retry defers route refresh until after model discovery so one
          // explicit check runs a single trusted-host route refresh.
          if (jobOptions?.configureTrustedHost !== false) {
            waitForTrustedHostCheck('deepseek', 'startup', onStage =>
              configureHarnessTrustedHostRoute('deepseek', deepSeekRuntime, { onStage }))
              .catch(() => console.warn('DeepSeek trusted-host route refresh failed'));
          }
        } catch (error) {
          if (error.code !== 'ENOENT' && index >= 0) disabledCandidates[index] = {
            ...disabledCandidates[index], status: 'prerequisite-mismatch', reason: 'DeepSeek runtime could not be verified' };
        }
      },
      async () => {
        try {
          const runtimeModule = await import(pathToFileURL(path.join(featureDir, CLAUDE_RUNTIME_MODULE)).href);
          claudeRuntime = runtimeModule.createClaudeRuntime({ featureDir, home: ownerHome, env: runtimeEnv,
            diagnosticsRoot: options.readOnlyDiagnostics !== true ? rootDir : null });
          claudeRuntimes.push(claudeRuntime);
          const proof = await claudeRuntime.verifyRuntime();
          if (!proof.eligible) {
            claudeCandidate = { ...claudeCandidate, status: "prerequisite-mismatch",
              reason: proof.reason ?? "the pinned Claude runtime or confinement is unavailable" };
          } else {
            claudeRole = { roleId: "claude-readonly-contributor" };
          }
        } catch (error) {
          claudeCandidate = { ...claudeCandidate, status: "prerequisite-mismatch",
            reason: "Claude's packaged runtime is unavailable: " + describe(error) };
        }

      },
      async () => {
        const codexIndex = disabledCandidates.findIndex((candidate) => candidate.kind === "codex-acp");
        if (codexIndex >= 0 && disabledCandidates[codexIndex].status === "not-ready") {
          try {
            const runtimeModule = await import(pathToFileURL(path.join(featureDir, CODEX_RUNTIME_MODULE)).href);
            codexRuntime = runtimeModule.createCodexRuntime({ featureDir, env: runtimeEnv,
              writerScopeRootDir: rootDir, appRoot: options.appRoot ?? path.resolve(featureDir, "../../..") });
            trustedHostCodexRuntime = codexRuntime;
            codexRuntimes.push(codexRuntime);
            const proof = await codexRuntime.verifyRuntime({ fresh: true });
            if (!proof.prerequisitesVerified || !proof.confinementVerified) {
              throw new Error(proof.reason ?? "the Codex ACP runtime is unavailable");
            }
            codexRole = { roleId: "codex-readonly-contributor", runtimeRevision: proof.runtimeRevision };
          } catch (error) {
            disabledCandidates[codexIndex] = { ...disabledCandidates[codexIndex], status: "not-ready",
              reason: "Codex ACP runtime check failed: " + describe(error) };
            codexRuntime = null;
            codexRole = null;
          }
        }
      },
      async () => {
        const agyIndex = disabledCandidates.findIndex((candidate) => candidate.kind === "agy");
        if (agyIndex >= 0 && disabledCandidates[agyIndex].status === "not-ready") {
          try {
            const runtimeModule = await import(pathToFileURL(path.join(featureDir, AGY_RUNTIME_MODULE)).href);
            agyRuntime = runtimeModule.createAgy111CandidateRuntime({ featureDir });
            agyRuntimes.push(agyRuntime);
            const proof = await agyRuntime.verifyRuntime();
            if (!proof.eligible) throw new Error(proof.reason);
            agyRole = { roleId: "agy-readonly-contributor", runtimeRevision: proof.runtimeRevision };
          } catch (error) {
            disabledCandidates[agyIndex] = { ...disabledCandidates[agyIndex], status: "not-ready",
              reason: "AGY runtime check failed: " + describe(error) };
            agyRuntime = null;
            agyRole = null;
          }
        }
      },
      async () => {
        const grokIndex = disabledCandidates.findIndex((candidate) => candidate.kind === "grok-build");
        if (grokIndex >= 0 && disabledCandidates[grokIndex].status === "not-ready") {
          try {
            const runtimeModule = await import(pathToFileURL(path.join(featureDir, GROK_RUNTIME_MODULE)).href);
            if (authRefresh) await authRefresh.refresh('grok-build', { automatic: true });
            grokRuntime = runtimeModule.createGrokRuntime({ featureDir, refreshHostLogin: null });
            grokRuntimes.push(grokRuntime);
            const proof = await grokRuntime.verifyRuntime();
            if (!proof.eligible || !proof.egressVerified)
              throw new Error(proof.reason ?? "Grok Build runtime is unavailable");
            grokRuntimeReady = true;
          } catch (error) {
            disabledCandidates[grokIndex] = { ...disabledCandidates[grokIndex], status: "not-ready",
              reason: "Grok Build runtime unavailable: " + describe(error) };
            // Keep the pinned runtime for an owner-triggered credential recheck.
            // An unavailable runtime cannot dispatch a prompt.
          }
        }
      },
      async () => {
        const openCodeIndex = disabledCandidates.findIndex((candidate) => candidate.kind === "opencode");
        if (openCodeIndex >= 0 && disabledCandidates[openCodeIndex].status === "not-ready") {
          const stored = openCodeProjectContextStorage.getStore();
          const targetRoot = stored?.hasProjectRoot ? stored.projectRoot : undefined;
          const targetState = getOpenCodeState(targetRoot);
          startupOpenCodeState = targetState;
          // A failed registration can be retried. Rebuild the route list so
          // previous successful proofs cannot create duplicate registrations.
          if (!host.hasAgentAdapter("opencode")) {
            targetState.routes.length = 0;
            targetState.oauthRoutes.length = 0;
          }
          const rejected = [];
          let runtimeModule;
          try {
            runtimeModule = await import(pathToFileURL(path.join(featureDir, OPENCODE_RUNTIME_MODULE)).href);
            if (typeof runtimeModule.createOpenCode2012RouteRuntime !== "function") {
              throw new Error("the exact provider route runtime is not staged");
            }
          } catch (error) {
            rejected.push("runtime: " + describe(error));
          }
          let discoveredModels = [];
          let discoveryStatus = null;
          let discoveryRoutes = 0;
          let discoveryFailed = false;
          if (runtimeModule) {
            let routes = [];
            try {
              discoveredModels = await refreshOpenCodeCliCatalog(targetRoot);
              const discovery = await runtimeModule.discoverOpenCodeProviderRoutes({
                featureDir, home: ownerHome, projectRoot: resolveOpenCodeInputRoot(targetRoot),
                env: runtimeEnv, models: discoveredModels,
              });
              targetState.providerDiscovery = discovery;
              discoveryStatus = discovery.status;
              discoveryRoutes = discovery.routes.length;
              if (discovery.status === "models-missing" || discovery.status === "models-invalid") {
                rejected.push('model discovery: ' + discovery.reason);
              } else if (discovery.status === "empty") {
                rejected.push('no configured provider models were advertised by the system OpenCode CLI');
              } else {
                routes = discovery.routes;
                if (!routes.length) rejected.push('no configured provider has a source-bound route' +
                  (discovery.reason ? ': ' + discovery.reason : ''));
                for (const provider of discovery.providers)
                  if (provider.reason) rejected.push(`${provider.id}: ${provider.reason}`);
              }
            } catch (error) {
              discoveryFailed = true;
              rejected.push('model discovery: ' + describe(error));
            }
            const results = new Array(routes.length);
            // OpenCode routes have independent confined runtimes. Two startup
            // proofs can run together while each keeps its own cleanup and
            // the registered routes retain the configured order.
            await runStartupFamilies(routes.map((route, index) => async () => {
              try {
                const runtime = runtimeModule.createOpenCode2012RouteRuntime({ featureDir,
                  modelId: route.modelId, route: route.route, rootDir,
                  getListedModelIds: () => targetState.cliCatalog?.models.map(model => model.id) ?? [] });
                openCodeRuntimes.push(runtime);
                const proof = await runtime.verifyRuntime({ fresh: true });
                if (!proof.eligible) throw new Error(proof.reason ?? "the confined OpenCode runtime is unavailable");
                results[index] = { route: { modelId: route.modelId, projectKey: targetState.key, runtime, providerWide: true,
                  authority: route.authority, runtimeRevision: proof.runtimeRevision,
                  ...(route.route ? { route: route.route } : {}) } };
              } catch (error) {
                results[index] = { error: `${route.modelId}: ${describe(error)}` };
              }
            }), 2);
            for (const result of results) {
              if (result?.route) targetState.routes.push(result.route);
              else if (result?.error) rejected.push(result.error);
            }
          }
          for (const route of acpProviderRoutes("opencode")) {
            const selected = discoveredModels.find(model => model.id?.startsWith(`${route.providerId}/`));
            if (!selected) continue;
            try {
              const module = await import(pathToFileURL(path.join(featureDir, OPENCODE_OAUTH_RUNTIME_MODULE)).href);
              const runtime = module.createOpenCodeCurrentOauthRuntime({ featureDir,
                providerId: route.providerId, modelId: selected.id, home: ownerHome, env: runtimeEnv,
                loadWriteTarget: childId => host.loadRecordedWriteTarget(childId),
                dbPath: path.join(ownerHome, ".local/share/opencode/opencode.db"),
                loadCliListing: () => loadOpenCodeCliListing(targetRoot) });
              openCodeRuntimes.push(runtime);
              const proof = await runtime.verifyRuntime({ fresh: true });
              if (proof?.eligible !== true) throw new Error(proof?.reason ?? "OpenCode OAuth runtime is unavailable");
              targetState.oauthRoutes.push({ providerId: route.providerId,
                modelId: selected.id, projectKey: targetState.key, authority: route.authority, runtime,
                runtimeRevision: proof.runtimeRevision });
            } catch (error) { rejected.push(`${route.providerId}: ${describe(error)}`); }
          }
          const materializedCount = targetState.routes.length + targetState.oauthRoutes.length;
          if (materializedCount > 0 || discoveryStatus === "empty") {
            // A proven route set, or a provider-free owner configuration that
            // was read cleanly, is settled. It is not a retryable failure.
            targetState.routesInitialized = true;
            clearOpenCodeRouteFailure(targetState);
          } else if (!runtimeModule || discoveryFailed ||
              discoveryStatus === "models-missing" || discoveryStatus === "models-invalid" ||
              discoveryRoutes > 0) {
            // A transient first materialization (unavailable runtime, CLI
            // listing failure, or routes that failed their proof) keeps its
            // exact reason and a bounded retry window so the first readiness
            // check can recover without an owner-triggered refresh.
            noteOpenCodeRouteFailure(targetState,
              discoveryStatus ?? (runtimeModule ? "models-missing" : "runtime-unavailable"),
              "OpenCode has no ready provider route: " + rejected.join("; "));
          } else {
            targetState.routesInitialized = true;
            const providerReasons = (targetState.providerDiscovery?.providers ?? [])
              .map((provider) => provider.reason).filter(Boolean);
            noteOpenCodeRouteNotice(targetState, discoveryStatus ?? "not-ready",
              targetState.providerDiscovery?.reason ?? (providerReasons.length
                ? "no configured OpenCode provider has an admitted route: " + providerReasons.join("; ")
                : "no configured OpenCode provider has a supported route"));
          }
          if (targetState.routes.length + targetState.oauthRoutes.length === 0) {
            disabledCandidates[openCodeIndex] = { ...disabledCandidates[openCodeIndex],
              status: "not-ready", reason: "OpenCode has no ready provider route: " +
                rejected.join("; ").slice(0, 750) };
          }
        }
      },
      async () => {
        const piIndex = disabledCandidates.findIndex((candidate) => candidate.kind === "pi");
        if (piIndex >= 0 && disabledCandidates[piIndex].status === "not-ready") {
          const rejected = [];
          // Only this startup cohort shares the pinned-tree scan. Every route
          // still proves its own confinement and every later launch rechecks
          // its runtime independently. Do not retain this map after startup.
          const trees = new Map();
          const startupTreeDigest = (root, digest) => {
            if (!trees.has(root)) trees.set(root, Promise.resolve().then(() => digest(root)));
            return trees.get(root);
          };
          const routes = [
            ...acpProviderRoutes("pi").map(role => ({ role, subscription: true })),
            ...PI_API_KEY_ROUTES.map(role => ({ role, subscription: false })),
          ];
          const results = new Array(routes.length);
          await runStartupFamilies(routes.map(({ role, subscription }, index) => async () => {
            if (startupDraining) return;
            startupTiming('provider-begin', 'pi', null, role.providerId);
            try {
              const module = await import(pathToFileURL(path.join(featureDir,
                subscription ? PI_RUNTIME_MODULE : PI_API_KEY_RUNTIME_MODULE)).href);
              const createRuntime = subscription ? module.createPiProviderFreeCandidateRuntime : module.createPiApiKeyCandidateRuntime;
              const runtime = createRuntime({ featureDir, writerScopeRootDir: rootDir,
                providerId: role.providerId, loadWriteTarget: childId => host.loadRecordedWriteTarget(childId) });
              piRuntimes.push(runtime);
              const proof = await runtime.verifyRuntime({ fresh: true, startupTreeDigest });
              if (proof?.eligible !== true) throw new Error(proof?.reason ?? "Pi provider runtime is unavailable");
              results[index] = { subscription, route: { providerId: role.providerId, runtime,
                runtimeRevision: proof.runtimeRevision, ...(!subscription ?
                  { worktreeRole: { agentKind: "pi", providerId: role.providerId, roleId: role.worktreeRoleId } } : {}) } };
              startupTiming('provider-settled', 'pi', 'success', role.providerId);
            } catch (error) {
              startupTiming('provider-settled', 'pi', 'failure', role.providerId);
              results[index] = { error: `${role.providerId}: ${describe(error)}` };
            }
          }), 2);
          for (const result of results) {
            if (result?.route) (result.subscription ? piRoutes : piApiKeyRoutes).push(result.route);
            else if (result?.error) rejected.push(result.error);
          }
          if (piRoutes.length + piApiKeyRoutes.length === 0) {
            disabledCandidates[piIndex] = { ...disabledCandidates[piIndex], status: "not-ready",
              reason: "Pi has no available provider route: " + rejected.join("; ").slice(0, 700) };
          }
        }
      },
      async () => {
        const museIndex = disabledCandidates.findIndex((candidate) => candidate.kind === "muse");
        if (museIndex >= 0 && disabledCandidates[museIndex].status === "not-ready") {
          try {
            const runtimeModule = await import(pathToFileURL(path.join(featureDir, MUSE_RUNTIME_MODULE)).href);
            const runtime = runtimeModule.createMuseCandidateRuntime({ featureDir, rootDir });
            museRuntimes.push(runtime);
            const proof = await runtime.verifyRuntime({ fresh: true });
            if (proof?.eligible !== true || proof.runtimeIdentityVerified !== true ||
                proof.confinementVerified !== true || proof.providerEgressVerified !== true)
              throw new Error(proof?.reason ?? "Muse runtime is unavailable");
            museRoute = { runtime, runtimeRevision: proof.runtimeRevision };
          } catch (error) {
            disabledCandidates[museIndex] = { ...disabledCandidates[museIndex], status: "not-ready",
              reason: "Muse runtime unavailable: " + describe(error).slice(0, 700) };
          }
        }
      }
    ];
    const readinessCache = null;
    let planApprovalStore = null;
    try { if (options.readOnlyDiagnostics !== true) planApprovalStore = createPlanApprovalStore({ rootDir }); }
    catch (error) { console.warn('ACP automatic plan approval is unavailable: ' + describe(error)); }
    // Every family adds its verified route to the same process-owned registry.
    // Registering a route makes it selectable; it does not grant host access.
    trustedHostRoutes = options.trustedHostRoutes ?? createTrustedHostRoutes();
    const harnessRouteGenerations = new Map();
    const harnessRouteRefreshes = new Map();
    const harnessRouteRefreshFollowUps = createTrustedHostRouteRefreshFollowUps();
    getClaudeRouteRefreshStage = runtime => {
      const flight = harnessRouteRefreshes.get('claude-code');
      if (!flight || flight.runtime !== runtime) return null;
      return flight.stage === 'descriptor' ? runtime?.trustedHostVerificationStage?.() ?? flight.stage : flight.stage;
    };
    deepSeekRouteRefresh = createDeepSeekTrustedHostRouteRefresh({
      routes: trustedHostRoutes,
      getRuntime: () => startupDraining ? null : deepSeekRuntime,
      onSettled: result => {
        trustedHostRoutesRevision++;
        if (!result.ok) console.warn(`DeepSeek trusted-host route remains unavailable: ${result.reason}`);
      },
    });
    configureTrustedHostRoutes = async ({ refresh = false, mayRegister = () => true, onStage } = {}) => {
      if (options.trustedHostRoutes != null || trustedHostCodexRuntime === null) return;
      try {
        const configuration = readTrustedHostConfig({ env: runtimeEnv });
        if (configuration.status !== 'valid' && configuration.status !== 'missing') {
          console.warn('ACP trusted-host configuration is ignored: ' +
            (configuration.error?.message ?? 'invalid configuration'));
          return;
        }
        onStage?.('descriptor');
        const runtime = await trustedHostCodexRuntime.trustedHostRuntimeDescriptor({ fresh: refresh });
        if (!runtime.ok) {
          console.warn('ACP trusted-host runtime identity is unavailable: ' + describe(runtime.reason));
          return;
        }
        if (startupDraining || !mayRegister()) return { ok: false };
        onStage?.('registration');
        const configured = createConfiguredTrustedHostRoutes({ configuration,
          runtimeDescriptor: runtime.descriptor, routes: trustedHostRoutes, replaceExisting: refresh });
        if (!configured.ok) console.warn('ACP trusted-host route was not registered: ' + configured.reason);
        return configured;
      } finally { trustedHostRoutesRevision++; }
    };
    configureHarnessTrustedHostRoute = async (kind, runtime, { explicitRefresh = false, deadlineMs = null, teamworkModes = [false, true], onStage } = {}) => {
      if (options.trustedHostRoutes != null) return { ok: true };
      if (kind === 'deepseek') {
        onStage?.('descriptor');
        const refresh = () => deepSeekRouteRefresh.refresh(teamworkModes, { fresh: explicitRefresh });
        return explicitRefresh ? boundedTrustedHostRouteRefresh(refresh, TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS) : refresh();
      }
      if (kind !== 'claude-code' && typeof runtime?.trustedHostRuntimeDescriptor !== 'function') return { ok: false };
      const running = harnessRouteRefreshes.get(kind);
      if (running && (kind !== 'claude-code' || running.runtime === runtime)) {
        if (!explicitRefresh || running.explicitRefresh) return running.promise;
        // An explicit refresh waits for the older flight only inside the
        // caller's deadline. The older flight is superseded by the generation
        // guard once this attempt starts, so its late answer cannot register a
        // route, and a probe that never answers cannot hold the caller open.
        return harnessRouteRefreshFollowUps(kind, running, async () => {
          if (harnessRouteRefreshes.get(kind) === running) harnessRouteRefreshes.delete(kind);
          return configureHarnessTrustedHostRoute(kind, runtime, { explicitRefresh: true, onStage });
        }, { deadlineMs });
      }
      // Pi can gain a provider and MiniMax can regain login on refresh. Their
      // existing host routes remain bound to the registered runtime identity;
      // do not attempt duplicate registration or report a false route failure.
      if (!explicitRefresh && (kind === 'pi' || kind === 'mcode') && trustedHostRoutes.list().some(route => route.kind === kind)) return { ok: true };
      const generation = (harnessRouteGenerations.get(kind) ?? 0) + 1;
      harnessRouteGenerations.set(kind, generation);
      const flight = { promise: null, explicitRefresh, runtime, stage: null };
      const refresh = (async () => {
        try {
          const registered = await refreshHarnessTrustedHostRuntimeRoute({ kind, runtime, routes: trustedHostRoutes,
            fresh: explicitRefresh,
            mayRegister: () => !startupDraining && harnessRouteGenerations.get(kind) === generation &&
              (kind !== 'claude-code' || claudeRuntime === runtime),
            onStage: stage => { flight.stage = stage; onStage?.(stage); } });
          if (!registered.ok) console.warn(`${kind} trusted-host route remains unavailable: ${registered.reason}`);
          return registered;
        } finally { trustedHostRoutesRevision++; }
      })();
      flight.promise = refresh;
      harnessRouteRefreshes.set(kind, flight);
      try { return await refresh; }
      finally { if (harnessRouteRefreshes.get(kind) === flight) harnessRouteRefreshes.delete(kind); }
    };
    trustedHostRuntimeForKind = (kind, projectRoot = options.projectRoot) => {
      const openCode = kind === 'opencode' ? findOpenCodeState(projectRoot) : null;
      return ({
        agy: agyRuntime, 'claude-code': claudeRuntime,
        deepseek: deepSeekRuntime, 'grok-build': grokRuntime, mcode: mcodeRuntime,
        mimo: mimoRuntime, muse: museRoute?.runtime,
        opencode: openCode?.routes[0]?.runtime ?? openCode?.oauthRoutes[0]?.runtime,
        pi: (piRoutes[0] ?? piApiKeyRoutes[0])?.runtime,
        'qwen-code': qwenRuntime, vibe: vibeTrustedRuntime,
      })[kind] ?? null;
    };
    refreshTrustedHostRouteForKind = async (kind, projectRoot = options.projectRoot, trigger = 'model-refresh') => {
      if (!TRUSTED_HOST_KINDS.includes(kind)) return null;
      if (kind === 'codex-acp') {
        if (options.trustedHostRoutes != null || trustedHostCodexRuntime === null) return null;
        return waitForTrustedHostCheck(kind, trigger, onStage => configureTrustedHostRoutes({ refresh: true, onStage }));
      }
      const runtime = trustedHostRuntimeForKind(kind, projectRoot);
      return waitForTrustedHostCheck(kind, trigger, onStage => configureHarnessTrustedHostRoute(kind, runtime, {
        explicitRefresh: true, deadlineMs: TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS, onStage,
      }));
    };
    isTrustedHostRouteCurrent = async (kind, route, { projectRoot = options.projectRoot, deepSeekTeamwork = false } = {}) => {
      if (options.trustedHostRoutes != null || typeof route?.runtimeDigest !== 'string') return false;
      if (kind === 'deepseek' &&
          (route.routeId === 'deepseek-teamwork-trusted-host') !== (deepSeekTeamwork === true)) {
        return false;
      }
      const runtime = kind === 'codex-acp' ? trustedHostCodexRuntime : trustedHostRuntimeForKind(kind, projectRoot);
      if (typeof runtime?.trustedHostRuntimeDescriptor !== 'function') return false;
      const checked = await boundedTrustedHostRouteRefresh(async () => {
        try {
          const observed = kind === 'deepseek'
            ? await runtime.trustedHostRuntimeDescriptor({ fresh: true, teamwork: deepSeekTeamwork === true })
            : await runtime.trustedHostRuntimeDescriptor({ fresh: true });
          return {
            ok: true,
            current: Boolean(observed?.ok && observed.descriptor?.agentKind === kind &&
              observed.descriptor.runtimeDigest === route.runtimeDigest),
          };
        } catch {
          return { ok: true, current: false };
        }
      }, TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS);
      return checked?.ok === true && checked.current === true;
    }
    const trustedHostActiveRegistry = createTrustedHostActiveRegistry({
      readTurnActivity: childId => host?.trustedHostTurnActivity?.(childId) });
    const trustedHostScopes = await createTrustedHostScopeManager({ rootDir, env: runtimeEnv,
      gatePath: path.join(featureDir, 'host-scope-gate') });
    const pendingTrustedHostMcpCleanup = new Map();
    const retainTrustedHostMcpCleanup = (childId, retryCleanup) => {
      if (typeof retryCleanup !== 'function' || pendingTrustedHostMcpCleanup.has(childId)) return;
      const entry = { timer: null, attempts: 0 };
      pendingTrustedHostMcpCleanup.set(childId, entry);
      const schedule = () => {
        if (pendingTrustedHostMcpCleanup.get(childId) !== entry) return;
        const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(entry.attempts++, 5));
        entry.timer = setTimeout(() => void retry(), delayMs);
        entry.timer.unref?.();
      };
      const retry = async () => {
        const retired = await retryTrustedHostMcpStartupCleanup({ registry: trustedHostActiveRegistry,
          scopes: trustedHostScopes, childId, retryCleanup });
        if (retired && typeof host?.recoverUnboundTrustedHostCleanup === 'function') {
          try {
            if (await host.recoverUnboundTrustedHostCleanup(childId)) {
              pendingTrustedHostMcpCleanup.delete(childId);
              return;
            }
          } catch { /* A later check will retry after in-flight startup settles. */ }
        }
        schedule();
      };
      schedule();
    };
    createTrustedHostTransport = async ({ trustedHost, childId, projectRoot, worktree, workspaceClaim,
      assertTargetCurrent, diagnostics = null, prepareLaunch = null, cleanupLaunch = null } = {}) => {
      if (trustedHostRoutes === null || typeof trustedHostRoutes?.get !== 'function') {
        return { ok: false, reason: 'route-registry-unavailable' };
      }
      if (!workspaceClaim || typeof workspaceClaim.root !== 'string' ||
          !path.isAbsolute(workspaceClaim.root) || await realpath(workspaceClaim.root).catch(() => null) !== workspaceClaim.root) {
        return { ok: false, reason: 'workspace-claim-not-canonical' };
      }
      if (trustedHost?.expectedWorkspaceIdentity != null) {
        const previousAssert = assertTargetCurrent;
        assertTargetCurrent = () => {
          if (typeof previousAssert === 'function') previousAssert();
          assertTrustedWorkspaceIdentity(workspaceClaim.root, trustedHost.expectedWorkspaceIdentity);
        };
        try { assertTargetCurrent(); }
        catch { return { ok: false, reason: 'workspace-identity-changed' }; }
      }
      if (workspaceClaim.targetMode === 'isolated-worktree') {
        if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) ||
            await realpath(projectRoot).catch(() => null) !== projectRoot) {
          return { ok: false, reason: 'isolated-copy-unverified' };
        }
        const attested = attestIsolatedWorkspaceClaim({ claim: workspaceClaim, sourceRoot: projectRoot,
          worktree, assertTargetCurrent });
        if (!attested.ok) return attested;
        workspaceClaim = attested.claim;
      }
      // The system adapter may have been upgraded after the route was
      // selected. Refresh its observed identity at the actual launch seam.
      const selectedKind = trustedHost?.selection?.snapshot?.().agentKind;
      if (options.trustedHostRoutes == null && ['agy', 'codex-acp', 'claude-code', 'grok-build'].includes(selectedKind)) {
        const runtime = selectedKind === 'codex-acp' ? trustedHostCodexRuntime :
          selectedKind === 'claude-code' ? claudeRuntime : selectedKind === 'agy' ? agyRuntime : grokRuntime;
        const current = await verifySystemTrustedHostSelection(trustedHost.selection, runtime, selectedKind);
        if (!current.ok) return current;
      }
      const [{ StdioJsonRpcTransport }, launch] = await Promise.all([
        import(pathToFileURL(path.join(options.coreDir ?? path.join(featureDir, 'acp'),
          'stdio-transport.mjs')).href),
        import(pathToFileURL(path.join(featureDir, 'host-trusted-host-launch.mjs')).href),
      ]);
      if (typeof launch.createTrustedHostTransportForSelection !== 'function') {
        return { ok: false, reason: 'trusted-host-launch-unavailable' };
      }
      const launched = await launch.createTrustedHostTransportForSelection({
        selection: trustedHost?.selection,
        resolveCurrentSelection: trustedHost?.resolveCurrentSelection ?? null,
        routes: trustedHostRoutes,
        sessionId: childId,
        StdioJsonRpcTransport,
        workspaceClaim,
        activeRegistry: trustedHostActiveRegistry,
        scopeManager: trustedHostScopes,
        resumeAttemptId: trustedHost?.resumeAttemptId ?? null,
        assertSelectionCurrent: typeof assertTargetCurrent === 'function' ? assertTargetCurrent : null,
        prepareLaunch, cleanupLaunch,
      });
      if (!launched.ok) return launched;
      try {
        const { attachTrustedHostMcp } = await import(pathToFileURL(
          path.join(featureDir, 'host-trusted-host-mcp.mjs')).href);
        const transport = await attachTrustedHostMcp(launched.transport, {
          featureDir, coreDir: options.coreDir ?? path.join(featureDir, 'acp'),
          workspaceClaim, projectRoot, childId, route: trustedHost.selection.snapshot().agentKind,
          diagnostics, assertTargetCurrent, env: runtimeEnv,
          browserAccess: trustedHostBrowserAccess(trustedHost.selection),
        });
        return { ...launched, transport };
      } catch (error) {
        // No prompt is sent when selected MCP setup fails. Keep the launcher
        // responsible for proving that its owned process group has stopped.
        try { launched.transport.close(); } catch {}
        const brokerUnconfirmed = [error?.message, error?.code].some(value =>
          typeof value === 'string' && value.includes('CLEANUP_UNCONFIRMED'));
        let cleanup = null;
        try { cleanup = await launched.transport.reap({ retainLeaseOnConfirm: brokerUnconfirmed }); } catch {}
        if (brokerUnconfirmed) {
          // An unresolved broker may still own work outside the launched
          // process group. Stop the process, but keep the workspace claim held.
          retainTrustedHostMcpCleanup(childId, error?.retryCleanup);
          return { ok: false, reason: 'trusted-host-mcp-cleanup-unconfirmed',
            cleanup: { confirmed: false, reason: 'broker-cleanup-unconfirmed', processCleanup: cleanup } };
        }
        return { ok: false, reason: 'trusted-host-mcp-unavailable', cleanup };
      }
    };
    // The separate memory feature stages this sibling only when explicitly
    // enabled. Source-tree presence alone must not enable it in an ACP host.
    let memoryReader = options.memoryReader ?? null;
    if (memoryReader === null) {
      try { memoryReader = await loadStagedMemoryReader({ featureDir, env: runtimeEnv }); }
      catch { console.warn('ACP memory tools are unavailable: the staged reader could not be loaded.'); }
    }
    // Council follows the owner's private mode, and a fault while building it must not stop the host.
    let council = null;
    let councilRoutes = null;
    if (options.readOnlyDiagnostics !== true) {
      try {
        council = (options.createProductionCouncil ?? createProductionCouncil)({ rootDir });
        councilRoutes = createProductionCouncilRoutes(council);
      } catch { console.warn('ACP Council is unavailable; ACP runs without it.'); }
    }
    host = createHost({ storeFactory, rootDir, planApprovalStore, memoryReader, supervised: options.supervisorInternal === true,
      councilRoutes,
      protectedEvidence: council?.protectedEvidence ?? null,
      desktopInventory: startupPacer !== null,
      readPiInventorySnapshot: () => piAdapter?.readinessSnapshot?.(),
      readAcpControlState: options.readAcpControlState,
      refreshTrustedHostRouteForModel: async (kind, projectRoot = options.projectRoot) => {
        const result = await refreshTrustedHostRouteForKind(kind, projectRoot);
        if (result === null) return null;
        return modelRouteRefreshOutcome(result, trustedHostRoutesRevision);
      },
      ...(options.trustedHostRoutes == null ? { isTrustedHostRouteCurrent } : {}),
      refreshTrustedHostRouteForResume: async (kind, projectRoot, resumeOptions = {}) => {
        if (options.trustedHostRoutes != null) return null;
        const deadlineMs = TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS;
        if (kind === 'codex-acp') {
          let current = true;
          return boundedTrustedHostRouteRefresh(
            async () => await configureTrustedHostRoutes({ refresh: true, mayRegister: () => current }) ?? { ok: false },
            deadlineMs, () => { current = false; });
        }
        const runtime = trustedHostRuntimeForKind(kind, projectRoot);
        if (!runtime) return null;
        const teamworkModes = kind === 'deepseek' && typeof resumeOptions?.deepSeekTeamwork === 'boolean'
          ? [resumeOptions.deepSeekTeamwork] : [false, true];
        return boundedTrustedHostRouteRefresh(
          () => configureHarnessTrustedHostRoute(kind, runtime, { explicitRefresh: true, deadlineMs, teamworkModes }),
          deadlineMs,
          () => harnessRouteGenerations.set(kind, (harnessRouteGenerations.get(kind) ?? 0) + 1));
      },
      // Installed Desktop follow-ups return an accepted local-dispatch receipt
      // instead of blocking on the model turn; direct host consumers keep the
      // settled default unless they opt in.
      defaultFollowUpCompletion: "accepted",
      readProjectAgentConfig,
      trustedHostRoutes,
      trustedHostScopes,
      // Every trusted launcher reserves this registry before spawning and
      // retires its entry only after its owned process group is confirmed empty.
      trustedHostOwnedGroupsEmpty: () => trustedHostActiveRegistry.list().length === 0,
      trustedHostWorkspaces: Object.freeze({ admit: trustedHostActiveRegistry.admit,
        turnConflicts: trustedHostActiveRegistry.turnConflicts }),
      trustedHostOwnedGroupEmpty: childId => typeof childId === "string" && childId.length > 0 &&
        !trustedHostActiveRegistry.list().some(entry => entry.sessionId === childId),
      canConfirmTrustedHostScopeRetired: (childId, proof) =>
        canConfirmTrustedHostScopeRetired(trustedHostActiveRegistry, childId, proof),
      confirmTrustedHostScopeRetired: (childId, proof, settings) =>
        confirmTrustedHostScopeRetired(trustedHostActiveRegistry, childId, proof, settings),
      checkPlanApproval: (params, context) => typeof options.checkPlanApproval === "function" && options.checkPlanApproval(params, context) === true,
      checkPlanFolderApproval: planFolderApprovalForHost(options.checkPlanFolderApproval),
      explainPlanApproval: params => typeof options.explainPlanApproval === "function" ? options.explainPlanApproval(params) : "diagnostic-unavailable",
      backgroundRetention: options.supervisorInternal === true && runtimeEnv.CODEX_LINUX_ACP_BACKGROUND_SESSIONS === "1",
      agentCandidates: [claudeCandidate, ...disabledCandidates].map(candidate =>
        pendingFamilies.has(candidate.kind) && candidate.status !== 'metadata-unavailable' ? { ...candidate, status: 'startup-pending',
          reason: 'Checking this agent before it can be used' } : candidate),
      readCredentialExpiry,
      beginStartupInventoryProfile,
      readRoutePausePolicy: options.readRoutePausePolicy ?? readOwnerRoutePausePolicy,
      readinessCache,
      diagnostics: options.grantDiagnostics ?? createGrantDiagnosticsSink(path.join(rootDir, GRANT_DIAGNOSTICS_FILE)) });
  } catch (error) {
    return unavailableRouter("the ACP child-task host could not start: " + describe(error),
      openCodeRuntimes, grokRuntimes, piRuntimes, claudeRuntimes, codexRuntimes,
      agyRuntimes, museRuntimes, deepSeekRuntimes, mimoRuntimes);
  }

  // Exact live-verification labels for proven models; a malformed list labels nothing.
  const currentCheckoutProvers = new Set();
  const ordinaryWorktreeKinds = new Set(['agy', 'claude-code', 'codex-acp', 'deepseek', 'mcode', 'qwen-code', 'mimo']);
  // Adapters whose source implements a current-branch launch on a verified folder
  // target, so an owner-granted folder can be written. Vibe has no
  // checkout launch path in source.
  const assignedFolderWriterKinds = new Set(['agy', 'claude-code', 'codex-acp', 'deepseek', 'grok-build',
    'mcode', 'mimo', 'muse', 'opencode', 'pi', 'qwen-code']);
  const registerAgentAdapter = descriptor => {
    if (startupDraining) throw new Error("ACP startup is draining");
    const capability = currentCheckoutSourceCapability(descriptor.kind);
    if (capability && !currentCheckoutProvers.has(descriptor.kind)) {
      host.registerCheckoutWriterProver(descriptor.kind, currentCheckoutOriginProof);
      currentCheckoutProvers.add(descriptor.kind);
    }
    // Preserve live accessor properties (the OpenCode facade reports the
    // current project's routes through them) instead of freezing one startup
    // snapshot for the whole host lifetime.
    const registered = copyLiveAdapterFields(descriptor, {
      ...(capability ? { nativeCurrentBranchRole: capability } : {}),
      ...(ordinaryWorktreeKinds.has(descriptor.kind)
        ? { worktreeRole: { roleId: `${descriptor.kind}-worktree` } } : {}),
      ...(assignedFolderWriterKinds.has(descriptor.kind)
        ? { assignedFolderWriterRole: { roleId: `${descriptor.kind}-assigned-folder-writer` } } : {}),
    });
    const result = host.registerAgentAdapter(registered);
    startupTiming('family-registered', descriptor.kind);
    return result;
  };

  async function registerPiAdapter() {
      const module = await import(pathToFileURL(path.join(featureDir, PI_API_KEY_ADAPTER_MODULE)).href);
      const adapter = await module.createPiExtendedMultiReadOnlyAdapter({ featureDir,
        subscriptionRoutes: piRoutes, apiKeyRoutes: piApiKeyRoutes,
        createTrustedHostTransport, ownerHome,
        onStartupRouteProfile: (phase, provider, outcome) =>
          startupTiming(phase === 'begin' ? 'provider-readiness-begin' : 'provider-readiness-settled',
            'pi', outcome ?? null, provider) });
      const catalogModule = await import(pathToFileURL(path.join(featureDir,
        "host-pi-provider-catalog.mjs")).href);
      registerAgentAdapter({ ...adapter,
        readinessCheck: async () => {
          const readiness = await adapter.readinessCheck();
          // Ready dynamic providers are in the adapter's current catalog, not
          // necessarily in the routes that existed when the host started.
          const readyProviders = new Set((readiness.modelOptions ?? []).map(model => model.id.split('/')[0]));
          return { ...readiness,
            configuredProviderIds: catalogModule.readPiConfiguredProviderIds({ home: ownerHome }),
            availableProviderCatalog: catalogModule.piProviderOptions({ home: ownerHome }).filter((entry) =>
              !disabledAcpProviderIds("pi").includes(entry.id) &&
              ![...piRoutes, ...piApiKeyRoutes].some((route) => route.providerId === entry.id) &&
              !readyProviders.has(entry.id)) };
        } });
      piAdapter = adapter;
  }
  async function registerStartupAdapter(kind) {
    if (kind === "deepseek" && (deepSeekRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, 'host-deepseek-adapter.mjs')).href);
        registerAgentAdapter(await module.createDeepSeekAdapter({ featureDir, runtime: deepSeekRuntime, createTrustedHostTransport, ownerHome,
          eagerStartupDiscovery: !startupPacer && options.readOnlyDiagnostics !== true &&
            Array.isArray(options.startupPriorityKinds) && options.startupPriorityKinds.includes('deepseek'),
          onStartupDiscovery: (phase, success) => phase === 'begin' ? startupTiming('models-begin', 'deepseek') :
            startupTiming('models-settled', 'deepseek', success ? 'success' : 'failure') }));
      } catch (error) {
        const index = disabledCandidates.findIndex(row => row.kind === 'deepseek');
        if (index >= 0) disabledCandidates[index] = { ...disabledCandidates[index], status: 'prerequisite-mismatch',
          reason: 'DeepSeek runtime or adapter could not be verified' };
        const failedRuntime = deepSeekRuntime;
        deepSeekRuntime = null;
        failedRuntime?.shutdown().catch(() => console.warn('DeepSeek verifier cleanup failed'));
        console.warn('DeepSeek ACP remains unavailable: ' + describe(error));
      }
    }

    if (kind === "mcode" && (mcodeRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, 'host-mcode-adapter.mjs')).href);
        registerAgentAdapter(await module.createMcodeAdapter({ featureDir, coreDir: options.coreDir, runtime: mcodeRuntime, createTrustedHostTransport, ownerHome }));
        mcodeAdapterRegistered = true;
      } catch (error) { console.warn('Mcode ACP remains unavailable: ' + describe(error)); }
    }

    if (kind === "qwen-code" && (qwenRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, 'host-qwen-adapter.mjs')).href);
        registerAgentAdapter(await module.createQwenAdapter({ featureDir, coreDir: options.coreDir, runtime: qwenRuntime, createTrustedHostTransport, ownerHome }));
      } catch (error) { console.warn('Qwen ACP remains unavailable: ' + describe(error)); }
    }

    if (kind === "mimo" && (mimoRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, 'host-mimo-adapter.mjs')).href);
        registerAgentAdapter(await module.createMimoAdapter({ featureDir, coreDir: options.coreDir, runtime: mimoRuntime, createTrustedHostTransport }));
      } catch (error) { console.warn('MiMo ACP remains unavailable: ' + describe(error)); }
    }

    if (kind === "claude-code" && (claudeRole !== null && claudeRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, CLAUDE_ADAPTER_MODULE)).href);
        const adapter = await module.createClaudeReadOnlyAdapter({ featureDir,
          runtimeRole: claudeRole,
          ownerHome,
          verifyRuntime: claudeRuntime.verifyRuntime,
          resolveReadOnlyTarget: claudeRuntime.resolveReadOnlyTarget,
          createConfinedTransport: claudeRuntime.createConfinedTransport,
          createTrustedHostTransport,
          probeModelOptions: claudeRuntime.probeModelOptions,
          shutdownRuntime: claudeRuntime.shutdown });
        registerAgentAdapter(adapter);
      } catch (error) {
        claudeCandidate = { ...claudeCandidate, status: "not-ready",
          reason: "Claude ACP adapter could not be registered: " + describe(error) };
        console.warn(claudeCandidate.reason);
      }
    }

    if (kind === "opencode") {
      try {
        const stored = openCodeProjectContextStorage.getStore();
        const state = stored?.hasProjectRoot
          ? getOpenCodeState(stored.projectRoot)
          : (startupOpenCodeState ?? getOpenCodeState(undefined));
        if (state.routes.length + state.oauthRoutes.length > 0) {
          const extended = await ensureProjectOpenCodeExtendedAdapter(state);
          if (extended && openCodeAdapter === null) {
            openCodeAdapter = createOpenCodeFacade(extended);
            registerAgentAdapter(openCodeAdapter);
          }
        }
      } catch (error) {
        const index = disabledCandidates.findIndex(candidate => candidate.kind === "opencode");
        const reason = "OpenCode ACP adapter could not be registered: " + describe(error).slice(0, 600);
        if (index >= 0) disabledCandidates[index] = { ...disabledCandidates[index], status: "not-ready", reason };
        console.warn(reason);
      }
    }

    if (kind === "grok-build" && (grokRuntimeReady !== null && grokRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, GROK_ADAPTER_MODULE)).href);
        const adapter = await module.createGrokReadOnlyAdapter({ featureDir,
          verifyRuntime: grokRuntime.verifyRuntime,
          createConfinedTransport: grokRuntime.createConfinedTransport,
          createTrustedHostTransport, verifyTrustedHostRuntime: grokRuntime.verifyTrustedHostRuntime,
          trustedHostUsageHome: grokRuntime.trustedHostUsageHome,
          prepareTrustedHostUsage: grokRuntime.prepareTrustedHostUsage,
          resolveReadOnlyTarget: grokRuntime.resolveReadOnlyTarget,
          drainRetainedStarts: grokRuntime.drainRetainedStarts,
        });
        registerAgentAdapter(adapter);
        grokAdapter = adapter;
      } catch (error) {
        console.warn("Grok Build ACP adapter remains unavailable: " + describe(error));
      }
    }

    if (kind === "agy" && (agyRole !== null && agyRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, AGY_ADAPTER_MODULE)).href);
        const adapter = await module.createAgyReadOnlyAdapter({ featureDir,
          ownerHome,
          verifyRuntime: agyRuntime.verifyRuntime,
          createLeasedTransport: agyRuntime.createLeasedTransport,
          discoverCatalog: async () => {
            const proof = await agyRuntime.verifyRuntime({ fresh: true });
            if (proof.cliPath) return module.probeAgyHostModelOptions(agyRuntime.listHostModels);
            if (!proof.eligible) throw new Error(proof.reason);
            return module.probeAgySessionOptions({ featureDir, coreDir: options.coreDir,
              verifyRuntime: agyRuntime.verifyRuntime, createLeasedTransport: agyRuntime.createLeasedTransport });
          },
          createTrustedHostTransport,
          shutdownRuntime: agyRuntime.shutdown,
          inspectConfinedRestartCleanup: agyRuntime.inspectConfinedRestartCleanup,
          resolveReadOnlyTarget: agyRuntime.resolveReadOnlyTarget,
          runtimeRole: agyRole });
        registerAgentAdapter(adapter);
      } catch (error) {
        console.warn("AGY ACP adapter remains unavailable: " + describe(error));
      }
    }

    if (kind === "codex-acp" && (codexRole !== null && codexRuntime !== null)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, CODEX_ADAPTER_MODULE)).href);
        const adapter = await module.createCodexReadOnlyAdapter({ featureDir, coreDir: options.coreDir,
          verifyRuntime: codexRuntime.verifyRuntime,
          createConfinedTransport: codexRuntime.createConfinedTransport,
          createTrustedHostTransport,
          ownerHome,
          resolveReadOnlyTarget: async () => "/workspace",
          shutdownRuntime: codexRuntime.shutdown,
          runtimeRole: codexRole });
        registerAgentAdapter(adapter);
      } catch (error) {
        console.warn("Codex ACP adapter remains unavailable: " + describe(error));
      }
    }

    if (kind === "pi" && (piRoutes.length + piApiKeyRoutes.length > 0)) {
      try {
        await registerPiAdapter();
      } catch (error) {
        console.warn("Pi ACP adapter remains unavailable: " + describe(error));
      }
    }
    if (kind === "muse" && (museRoute)) {
      try {
        const module = await import(pathToFileURL(path.join(featureDir, MUSE_ADAPTER_MODULE)).href);
        const adapter = await module.createMuseReadOnlyAdapter({ featureDir, runtimeRevision: museRoute.runtimeRevision,
          verifyRuntime: museRoute.runtime.verifyRuntime, createConfinedInstance: museRoute.runtime.createConfinedInstance,
          probeModelOptions: museRoute.runtime.probeModelOptions, shutdownRuntime: museRoute.runtime.shutdown,
          trustedHostRuntimeDescriptor: museRoute.runtime.trustedHostRuntimeDescriptor, createTrustedHostTransport });
        registerAgentAdapter(adapter);
      } catch (error) {
        console.warn("Muse ACP adapter remains unavailable: " + describe(error));
      }
    }

  }
  async function registerVibeAdapter() {
    let runtimeModule;
    try {
      runtimeModule = await import(pathToFileURL(path.join(featureDir, VIBE_RUNTIME_MODULE)).href);
    } catch (error) {
      console.warn("Vibe ACP runtime remains unavailable: " + describe(error));
      return;
    }
    let runtime = null, trustedRuntime = null;
    try {
      runtime = runtimeModule.createVibeRuntime({ featureDir, coreDir: options.coreDir,
        home: ownerHome });
      try {
        const trustedModule = await import(pathToFileURL(path.join(featureDir, 'host-vibe-trusted.mjs')).href);
        trustedRuntime = trustedModule.createVibeTrustedRuntime({ home: ownerHome, env: runtimeEnv,
          coreDir: options.coreDir ?? path.join(featureDir, 'acp'), createTrustedHostTransport });
      } catch (error) {
        console.warn('Vibe trusted-host runtime remains unavailable: ' + describe(error));
      }
      const adapterModule = await import(pathToFileURL(path.join(featureDir, VIBE_ADAPTER_MODULE)).href);
      registerAgentAdapter(await adapterModule.createVibeAdapter({ featureDir,
        coreDir: options.coreDir, runtime, trustedRuntime }));
      // The registered adapter owns the runtime's shutdown lifecycle.
      vibeTrustedRuntime = trustedRuntime;
      runtime = null;
      trustedRuntime = null;
    } catch (error) {
      let reason = describe(error);
      if (runtime !== null) {
        try {
          const proof = await runtime.verifyRuntime({ fresh: false });
          if (typeof proof?.reason === "string" && proof.reason) reason = proof.reason;
        } catch {}
      }
      console.warn("Vibe ACP adapter remains unavailable: " + reason);
    } finally {
      if (runtime !== null) {
        try { await runtime.shutdown(); } catch {}
      }
      if (trustedRuntime !== null) {
        try { await trustedRuntime.shutdown(); } catch {}
      }
    }

  }

  async function refreshPiModels(params) {
    if (piRefreshDraining) return { ok: false, error: "Pi ACP host is shutting down" };
    if (piRefresh) return piRefresh;
    piRefresh = (async () => {
      const rejected = [];
      // A login performed while Desktop is open must retry providers omitted
      // at startup, without replacing adapters that own existing children.
      for (const role of acpProviderRoutes("pi")) {
        if (piRoutes.some((route) => route.providerId === role.providerId)) continue;
        let runtime = null;
        try {
          const module = await import(pathToFileURL(path.join(featureDir, PI_RUNTIME_MODULE)).href);
          runtime = module.createPiProviderFreeCandidateRuntime({ featureDir, writerScopeRootDir: rootDir,
            providerId: role.providerId, loadWriteTarget: childId => host.loadRecordedWriteTarget(childId) });
          const proof = await runtime.verifyRuntime({ fresh: true });
          if (proof?.eligible !== true) throw new Error(proof?.reason ?? "Pi provider runtime is unavailable");
          if (piRefreshDraining) throw new Error("Pi ACP host is shutting down");
          const route = { providerId: role.providerId, runtime, runtimeRevision: proof.runtimeRevision };
          if (piAdapter && !await piAdapter.addSubscriptionRoute(route))
            throw new Error("Pi provider route could not be registered");
          piRoutes.push(route);
          piRuntimes.push(runtime);
          runtime = null;
        } catch (error) {
          rejected.push(`${role.providerId}: ${describe(error)}`);
          if (runtime) {
            piRuntimes.push(runtime);
            try { await runtime.shutdown(); } catch {}
          }
        }
      }
      // Retry API-key roles omitted at startup with the same binding the
      // startup block applies, so a late DeepSeek/Xiaomi login can land
      // without an app restart. Subscription registration stays untouched:
      // API-key routes are never subscription controllers.
      for (const role of PI_API_KEY_ROUTES) {
        if (piApiKeyRoutes.some((route) => route.providerId === role.providerId)) continue;
        let runtime = null;
        try {
          const module = await import(pathToFileURL(path.join(featureDir, PI_API_KEY_RUNTIME_MODULE)).href);
          runtime = module.createPiApiKeyCandidateRuntime({ featureDir, writerScopeRootDir: rootDir,
            providerId: role.providerId, loadWriteTarget: childId => host.loadRecordedWriteTarget(childId) });
          const proof = await runtime.verifyRuntime({ fresh: true });
          if (proof?.eligible !== true) throw new Error(proof?.reason ?? "Pi provider runtime is unavailable");
          if (piRefreshDraining) throw new Error("Pi ACP host is shutting down");
          const route = { providerId: role.providerId, runtime, runtimeRevision: proof.runtimeRevision,
            worktreeRole: { agentKind: "pi", providerId: role.providerId, roleId: role.worktreeRoleId } };
          if (piAdapter && !await piAdapter.addApiKeyRoute(route))
            throw new Error("Pi provider route could not be registered");
          piApiKeyRoutes.push(route);
          piRuntimes.push(runtime);
          runtime = null;
        } catch (error) {
          rejected.push(`${role.providerId}: ${describe(error)}`);
          if (runtime) {
            piRuntimes.push(runtime);
            try { await runtime.shutdown(); } catch {}
          }
        }
      }
      if (piRefreshDraining) return { ok: false, error: "Pi ACP host is shutting down" };
      if (!piAdapter && piRoutes.length + piApiKeyRoutes.length > 0) await registerPiAdapter();
      const hostRuntime = (piRoutes[0] ?? piApiKeyRoutes[0])?.runtime;
      if (hostRuntime && configureHarnessTrustedHostRoute) {
        try { await configureHarnessTrustedHostRoute('pi', hostRuntime, { explicitRefresh: true }); }
        catch (error) { console.warn('Pi trusted-host route remains unavailable: ' + describe(error)); }
      }
      const result = await host.refreshAgentModels(params);
      return rejected.length && result?.ok === true
        ? { ...result, json: { ...result.json, unavailableProviders: rejected } } : result;
    })().catch((error) => ({ ok: false, error: describe(error) }))
      .finally(() => { piRefresh = null; });
    return piRefresh;
  }

  async function refreshOpenCodeModels(params) {
    const hasExplicitRoot = Object.hasOwn(params ?? {}, 'projectRoot') && params.projectRoot !== undefined;
    const projectRoot = hasExplicitRoot ? params.projectRoot : options.projectRoot;
    const state = getOpenCodeState(projectRoot);
    const bootstrapExplicitProject = openCodeAdapter === null && hasExplicitRoot &&
      !pendingFamilies.has("opencode") && !startupDraining;
    if (openCodeAdapter === null && !bootstrapExplicitProject) {
      return { ok: false, error: "OpenCode ACP adapter is not registered" };
    }
    const routes = await refreshOpenCodeRoutes(projectRoot);
    if (routes.refreshed !== true) {
      return { ok: false, error: routes.reason ?? "OpenCode route refresh is unavailable" };
    }
    if (bootstrapExplicitProject && state.routes.length + state.oauthRoutes.length > 0 && !startupDraining) {
      try {
        const extended = await ensureProjectOpenCodeExtendedAdapter(state);
        if (extended && openCodeAdapter === null && !startupDraining) {
          openCodeAdapter = createOpenCodeFacade(extended);
          registerAgentAdapter(openCodeAdapter);
        }
      } catch (error) {
        return { ok: false, error: "OpenCode ACP adapter could not be registered: " + describe(error).slice(0, 600) };
      }
    }
    if (openCodeAdapter === null) {
      return { ok: false, error: "OpenCode ACP adapter is not registered" };
    }
    const result = await openCodeProjectContextStorage.run(
      { hasProjectRoot: true, projectRoot },
      () => host.refreshAgentModels(params),
    );
    return result?.ok === true && routes.rejected?.length
      ? { ...result, json: { ...result.json, unavailableProviders: routes.rejected } } : result;
  }

  async function recheckGrokLogin(params) {
    if (grokRecheckDraining) return { ok: false, error: "Grok Build is shutting down" };
    if (params?.kind !== "grok-build" || grokRuntime === null) {
      return { ok: false, error: "Grok Build is not staged for login recheck" };
    }
    if (grokRecheck !== null) return grokRecheck;
    grokRecheck = (async () => {
      const proof = await grokRuntime.verifyRuntime({ fresh: true });
      if (grokRecheckDraining) return { ok: false, error: "Grok Build is shutting down" };
      if (!proof.eligible || !proof.egressVerified) {
        return { ok: false, error: proof.reason ?? "Grok Build login or confined route is unavailable" };
      }
      if (grokAdapter === null) {
        const module = await import(pathToFileURL(path.join(featureDir, GROK_ADAPTER_MODULE)).href);
        const adapter = await module.createGrokReadOnlyAdapter({ featureDir,
          verifyRuntime: grokRuntime.verifyRuntime,
          createConfinedTransport: grokRuntime.createConfinedTransport,
          createTrustedHostTransport, verifyTrustedHostRuntime: grokRuntime.verifyTrustedHostRuntime,
          trustedHostUsageHome: grokRuntime.trustedHostUsageHome,
          prepareTrustedHostUsage: grokRuntime.prepareTrustedHostUsage,
          resolveReadOnlyTarget: grokRuntime.resolveReadOnlyTarget,
          drainRetainedStarts: grokRuntime.drainRetainedStarts,
        });
        registerAgentAdapter(adapter);
        grokAdapter = adapter;
      }
      if (grokRecheckDraining) return { ok: false, error: "Grok Build is shutting down" };
      const refreshed = await host.refreshAgentModels({ kind: "grok-build" });
      if (refreshed?.ok !== true || refreshed.json?.refreshed !== true) return refreshed;
      await refreshTrustedHostRouteForKind?.('grok-build');
      return refreshed;
    })().catch((error) => ({ ok: false, error: describe(error) })).then(async result => {
      if (result?.ok !== false) return result;
      // Login optics must refresh even when a separate admission check fails.
      const credentialExpiry = await readCredentialExpiry("grok-build").catch(() => null);
      return { ...result, json: { credentialExpiry } };
    }).finally(() => { grokRecheck = null; });
    return grokRecheck;
  }

  async function recheckMcodeLogin() {
    if (grokRecheckDraining) return { ok: false, error: 'Mcode is shutting down' };
    if (!mcodeRuntime) {
      const module = await import(pathToFileURL(path.join(featureDir, 'host-mcode-runtime.mjs')).href);
      mcodeRuntime = module.createMcodeRuntime({ featureDir, coreDir: options.coreDir });
      deepSeekRuntimes.push(mcodeRuntime);
    }
    const proof = await mcodeRuntime.verifyRuntime({ fresh: true });
    if (grokRecheckDraining) return { ok: false, error: 'Mcode is shutting down' };
    if (!proof.eligible) return { ok: false, error: proof.reason };
    if (!mcodeAdapterRegistered) {
      const module = await import(pathToFileURL(path.join(featureDir, 'host-mcode-adapter.mjs')).href);
      registerAgentAdapter(await module.createMcodeAdapter({ featureDir, coreDir: options.coreDir, runtime: mcodeRuntime, createTrustedHostTransport, ownerHome }));
      mcodeAdapterRegistered = true;
    }
    if (configureHarnessTrustedHostRoute) await configureHarnessTrustedHostRoute('mcode', mcodeRuntime, { explicitRefresh: true });
    return host.refreshAgentModels({ kind: 'mcode' });
  }

  startupJobs.push(registerVibeAdapter);
  const selectedKinds = new Set(order.filter(kind => startupKinds.includes(kind)));
  const startupReadyKinds = new Set();
  let councilReadyRecorded = false;
  startupTiming('host-ready');
  function recordAgentReady(agent) {
    if (agent?.eligible === true && startupKinds.includes(agent.kind) && !startupReadyKinds.has(agent.kind)) {
      startupReadyKinds.add(agent.kind); startupTiming('agent-ready', agent.kind);
    }
  }
  const rankedJobs = startupJobs.map((job, index) => ({ job, kind: startupKinds[index], index }))
    .sort((a, b) => {
      const rank = kind => { const at = order.indexOf(kind); return at < 0 ? order.length : at; };
      return rank(a.kind) - rank(b.kind) || a.index - b.index;
    });
  const startedKinds = new Set(pendingFamilies);
  function startAuthMaintenanceWhenReady() {
    if (!startupDraining && authMaintenanceRequested && !pendingFamilies.has('mcode') && !pendingFamilies.has('grok-build'))
      authRefresh?.start();
  }
  async function checkStartupModels(kind, projectRoot, refresh = host.refreshAgentModels) {
    startupTiming('models-begin', kind);
    let result;
    try {
      result = await refresh({ kind, projectRoot, automatic: true, startupCheck: true });
    } finally {
      startupTiming('models-settled', kind, result?.ok === true ? 'success' : 'failure');
    }
    if (result?.ok === true) recordAgentReady(result.json?.agent);
  }
  const checkedOpenCodeProjects = new Set();
  const pendingReadiness = new Set();
  const readinessSlot = (kind, root) => kind === 'opencode' ? JSON.stringify([kind, root]) : kind;
  async function configureStartupTrustedHostRoute(kind, targetProjectRoot = undefined) {
    if (kind === 'codex-acp') {
      try { await waitForTrustedHostCheck(kind, 'startup', onStage => configureTrustedHostRoutes({ onStage })); }
      catch (error) { console.warn('ACP trusted-host route remains unavailable: ' + describe(error)); }
    } else if (kind === 'deepseek') {
      if (deepSeekRuntime !== null) {
        try { await waitForTrustedHostCheck('deepseek', 'startup', onStage =>
          configureHarnessTrustedHostRoute('deepseek', deepSeekRuntime, { onStage })); }
        catch { console.warn('DeepSeek trusted-host route refresh failed'); }
      }
    } else {
      const activeOpenCodeState = targetProjectRoot !== undefined
        ? findOpenCodeState(targetProjectRoot)
        : (startupOpenCodeState ?? findOpenCodeState(undefined));
      const runtime = ({ 'qwen-code': qwenRuntime, vibe: vibeTrustedRuntime, mcode: mcodeRuntime,
        mimo: mimoRuntime, 'grok-build': grokRuntime, 'claude-code': claudeRole === null ? null : claudeRuntime,
        agy: agyRole === null ? null : agyRuntime,
        opencode: activeOpenCodeState?.routes[0]?.runtime ?? activeOpenCodeState?.oauthRoutes[0]?.runtime,
        muse: museRoute?.runtime,
        pi: (piRoutes[0] ?? piApiKeyRoutes[0])?.runtime })[kind];
      try { await waitForTrustedHostCheck(kind, 'startup', onStage =>
        configureHarnessTrustedHostRoute(kind, runtime, { onStage })); }
      catch (error) { console.warn(`${kind} trusted-host route remains unavailable: ${describe(error)}`); }
    }
  }
  const startAgentFamily = async ({ job, kind }, targetProjectRoot = undefined, checkCandidate = false, checkModels = false,
    { configureTrustedHost = true } = {}) => {
    const readinessRoot = targetProjectRoot === undefined ? options.projectRoot : targetProjectRoot;
    const runScoped = fn => targetProjectRoot === undefined ? fn() :
      openCodeProjectContextStorage.run({ hasProjectRoot: true, projectRoot: targetProjectRoot }, fn);
    let deferredRefreshResult = null;
    try {
      if (startupDraining) return;
      startupTiming('family-begin', kind);
      if (checkCandidate) await reloadCandidate(kind);
      if (startupDraining) return;
      await runScoped(() => job({ configureTrustedHost }));
      startupTiming('family-runtime-settled', kind);
      if (!startupDraining) {
        if (kind !== 'vibe') {
          startupTiming('adapter-begin', kind);
          try { await runScoped(() => registerStartupAdapter(kind)); }
          finally { startupTiming('adapter-settled', kind); }
        }
        const candidate = kind === 'claude-code' ? claudeCandidate :
          disabledCandidates.find(row => row.kind === kind);
        if (candidate) host.updateAgentCandidate(candidate);
        if (!checkModels) startupRevision++;
        if (configureTrustedHost && kind !== 'deepseek') {
          await configureStartupTrustedHostRoute(kind, targetProjectRoot);
        }
        if (checkModels && !startupDraining && host.hasAgentAdapter(kind))
          await runScoped(() => checkStartupModels(kind, readinessRoot));
      }
    } catch (error) {
      if (!startupDraining) {
        const candidate = kind === 'claude-code' ? claudeCandidate :
          disabledCandidates.find(row => row.kind === kind);
        if (candidate) host.updateAgentCandidate({ ...candidate, status: 'not-ready',
          reason: 'Startup verification failed: ' + describe(error).slice(0, 600) });
        console.warn('ACP ' + kind + ' startup remains unavailable: ' + describe(error));
      }
    } finally {
      if (checkModels && kind === 'opencode') checkedOpenCodeProjects.add(readinessRoot);
      startupTiming('family-settled', kind); pendingFamilies.delete(kind); startupRevision++;
      if (!startupDraining && deferredAuthRechecks.delete(kind)) {
        try {
          deferredRefreshResult = await (kind === 'grok-build' ? recheckGrokLogin({ kind }) : recheckMcodeLogin());
        } catch { console.warn('ACP auth refresh completed, but the agent recheck failed'); }
      }
      startAuthMaintenanceWhenReady();
    }
    return deferredRefreshResult;
  };
  const startupJob = item => () => startAgentFamily(item, undefined, startupPacer !== null, startupPacer !== null);
  const agentRetries = new Map();
  const enabledStartupWaves = new Set();
  // Conversations whose first Activity load already requested the one-time
  // first-load orphan reconciliation in this host run.
  const firstActivityLoadConversations = new Set();
  function projectInventory(result, agentStates = null, revision = startupRevision, projectRoot = options.projectRoot, eligibilityOnDemand = false) {
    if (result?.ok !== true || !Array.isArray(result.json?.agents)) return result;
    // Projectless checks report progress on the explicit request's own row.
    const pending = kind => projectRoot !== null && (
      (pendingFamilies.has(kind) && (!eligibilityOnDemand ||
        projectRoot === options.projectRoot && selectedKinds.has(kind))) ||
      ((!eligibilityOnDemand || agentStates[kind] === 'enabled') && pendingReadiness.has(readinessSlot(kind, projectRoot))));
    const agents = result.json.agents.map(agent => {
      if (agent.status === 'paused') return agent;
      if (eligibilityOnDemand && agentStates[agent.kind] === 'enabled' && !startedKinds.has(agent.kind) && !agent.eligible)
        return { ...agent, status: 'project-check-required', reason: 'Choose Check eligibility to verify this agent.' };
      if (startupPacer && pending(agent.kind))
        return { ...agent, eligible: false, status: 'startup-pending', reason: 'Checking this agent before it can be used' };
      return agent;
    });
    for (const agent of agents) recordAgentReady(agent);
    return { ...result, json: { ...result.json,
      ...(agentStates === null ? {} : { agentStates }),
      // Pending is scoped to this exact project through readinessSlot and to
      // its enabled kinds; the revision clause catches a wave that settled
      // while this snapshot was being read. Un-started kinds contribute
      // nothing, so an idle on-demand council keeps startupPending false.
      startupPending: startupKinds.some(kind =>
        (agentStates === null || agentStates[kind] === 'enabled') && pending(kind)) ||
        (projectRoot !== null && revision !== startupRevision),
      ...(startupPacer ? { startupReadinessManaged: true,
        eligibleAgents: result.json.eligibleAgents.filter(agent => !pending(agent.kind)) } : {}),
      trustedHostRoutesRevision,
      agents: agents.map(agent => agent?.kind === 'agy'
        ? { ...agent, ownerConnect: agyRole !== null ? { available: false, phase: 'ready', reason: AGY_CONNECT_ADMITTED }
          : { available: false, phase: 'owner-terminal-required', reason: AGY_CONNECT_UNAVAILABLE } }
        : authRefresh?.snapshot(agent?.kind) ? { ...agent, authRefresh: authRefresh.snapshot(agent.kind) } : agent),
    } };
  }
  async function reloadCandidate(kind) {
    if (kind === 'claude-code') {
      const module = await import(pathToFileURL(path.join(featureDir, CLAUDE_CANDIDATE_MODULE)).href);
      claudeCandidate = await module.describeClaudeCandidate();
      host.updateAgentCandidate(claudeCandidate);
      return;
    }
    const index = disabledCandidates.findIndex(row => row.kind === kind);
    const spec = DISABLED_CANDIDATES.find(row => row.kind === kind);
    if (index >= 0 && spec) {
      disabledCandidates[index] = await loadDisabledCandidate(featureDir, spec);
      host.updateAgentCandidate(disabledCandidates[index]);
    }
  }
  const trustedHostRouteSignature = routeKind => {
    if (typeof trustedHostRoutes?.list !== 'function') return '';
    return trustedHostRoutes.list()
      .filter(route => route.kind === routeKind)
      .map(route => `${route.routeId}:${route.launchReady === true ? '1' : '0'}:${route.runtimeDigest ?? ''}`)
      .sort()
      .join('|');
  };
  const trustedRouteMatchesRuntime = (routeKind, runtimeRevision) => {
    if (!runtimeRevision || typeof trustedHostRoutes?.list !== 'function') return true;
    const routes = trustedHostRoutes.list().filter(route => route.kind === routeKind && route.launchReady === true);
    for (const route of routes) {
      const descriptor = trustedHostRoutes.runtime?.(route.routeId, route.runtimeDigest);
      if (descriptor?.runtimeRevision != null && descriptor.runtimeRevision !== runtimeRevision) return false;
    }
    return true;
  };
  async function retryAgent(kind, projectRoot = undefined, { eligibilityCheck = false } = {}) {
    const item = rankedJobs.find(entry => entry.kind === kind);
    if (!item) return { ok: false, error: 'an exact configured ACP agent kind is required' };
    const policy = host.agentRetryStatus(kind);
    if (policy.state !== 'unpaused') return { ok: false, error: policy.reason };
    if (startupDraining) return { ok: false, error: 'ACP host is shutting down' };
    const retryKey = kind === 'opencode' && projectRoot !== undefined
      ? `opencode:${openCodeProjectKey(projectRoot)}` : kind;
    if (agentRetries.has(retryKey)) return agentRetries.get(retryKey);
    if (pendingFamilies.has(kind)) return { ok: false, error: 'This agent is still starting; try again when its readiness check finishes' };
    const work = (async () => {
      const hadAdapterBeforeRetry = host.hasAgentAdapter(kind);
      const beforeRouteSig = trustedHostRouteSignature(kind);
      let authRefreshedRoute = null;
      if (eligibilityCheck && authRefresh?.snapshot(kind)) {
        const authResult = await authRefresh.refresh(kind, { automatic: true, eligibilityCheck: true });
        if (startupDraining) return { ok: false, error: 'ACP host is shutting down' };
        if (authResult?.ok === true && authResult.json?.routeReady === true &&
            authResult.json?.agent?.kind === kind && host.hasAgentAdapter(kind)) {
          startedKinds.add(kind);
          authRefreshedRoute = authResult;
        }
      }
      let startedCold = !hadAdapterBeforeRetry;
      if (!host.hasAgentAdapter(kind)) {
        startedCold = true;
        startedKinds.add(kind); pendingFamilies.add(kind);
        try { await reloadCandidate(kind); }
        catch (error) { pendingFamilies.delete(kind); throw error; }
        // Defer pre-discovery trusted-host setup on cold retry so the explicit
        // post-discovery refresh below performs a single route verification.
        const coldDeferredRefresh = await startAgentFamily(item, projectRoot, false, false, { configureTrustedHost: false });
        if (coldDeferredRefresh?.ok === true && coldDeferredRefresh.json?.agent?.kind === kind &&
            host.hasAgentAdapter(kind)) {
          authRefreshedRoute = coldDeferredRefresh;
        }
      }
      if (startupDraining) return { ok: false, error: 'ACP host is shutting down' };
      let refreshed = authRefreshedRoute;
      if (refreshed === null && host.hasAgentAdapter(kind)) {
        if (kind === 'pi') {
          refreshed = await refreshPiModels({ kind });
        } else if (kind === 'opencode') {
          refreshed = await refreshOpenCodeModels({ kind, ...(projectRoot === undefined ? {} : { projectRoot }) });
        } else {
          refreshed = await host.refreshAgentModels({ kind });
          if (refreshed?.ok === true) await refreshTrustedHostRouteForKind(kind, projectRoot);
          else if (startedCold) await configureStartupTrustedHostRoute(kind, projectRoot);
        }
      }
      const agentStates = projectRoot === undefined ? null : await readProjectAgentConfig(projectRoot);
      if (agentStates !== null && agentStates[kind] !== 'enabled')
        return { ok: false, error: 'This agent is disabled or paused in the project configuration' };
      const revision = startupRevision;
      const afterRouteSig = trustedHostRouteSignature(kind);
      const routeStateChanged = startedCold
        ? (beforeRouteSig !== '' && afterRouteSig !== beforeRouteSig)
        : (afterRouteSig !== beforeRouteSig);
      const canReuseVerifiedRefresh = refreshed?.ok === true &&
        refreshed.json?.agent?.kind === kind &&
        !routeStateChanged &&
        trustedRouteMatchesRuntime(kind, refreshed.json?.runtimeRevision) &&
        typeof host.projectVerifiedAgentInventory === 'function';
      const runEligible = async () => {
        if (canReuseVerifiedRefresh) {
          const projected = await host.projectVerifiedAgentInventory({
            kind,
            ...(agentStates === null ? {} : { agentStates }),
            ...(kind === 'opencode' && projectRoot !== undefined ? { projectRoot } : {}),
            expectedAgent: refreshed.json.agent,
            expectedRuntimeRevision: refreshed.json.runtimeRevision,
          });
          if (projected !== null) return projected;
        }
        return host.eligibleAgents({ kind, fresh: true,
          ...(agentStates === null ? {} : { agentStates }) });
      };
      const effectiveRoot = projectRoot !== undefined ? projectRoot :
        (Object.hasOwn(options, 'projectRoot') ? options.projectRoot : undefined);
      // This explicit check ran the root's readiness; record it so linked-root
      // scheduling does not immediately re-check what was just proven.
      if (kind === 'opencode' && effectiveRoot !== undefined) checkedOpenCodeProjects.add(effectiveRoot);
      const eligibleResult = kind === 'opencode' && effectiveRoot !== undefined
        ? await openCodeProjectContextStorage.run({ hasProjectRoot: true, projectRoot: effectiveRoot }, runEligible)
        : await runEligible();
      return projectInventory(eligibleResult, agentStates, revision, effectiveRoot, eligibilityCheck);
    })().catch(error => ({ ok: false, error: describe(error) }))
      .finally(() => agentRetries.delete(retryKey));
    agentRetries.set(retryKey, work);
    return work;
  }
  function runWithOpenCodeProjectContext(action, params, work) {
    const hasExplicitParamRoot = Object.hasOwn(params ?? {}, 'projectRoot') && params.projectRoot !== undefined;
    const hasDefaultRoot = Object.hasOwn(options, 'projectRoot') && options.projectRoot !== undefined;
    if (!hasExplicitParamRoot && !hasDefaultRoot) return work();
    const projectRoot = hasExplicitParamRoot ? params.projectRoot : options.projectRoot;
    return openCodeProjectContextStorage.run({ hasProjectRoot: true, projectRoot }, work);
  }
  const launchStartup = jobs => startupPacer ? startupPacer.run(jobs) : runStartupFamilies(jobs);
  function scheduleReadinessChecks(projectRoot, agentStates, params) {
    const force = params?.refreshReadiness === true;
    const jobs = rankedJobs.filter(({ kind }) => agentStates[kind] === 'enabled' &&
      (params?.kind === undefined || params.kind === kind) && startedKinds.has(kind) &&
      !pendingFamilies.has(kind) && !pendingReadiness.has(readinessSlot(kind, projectRoot)) &&
      (force || kind === 'opencode' && !checkedOpenCodeProjects.has(projectRoot)));
    if (!jobs.length) return;
    for (const { kind } of jobs) pendingReadiness.add(readinessSlot(kind, projectRoot));
    const wave = launchStartup(jobs.map(({ kind }) => async () => {
      try {
        if (startupDraining) return;
        if (kind === 'opencode') await checkStartupModels(kind, projectRoot, refreshOpenCodeModels);
        else if (!host.hasAgentAdapter(kind)) await retryAgent(kind, projectRoot);
        else await checkStartupModels(kind, projectRoot, kind === 'pi' ? refreshPiModels : host.refreshAgentModels);
      } finally {
        if (kind === 'opencode') checkedOpenCodeProjects.add(projectRoot);
        pendingReadiness.delete(readinessSlot(kind, projectRoot));
        startupRevision++;
      }
    })).catch(error => console.warn('ACP project readiness check failed: ' + describe(error)))
      .finally(() => {
        if (startupDraining) for (const { kind } of jobs) pendingReadiness.delete(readinessSlot(kind, projectRoot));
        enabledStartupWaves.delete(wave);
      });
    enabledStartupWaves.add(wave);
  }
  const startup = launchStartup(rankedJobs.filter(item => pendingFamilies.has(item.kind)).map(startupJob))
    .catch(error => { console.warn('ACP startup scheduler failed: ' + describe(error)); });
  startup.then(startAuthMaintenanceWhenReady);

  return Object.freeze({
    available: true,
    host,
    async dispatchNative(origin, args, witnesses) {
      const { dispatchNative } = await import("./host-native-dispatch.mjs");
      return dispatchNative(host, origin, args, witnesses);
    },
    disableAutopilotForAcpOff: generation => host.disableAutopilotForAcpOff(generation),
    disableAutopilotForThread: (threadId, generation) => host.disableAutopilotForThread?.(threadId, generation),
    resumeFollowUpQueues: threadId => host.resumeFollowUpQueues?.(threadId),
    prepareDetach: async () => { await startup; return host.prepareDetach(); },
    setAuthMaintenanceActive: active => {
      authMaintenanceRequested = active === true;
      if (!authMaintenanceRequested) return authRefresh?.pause();
      startAuthMaintenanceWhenReady();
    },
    async shutdown(options = {}) {
      startupDraining = true;
      const activeReadiness = startupPacer?.stop();
      authMaintenanceRequested = false;
      authRefresh?.pause();
      const deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
        ? Math.min(options.deadlineMs, 45000) : 45000;
      const shutdownStartedAt = Date.now();
      let timer;
      const ownedStartup = Promise.allSettled([startup, activeReadiness, ...enabledStartupWaves, ...agentRetries.values(), ...providerUsageChecks.values()]);
      const startupSettled = await Promise.race([ownedStartup.then(() => true), new Promise(resolve => {
        timer = setTimeout(() => resolve(false), deadlineMs);
      })]);
      clearTimeout(timer);
      if (!startupSettled) return { confirmedEmpty: false,
        reason: 'ACP runtime startup checks are still running; shutdown has not completed' };
      grokRecheckDraining = true;
      piRefreshDraining = true;
      const authResult = authRefresh ? await authRefresh.close() : { confirmedEmpty: true };
      if (piRefresh) await piRefresh;
      const hostResult = await host.shutdown({ ...options,
        deadlineMs: Math.max(1, deadlineMs - (Date.now() - shutdownStartedAt)) });
      if (grokRecheck !== null) await grokRecheck;
      const routeResults = await Promise.allSettled(openCodeRuntimes.map((runtime) =>
        runtime.drainRetainedInstances()));
      const grokResults = await Promise.allSettled(grokRuntimes.map((runtime) =>
        runtime.drainRetainedStarts()));
      const piResults = await Promise.allSettled(piRuntimes.map((runtime) => runtime.shutdown()));
      const museResults = await Promise.allSettled(museRuntimes.map((runtime) => runtime.shutdown()));
      const claudeResults = await Promise.allSettled(claudeRuntimes.map((runtime) => runtime.shutdown()));
      const codexResults = await Promise.allSettled(codexRuntimes.map((runtime) => runtime.shutdown()));
      const deepSeekResults = await Promise.allSettled(deepSeekRuntimes.map(runtime => runtime.shutdown()));
      const mimoResults = await Promise.allSettled(mimoRuntimes.map(runtime => runtime.shutdown()));
      const agyResults = await Promise.allSettled(agyRuntimes.map((runtime) => runtime.shutdown()));
      const cleanupRows = results => results.map(result => {
        const row = { confirmedEmpty: result.status === 'fulfilled' && result.value?.confirmedEmpty === true };
        if (result.status === 'rejected') row.failureCode = /^[A-Z][A-Z0-9_]{1,100}$/.test(result.reason?.code ?? '')
          ? result.reason.code : 'RUNTIME_SHUTDOWN_REJECTED';
        for (const key of ['remainingOwnedInstances', 'remainingStarts', 'remainingLeases', 'pendingChildren', 'pendingStarts', 'pendingOperations'])
          if (Number.isSafeInteger(result.value?.[key]) && result.value[key] >= 0) row[key] = result.value[key];
        return row;
      });
      const runtimeConfirmedEmpty = authResult.confirmedEmpty === true &&
        routeResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        grokResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        piResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        museResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        claudeResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        codexResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        deepSeekResults.every(result => result.status === "fulfilled" && result.value?.confirmedEmpty === true) &&
        mimoResults.every(result => result.status === "fulfilled" && result.value?.confirmedEmpty === true) &&
        agyResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true);
      return { ...hostResult,
      confirmedEmpty: runtimeConfirmedEmpty && hostResult.confirmedEmpty === true,
      confirmedDrainedWithHostHolds: runtimeConfirmedEmpty && hostResult.confirmedDrainedWithHostHolds === true,
      unconfirmedAgyRuntimes: agyResults.filter((result) =>
        result.status !== "fulfilled" || result.value?.confirmedEmpty !== true).length,
      unconfirmedOpenCodeRoutes: routeResults.map((result, index) =>
        result.status === "fulfilled" && result.value?.confirmedEmpty === true ? null :
          openCodeRuntimes[index].modelId ?? `route-${index}`).filter(Boolean),
      unconfirmedGrokRuntimes: grokResults.filter((result) =>
        result.status !== "fulfilled" || result.value?.confirmedEmpty !== true).length,
      unconfirmedPiRuntimes: piResults.filter((result) =>
        result.status !== "fulfilled" || result.value?.confirmedEmpty !== true).length,
      unconfirmedClaudeRuntimes: claudeResults.filter((result) =>
        result.status !== "fulfilled" || result.value?.confirmedEmpty !== true).length,
      unconfirmedCodexRuntimes: codexResults.filter((result) =>
        result.status !== "fulfilled" || result.value?.confirmedEmpty !== true).length,
      runtimeCleanup: { openCode: cleanupRows(routeResults), grok: cleanupRows(grokResults),
        pi: cleanupRows(piResults), muse: cleanupRows(museResults), claude: cleanupRows(claudeResults),
        codex: cleanupRows(codexResults), agy: cleanupRows(agyResults),
        native: cleanupRows(deepSeekResults).map((row, index) => ({ ...row,
          runtimeIndex: index })),
        mimo: cleanupRows(mimoResults) } };
    },
    route: async function route(action, params, ownsBackgroundSlot = false) {
      if (action === 'checkProviderUsage' || action === 'codexProviderUsage' ||
          action === 'openClaudeSignIn' || action === 'checkClaudeSignIn') {
        const signInAction = action === 'openClaudeSignIn' || action === 'checkClaudeSignIn';
        if ((signInAction && options.enableAuthRefresh !== true) || options.readOnlyDiagnostics === true || startupDraining)
          return { ok: false, error: 'Provider account controls are unavailable.' };
        const kind = action === 'checkClaudeSignIn' ? 'claude-sign-in' : params?.kind ?? params?.agentKind;
        if (action === 'codexProviderUsage') {
          if (!CODEX_PROVIDER_USAGE_KINDS.includes(kind))
            return { ok: false, error: 'Choose Antigravity CLI, Claude Code, Muse Code, Grok Build, or MiniMax Code for the usage check.' };
          const current = await host.codexGrant(params);
          if (current?.ok !== true || current.json?.acpEnabled === false ||
              !current.json?.agents?.some(agent => agent.kind === kind))
            return { ok: false, error: 'The current turn has no ACP grant for this provider.' };
        }
        const accounts = await import(pathToFileURL(path.join(featureDir, 'host-provider-accounts.mjs')).href);
        if (startupDraining) return { ok: false, error: 'ACP host is shutting down.' };
        if (action === 'openClaudeSignIn') return accounts.openClaudeSignIn();
        if (providerUsageChecks.has(kind)) return providerUsageChecks.get(kind);
        const query = action === 'checkClaudeSignIn' ? accounts.checkClaudeSignIn() : accounts.checkProviderUsage(kind);
        const pending = query.finally(() => providerUsageChecks.delete(kind));
        providerUsageChecks.set(kind, pending);
        return pending;
      }
      const hasExplicitParamRoot = Object.hasOwn(params ?? {}, 'projectRoot') && params.projectRoot !== undefined;
      if (action === 'prepareGrant' && (Object.hasOwn(options, 'projectRoot') || Object.hasOwn(params ?? {}, 'projectRoot'))) {
        try {
          const states = await readProjectAgentConfig(hasExplicitParamRoot ? params.projectRoot : options.projectRoot);
          if ((params?.agentKinds ?? []).some(kind => states[kind] !== 'enabled'))
            return { ok: false, error: 'A selected ACP agent is disabled or paused in the project configuration' };
        } catch (error) { return { ok: false, error: 'ACP agent config: ' + describe(error) }; }
      }
      if (action === 'prepareGrant') {
        // Capture the current runtime identity before binding a trusted-host
        // grant. Existing grants and sessions retain their prior identities.
        const routeChecks = [['agy', agyRuntime, 'Antigravity'], ['claude-code', claudeRuntime, 'Claude'],
          ['deepseek', deepSeekRuntime, 'DeepSeek'],
          ['qwen-code', qwenRuntime, 'Qwen'], ['vibe', vibeTrustedRuntime, 'Vibe']].filter(([kind]) => {
          const selected = Array.isArray(params?.trustedHosts) && params.trustedHosts.some(entry => entry?.agentKind === kind) ||
            params?.trustedHost != null && Array.isArray(params.agentKinds) &&
              params.agentKinds.length === 1 && params.agentKinds[0] === kind;
          return selected;
        });
        // Independent runtime identity checks can take seconds each. Check
        // selected kinds together while keeping the original error order.
        // Each check is bounded: the composer Send waits on this refresh, so a
        // runtime probe that never answers must fail the grant with a precise
        // reason instead of holding the Send open until the renderer abandons
        // the preparation.
        const failures = await Promise.all(routeChecks.map(async ([kind, runtime, label]) => {
          try {
            if (kind === 'deepseek') return options.trustedHostRoutes != null ? null :
              await deepSeekRouteRefresh.prepareGrant(params);
            if (kind === 'claude-code') {
              return await prepareClaudeTrustedHostRefresh({
                refresh: () => configureHarnessTrustedHostRoute(kind, runtime, { explicitRefresh: true }),
                getStage: () => getClaudeRouteRefreshStage?.(runtime),
                rootDir: options.readOnlyDiagnostics !== true ? rootDir : null,
              });
            }
            // Manual Refresh models does discovery -> trusted refresh and warms
            // a cold runtime before the trusted descriptor probe. Auto prepare
            // used to do trusted refresh before discovery, so a cold runtime
            // made the first Send fail with "trusted-host runtime could not be
            // refreshed" while manual restored it. Retry once with verified
            // model discovery for this selected kind only (selected-only,
            // no provider prompt, exact grant authority retained) before
            // reporting a concrete failure for a truly unavailable runtime.
            const doTrustedRefresh = () => boundedTrustedHostRouteRefresh(
              () => configureHarnessTrustedHostRoute(kind, runtime,
                { explicitRefresh: true, deadlineMs: TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS }),
              TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS,
              () => {
                harnessRouteGenerations.set(kind, (harnessRouteGenerations.get(kind) ?? 0) + 1);
                // Keep the timed-out flight registered until it settles. A
                // later Send must not spawn another copy of a stuck probe.
              });
            let refreshed = await doTrustedRefresh();
            if (refreshed?.ok === true) return null;
            // Cold-runtime retry: same verified fresh-discovery host performs
            // for manual Refresh models, for this selected kind only.
            try {
              if (typeof host?.refreshAgentModels === 'function') {
                const retryRoot = hasExplicitParamRoot ? params?.projectRoot : options?.projectRoot;
                // Selected-only: only the failing kind is refreshed
                await host.refreshAgentModels({ kind, ...(retryRoot !== undefined ? { projectRoot: retryRoot } : {}) });
                // Trusted refresh again on the warmed runtime; discovery also
                // updates the graded inventory so the next host grant check sees
                // the fresh verified revisions.
                refreshed = await doTrustedRefresh();
                if (refreshed?.ok === true) return null;
              }
            } catch { /* fall through to concrete failure */ }
            return `${label} trusted-host runtime could not be refreshed`;
          } catch { return `${label} trusted-host runtime could not be refreshed`; }
        }));
        const failure = failures.find(Boolean);
        if (failure) return typeof failure === 'string' ? { ok: false, error: failure } : failure;
      }
      if ((action === 'refreshAgentModels' || action === 'refreshAgentAuth') &&
          Object.hasOwn(params ?? {}, 'projectRoot')) {
        try {
          const settings = await readAgentSettings(params.projectRoot);
          if (settings.agentStates[params.kind] !== 'enabled') return { ok: false, error: 'This agent is disabled or paused in the project configuration' };
          if (startupPacer && settings.councilPresent && action === 'refreshAgentModels' && params.background === true)
            return { ok: true, json: { refreshed: false, superseded: true } };
        } catch (error) { return { ok: false, error: 'ACP agent config: ' + describe(error) }; }
      }
      if (action === 'eligibleAgents' && params?.projectAgentSettingsOnly === true) {
        if (typeof params.projectRoot !== 'string') return { ok: false, error: 'ACP agent settings need a project' };
        try {
          const agentStates = await readProjectAgentConfig(params.projectRoot);
          return { ok: true, json: { agentStates } };
        } catch {
          const agentStates = Object.fromEntries(ACP_AGENT_KINDS.map(kind => [kind, 'disabled']));
          return { ok: true, json: { agentStates, agentConfigInvalid: true } };
        }
      }
      if (action === 'eligibleAgents' && params?.pausePolicyOnly !== true && (Object.hasOwn(options, 'projectRoot') || Object.hasOwn(params ?? {}, 'projectRoot'))) {
        if (startupDraining) return { ok: false, error: 'ACP host is shutting down' };
        const projectRoot = hasExplicitParamRoot ? params.projectRoot : options.projectRoot;
        // Projectless (null) does not carry agents.json enablement; its
        // eligibility is governed by explicit per-agent Check eligibility
        // (installed CLI + separate adapter version gating) and must not
        // auto-launch all adapters or fetch model catalogs.
        if (projectRoot === null) {
          projectAgentStates.set(projectRoot, null);
          observedScopedAgentConfig = true;
          // No newlyEnabled wave for projectless: the host inventory below
          // applies projectless Check eligibility gating per kind.
          const result = await runWithOpenCodeProjectContext(action, params, () => host.eligibleAgents({
            ...params, agentStates: null, snapshotOnly: startupPacer !== null }));
          if (result?.ok !== true) return result;
          return projectInventory(result, null, startupRevision, projectRoot);
        }
        observedScopedAgentConfig = true;
        let settings;
        try { settings = await readAgentSettings(projectRoot); }
        catch (error) {
          projectAgentStates.delete(projectRoot);
          return { ok: false, error: 'ACP agent config: ' + describe(error) };
        }
        const { agentStates, councilPresent } = settings;
        const eligibilityOnDemand = startupPacer !== null;
        projectAgentStates.set(projectRoot, { agentStates, eligibilityOnDemand });
        if (params?.retry === true) {
          if (agentStates[params.kind] !== 'enabled') return { ok: false, error: 'This agent is disabled or paused in the project configuration' };
          return retryAgent(params.kind, projectRoot, { eligibilityCheck: eligibilityOnDemand });
        }
        if (eligibilityOnDemand) {
          // An existing OpenCode family still needs a scoped catalog when
          // linking a configured council. Plain folders keep passive inventory.
          if (params?.refreshReadiness === true && !councilPresent)
            scheduleReadinessChecks(projectRoot, agentStates, params);
          else if (councilPresent && (params?.kind === undefined || params.kind === 'opencode'))
            scheduleReadinessChecks(projectRoot, agentStates, { ...params, kind: 'opencode' });
          // Capture the revision before the snapshot read: a readiness wave
          // that settles while the inventory is being computed must still
          // report the refresh as pending instead of hiding it behind the
          // already-settled revision.
          const revision = startupRevision;
          const result = await runWithOpenCodeProjectContext(action, params, () => host.eligibleAgents({
            ...params, agentStates, snapshotOnly: true }));
          return projectInventory(result, agentStates, revision, projectRoot, true);
        }
        // A cold startup can settle with no OpenCode adapter: its initial root
        // had no usable route, and the family must not be re-run. The first
        // scoped inventory for this project (or projectless null) materializes
        // that root's own routes and registers the shared facade. The facade's
        // metadata is live, so later roots still read their own catalog.
        // Only a family that already ran may be retried this way. A root whose
        // boot configuration disabled OpenCode never started the family, so the
        // standard newlyEnabled wave below is its single first-enable path;
        // materializing here first would make that wave re-prove every route.
        if (openCodeAdapter === null && agentStates.opencode === 'enabled' &&
            startedKinds.has('opencode') &&
            !pendingFamilies.has('opencode') && !startupDraining &&
            projectRoot !== null &&
            (params?.kind === undefined || params.kind === 'opencode')) {
          let firstCheck = null;
          try {
            let state = findOpenCodeState(projectRoot);
            if (!state || !state.routesInitialized) {
              const retryMs = state ? openCodeRouteRetryRemainingMs(state) : 0;
              if (retryMs > 0) firstCheck = state.routeFailure;
              else {
                firstCheck = await refreshOpenCodeRoutes(projectRoot);
                state = findOpenCodeState(projectRoot);
              }
            }
            if (openCodeAdapter === null && !startupDraining && state &&
                state.routes.length + state.oauthRoutes.length > 0) {
              const extended = state.extendedAdapter ?? await ensureProjectOpenCodeExtendedAdapter(state);
              if (extended && openCodeAdapter === null && !startupDraining) {
                openCodeAdapter = createOpenCodeFacade(extended);
                registerAgentAdapter(openCodeAdapter);
              }
            }
          } catch (error) {
            firstCheck = { refreshed: false,
              reason: 'OpenCode first readiness failed: ' + describe(error) };
          }
          if (openCodeAdapter === null && firstCheck?.refreshed !== true) {
            const reason = openCodeRouteStatusDetail(projectRoot)?.reason ?? firstCheck?.reason;
            if (reason) {
              const candidate = disabledCandidates.find(row => row.kind === 'opencode');
              if (candidate) host.updateAgentCandidate({ ...candidate, status: 'not-ready',
                reason: String(reason).slice(0, 900) });
            }
          }
        }
        const newlyEnabled = rankedJobs.filter(item => agentStates[item.kind] === 'enabled' && !startedKinds.has(item.kind));
        for (const item of newlyEnabled) {
          startedKinds.add(item.kind); pendingFamilies.add(item.kind);
          const candidate = item.kind === 'claude-code' ? claudeCandidate : disabledCandidates.find(row => row.kind === item.kind);
          if (candidate) host.updateAgentCandidate({ ...candidate, status: 'startup-pending', reason: 'Checking this agent before it can be used' });
        }
        if (newlyEnabled.length) {
          let wave;
          wave = launchStartup(newlyEnabled.map(item => () => startAgentFamily(item, projectRoot, true)))
            .catch(error => console.warn('ACP enabled-agent startup failed: ' + describe(error)))
            .finally(() => enabledStartupWaves.delete(wave));
          enabledStartupWaves.add(wave);
        }
        const result = await runWithOpenCodeProjectContext(action, params, () => host.eligibleAgents({
          ...params, agentStates, snapshotOnly: false }));
        if (result?.ok !== true) return result;
        return projectInventory(result, agentStates, startupRevision, projectRoot);
      }
      if (action === 'checkProjectlessAgent' || action === 'checkProjectlessAgentWithRefresh') {
        if (startupDraining) return { ok: false, error: 'ACP host is shutting down' };
        if (params?.projectRoot !== null || !ACP_AGENT_KINDS.includes(params.kind))
          return { ok: false, error: 'an exact projectless ACP agent kind is required' };
        const runCheck = method => runWithOpenCodeProjectContext(method, params, () => host[method]({ kind: params.kind }));
        try { await reloadCandidate(params.kind); }
        catch { return { ok: false, error: 'Could not verify the installed ACP agent. Install or update it and retry.' }; }
        const precheckMethod = typeof host.evaluateProjectlessAgent === 'function'
          ? 'evaluateProjectlessAgent' : 'checkProjectlessAgent';
        const checked = await runCheck(precheckMethod);
        if (!checked?.ok || checked.json?.evaluated?.eligible !== true) return checked;

        if (!host.hasAgentAdapter(params.kind)) {
          const item = rankedJobs.find(entry => entry.kind === params.kind);
          if (item) {
            startedKinds.add(params.kind);
            pendingFamilies.add(params.kind);
            const c = params.kind === 'claude-code' ? claudeCandidate : disabledCandidates.find(r => r.kind === params.kind);
            if (c) host.updateAgentCandidate({ ...c, status: 'startup-pending', reason: 'Checking this agent before it can be used' });
            try {
              await startAgentFamily(item, null);
            } catch (error) {
              pendingFamilies.delete(params.kind);
              const c2 = params.kind === 'claude-code' ? claudeCandidate : disabledCandidates.find(r => r.kind === params.kind);
              if (c2) host.updateAgentCandidate({ ...c2, status: 'not-ready', reason: 'Startup verification failed: ' + describe(error).slice(0, 600) });
            } finally {
              pendingFamilies.delete(params.kind);
              startupRevision++;
            }
          }
        }
        // Warm the single kind's OpenCode route on demand for projectless;
        // other kinds use adapter readiness only. Existing grants untouched.
        if (params.kind === 'opencode') {
          try {
            let st = findOpenCodeState(null);
            if (!st?.routesInitialized) {
              await refreshOpenCodeRoutes(null);
              st = findOpenCodeState(null);
            }
            if (openCodeAdapter === null && st && (st.routes.length + st.oauthRoutes.length > 0)) {
              const extended = st.extendedAdapter ?? await ensureProjectOpenCodeExtendedAdapter(st);
              if (extended && openCodeAdapter === null) {
                openCodeAdapter = createOpenCodeFacade(extended);
                registerAgentAdapter(openCodeAdapter);
              }
            }
          } catch {}
        }
        return runCheck(action);
      }
      if (action === 'eligibleAgents' && params?.retry === true) return retryAgent(params.kind);
      if (action === 'recordCouncilStartupReady') {
        const kinds = params?.kinds;
        if (!Array.isArray(kinds) || !kinds.length || kinds.length > startupKinds.length || new Set(kinds).size !== kinds.length ||
            (selectedKinds.size > 0
              ? kinds.length !== selectedKinds.size || kinds.some(kind => !selectedKinds.has(kind))
              : kinds.some(kind => !startupReadyKinds.has(kind))))
          return { ok: false, error: 'the rendered council differs from startup selection' };
        if (!councilReadyRecorded) {
          if (!startupTiming('council-ready')) return { ok: false, error: 'council startup timing is unavailable' };
          councilReadyRecorded = true;
        }
        return { ok: true, json: { recorded: true } };
      }
      if (startupPacer && !ownsBackgroundSlot && action === "refreshAgentModels" && params?.background === true &&
          startupKinds.includes(params.kind)) {
        if (startupDraining) return { ok: false, error: "ACP host is shutting down" };
        if (pendingFamilies.has(params.kind)) return { ok: true, json: { retryAfterMs: 1000 } };
        const slot = startupPacer.tryBackgroundLaunch(() => route(action, params, true));
        return slot.result ?? { ok: true, json: { retryAfterMs: slot.retryAfterMs } };
      }
      if ((action === "refreshAgentModels" && params?.kind === "pi" && pendingFamilies.has("pi")) ||
          (action === "refreshAgentAuth" && pendingFamilies.has(params?.kind)))
        return { ok: false, error: "This agent is still starting; try again when its readiness check finishes" };
      if (action === "refreshAgentAuth") {
        if (!authRefresh) return recheckGrokLogin(params);
        const result = await authRefresh.refresh(params?.kind);
        return { ...result, json: { ...result.json,
          credentialExpiry: await readCredentialExpiry(params?.kind).catch(() => null) } };
      }
      if (action === "setAgentAuthAutomatic") return authRefresh
        ? authRefresh.setAutomatic(params?.kind, params?.enabled) : { ok: false, error: 'AUTH_REFRESH_UNAVAILABLE' };
      if (action === "readAgentAuthStatus") {
        if (options.enableAuthRefresh !== true || options.readOnlyDiagnostics === true || startupDraining)
          return { ok: true, json: { entries: [] } };
        const kinds = authRefresh ? ['grok-build', 'mcode', 'claude-code'] : ['claude-code'];
        const entries = await Promise.all(kinds.map(async kind => ({
          kind,
          ...(kind === 'claude-code' ? {} : { ...authRefresh.catalog(kind), authRefresh: authRefresh.snapshot(kind) }),
          credentialExpiry: await readCredentialExpiry(kind).catch(() => null),
        })));
        return { ok: true, json: { entries } };
      }
      if (action === "refreshAgentModels" && params?.kind === "pi") {
        startupTiming('models-begin', 'pi');
        const result = await refreshPiModels(params);
        startupTiming('models-settled', 'pi', result?.ok === true ? 'success' : 'failure');
        if (result?.ok === true) recordAgentReady(result.json?.agent);
        return result?.ok === true
          ? { ...result, json: { ...result.json, trustedHostRoutesRevision } } : result;
      }
      if (action === "refreshAgentModels" && params?.kind === "opencode") {
        startupTiming('models-begin', 'opencode');
        const result = await refreshOpenCodeModels(params);
        startupTiming('models-settled', 'opencode', result?.ok === true ? 'success' : 'failure');
        if (result?.ok === true) recordAgentReady(result.json?.agent);
        return result?.ok === true
          ? { ...result, json: { ...result.json, trustedHostRoutesRevision } } : result;
      }
      if (action === 'trustedHostRoutes' && params?.refresh === true) {
        if (params.kind !== undefined && !TRUSTED_HOST_KINDS.includes(params.kind))
          return { ok: false, error: 'an exact ACP agent kind is required' };
        const kinds = params.kind === undefined ? TRUSTED_HOST_KINDS : [params.kind];
        await Promise.all(kinds.map(kind => refreshTrustedHostRouteForKind(kind, params.projectRoot, 'manual')));
      }
      if (!ROUTES.includes(action) || typeof host[action] !== "function") {
        return { ok: false, error: "unsupported ACP child-task action" };
      }
      try {
        const inventoryRevision = startupRevision;
        if (action === 'refreshAgentModels' && startupKinds.includes(params?.kind)) startupTiming('models-begin', params.kind);
        // A renderer activity refresh must not wait for every historical
        // orphan's recovery scan. The first Activity load of a conversation
        // runs that scan once (reconcileFirstLoad), so sessions orphaned by
        // a restart are reconciled before Resume sessions offers them;
        // later refreshes keep the deferred path and never rescan. Exact
        // reads and resume still run the full checks; the native Codex list
        // retains its existing recovery path.
        let firstActivityLoad = false;
        if (action === "list" && params?.grantOnly !== true &&
            typeof params?.conversationId === "string" &&
            !firstActivityLoadConversations.has(params.conversationId)) {
          firstActivityLoadConversations.add(params.conversationId);
          firstActivityLoad = true;
        }
        let result;
        try {
          result = await runWithOpenCodeProjectContext(action, params, () =>
            action === "list" && params?.grantOnly !== true
              ? host.list(params ?? {}, { deferRecovery: true, reconcileFirstLoad: firstActivityLoad })
              : action === "eligibleAgents" && startupPacer
                ? host.eligibleAgents({ ...params, snapshotOnly: true })
                : host[action](params ?? {}));
        } finally {
          // A failed first Activity load may never reach the host's one-time
          // reconciliation scan (for example a transport failure before the
          // list is dispatched). Release the claim so the next successful load
          // still performs it; a host that already consumed its marker ignores
          // the repeated request.
          if (firstActivityLoad && result?.ok !== true)
            firstActivityLoadConversations.delete(params.conversationId);
        }
        if (action === 'refreshAgentModels' && startupKinds.includes(params?.kind))
          startupTiming('models-settled', params.kind, result?.ok === true ? 'success' : 'failure');
        if (action === 'refreshAgentModels' && result?.ok === true) recordAgentReady(result.json?.agent);
        if (action === 'refreshAgentModels' && result?.ok === true)
          await refreshTrustedHostRouteForKind(params?.kind, params?.projectRoot);
        if (action === "eligibleAgents") return projectInventory(result, null, inventoryRevision);
        if (action === 'trustedHostRoutes' && result?.ok === true) return {
          ...result, json: { ...result.json, checkingAgents: [...activeTrustedHostChecks.keys()] },
        };
        return action === 'refreshAgentModels' && TRUSTED_HOST_KINDS.includes(params?.kind) && result?.ok === true
          ? { ...result, json: { ...result.json, trustedHostRoutesRevision } } : result;
      } catch (error) {
        if (action === 'refreshAgentModels' && startupKinds.includes(params?.kind))
          startupTiming('models-settled', params.kind, 'failure');
        return { ok: false, error: describe(error) };
      }
    },
  });
}

function describe(error) {
  if (error instanceof Error && typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

// A router that answers every route with the same honest reason. It never
// reports eligible agents, so the panel keeps saying agents are not connected.
function unavailableRouter(reason, openCodeRuntimes = [], grokRuntimes = [], piRuntimes = [],
  claudeRuntimes = [], codexRuntimes = [], agyRuntimes = [], museRuntimes = [], deepSeekRuntimes = [], mimoRuntimes = []) {
  return Object.freeze({
    available: false,
    reason,
    host: null,
    async shutdown() {
      const results = await Promise.allSettled(openCodeRuntimes.map((runtime) =>
        runtime.drainRetainedInstances()));
      const grokResults = await Promise.allSettled(grokRuntimes.map((runtime) =>
        runtime.drainRetainedStarts()));
      const piResults = await Promise.allSettled(piRuntimes.map((runtime) => runtime.shutdown()));
      const museResults = await Promise.allSettled(museRuntimes.map((runtime) => runtime.shutdown()));
      const claudeResults = await Promise.allSettled(claudeRuntimes.map((runtime) => runtime.shutdown()));
      const codexResults = await Promise.allSettled(codexRuntimes.map((runtime) => runtime.shutdown()));
      const deepSeekResults = await Promise.allSettled(deepSeekRuntimes.map(runtime => runtime.shutdown()));
      const mimoResults = await Promise.allSettled(mimoRuntimes.map(runtime => runtime.shutdown()));
      const agyResults = await Promise.allSettled(agyRuntimes.map((runtime) => runtime.shutdown()));
      return { confirmedEmpty: results.every((result) => result.status === "fulfilled" &&
        result.value?.confirmedEmpty === true) && grokResults.every((result) =>
        result.status === "fulfilled" && result.value?.confirmedEmpty === true) &&
        piResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        museResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        claudeResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        codexResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true) &&
        deepSeekResults.every(result => result.status === "fulfilled" && result.value?.confirmedEmpty === true) &&
        mimoResults.every(result => result.status === "fulfilled" && result.value?.confirmedEmpty === true) &&
        agyResults.every((result) => result.status === "fulfilled" &&
          result.value?.confirmedEmpty === true),
      reason: "no ACP child-task host started" };
    },
    async route(action) {
      if (action === "eligibleAgents") {
        return { ok: true, json: { eligibleAgents: [], unavailable: reason } };
      }
      return { ok: false, error: reason };
    },
  });
}

export const ACP_CHILD_TASK_ROUTES = ROUTES;

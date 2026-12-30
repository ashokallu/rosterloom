// OpenCode V2 ACP read-only host adapter. The host conditionally registers
// only exact source-bound provider routes whose confined launcher, prompt-free ACP
// catalog and runtime still match at call time.

import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createCatalogLease, catalogSelectionRefused, isBeforeTransportRefusal, markDrainedResumeRefusal, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { fileURLToPath, pathToFileURL } from "node:url";

// The tested OpenCode CLI this read-only route was verified against. The
// feature's owning declaration is TESTED_ACP_VERSIONS.opencode.cli in
// host-system-runtime.mjs; the adapter test pins this value to it.
const EXPECTED_VERSION = "2.7.0";
const CATALOG_TTL_MS = 24 * 60 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const WRITE_OBSERVATION_GRACE_MS = 1_000;
export const OPENCODE_STEP_5_MODEL_ID = "opencode-go/step-5";
export const OPENCODE_DEFAULT_EFFORT_OPTION = Object.freeze({
  id: "default", label: "Provider default (no ACP effort control)",
});

export function openCodeEffortControl(job, modelId) {
  // Step 5 has no variants. ACP can retain another model's effort selector.
  if (modelId === OPENCODE_STEP_5_MODEL_ID) return null;
  return job.configSelections.find((entry) => entry.id === "effort") ?? null;
}

export function normalizeOpenCodeModelEfforts(model) {
  return model.id === OPENCODE_STEP_5_MODEL_ID
    ? { ...model, effortOptions: [OPENCODE_DEFAULT_EFFORT_OPTION] }
    : model;
}

// Presentation labels only. The installed OpenCode CLI and the ACP routes it
// admits decide which providers exist; this map is never an allowlist.
const PROVIDER_LABELS = Object.freeze({
  "kimi-code-plan-global": "Kimi Code (Global)",
  "alibaba-token-plan": "Alibaba Token Plan",
  "minimax-coding-plan": "MiniMax Token Plan",
  deepseek: "DeepSeek",
  openai: "OpenAI",
  xai: "xAI",
  meta: "Meta",
  openrouter: "OpenRouter",
  "github-copilot": "GitHub Copilot",
  "xiaomi-token-plan-sgp": "Xiaomi Token Plan",
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
  longcat: "Longcat",
  "zai-coding-plan": "Z.AI Coding Plan",
});
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const MULTI_ROUTE_AUTHORITIES = Object.freeze({
  "kimi-code-plan-global": "api.kimi.ai:443",
  "alibaba-token-plan": "token-plan.ap-southeast-1.maas.aliyuncs.com:443",
  "minimax-coding-plan": "api.minimax.io:443",
  deepseek: "api.deepseek.com:443",
  opencode: "opencode.ai:443",
  "opencode-go": "opencode.ai:443",
  longcat: "api.longcat.chat:443",
  "xiaomi-token-plan-sgp": "token-plan-sgp.xiaomimimo.com:443",
  "zai-coding-plan": "api.z.ai:443",
});
export const OPENCODE_MULTI_ROUTE_CAP = 64;

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`OpenCode ${name} is required`);
  return value;
}

function admitted(proof) {
  return proof?.eligible === true && proof?.runtimeIdentityVerified === true &&
    proof?.confinementVerified === true && proof?.providerEgressVerified === true &&
    /^[0-9a-f]{64}$/.test(proof?.runtimeRevision ?? "");
}

function reason(proof) {
  return typeof proof?.reason === "string" && proof.reason.trim()
    ? proof.reason.trim() : "OpenCode read-only runtime or provider connection is not ready";
}

function versionLabel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null;
}

function catalog(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 512) return null;
  const seen = new Set();
  const result = [];
  for (const model of value) {
    if (typeof model?.id !== "string" || !model.id.trim() || model.id.length > 256 ||
        typeof model.label !== "string" || !model.label.trim() || model.label.length > 256 ||
        seen.has(model.id) || !Array.isArray(model.effortOptions) ||
        model.effortOptions.length === 0 || model.effortOptions.length > 32) return null;
    seen.add(model.id);
    const efforts = new Set();
    const effortOptions = [];
    for (const effort of model.effortOptions) {
      if (typeof effort?.id !== "string" || !effort.id.trim() || effort.id.length > 256 ||
          typeof effort.label !== "string" || !effort.label.trim() || effort.label.length > 256 ||
          efforts.has(effort.id)) return null;
      efforts.add(effort.id);
      effortOptions.push({ id: effort.id, label: effort.label });
    }
    result.push(normalizeOpenCodeModelEfforts({ id: model.id, label: model.label, effortOptions }));
  }
  return result;
}

// Normalize either an actual model listing or a provider listing. Neither form
// is an owner allowlist: it is whatever the installed CLI currently reports.
export function openCodeConfiguredProviders(value) {
  if (typeof value === "function") return openCodeConfiguredProviders(value());
  if (value instanceof Set) value = [...value];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (typeof value.getProviderIds === "function") return openCodeConfiguredProviders(value.getProviderIds());
    if (Array.isArray(value.models)) value = value.models;
    else if (Array.isArray(value.providers)) value = value.providers;
    else if (Array.isArray(value.providerIds)) value = value.providerIds;
    else if (Array.isArray(value.ids)) value = value.ids;
    else return null;
  }
  if (value == null) return null;
  if (!Array.isArray(value)) return [];
  const providers = new Map();
  for (const entry of value) {
    const raw = typeof entry === "string" ? entry :
      typeof entry?.providerId === "string" ? entry.providerId :
      typeof entry?.id === "string" ? entry.id : "";
    const slash = raw.indexOf("/");
    const providerId = slash < 0 ? raw : raw.slice(0, slash);
    if (!PROVIDER_ID.test(providerId)) continue;
    const explicitLabel = slash < 0 && typeof entry?.label === "string" &&
      entry.label.trim() && entry.label.length <= 128 ? entry.label.trim() : null;
    const explicitReason = slash < 0 && typeof entry?.reason === "string" &&
      entry.reason.trim() && entry.reason.length <= 700 ? entry.reason.trim() : null;
    if (!providers.has(providerId)) providers.set(providerId, {
      id: providerId,
      label: explicitLabel ?? (Object.hasOwn(PROVIDER_LABELS, providerId)
        ? PROVIDER_LABELS[providerId] : providerId),
      ...(explicitReason ? { eligible: false, reason: explicitReason } : {}),
    });
  }
  return [...providers.values()];
}

function withProviderFailures(providers, failures) {
  return providers.map((provider) => {
    const failure = failures.get(provider.id);
    return { ...provider, ...(failure ? { eligible: false, reason: failure.reason } : {}) };
  });
}

export function configuredProviderOptions(configured, routed, fallbackReason) {
  const available = new Map(routed.map((provider) => [provider.id, provider]));
  return configured.map((provider) => {
    const route = available.get(provider.id);
    if (route) return { id: provider.id, label: route.label ?? provider.label };
    return { ...provider, eligible: false, reason: provider.reason ?? fallbackReason };
  });
}

// This catalog is informational until a matching provider-specific runtime and
// role are registered. A discovered model never grants callability. The
// configured provider source may be a function so a removed provider drops out
// without restarting the catalog or probing every provider.
export function createOpenCodeProviderCatalog(probeProviderModelOptions, configuredProviders = null) {
  const probe = requiredFunction(probeProviderModelOptions, "probeProviderModelOptions()");
  const snapshots = new Map();
  const failures = new Map();
  const inFlight = new Map();
  const configured = () => {
    const providers = openCodeConfiguredProviders(
      typeof configuredProviders === "function" ? configuredProviders() : configuredProviders);
    if (providers !== null) {
      for (const providerId of [...snapshots.keys(), ...failures.keys()]) {
        if (!providers.some((provider) => provider.id === providerId)) {
          snapshots.delete(providerId);
          failures.delete(providerId);
        }
      }
    }
    return providers;
  };
  const isConfigured = (providerId) => {
    const providers = configured();
    return providers === null || providers.some((provider) => provider.id === providerId);
  };

  function providerOptions() {
    const providers = configured() ?? [...new Set([...snapshots.keys(), ...failures.keys()])]
      .sort((left, right) => left.localeCompare(right, "en"))
      .map((id) => ({ id, label: Object.hasOwn(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id] : id }));
    return withProviderFailures(providers, failures);
  }

  function providerCatalog(providerId) {
    if (!isConfigured(providerId)) {
      snapshots.delete(providerId);
      failures.delete(providerId);
      return null;
    }
    const snapshot = snapshots.get(providerId);
    const age = Date.now() - Date.parse(snapshot?.modelDiscovery.observedAt);
    if (!snapshot || !Number.isFinite(age) || age < -5_000 || age > CATALOG_TTL_MS) {
      snapshots.delete(providerId);
      return null;
    }
    return structuredClone(snapshot);
  }

  async function refresh(providerId) {
    snapshots.delete(providerId);
    let discovered;
    try { discovered = await probe({ providerId }); }
    catch { discovered = null; }
    if (!isConfigured(providerId)) {
      snapshots.delete(providerId);
      failures.delete(providerId);
      return { refreshed: false, reason: "OpenCode provider is not configured" };
    }
    const modelOptions = catalog(discovered?.modelOptions);
    const observedAt = discovered?.modelDiscovery?.observedAt;
    const age = Date.now() - Date.parse(observedAt);
    let reason = "OpenCode ACP provider probe failed";
    if (discovered !== null) {
      if (discovered?.providerId === providerId && modelOptions?.length &&
          modelOptions.every((model) => model.id.startsWith(`${providerId}/`) &&
            /^[A-Za-z0-9._/-]+$/.test(model.id)) &&
          discovered?.modelDiscovery?.source === "acp-session-config" &&
          Number.isFinite(age) && age >= -5_000 && age <= CATALOG_TTL_MS &&
          discovered?.runtimeIdentityVerified === true &&
          discovered?.confinementVerified === true &&
          discovered?.acpConfigEchoVerified === true &&
          discovered?.cleanupComplete === true &&
          discovered?.providerEgress?.acceptedConnections === 0 &&
          discovered?.promptCount === 0) {
        const snapshot = { providerId, modelOptions,
          modelDiscovery: { source: "acp-session-config", observedAt },
          catalogRevision: createHash("sha256").update(JSON.stringify({ providerId, modelOptions })).digest("hex") };
        failures.delete(providerId);
        snapshots.set(providerId, snapshot);
        return { refreshed: true, ...structuredClone(snapshot) };
      }
      reason = "OpenCode ACP did not return a fresh, provider-free confined session-config catalog";
    }
    failures.set(providerId, { reason });
    return { refreshed: false, reason };
  }

  async function discoverProviderModelOptions({ providerId } = {}) {
    if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId))
      return { refreshed: false, reason: "OpenCode provider is not allowed" };
    if (!isConfigured(providerId))
      return { refreshed: false, reason: "OpenCode provider is not configured" };
    const existing = snapshots.get(providerId);
    const existingAge = Date.now() - Date.parse(existing?.modelDiscovery?.observedAt);
    if (existing && Number.isFinite(existingAge) && existingAge >= -5_000 && existingAge <= CATALOG_TTL_MS)
      return { refreshed: true, ...structuredClone(existing) };
    if (!inFlight.has(providerId)) {
      const work = refresh(providerId).finally(() => {
        if (inFlight.get(providerId) === work) inFlight.delete(providerId);
      });
      inFlight.set(providerId, work);
    }
    return structuredClone(await inFlight.get(providerId));
  }

  return Object.freeze({ providerOptions, providerCatalog, discoverProviderModelOptions });
}

function option(job, id, selected) {
  const matches = job.configSelections.filter((entry) => entry.id === id &&
    entry.type === "select" && entry.options?.some((item) => item.value === selected));
  if (matches.length !== 1) {
    const advertised = job.configSelections.find((entry) => entry.id === id)?.options
      ?.map((item) => item.value).filter((value) => typeof value === "string").slice(0, 64) ?? [];
    throw new Error(`OpenCode ACP did not advertise the selected ${id} ${selected}; ` +
      `observed ${advertised.join(", ") || "none"}`);
  }
  return matches[0];
}

function echo(job, id, selected) {
  return job.configSelections.some((entry) => entry.id === id && entry.currentValue === selected);
}

async function closeSession(session) {
  if (session.assignmentHolder) session.assignmentHolder.retired = true;
  try { await session.assignment?.close(); } catch {}
  let released = false;
  try { released = (await session.core.release(session.jobId)).released === true; } catch {}
  try { session.core.shutdown(); } catch {}
  let cleanup;
  try { cleanup = await session.instance.cleanup(); } catch {}
  if (!instanceCleanupConfirmed(session.instance, cleanup)) {
    try { cleanup = await session.instance.cleanup(); } catch {}
  }
  const closed = instanceCleanupConfirmed(session.instance, cleanup);
  return { released, closed, cleanupComplete: session.instance.hostMode ? false : closed,
    ...(session.instance.hostMode ? { hostCleanup: { scope: 'owned-process-group',
      ownedProcessGroupEmpty: closed, completeHostScope: false, descendantsOutsideScope: 'not-observed' } } : {}) };
}

function instanceCleanupConfirmed(instance, cleanup, allowEscalated = false) {
  return instance?.hostMode === true
    ? cleanup?.status === 'CONFIRMED_EMPTY' && cleanup.trustedHost?.confirmed === true
    : allowEscalated ? completeShutdownCleanup(cleanup) : completeInstanceCleanup(cleanup);
}

function hostPermission(permission, job) {
  if (job?.stopIntent !== 'NONE' || permission?.sessionId !== job.sessionId ||
      typeof permission?.toolCall?.toolCallId !== 'string' || !Array.isArray(permission.options)) return null;
  const choices = permission.options.filter(option => option?.kind === 'allow_once' && typeof option.optionId === 'string');
  return choices.length === 1 ? choices[0].optionId : null;
}

const HOST_TARGET_MODES = Object.freeze(['read-only', 'isolated-worktree', 'current-branch']);

async function hostWorkspace({ targetMode, target, projectRoot, worktree, checkoutWriterProof, verifyCurrentCheckout }) {
  const root = targetMode === 'read-only' ? projectRoot : target;
  if (!HOST_TARGET_MODES.includes(targetMode) || typeof root !== 'string' || !path.isAbsolute(root) ||
      path.normalize(root) !== root || root === '/' || root.includes('\0') ||
      targetMode === 'read-only' && target !== '/workspace' ||
      targetMode === 'isolated-worktree' && (worktree?.lifecycleState !== 'active' || worktree.path !== root) ||
      targetMode === 'current-branch' && (root !== projectRoot || root !== checkoutWriterProof?.checkoutPath ||
        typeof verifyCurrentCheckout !== 'function')) throw Error('OpenCode trusted-host target is unavailable');
  const [actual, info] = await Promise.all([realpath(root), stat(root)]);
  if (actual !== root || !info.isDirectory()) throw Error('OpenCode trusted-host target is not canonical');
  if (targetMode === 'isolated-worktree' && !(await lstat(path.join(root, '.git'))).isDirectory())
    throw Error('OpenCode trusted-host worktree identity is unavailable');
  if (targetMode === 'current-branch') {
    const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
    await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
  }
  return { root, identity: `${info.dev}:${info.ino}`, claim: Object.freeze({ targetMode, root }) };
}

function completeInstanceCleanup(cleanup) {
  return cleanup?.status === "CONFIRMED_EMPTY" && cleanup.remainingMembers === 0 &&
    cleanup.escalated === false && cleanup.runRootRemoved === true &&
    cleanup.providerEgress?.closed === true && cleanup.providerEgress?.socketRemoved === true;
}

function completeShutdownCleanup(cleanup) {
  return cleanup?.status === "CONFIRMED_EMPTY" && cleanup.remainingMembers === 0 &&
    cleanup.runRootRemoved === true && cleanup.providerEgress?.closed === true &&
    cleanup.providerEgress?.socketRemoved === true && cleanup.providerEgress?.remainingPeers === 0;
}

async function assertWriter(instance, value, authority, currentCheckout = false) {
  if (typeof instance.assertWriteTarget !== "function" || typeof instance.attestFileOperations !== "function" ||
      value?.workspace !== (currentCheckout ? "exact-current-checkout-writable" : "exact-working-tree-writable") || value.repositoryMounted !== true ||
      value.gitMetadata !== "hidden-run-owned-readonly-placeholder" || value.parentCheckoutMounted !== currentCheckout ||
      value.siblingWorktreesMounted !== false || value.directNetwork !== "unavailable" ||
      value.permissions !== "ordered-deny-all-then-allow" || value.bootstrapNetwork !== "disabled" ||
      value.developmentShell !== 'approved-broker-workspace-no-credentials-no-network' ||
      value.providerEgress?.closed === true || value.providerEgress?.connectAuthority !== authority)
    throw new Error(currentCheckout ? "OpenCode current-checkout writer confinement is unproven" :
      "OpenCode isolated writer confinement is unproven");
  await instance.assertWriteTarget();
}

// The locator that names this child's own usage artifact.
//
// A confined child writes into its own isolated home, and that home holds the
// session file of this child.
//
// A trusted-host child writes into the owner's own OpenCode store, which
// holds every session the owner has run. That store is read where it lies,
// and the session id names this child's own messages inside it.
export function opencodeUsageLocator({ hostMode = false, usageHome = null, ownerHome = null, sessionId = null } = {}) {
  if (hostMode) {
    if (typeof ownerHome !== "string" || ownerHome.length === 0 ||
        typeof sessionId !== "string" || sessionId.length === 0) return null;
    return { agentKind: "opencode", root: path.join(ownerHome, ".local/share/opencode"),
      sessionId, store: "shared" };
  }
  return typeof usageHome === "string" && usageHome.length > 0
    ? { agentKind: "opencode", root: usageHome, sessionId } : null;
}

export async function createOpenCodeReadOnlyAdapter(options = {}) {
  if (typeof options.featureDir !== "string" || !path.isAbsolute(options.featureDir))
    throw new TypeError("OpenCode adapter requires an absolute staged featureDir");
  const verifyRuntime = requiredFunction(options.verifyRuntime, "verifyRuntime()");
  // The owner's home, used only to name the owner's own store on a
  // trusted-host session.
  const ownerHome = typeof options.ownerHome === "string" && options.ownerHome.length > 0
    ? options.ownerHome : null;
  const resolveReadOnlyTarget = requiredFunction(options.resolveReadOnlyTarget, "resolveReadOnlyTarget()");
  const createConfinedInstance = requiredFunction(options.createConfinedInstance, "createConfinedInstance()");
  const drainRetainedInstances = requiredFunction(options.drainRetainedInstances, "drainRetainedInstances()");
  const hostCapable = typeof options.createTrustedHostTransport === 'function' &&
    typeof options.trustedHostRuntimeDescriptor === 'function';
  const probeModelOptions = options.probeModelOptions;
  const role = { roleId: "opencode-readonly-contributor", modelIds: [options.modelId],
    connectAuthority: options.connectAuthority, runtimeRevision: options.runtimeRevision };
  if (typeof options.modelId !== "string" || !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._/-]+$/.test(options.modelId) ||
      typeof role.connectAuthority !== "string" || !/^[a-z0-9.-]+:443$/.test(role.connectAuthority) ||
      !/^[0-9a-f]{64}$/.test(role.runtimeRevision ?? ""))
    throw new TypeError("OpenCode requires a configured provider runtime");
  const providerId = options.modelId.split("/")[0];
  // This adapter is bound to one configured route. Never fall back to a static
  // owner-wide provider list that may name providers the CLI no longer has.
  const providerCatalog = typeof options.probeProviderModelOptions === "function"
    ? createOpenCodeProviderCatalog(options.probeProviderModelOptions,
      options.configuredProviderIds ?? options.providerIds ?? [providerId]) : null;
  const acceptsModel = modelId => options.providerWide === true
    ? typeof modelId === "string" && modelId.startsWith(`${providerId}/`)
    : role.modelIds.includes(modelId);

  const { AcpControlCore, appendSessionUpdate } = await import(pathToFileURL(path.join(options.featureDir, "acp/core.mjs")).href);
  if (typeof AcpControlCore !== "function") throw new Error("staged ACP core is incomplete");
  const clock = { schedule: (fn, delay) => setTimeout(fn, delay), cancel: (timer) => clearTimeout(timer) };
  const sessions = new Map();
  const pendingCleanup = new Set();
  const unconfirmedHostChildren = new Set();
  let cached = null;
  const catalogLease = createCatalogLease();
  let draining = false;

  async function cleanupUnboundInstance(instance) {
    pendingCleanup.add(instance);
    try { instance.transport?.close(); } catch {}
    let cleanup;
    try { cleanup = await instance.cleanup(); } catch {}
    if (!instanceCleanupConfirmed(instance, cleanup)) {
      try { cleanup = await instance.cleanup(); } catch {}
    }
    if (!instanceCleanupConfirmed(instance, cleanup)) {
      throw new Error("OpenCode unbound runtime cleanup is incomplete; instance retained for reconciliation");
    }
    pendingCleanup.delete(instance);
  }

  async function reconcileUnboundInstances() {
    for (const instance of pendingCleanup) await cleanupUnboundInstance(instance);
  }

  async function currentProof(context) {
    await reconcileUnboundInstances();
    for (const [childId, session] of sessions) {
      if (!session.cancelIntent) continue;
      if (session.active || session.turnSettled) {
        throw new Error(`OpenCode child ${childId} has an unsettled cleanup obligation`);
      }
      const closed = await closeSession(session);
      if (!closed.closed) {
        throw new Error(`OpenCode child ${childId} cleanup remains unproven`);
      }
      sessions.delete(childId);
    }
    const proof = await verifyRuntime(context);
    if (proof?.runtimeRevision !== role.runtimeRevision)
      return { ...proof, eligible: false, reason: "OpenCode runtime revision changed" };
    if (cached && cached.runtimeRevision === proof?.runtimeRevision &&
        Date.now() - Date.parse(cached.modelDiscovery.observedAt) <= CATALOG_TTL_MS)
      return { ...proof, ...cached };
    return { ...proof, modelOptions: [], modelDiscovery: null, catalogRevision: null };
  }

  function cachedCatalogFresh(revision) {
    return cached != null && cached.runtimeRevision === revision &&
      Date.now() - Date.parse(cached.modelDiscovery?.observedAt) <= CATALOG_TTL_MS;
  }

  async function discoverModelOptions({ forceRefresh = false } = {}) {
    if (draining) return { refreshed: false, reason: "OpenCode ACP host is shutting down" };
    const proof = await verifyRuntime();
    if (!admitted(proof)) return { refreshed: false, reason: reason(proof) };
    if (proof.runtimeRevision !== role.runtimeRevision) {
      role.runtimeRevision = proof.runtimeRevision;
      cached = null;
    }
    // Short-circuit: a fresh lease serves instantly without spawning another
    // confined probe. Identity and confinement stay re-verified through the
    // runtime's bounded positive-proof memo above; child creation re-verifies
    // the exact model/effort live.
    if (!forceRefresh && cachedCatalogFresh(proof.runtimeRevision)) return { refreshed: true };
    if (typeof probeModelOptions !== "function")
      return { refreshed: false, reason: "no prompt-free OpenCode ACP model probe is available" };
    const discovered = await probeModelOptions();
    const observedModels = catalog(discovered?.modelOptions);
    const modelOptions = observedModels?.filter((model) => acceptsModel(model.id));
    const observedAt = discovered?.modelDiscovery?.observedAt;
    if (!modelOptions?.length || discovered?.modelDiscovery?.source !== "acp-session-config" ||
        !Number.isFinite(Date.parse(observedAt)) ||
        Date.now() - Date.parse(observedAt) < -5_000 ||
        Date.now() - Date.parse(observedAt) > CATALOG_TTL_MS ||
        discovered?.runtimeRevision !== proof.runtimeRevision)
      return { refreshed: false, reason: "OpenCode ACP did not return a fresh session-config catalog" };
    cached = { modelOptions, modelDiscovery: { source: "acp-session-config", observedAt },
      runtimeRevision: proof.runtimeRevision,
      catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
    catalogLease.remember(cached);
    return { refreshed: true };
  }

  async function readinessCheck(context) {
    if (draining) return { eligible: false, status: "shutting-down", reason: "OpenCode ACP host is shutting down" };
    let proof;
    try { proof = await currentProof({ fresh: context?.fresh === true }); }
    catch (error) { return { eligible: false, status: "readiness-check-failed", reason: String(error) }; }
    const runtimeReady = admitted(proof);
    const eligible = runtimeReady && Array.isArray(proof.modelOptions) && proof.modelOptions.length > 0 &&
      proof.modelDiscovery?.source === "acp-session-config";
    return { eligible, status: eligible ? "ready" : runtimeReady ? "model-discovery-required" : "not-ready",
      reason: eligible ? null : runtimeReady ? "Refresh OpenCode ACP model options before selecting it" : reason(proof),
      expectedVersion: EXPECTED_VERSION, installedVersion: versionLabel(proof?.adapterVersion),
      expectedCliVersion: EXPECTED_VERSION, installedCliVersion: versionLabel(proof?.cliVersion),
      runtimeIdentityVerified: proof?.runtimeIdentityVerified === true,
      confinementVerified: proof?.confinementVerified === true,
      runtimeRevision: proof?.runtimeRevision ?? null,
      catalogRevision: proof?.catalogRevision ?? null,
      modelOptions: proof?.modelOptions ?? [], modelDiscovery: proof?.modelDiscovery ?? null };
  }

  async function resolveTarget({ targetMode, parentTaskId, checkoutWriterProof }) {
    if (targetMode === "isolated-worktree" && typeof options.createConfinedWriter === "function") return { target: "/workspace" };
    if (targetMode === "current-branch" && typeof options.createConfinedWriter === "function" &&
        path.isAbsolute(checkoutWriterProof?.checkoutPath ?? "")) return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") throw new Error("OpenCode does not support the selected write target");
    const target = await resolveReadOnlyTarget({ parentTaskId });
    if (target !== "/workspace") throw new Error("OpenCode read-only role requires the confined empty /workspace target");
    return { target };
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, projectRoot = null, parentTaskId, targetMode, target, worktree = null,
    checkoutWriterProof = null, verifyCurrentCheckout = null, selection, onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse, onOpenCodeRetry, onAvailableCommands,
    diagnostics = null, trustedHost = null, writerScopeAuthority = null, preparedInputs = null, assignment = null }) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('OpenCode resume requires a prior sessionId');
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (draining) throw new Error("OpenCode ACP host is shutting down");
    const currentCheckout = targetMode === "current-branch";
    const writing = targetMode === "isolated-worktree" || currentCheckout;
    const hostMode = trustedHost !== null;
    if ((!writing && (targetMode !== "read-only" || target !== "/workspace")) ||
        (writing && typeof options.createConfinedWriter !== "function") || sessions.has(childId))
      throw new Error("OpenCode child identity or confined target is invalid");
    if (currentCheckout && (target !== projectRoot || target !== checkoutWriterProof?.checkoutPath ||
        typeof verifyCurrentCheckout !== 'function' ||
        JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof)))
      throw new Error("OpenCode current-checkout authorization is unavailable");
    const proof = await currentProof({ fresh: false, parentTaskId, target });
    if (!admitted(proof) || selection?.runtimeRevision !== proof.runtimeRevision ||
        !catalogLease.permits(selection, proof) ||
        !acceptsModel(selection?.modelId) ||
        !proof.modelOptions?.some((model) => model.id === selection?.modelId &&
          model.effortOptions.some((effort) => effort.id === selection?.effortId)))
      throw catalogSelectionRefused("OpenCode runtime or model catalog changed before session creation");
    let instance, hostTarget = null, assertTargetCurrent = null;
    if (hostMode) {
      if (!hostCapable) throw Error('OpenCode trusted-host launch is unavailable');
      const { isTrustedHostSelection } = await import('./host-trusted-host-access.mjs');
      if (!isTrustedHostSelection(trustedHost.selection)) throw Error('OpenCode trusted-host selection is not host-owned');
      trustedHost.selection.assertCurrent();
      const selected = trustedHost.selection.snapshot();
      if (selected.agentKind !== 'opencode' || selected.accessMode !== 'trusted-full-host' ||
          selected.launchState !== 'ready' || selected.modelId !== selection.modelId || selected.effortId !== selection.effortId)
        throw Error('OpenCode trusted-host selection changed');
      const descriptor = await options.trustedHostRuntimeDescriptor({ fresh: false });
      if (descriptor?.ok !== true || descriptor.descriptor?.runtimeDigest !== selected.runtimeDigest)
        throw Error('OpenCode trusted-host runtime changed');
      hostTarget = await hostWorkspace({ targetMode, target, projectRoot, worktree, checkoutWriterProof, verifyCurrentCheckout });
      assertTargetCurrent = () => {
        if (draining) throw Error('OpenCode ACP host is shutting down');
        if (targetMode === 'isolated-worktree' && (writerScopeAuthority?.schema !== 1 ||
            typeof writerScopeAuthority.isCurrent !== 'function' || writerScopeAuthority.isCurrent() !== true))
          throw Error('ACP_WRITER_TARGET_AUTHORIZATION_CHANGED');
        const info = statSync(hostTarget.root);
        if (!info.isDirectory() || realpathSync(hostTarget.root) !== hostTarget.root ||
            `${info.dev}:${info.ino}` !== hostTarget.identity) throw Error('OpenCode trusted-host workspace changed');
      };
      assertTargetCurrent();
      if (preparedInputs) {
        const { verifyHarnessView } = await import('./host-input-staging.mjs');
        const checked = await verifyHarnessView({ targetRoot: hostTarget.root, guestRoot: null, ...preparedInputs });
        if (!checked.ok) throw Error('OpenCode trusted-host prepared inputs changed');
      }
      const launched = await witnessLaunch(options.createTrustedHostTransport)({ trustedHost, childId, projectRoot, worktree,
        workspaceClaim: hostTarget.claim, assertTargetCurrent, diagnostics });
      if (typeof launched?.transport?.reap === 'function') unconfirmedHostChildren.add(childId);
      if (launched?.ok !== true || launched.confined === true || launched.hostAccess?.runHostCommands !== true ||
          launched.hostAccess?.readHost !== true || launched.hostAccess?.writeHost !== true ||
          typeof launched.transport?.reap !== 'function') {
        if (launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
          throw launched.startupError;
        try { await launched?.transport?.reap?.({ allowEscalated: true }); } catch {}
        throw Error(`OpenCode trusted-host launch refused: ${launched?.reason ?? 'host access unconfirmed'}`);
      }
      instance = { hostMode: true, version: EXPECTED_VERSION, transport: launched.transport,
        cleanup: options => launched.transport.reap(options), assertTargetCurrent };
      // Trusted-full-host assignment channel (token-gated host socket; OS
      // trust, not isolation). Registered by send interception before the
      // core exists; retired on release below. Confined launches never use
      // this (the helper refuses them), so the tool is unavailable there.
      instance.sessionAssignment = null;
      instance.assignmentHolder = { retired: false };
      if (assignment) {
        try {
          const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
          const started = await startAdapterTrustedAssignment({ featureDir: options.featureDir,
            coreDir: path.join(options.featureDir, 'acp'),
            clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
            assignment, launched: { transport: instance.transport, confined: false }, childId, targetMode,
            assertCurrent: () => { if (draining || instance.assignmentHolder.retired) throw Error('OpenCode session retired'); } });
          if (started !== null) {
            instance.sessionAssignment = started;
            instance.transport = interceptAdapterTrustedAssignment(instance.transport, started);
          }
        } catch (error) {
          instance.assignmentHolder.retired = true;
          try { await instance.sessionAssignment?.close(); } catch {}
          await cleanupUnboundInstance(instance);
          throw error;
        }
      }
    } else instance = writing ? await witnessLaunch(options.createConfinedWriter)({ childId, ...(priorChildId ? { priorChildId } : {}), target, worktree, targetMode, projectRoot, diagnostics,
      ...(selection.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
      ...(currentCheckout ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
      modelId: selection.modelId, effortId: selection.effortId }) : await witnessLaunch(createConfinedInstance)({ ...(projectRoot === null ? {} : { projectRoot }), childId, ...(priorChildId ? { priorChildId } : {}), parentTaskId, target, modelId: selection.modelId, ...(selection.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
      ...(diagnostics === null ? {} : { diagnostics }) });
    if ((!hostMode && typeof instance?.attestContainment !== "function") || typeof instance?.cleanup !== "function" ||
        !instance?.transport || typeof instance.version !== "string" || !instance.version) {
      if (instance?.cleanup) await cleanupUnboundInstance(instance);
      throw new Error("OpenCode launcher did not supply a versioned confined instance");
    }
    let core, setupStep = 'containment';
    try {
      const containment = hostMode ? null : await instance.attestContainment();
      if (hostMode) {
        assertTargetCurrent();
      } else if (writing) {
        await assertWriter(instance, containment, role.connectAuthority, currentCheckout);
      } else if (containment?.workspace !== (projectRoot ? "project-readonly" : "synthetic-empty-repository-readonly") ||
          containment.repositoryMounted !== (projectRoot != null) ||
          containment.directNetwork !== "unavailable" || containment.tools !== (projectRoot ? "project-read" : "denied") ||
          containment.permissions !== (projectRoot ? "project-read" : "denied") || containment.providerEgress?.closed === true ||
          containment.providerEgress?.connectAuthority !== role.connectAuthority)
        throw new Error("OpenCode read-only confinement attestation changed");
      const updates = [];
      const permissionModule = writing && !hostMode ? await import(pathToFileURL(path.join(options.featureDir, "acp/opencode-tool-contract.mjs")).href) : null;
      const permissions = writing && !hostMode ? permissionModule.createOpenCodePermissionController(currentCheckout ? target : worktree.path, instance.shellBroker,
        id => core.observe(id).phase === 'TURN_ACTIVE' && core.observe(id).stopIntent === 'NONE') : null;
      let responseProgressJob = null;
      const connectionId = `opencode_${randomUUID().replaceAll("-", "")}`;
      core = new AcpControlCore({ transport: instance.transport, clock, connectionId,
        ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
        onOpenCodeRetry: (retry, jobId) => onOpenCodeRetry?.(retry, jobId),
        coreInstanceId: connectionId,
        hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume"],
        promptRequestTimeoutMs: null, promptIdleTimeoutMs: null,
        promptToolIdleTimeoutMs: null,
        // Every tool call and update is its own evidence event, so the core's
        // 256-event default faulted long agentic turns and lost the session.
        maxEventsPerJob: 4096, compactDiagnosticEvents: true,
        permissionDecision: hostMode ? hostPermission : permissions ? (request, owner) => permissions.decide(request, owner) : undefined,
        ...(typeof onUnexpectedOutput === 'function' ? { onUnexpectedOutput } : {}),
        onSessionUpdate(update, owner) {
          const active = core.observe(owner.jobId);
          permissions?.observe(update, active);
          appendSessionUpdate(updates, { update, jobId: owner.jobId, at: new Date().toISOString() });
          // The session slash menu consumes published command lists; the
          // host catalog replaces the previous list for this session binding.
          if (update?.sessionUpdate === "available_commands_update" && typeof onAvailableCommands === "function") {
            try { onAvailableCommands(update, owner); } catch { /* Menu state never disturbs the turn. */ }
          }
          if (typeof onOutputChunk === "function" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
            return onOutputChunk(update.content.text, owner.jobId);
          }

          if (typeof onProgress === "function" &&
              (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update"))
            onProgress({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: "OpenCode agent tool call",
              status: update.status ?? "observed", observedAt: new Date().toISOString() });
          if (typeof onProgress === "function" && update?.sessionUpdate === "agent_message_chunk" &&
              responseProgressJob !== owner.jobId) {
            responseProgressJob = owner.jobId;
            onProgress({ kind: "status", title: "OpenCode response in progress",
              status: "in_progress", observedAt: new Date().toISOString() });
          }
        },
      });
      setupStep = 'initialize';
      await core.initialize();
      setupStep = 'session-new';
      let job = resumeSessionId === null
        ? await core.createSession({ cwd: hostMode ? hostTarget.root : writing ? "/workspace" : target })
        : await core.resumeSession({ sessionId: resumeSessionId, cwd: hostMode ? hostTarget.root : writing ? "/workspace" : target });
      if (instance.sessionAssignment) instance.sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core });
      const modeValue = hostMode ? "build" : writing ? "isolated-worktree-contributor" : "readonly-contributor";
      const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(options.featureDir, 'acp/opencode-adapter.mjs')).href);
      setupStep = 'catalog';
      job = await waitForOpenCodeSessionConfig(core, job, { mode: modeValue, model: selection.modelId, trustedHost: hostMode });
      const mode = option(job, "mode", modeValue);
      setupStep = 'mode';
      job = await core.setConfigOption(job.jobId, mode.id, modeValue, { settleTimeoutMs: 1000 });
      setupStep = 'file-operations';
      if (writing && !hostMode) await instance.attestFileOperations();
      const model = option(job, "model", selection.modelId);
      setupStep = 'model';
      job = await core.setConfigOption(job.jobId, model.id, selection.modelId, { settleTimeoutMs: 1000 });
      const effort = selection.effortId === "default" &&
        !openCodeEffortControl(job, selection.modelId) ? null :
        option(job, "effort", selection.effortId);
      setupStep = 'effort';
      if (effort) job = await core.setConfigOption(job.jobId, effort.id, selection.effortId, { settleTimeoutMs: 1000 });
      setupStep = 'config-echo';
      if (!echo(job, mode.id, modeValue) || !echo(job, model.id, selection.modelId) ||
          (effort && !echo(job, effort.id, selection.effortId)))
        throw new Error("OpenCode did not echo the owner's model, effort, and restricted mode");
      assertTargetCurrent?.();
      const usageArtifact = opencodeUsageLocator({ hostMode, usageHome: instance?.usageHome,
        ownerHome, sessionId: job.sessionId });
      sessions.set(childId, { core, instance, jobId: job.jobId, sessionId: job.sessionId,
        runtimeRevision: selection.runtimeRevision,
        assignment: instance.sessionAssignment ?? null, assignmentHolder: instance.assignmentHolder ?? null,
        currentCheckoutProof: currentCheckout ? checkoutWriterProof : null,
        updates, outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES, active: null, turnSettled: null, cancelIntent: false,
        permissions, writing, currentCheckout, hostMode, assertTargetCurrent, modeValue, modelId: selection.modelId, effortId: selection.effortId, modeId: mode.id,
        modelConfigId: model.id, effortConfigId: effort?.id ?? null,
        // The child's own usage home on the host. It is the only place the
        // host may look for this child's OpenCode session artifact.
        usageHome: typeof instance?.usageHome === "string" ? instance.usageHome : null });
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId,
        provider: selection.modelId.slice(0, selection.modelId.indexOf("/")), model: selection.modelId,
        ...(instance.sessionAssignment ? { assignment: instance.sessionAssignment } : {}),
        observedModelId: selection.modelId, observedEffortId: effort ? selection.effortId : "default",
        observedConfigSource: "acp-session-config-echo", observedConfigAt: new Date().toISOString(),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      if (error?.code === 'IDENTITY_MISMATCH') error.failure = Object.freeze({
        ...error.failure, transportCause: 'opencode-setup-' + setupStep });
      try { instance.assignmentHolder.retired = true; await instance.sessionAssignment?.close(); } catch {}
      try { core?.shutdown(); } catch {}
      await cleanupUnboundInstance(instance);
      if (resumeSessionId !== null && setupStep === 'session-new' && !hostMode && !writing)
        markDrainedResumeRefusal(error);
      throw error;
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('OpenCode resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, assertPromptRouteNotPaused, captureUsageArtifact }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId ||
        session.turnSettled || session.cancelIntent) throw new Error("OpenCode child is not the exact idle live session");
    const operation = (async () => {
      try {
        // The session just opened on a fresh proof; reuse the runtime's short
        // positive-proof window instead of re-verifying before every prompt.
        // The host process was already pinned and verified when it started.
        // Re-probing a sandbox here adds startup work to every later prompt. The
        // host service compares the installed runtime before it dispatches one.
        const proof = session.hostMode ? null : await verifyRuntime();
        if (session.cancelIntent) {
          const closed = await closeSession(session);
          if (closed.closed) sessions.delete(childId);
          return { turnComplete: false, sessionClosed: true, cleanupComplete: closed.cleanupComplete,
            cancelled: closed.released && closed.cleanupComplete, messages: [], ...(closed.hostCleanup ? { hostCleanup: closed.hostCleanup } : {}) };
        }
        if (!session.hostMode && (!admitted(proof) || proof.runtimeRevision !== session.runtimeRevision))
          throw new Error(proof?.runtimeRevision !== session.runtimeRevision
            ? "OpenCode runtime revision changed before prompt" : reason(proof));
        if (session.hostMode) session.assertTargetCurrent();
        else if (session.writing) {
          await assertWriter(session.instance, await session.instance.attestContainment(), role.connectAuthority, session.currentCheckout);
          await session.instance.attestFileOperations();
        }
        const observed = session.core.observe(jobId);
        if (!echo(observed, session.modeId, session.modeValue) || !echo(observed, session.modelConfigId, session.modelId) ||
            (session.effortConfigId && !echo(observed, session.effortConfigId, session.effortId)))
          throw new Error("OpenCode model, effort, or restricted mode changed before prompt");
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
        }
        const updateCursor = session.updates.length;
        if (session.cancelIntent) throw new Error("OpenCode child was cancelled before prompt");
        let writeSeen = false;
        let writeWindowOpen = typeof session.instance.transport.onLocalWrite === "function";
        let resolveWrite;
        const writeSettled = new Promise((resolve) => { resolveWrite = resolve; });
        const writeObservations = [];
        instanceWriteObserver(session.instance.transport, (event) => {
          if (!writeWindowOpen || event?.method !== "session/prompt" || writeSeen) return;
          writeSeen = true;
          writeWindowOpen = false;
          if (typeof onLocalWrite === "function") {
            const observed = Promise.resolve().then(() => onLocalWrite(event));
            observed.catch(() => {});
            writeObservations.push(observed);
          }
          resolveWrite();
        });
        if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
        session.active = session.core.prompt(jobId, text);
        let terminal;
        let promptError;
        try { terminal = await session.active; }
        catch (error) { promptError = error; }
        finally { session.active = null; }
        if (typeof session.instance.transport.onLocalWrite === "function") {
          let timer;
          try {
            timer = setTimeout(() => {
              writeWindowOpen = false;
              if (typeof onLocalWrite === "function") {
                const observed = Promise.resolve().then(() => onLocalWrite({
                  method: "session/prompt", completed: false, timedOut: true,
                  observedAt: new Date().toISOString(),
                }));
                observed.catch(() => {});
                writeObservations.push(observed);
              }
              resolveWrite();
            }, WRITE_OBSERVATION_GRACE_MS);
            await writeSettled;
          } finally { clearTimeout(timer); }
        }
        instanceWriteObserver(session.instance.transport, null);
        await Promise.all(writeObservations);
        if (promptError) throw promptError;
        const originalTerminalJson = JSON.stringify(terminal);

        const updates = session.updates.slice(updateCursor).filter((entry) => entry.jobId === jobId);
        const chunks = [];
        let bytes = 0;
        for (const { update } of updates) {
          if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") continue;
          bytes += Buffer.byteLength(update.content.text);
          if (bytes > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("OpenCode response exceeded the child message bound");
          chunks.push(update.content.text);
        }
        const usage = updates.filter(({ update }) => update?.sessionUpdate === "usage_update" &&
          update.cost?.currency === "USD" && Number.isFinite(update.cost?.amount) && update.cost.amount >= 0).at(-1);
        const terminalSummary = { outcome: terminal?.outcome ?? null, completeness: terminal?.completeness ?? null,
          reason: terminal?.reason ?? null, stopReason: terminal?.stopReason ?? null,
          cleanup: terminal?.cleanup ?? null,
          ...(terminal?.failure ? { failure: terminal.failure } : {}) };
        const messages = chunks.length ? [{ actor: "agent", text: chunks.join(""),
          messageId: `m_${randomUUID().replaceAll("-", "")}` }] : [];
        const reportedCost = usage?.update.cost.amount > 0 ? { usageUsd: usage.update.cost.amount,
          usageSource: "estimated", usageObservedAt: usage.at } : {};
        const usageObservation = updates.filter(({ update }) => update?.sessionUpdate === "usage_update").at(-1);
        if (usageObservation) reportedCost.usageObservation = usageObservation;
        // The artifact tier reads this child's own OpenCode session inside this
        // child's own usage home. The adapter only names that home; the host
        // resolves the file and parses it, so the adapter never reads an
        // artifact and never imports the reader.
        const usageArtifact = opencodeUsageLocator({ hostMode: session.instance?.hostMode === true,
          usageHome: session.usageHome, ownerHome, sessionId: session.sessionId });
        // The adapter may release this run before the host persists the result,
        // so capture the artifact while the home still exists. The host still
        // resolves, parses and validates the bytes.
        const cancelBeforeCapture = session.cancelIntent === true;
        const usageCaptured = usageArtifact && typeof captureUsageArtifact === "function"
          ? await captureUsageArtifact(usageArtifact) : null;
        if (usageArtifact) reportedCost.usageArtifact = usageArtifact;
        if (usageCaptured) reportedCost.usageCaptured = usageCaptured;
        reportedCost.reasoningObserved = updates.some(({ update }) =>
          update?.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text" &&
          update.content.text.length > 0);
        // A cancel that lands while the capture is running must not be
        // swallowed by the success path. The turn is not continued, the
        // session is released, and the caller is told the cancel took
        // effect. Continuing would report a success the owner never asked
        // for and leave a session that refuses every later prompt.
        const cancelledDuringCapture = !cancelBeforeCapture && session.cancelIntent === true;
        if (terminal?.outcome === "SUCCEEDED" && terminal?.completeness === "COMPLETE" &&
            terminal?.admissible === true && !session.cancelIntent) {
          const continued = session.core.continueSession(jobId);
          session.jobId = continued.jobId;
          session.updates.length = 0;
          const result = { turnComplete: true, sessionClosed: false, nextJobId: continued.jobId,
            messages, terminalSummary, originalTerminalJson, toolEvidence: session.permissions?.snapshot() ?? [], ...reportedCost };
          return result;
        }
        // The agent answered with an error, refusal, limit or an acknowledged
        // deadline and its session is still consistent: keep the process and
        // let the owner's next message continue the same session.
        if (!session.cancelIntent && session.core.state === "READY" &&
            typeof session.core.recoverSession === "function") {
          let recovered = null;
          try { recovered = session.core.recoverSession(jobId); } catch { recovered = null; }
          if (recovered) {
            session.jobId = recovered.jobId;
            session.updates.length = 0;
            return { turnComplete: false, sessionClosed: false, sessionRetained: true,
              nextJobId: recovered.jobId, messages, terminalSummary, originalTerminalJson, ...reportedCost };
          }
        }
        const closed = await closeSession(session);
        if (closed.closed) sessions.delete(childId);
        return { turnComplete: false, sessionClosed: true, cleanupComplete: closed.cleanupComplete,
          cancelled: ((terminal?.outcome === "CANCELLED" && terminal?.completeness === "COMPLETE" &&
            terminal?.stopReason === "CANCEL_REQUESTED" && terminal?.reason === "CANCELLED_BY_PARENT") ||
            cancelledDuringCapture) && closed.released && closed.cleanupComplete,
          messages, terminalSummary, originalTerminalJson, ...reportedCost,
          ...(closed.hostCleanup ? { hostCleanup: closed.hostCleanup } : {}) };
      } catch (error) {
        instanceWriteObserver(session.instance.transport, null);
        session.active = null;
        session.cancelIntent = true;
        // A turn that failed after the provider consumed tokens still has a
        // split. It is captured before the close removes the child's home
        // and attached to the error, so the host can persist the cost of a
        // turn that already cost tokens.
        try {
          // The locator is the one this route's own session published, so the
          // failure path captures the same store the live lane reads. A
          // trusted-host child has no home of its own: its measurement lives
          // in the owner's shared store, which the session id names.
          const usageArtifact = opencodeUsageLocator({ hostMode: session.instance?.hostMode === true,
            usageHome: session.usageHome, ownerHome, sessionId: session.sessionId });
          if (usageArtifact !== null &&
              typeof captureUsageArtifact === "function" && error && typeof error === "object") {
            const captured = await captureUsageArtifact(usageArtifact);
            if (captured) {
              error.usageArtifact = usageArtifact;
              error.usageCaptured = captured;
            }
          }
        } catch {}
        const closed = await closeSession(session);
        if (closed.closed) sessions.delete(childId);
        if (closed.hostCleanup && error && typeof error === "object") {
          try { error.hostCleanup = closed.hostCleanup; } catch {}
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

  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId)
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    session.cancelIntent = true;
    if (!session.turnSettled) {
      const closed = await closeSession(session);
      if (closed.closed) sessions.delete(childId);
      return { cancelled: closed.released && closed.cleanupComplete,
        reconciled: closed.cleanupComplete, jobId, descendants: [], ...(closed.hostCleanup ? { hostCleanup: closed.hostCleanup } : {}) };
    }
    if (session.active) {
      try { session.core.cancel(jobId); } catch {}
    }
    let timer;
    const timeout = Symbol("cancel-timeout");
    const settled = await Promise.race([session.turnSettled,
      new Promise((resolve) => { timer = setTimeout(() => resolve(timeout), 15_000); })]);
    clearTimeout(timer);
    if (settled === timeout) {
      const closed = await closeSession(session);
      if (closed.closed) sessions.delete(childId);
      return { cancelled: false, reconciled: false, jobId, descendants: [],
        ...(closed.hostCleanup ? { hostCleanup: closed.hostCleanup } : {}) };
    }
    return { cancelled: settled.cancelled, reconciled: settled.reconciled, jobId, descendants: [],
      ...(settled.hostCleanup ? { hostCleanup: settled.hostCleanup } : {}) };
  }

  async function shutdown() {
    draining = true;
    const cleanedChildIds = [];
    const unconfirmedChildIds = [...unconfirmedHostChildren];
    for (const [childId, session] of sessions) {
      if (session.assignmentHolder) session.assignmentHolder.retired = true;
      try { await session.assignment?.close(); } catch {}
      session.cancelIntent = true;
      try { if (session.active) session.core.cancel(session.jobId); } catch {}
      try { session.instance.transport?.close(); } catch {}
      try { session.core.shutdown(); } catch {}
      let result;
      try { result = await session.instance.cleanup({ allowEscalated: true }); } catch {}
      if (!instanceCleanupConfirmed(session.instance, result, true)) {
        try { result = await session.instance.cleanup({ allowEscalated: true }); } catch {}
      }
      if (instanceCleanupConfirmed(session.instance, result, true) && !session.hostMode) {
        sessions.delete(childId);
        if (!unconfirmedHostChildren.has(childId)) cleanedChildIds.push(childId);
      } else {
        if (instanceCleanupConfirmed(session.instance, result, true)) sessions.delete(childId);
        if (!unconfirmedChildIds.includes(childId)) unconfirmedChildIds.push(childId);
      }
    }
    for (const instance of [...pendingCleanup]) {
      let result;
      try { result = await instance.cleanup({ allowEscalated: true }); } catch {}
      if (!instanceCleanupConfirmed(instance, result, true)) {
        try { result = await instance.cleanup({ allowEscalated: true }); } catch {}
      }
      if (instanceCleanupConfirmed(instance, result, true)) pendingCleanup.delete(instance);
    }
    let runtimeDrain;
    try { runtimeDrain = await drainRetainedInstances(); } catch {}
    const ownedProcessesConfirmedEmpty = sessions.size === 0 && pendingCleanup.size === 0 &&
      runtimeDrain?.confirmedEmpty === true;
    return { confirmedEmpty: ownedProcessesConfirmedEmpty && unconfirmedChildIds.length === 0,
      ownedProcessesConfirmedEmpty,
      cleanedChildIds, unconfirmedChildIds };
  }

  function observeTools({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) throw Error('OPENCODE_TOOL_OBSERVER_UNBOUND');
    return session.permissions?.snapshot() ?? [];
  }
  return Object.freeze({ kind: "opencode", label: "OpenCode", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    trustedHost: hostCapable, trustedHostTargetModes: hostCapable ? HOST_TARGET_MODES : [], readOnlyRole: role, observeTools,
    readinessCheck, discoverModelOptions, resolveTarget, createSession, resumeSession: witnessResume(resumeSession), sendMessage, cancel, shutdown,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.runtimeRevision,
        installed: (await verifyRuntime())?.runtimeRevision ?? null } : null;
    },
    hasLiveChild: (childId) => sessions.has(childId),
    ...(providerCatalog ?? {}) });
}

function instanceWriteObserver(transport, handler) {
  if (typeof transport?.onLocalWrite === "function") transport.onLocalWrite(handler);
}

function exactMultiRoutes(routes) {
  if (!Array.isArray(routes) || routes.length < 1 || routes.length > OPENCODE_MULTI_ROUTE_CAP) {
    throw new TypeError(`OpenCode needs one to ${OPENCODE_MULTI_ROUTE_CAP} provider routes`);
  }
  const seen = new Set();
  return [...routes].sort((left, right) => left.modelId.localeCompare(right.modelId, "en"))
    .map((route) => {
      const modelId = route?.modelId;
      const providerId = typeof modelId === "string" ? modelId.split("/")[0] : "";
      const sourceBoundAuthority = MULTI_ROUTE_AUTHORITIES[providerId];
      const prerequisite = route?.runtime?.prerequisite;
      const descriptor = route?.route;
      const descriptorMatches = descriptor == null ||
        (descriptor.dynamic === true && descriptor.provider === providerId &&
         descriptor.authority === route?.authority && descriptor.baseURL === prerequisite?.baseURL);
      const dynamicAuthority = sourceBoundAuthority === undefined &&
        prerequisite?.dynamic === true && prerequisite?.provider === providerId &&
        prerequisite?.authority === route?.authority && descriptorMatches &&
        typeof route?.authority === "string" && /^[a-z0-9.-]+:443$/.test(route.authority);
      const authority = sourceBoundAuthority ?? (dynamicAuthority ? route.authority : null);
      if (!authority || seen.has(modelId) ||
          route?.authority !== authority ||
          !/^[0-9a-f]{64}$/.test(route.runtimeRevision ?? "")) {
        throw new TypeError("OpenCode route has a model, authority, or runtime mismatch");
      }
      seen.add(modelId);
      return route;
    });
}

export function openCodeMultiRuntimeRevision(routes) {
  const exact = exactMultiRoutes(routes);
  return createHash("sha256").update(JSON.stringify(exact.map((route) => ({
    modelId: route.modelId,
    authority: route.authority,
    runtimeRevision: route.runtimeRevision,
  })))).digest("hex");
}

// One owner-visible OpenCode agent with configured provider routes. A catalog
// entry never selects another route's credential or egress.
export async function createOpenCodeMultiReadOnlyAdapter({ featureDir, routes, createTrustedHostTransport = null,
  routeReadinessDeadlineMs = 5_000, selectedRouteReadinessDeadlineMs = 30_000, ownerHome = null,
  getConfiguredProviderIds = null, configuredProviderIds = null } = {}) {
  if (!Number.isSafeInteger(routeReadinessDeadlineMs) || routeReadinessDeadlineMs < 1 || routeReadinessDeadlineMs > 5_000)
    throw new TypeError("OpenCode route readiness deadline must be bounded to five seconds");
  if (!Number.isSafeInteger(selectedRouteReadinessDeadlineMs) || selectedRouteReadinessDeadlineMs < routeReadinessDeadlineMs ||
      selectedRouteReadinessDeadlineMs > 30_000)
    throw new TypeError("OpenCode selected route readiness deadline must be bounded to thirty seconds");
  if ((getConfiguredProviderIds !== null && typeof getConfiguredProviderIds !== "function") ||
      (configuredProviderIds !== null && typeof configuredProviderIds !== "function" &&
        !Array.isArray(configuredProviderIds) && !(configuredProviderIds instanceof Set)))
    throw new TypeError("OpenCode configured provider listing is invalid");
  const exact = exactMultiRoutes(routes).map(route => ({ ...route }));
  const providerIdSource = typeof getConfiguredProviderIds === "function"
    ? getConfiguredProviderIds
    : typeof configuredProviderIds === "function" ? configuredProviderIds : configuredProviderIds;
  function configuredProviders() {
    return providerIdSource === null ? null
      : openCodeConfiguredProviders(typeof providerIdSource === "function"
        ? providerIdSource() : providerIdSource);
  }
  function routeConfigured(modelId) {
    const providers = configuredProviders();
    return providers === null || providers.some((provider) =>
      typeof modelId === "string" && modelId.startsWith(`${provider.id}/`));
  }
  let runtimeRevision = openCodeMultiRuntimeRevision(exact);
  const byModel = new Map();
  const byChild = new Map();
  const catalogLease = createCatalogLease();
  const pendingReadiness = new Map();
  const readinessQueue = [];
  const READINESS_PENDING = Symbol("opencode-readiness-pending");
  let activeReadiness = 0, activeBackgroundReadiness = 0;
  const pendingRouteDiscoveries = new Map();
  const routeDiscoveryQueue = [];
  let activeRouteDiscoveries = 0;
  const lastReady = new Map();
  const verified = (route, readiness) => readiness?.runtimeIdentityVerified === true &&
    readiness?.confinementVerified === true && readiness.runtimeRevision === route.runtimeRevision;
  const offered = (route, readiness) => verified(route, readiness) && readiness.eligible === true &&
    readiness.modelOptions?.length > 0 && (route.providerWide === true
      ? readiness.modelOptions.every(model => model.id.startsWith(`${route.modelId.split("/")[0]}/`))
      : readiness.modelOptions.length === 1 && readiness.modelOptions[0].id === route.modelId);
  let draining = false;
  for (const route of exact) {
    if (route.runtime?.prerequisite?.modelId !== route.modelId ||
        route.runtime.prerequisite.connectAuthority !== route.authority) {
      throw new TypeError("OpenCode route runtime identity does not match its provider");
    }
    const adapter = await createOpenCodeReadOnlyAdapter({
      featureDir,
      modelId: route.modelId, connectAuthority: route.authority, runtimeRevision: route.runtimeRevision,
      providerWide: route.providerWide === true,
      verifyRuntime: route.runtime.verifyRuntime,
      resolveReadOnlyTarget: route.runtime.resolveReadOnlyTarget,
      createConfinedInstance: route.runtime.createConfinedInstance,
      createConfinedWriter: route.runtime.createConfinedWriter,
      createTrustedHostTransport,
      ownerHome,
      trustedHostRuntimeDescriptor: route.runtime.trustedHostRuntimeDescriptor,
      probeModelOptions: route.runtime.probeModelOptions,
      drainRetainedInstances: route.runtime.drainRetainedInstances,
    });
    byModel.set(route.modelId, adapter);
  }

  // Provider options follow the routes this adapter actually registered.
  function providerOptions() {
    const routed = openCodeConfiguredProviders(exact.map((route) => route.modelId));
    const configured = configuredProviders();
    if (configured === null) return routed;
    return configuredProviderOptions(configured, routed,
      "OpenCode provider is configured, but no source-bound Desktop route is available");
  }

  function finishRouteReadiness(flight, result) {
    if (flight.settled) return;
    flight.settled = true;
    clearTimeout(flight.timer);
    if (pendingReadiness.get(flight.adapter) === flight) pendingReadiness.delete(flight.adapter);
    if (result !== READINESS_PENDING) {
      if (offered(flight.route, result)) lastReady.set(flight.adapter, { readiness: result, observedAt: Date.now() });
      else lastReady.delete(flight.adapter);
    }
    flight.resolve(result);
  }

  function expireRouteReadiness(flight) {
    if (flight.started || flight.settled) return;
    const remaining = flight.deadlineAt - Date.now();
    if (remaining > 0) {
      flight.timer = setTimeout(() => expireRouteReadiness(flight), remaining);
      flight.timer.unref?.();
      return;
    }
    const index = readinessQueue.indexOf(flight);
    if (index >= 0) readinessQueue.splice(index, 1);
    finishRouteReadiness(flight, READINESS_PENDING);
  }

  function pumpRouteReadiness() {
    while (activeReadiness < 3 && readinessQueue.length) {
      let index = readinessQueue.findIndex(flight => flight.selected);
      if (index < 0 && activeBackgroundReadiness < 2) index = 0;
      if (index < 0) break;
      const [flight] = readinessQueue.splice(index, 1);
      if (flight.settled) continue;
      clearTimeout(flight.timer);
      if (draining || Date.now() >= flight.deadlineAt) {
        finishRouteReadiness(flight, READINESS_PENDING);
        continue;
      }
      flight.started = true;
      const background = !flight.selected;
      activeReadiness++;
      if (background) activeBackgroundReadiness++;
      Promise.resolve().then(() => flight.adapter.readinessCheck({ fresh: flight.fresh === true }))
        .catch(() => ({ eligible: false, reason: "OpenCode route readiness check failed" }))
        .then(result => finishRouteReadiness(flight, result))
        .finally(() => {
          activeReadiness--;
          if (background) activeBackgroundReadiness--;
          pumpRouteReadiness();
        });
    }
  }

  function sharedRouteReadiness(route, selected, fresh = false) {
    const adapter = byModel.get(route.modelId);
    const deadlineAt = Date.now() + (selected ? selectedRouteReadinessDeadlineMs : routeReadinessDeadlineMs);
    let flight = pendingReadiness.get(adapter);
    if (flight && (!fresh || flight.fresh || !flight.started)) {
      if (fresh) flight.fresh = true;
      if (selected && !flight.selected) {
        flight.selected = true;
        if (!flight.started && deadlineAt > flight.deadlineAt) {
          flight.deadlineAt = deadlineAt;
          clearTimeout(flight.timer);
          expireRouteReadiness(flight);
        }
        pumpRouteReadiness();
      }
      return flight.promise;
    }
    if (flight) {
      return flight.promise.then(() => sharedRouteReadiness(route, selected, fresh));
    }
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    flight = { route, adapter, selected, fresh: fresh === true, deadlineAt, resolve, promise, started: false, settled: false, timer: null };
    pendingReadiness.set(adapter, flight);
    readinessQueue.push(flight);
    expireRouteReadiness(flight);
    pumpRouteReadiness();
    return promise;
  }

  async function readinessCheck({ modelId: selectedModelId, modelIds: selectedModelIds, fresh = false } = {}) {
    if (draining) return { eligible: false, status: "shutting-down", reason: "OpenCode ACP host is shutting down" };
    const selectedIds = Array.isArray(selectedModelIds) ? selectedModelIds
      : selectedModelId ? [selectedModelId] : [];
    const active = exact.filter((route) => routeConfigured(route.modelId));
    const ready = await Promise.all(active.map(async (route) => {
      const adapter = byModel.get(route.modelId);
      let timer;
      // Inventory can bound slow siblings, but dispatch must await the exact
      // selected proof rather than mistake its display deadline for revocation.
      const selected = selectedIds.some(id => id === route.modelId || route.providerWide === true &&
        typeof id === "string" && id.startsWith(`${route.modelId.split("/")[0]}/`));
      const work = sharedRouteReadiness(route, selected, fresh === true);
      let readiness = await Promise.race([work, new Promise((resolve) => {
        timer = setTimeout(() => resolve(READINESS_PENDING), selected ? selectedRouteReadinessDeadlineMs : routeReadinessDeadlineMs);
      })]).finally(() => clearTimeout(timer));
      if (readiness === READINESS_PENDING) {
        const previous = lastReady.get(adapter);
        // A bounded unfinished refresh is not a changed catalog. Keep its last
        // positive route projection briefly; creation still verifies that exact
        // selected route before starting a child. A completed failure erases it.
        const age = previous ? Date.now() - previous.observedAt : null;
        readiness = !selected && age !== null && age >= 0 && age <= 30_000
          ? previous.readiness : { eligible: false, reason: selected
            ? "OpenCode selected route readiness check is still pending; no session was started"
            : "OpenCode route readiness check is pending" };
      }
      return { modelId: route.modelId, readiness };
    }));
    // Identity and confinement are judged per offered route. A route whose
    // fresh proof fails drops out alone and is named in routeGaps; it never
    // flips the sibling routes to "unverified" (the 2026-09-17 OpenCode flap).
    const routeVerified = ({ modelId, readiness }) => verified(exact.find(route => route.modelId === modelId), readiness);
    const available = ready.filter((entry) => offered(exact.find(route => route.modelId === entry.modelId), entry.readiness));
    const routeGaps = ready.filter((entry) => !available.includes(entry)).map(({ modelId, readiness }) => ({
      modelId, reason: typeof readiness?.reason === "string" && readiness.reason.trim()
        ? readiness.reason.trim() : routeVerified({ modelId, readiness })
          ? "model discovery is required for this route" : "runtime identity or confinement unverified" }));
    const modelOptions = [...new Map(available.flatMap(({ readiness }) => readiness.modelOptions)
      .map(model => [model.id, model])).values()];
    const observedTimes = available.map(({ readiness }) => Date.parse(readiness.modelDiscovery?.observedAt));
    const observedAt = observedTimes.length && observedTimes.every(Number.isFinite)
      ? new Date(Math.min(...observedTimes)).toISOString() : null;
    const eligible = modelOptions.length > 0 && observedAt !== null;
    // Each route binds its own installed binary through its runtime revision.
    // Version labels are advisory and do not decide whether that proof holds.
    const verifiedRoutes = ready.filter(routeVerified);
    const installedCliVersions = [...new Set(verifiedRoutes.map(({ readiness }) =>
      readiness.installedCliVersion).filter((value) => typeof value === "string"))];
    const runtimeVerified = verifiedRoutes.length > 0;
    const gapSummary = routeGaps.map((gap) => `${gap.modelId}: ${gap.reason}`).join("; ").slice(0, 700);
    const result = { eligible, status: eligible ? "ready" : "model-discovery-required",
      reason: eligible ? null : "Refresh OpenCode's provider model catalog" +
        (gapSummary ? ` (${gapSummary})` : ""),
      routeGaps,
      expectedVersion: EXPECTED_VERSION,
      installedVersion: runtimeVerified ? EXPECTED_VERSION : null,
      expectedCliVersion: EXPECTED_VERSION,
      installedCliVersion: installedCliVersions.length === 1 ? installedCliVersions[0] : null,
      runtimeIdentityVerified: runtimeVerified,
      confinementVerified: runtimeVerified,
      runtimeRevision,
      catalogRevision: eligible
        ? createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") : null,
      modelOptions,
      modelDiscovery: eligible ? { source: "acp-session-config", observedAt } : null };
    catalogLease.remember(result);
    return result;
  }

  function expiredRouteDiscovery() {
    return { refreshed: false, code: "opencode-discovery-expired",
      reason: "OpenCode model discovery expired while waiting for a probe slot" };
  }

  async function runRouteDiscovery(flight) {
    const { route, adapter } = flight;
    if (draining) return { refreshed: false, reason: "OpenCode ACP host is shutting down" };
    if (Date.now() >= flight.deadlineAt) return expiredRouteDiscovery();
    if (!routeConfigured(route.modelId)) return { refreshed: false, reason: "OpenCode provider is no longer configured" };
    let result;
    try { result = await adapter.discoverModelOptions({ forceRefresh: flight.forceRefresh }); }
    catch { result = { refreshed: false, reason: "OpenCode ACP model probe failed" }; }
    if (Date.now() >= flight.deadlineAt) return expiredRouteDiscovery();
    // A provider-free session-config probe can miss one route during CLI
    // startup. Retry only that route, once, and only after the route runtime
    // proves its failed probe left no owned process or cleanup obligation.
    // This never replays a child prompt or switches to another provider.
    if (result.refreshed !== true &&
        (result.reason === "OpenCode ACP did not return a fresh session-config catalog" ||
          result.reason === "OpenCode ACP model probe failed")) {
      let drained;
      try { drained = await route.runtime.drainRetainedInstances(); } catch {}
      if (drained?.confirmedEmpty === true && Date.now() < flight.deadlineAt) {
        try { result = await adapter.discoverModelOptions({ forceRefresh: flight.forceRefresh }); }
        catch { result = { refreshed: false, reason: "OpenCode ACP model probe failed after one retry" }; }
      }
    }
    if (Date.now() >= flight.deadlineAt) return expiredRouteDiscovery();
    if (result.refreshed === true) {
      const current = await adapter.readinessCheck();
      if (current.eligible && /^[a-f0-9]{64}$/.test(current.runtimeRevision ?? '')) {
        route.runtimeRevision = current.runtimeRevision;
        runtimeRevision = openCodeMultiRuntimeRevision(exact);
        lastReady.delete(adapter);
      }
    }
    return result;
  }

  function finishRouteDiscovery(flight, result) {
    if (flight.settled) return;
    flight.settled = true;
    clearTimeout(flight.timer);
    if (pendingRouteDiscoveries.get(flight.adapter) === flight) pendingRouteDiscoveries.delete(flight.adapter);
    flight.resolve(result);
  }

  function expireRouteDiscovery(flight) {
    if (flight.started || flight.settled) return;
    const remaining = flight.deadlineAt - Date.now();
    if (!Number.isFinite(remaining)) return;
    if (remaining > 0) {
      flight.timer = setTimeout(() => expireRouteDiscovery(flight), remaining);
      flight.timer.unref?.();
      return;
    }
    const index = routeDiscoveryQueue.indexOf(flight);
    if (index >= 0) routeDiscoveryQueue.splice(index, 1);
    finishRouteDiscovery(flight, expiredRouteDiscovery());
  }

  function pumpRouteDiscovery() {
    while (activeRouteDiscoveries < 2 && routeDiscoveryQueue.length) {
      const selected = routeDiscoveryQueue.findIndex(flight => flight.selected);
      const [flight] = routeDiscoveryQueue.splice(selected < 0 ? 0 : selected, 1);
      if (flight.settled) continue;
      clearTimeout(flight.timer);
      if (draining || Date.now() >= flight.deadlineAt) {
        finishRouteDiscovery(flight, draining
          ? { refreshed: false, reason: "OpenCode ACP host is shutting down" } : expiredRouteDiscovery());
        continue;
      }
      flight.started = true;
      activeRouteDiscoveries++;
      Promise.resolve().then(() => runRouteDiscovery(flight))
        .catch(() => ({ refreshed: false, reason: "OpenCode ACP model probe failed" }))
        .then(result => finishRouteDiscovery(flight, result))
        .finally(() => { activeRouteDiscoveries--; pumpRouteDiscovery(); });
    }
  }

  function sharedRouteDiscovery(route, deadlineAt, selected = false, forceRefresh = false) {
    if (Date.now() >= deadlineAt) return Promise.resolve(expiredRouteDiscovery());
    const adapter = byModel.get(route.modelId);
    const pending = pendingRouteDiscoveries.get(adapter);
    if (pending) {
      // A manual refresh must not be satisfied by a probe that was already
      // allowed to return a cached catalog. Keep the same route serialized.
      if (forceRefresh && !pending.forceRefresh) {
        if (pending.started)
          return pending.promise.then(() => sharedRouteDiscovery(route, deadlineAt, selected, true));
        pending.forceRefresh = true;
      }
      if (deadlineAt > pending.deadlineAt) {
        pending.deadlineAt = deadlineAt;
        if (!pending.started) {
          clearTimeout(pending.timer);
          expireRouteDiscovery(pending);
        }
      }
      if (selected && !pending.selected) {
        pending.selected = true;
        if (!pending.started) pumpRouteDiscovery();
      }
      return pending.promise;
    }
    if (pendingRouteDiscoveries.size >= 64) return Promise.resolve({ refreshed: false,
      code: "opencode-discovery-busy", reason: "OpenCode model discovery is busy; retry when the current probes finish" });
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const flight = { route, adapter, selected, forceRefresh, deadlineAt, resolve, promise, started: false, settled: false, timer: null };
    pendingRouteDiscoveries.set(adapter, flight);
    routeDiscoveryQueue.push(flight);
    expireRouteDiscovery(flight);
    pumpRouteDiscovery();
    return promise;
  }

  async function discoverModelOptions({ modelIds, deadlineAt = Infinity, forceRefresh = false } = {}) {
    if (draining) return { refreshed: false, reason: "OpenCode ACP host is shutting down" };
    // Discover only the requested routes, or all configured routes for an
    // explicit full catalog refresh. Concurrent refreshes share the lane.
    // A full picker refresh can publish the first verified provider while
    // slower siblings remain owned by the two-slot scheduler. Waiting for
    // each sibling serially lets one timeout hide all later providers.
    if (!Array.isArray(modelIds)) {
      const routes = exact.filter(route => routeConfigured(route.modelId));
      if (routes.length === 0)
        return { refreshed: false, reason: "No OpenCode provider returned a fresh ACP model catalog" };
      return await new Promise(resolve => {
        let remaining = routes.length, resolved = false, deferredFailure = null;
        for (const route of routes) {
          sharedRouteDiscovery(route, deadlineAt, false, forceRefresh).then(result => {
            remaining--;
            if (resolved) return;
            if (result?.refreshed === true && Date.now() < deadlineAt) {
              resolved = true;
              resolve({ refreshed: true, partial: remaining > 0 });
              return;
            }
            if (["opencode-discovery-expired", "opencode-discovery-busy"].includes(result?.code))
              deferredFailure ??= result;
            if (remaining === 0) {
              resolved = true;
              resolve(deferredFailure ?? { refreshed: false,
                reason: "No OpenCode provider returned a fresh ACP model catalog" });
            }
          }, () => {
            remaining--;
            if (!resolved && remaining === 0) {
              resolved = true;
              resolve(deferredFailure ?? { refreshed: false,
                reason: "No OpenCode provider returned a fresh ACP model catalog" });
            }
          });
        }
      });
    }
    if (Date.now() >= deadlineAt) return expiredRouteDiscovery();
    const targets = exact.filter((route) => routeConfigured(route.modelId) &&
      (!Array.isArray(modelIds) || modelIds.some(id => id === route.modelId ||
        route.providerWide === true && id.startsWith(`${route.modelId.split("/")[0]}/`))));
    const results = await Promise.all(targets.map((route) =>
      sharedRouteDiscovery(route, deadlineAt, true, forceRefresh)));
    if (Date.now() >= deadlineAt) return expiredRouteDiscovery();
    const failure = results.find((result) =>
      result?.code === "opencode-discovery-expired" || result?.code === "opencode-discovery-busy");
    if (failure) return failure;
    return { refreshed: results.some((result) => result.refreshed === true),
      ...(results.every((result) => result.refreshed !== true)
        ? { reason: "No OpenCode provider returned a fresh ACP model catalog" } : {}) };
  }

  async function createSession(request) {
    if (draining) throw new Error("OpenCode ACP host is shutting down");
    const modelId = request?.selection?.modelId;
    const exactRoute = exact.find(route => route.modelId === modelId && routeConfigured(route.modelId)) ?? exact.find(route =>
      routeConfigured(route.modelId) && route.providerWide === true && modelId?.startsWith(`${route.modelId.split("/")[0]}/`));
    const route = byModel.get(exactRoute?.modelId);
    if (!route || byChild.has(request?.childId)) {
      throw new Error("OpenCode child or provider route is not available");
    }
    const combined = await readinessCheck({ modelId });
    if (!combined.eligible || request.selection.runtimeRevision !== combined.runtimeRevision ||
        !catalogLease.permits(request.selection, combined) ||
        !combined.modelOptions.some((item) => item.id === modelId &&
          item.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw catalogSelectionRefused("OpenCode selected provider, model, or catalog changed before session creation");
    }
    const scoped = await route.readinessCheck();
    if (!scoped.eligible) throw new Error("OpenCode selected provider route is no longer available");
    const created = await route.createSession({ ...request, selection: {
      ...request.selection,
      runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision,
    } });
    byChild.set(request.childId, route);
    return created;
  }

  async function resumeSession(request) {
    if (typeof request?.sessionId !== 'string' || !request.sessionId) throw Error('OpenCode resume requires a prior sessionId');
    if (draining) throw new Error("OpenCode ACP host is shutting down");
    const modelId = request?.selection?.modelId;
    const exactRoute = exact.find(route => route.modelId === modelId && routeConfigured(route.modelId)) ?? exact.find(route =>
      routeConfigured(route.modelId) && route.providerWide === true && modelId?.startsWith(`${route.modelId.split("/")[0]}/`));
    const route = byModel.get(exactRoute?.modelId);
    if (!route || byChild.has(request?.childId)) {
      throw new Error("OpenCode child or provider route is not available");
    }
    const combined = await readinessCheck({ modelId });
    if (!combined.eligible || request.selection.runtimeRevision !== combined.runtimeRevision ||
        !catalogLease.permits(request.selection, combined) ||
        !combined.modelOptions.some((item) => item.id === modelId &&
          item.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw catalogSelectionRefused("OpenCode selected provider, model, or catalog changed before session creation");
    }
    const scoped = await route.readinessCheck();
    if (!scoped.eligible) throw new Error("OpenCode selected provider route is no longer available");
    const created = await route.resumeSession({ ...request, selection: {
      ...request.selection,
      runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision,
    } });
    byChild.set(request.childId, route);
    return created;
  }

  async function sendMessage(request) {
    const route = byChild.get(request?.childId);
    if (!route) throw new Error("OpenCode child has no exact live provider route");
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
    if (result.reconciled === true || !route.hasLiveChild(request.childId)) byChild.delete(request.childId);
    return result;
  }

  async function shutdown() {
    draining = true;
    while (readinessQueue.length) finishRouteReadiness(readinessQueue.shift(), READINESS_PENDING);
    while (routeDiscoveryQueue.length) finishRouteDiscovery(routeDiscoveryQueue.shift(),
      { refreshed: false, reason: "OpenCode ACP host is shutting down" });
    const outcomes = await Promise.all([...byModel.values()].map((adapter) => adapter.shutdown()));
    const uncertain = new Set(outcomes.flatMap(result => result.unconfirmedChildIds ?? []));
    const cleanedChildIds = outcomes.flatMap((result) => result.cleanedChildIds ?? []).filter(childId => !uncertain.has(childId));
    for (const childId of cleanedChildIds) byChild.delete(childId);
    const probesSettled = activeReadiness === 0 && activeRouteDiscoveries === 0;
    return { confirmedEmpty: probesSettled && outcomes.every((result) => result.confirmedEmpty === true) && byChild.size === 0,
      ownedProcessesConfirmedEmpty: probesSettled && outcomes.every((result) => result.confirmedEmpty === true ||
        result.ownedProcessesConfirmedEmpty === true),
      cleanedChildIds, unconfirmedChildIds: [...new Set([...byChild.keys(),
        ...outcomes.flatMap(result => result.unconfirmedChildIds ?? [])])] };
  }

  const readOnlyRole = Object.freeze({ roleId: "opencode-readonly-contributor" });
  const hostCapable = exact.length > 0 && exact.every(route => byModel.get(route.modelId).trustedHost === true);
  return Object.freeze({ kind: "opencode", label: "OpenCode", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    trustedHost: hostCapable, trustedHostTargetModes: hostCapable ? HOST_TARGET_MODES : [], readOnlyRole, readinessCheck, discoverModelOptions, providerOptions,
    resolveTarget: async (request) => byModel.get(exact[0].modelId).resolveTarget(request),
    createSession, resumeSession: witnessResume(resumeSession), sendMessage, cancel, shutdown,
    sessionRuntime: async childId => byChild.has(childId) ? byChild.get(childId).sessionRuntime(childId) : null,
    hasLiveChild: childId => byChild.has(childId) });
}

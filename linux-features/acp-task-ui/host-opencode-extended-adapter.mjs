// One OpenCode host registration for its configured provider routes.

import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { createCatalogLease, catalogSelectionRefused, witnessResume } from './host-catalog-lease.mjs';
import { TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
import { fileURLToPath } from "node:url";

import { OPENCODE_MULTI_ROUTE_CAP, configuredProviderOptions, createOpenCodeMultiReadOnlyAdapter, openCodeConfiguredProviders, openCodeMultiRuntimeRevision } from "./host-opencode-adapter.mjs";
import { createOpenCodeOauthReadOnlyAdapter } from "./host-opencode-oauth-adapter.mjs";

const OAUTH_AUTHORITIES = Object.freeze({ xai: "api.x.ai:443",
  openai: "chatgpt.com:443", opencode: "opencode.ai:443" });
const ADAPTER_VERSION = "1.0.0";
// Both credential routes launch the same system-installed OpenCode CLI, so both
// follow the feature's single tested-version declaration.
const DIRECT_KEY_CLI_VERSION = TESTED_ACP_VERSIONS.opencode.cli;
const OAUTH_CLI_VERSION = TESTED_ACP_VERSIONS.opencode.cli;
const SELF = fileURLToPath(import.meta.url);

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function exactOauthRoute(route) {
  return ["xai", "openai", "opencode"].includes(route?.providerId) &&
    route.modelId === route.runtime?.modelId &&
    route.providerId === route.runtime?.providerId &&
    route.runtime?.prerequisite?.authority === OAUTH_AUTHORITIES[route.providerId] &&
    route.authority === OAUTH_AUTHORITIES[route.providerId] &&
    /^[0-9a-f]{64}$/.test(route.runtimeRevision ?? "");
}

function exactReady(ready, modelId, runtimeRevision) {
  const options = ready?.modelOptions;
  const option = options?.find((entry) => entry.id === modelId);
  const efforts = option?.effortOptions;
  return ready?.eligible === true &&
    ready.runtimeRevision === runtimeRevision &&
    /^[0-9a-f]{64}$/.test(ready.catalogRevision ?? "") &&
    Array.isArray(options) && options.length > 0 && options.length <= 512 &&
    new Set(options.map((entry) => entry.id)).size === options.length &&
    options.every((entry) => entry.id.startsWith(`${modelId.split("/")[0]}/`)) &&
    Array.isArray(efforts) && efforts.length > 0 && efforts.length <= 32 &&
    new Set(efforts.map((entry) => entry.id)).size === efforts.length &&
    efforts.every((entry) => /^[A-Za-z0-9._-]{1,64}$/.test(entry.id ?? "")) &&
    Number.isFinite(Date.parse(ready.modelDiscovery?.observedAt));
}

export async function retryPendingOpenCodeInventory(check, { dispatch = false } = {}) {
  let readiness;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    readiness = await check();
    if (dispatch || readiness?.eligible === true || typeof readiness?.reason !== "string" ||
        !/OpenCode (?:selected )?route readiness check is (?:still )?pending/.test(readiness.reason)) break;
  }
  return readiness;
}

export async function createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir,
  existingRoutes = [], oauthRoutes = [], createTrustedHostTransport = null, ownerHome = null,
  getConfiguredProviderIds = null, configuredProviderIds = null } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      !Array.isArray(existingRoutes) || !Array.isArray(oauthRoutes) ||
      existingRoutes.length > OPENCODE_MULTI_ROUTE_CAP || oauthRoutes.length > 3 ||
      existingRoutes.length + oauthRoutes.length === 0 ||
      (getConfiguredProviderIds !== null && typeof getConfiguredProviderIds !== "function") ||
      (configuredProviderIds !== null && typeof configuredProviderIds !== "function" &&
        !Array.isArray(configuredProviderIds) && !(configuredProviderIds instanceof Set)) ||
      oauthRoutes.some((route) => !exactOauthRoute(route))) {
    throw new TypeError("OpenCode extended adapter needs configured provider routes");
  }
  const ids = [...existingRoutes.map((route) => route?.modelId),
    ...oauthRoutes.map((route) => route?.modelId)];
  if (ids.some((id) => typeof id !== "string" || id.length > 256) ||
      new Set(ids).size !== ids.length ||
      await realpath(path.join(featureDir,
        "host-opencode-extended-adapter.mjs")) !== SELF) {
    throw new TypeError("OpenCode extended source or model routes are not unique");
  }
  const sourceDigest = digest(await readFile(SELF));
  const identity = [...existingRoutes, ...oauthRoutes].map((route) => ({
    modelId: route.modelId, providerId: route.providerId ??
      route.modelId.split("/")[0], authority: route.authority,
    runtimeRevision: route.runtimeRevision,
  })).sort((a, b) => a.modelId.localeCompare(b.modelId));
  let runtimeRevision = digest(JSON.stringify({ sourceDigest, identity }));
  let providerIdSource = typeof getConfiguredProviderIds === "function"
    ? getConfiguredProviderIds
    : typeof configuredProviderIds === "function" ? configuredProviderIds : configuredProviderIds;
  const byModel = new Map();
  const byChild = new Map();
  const catalogLease = createCatalogLease();
  const adapters = new Set();
  if (existingRoutes.length) {
    const old = await createOpenCodeMultiReadOnlyAdapter({ featureDir,
      routes: existingRoutes, createTrustedHostTransport, ownerHome,
      configuredProviderIds: providerIdSource });
    adapters.add(old);
    for (const route of existingRoutes) byModel.set(route.modelId,
      { adapter: old, provenance: "existing",
        providerWide: route.providerWide === true,
        authority: route.authority, route: route.route ?? null,
        runtimeRevision: openCodeMultiRuntimeRevision(existingRoutes) });
  }
  for (const route of oauthRoutes) {
    const adapter = await createOpenCodeOauthReadOnlyAdapter({ featureDir,
      runtime: route.runtime, runtimeRevision: route.runtimeRevision });
    adapters.add(adapter);
    byModel.set(route.modelId, { adapter, provenance: "oauth",
      authority: route.authority, route: route.route ?? null,
      runtimeRevision: route.runtimeRevision });
  }
  let draining = false;
  const pendingReadiness = new Map();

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

  function routeForModel(modelId) {
    const exact = byModel.get(modelId);
    if (exact) return routeConfigured(modelId) ? exact : null;
    const match = existingRoutes.find(route => route.providerWide === true &&
      typeof modelId === "string" && modelId.startsWith(`${route.modelId.split("/")[0]}/`));
    return match && routeConfigured(modelId) ? byModel.get(match.modelId) : null;
  }

  // Provider options name the actual routes this adapter was configured with.
  // A provider outside those routes is absent instead of being reported
  // unavailable.
  function providerOptions() {
    const routed = openCodeConfiguredProviders([...existingRoutes, ...oauthRoutes]
      .map((route) => route?.modelId));
    const configured = configuredProviders();
    if (configured === null) return routed;
    return configuredProviderOptions(configured, routed,
      "OpenCode provider is configured, but no source-bound Desktop route is available");
  }

  function refreshRuntimeRevision() {
    const currentIdentity = [...byModel].map(([modelId, route]) => ({
      modelId, providerId: modelId.split("/")[0], authority: route.authority,
      runtimeRevision: route.runtimeRevision,
    })).sort((left, right) => left.modelId.localeCompare(right.modelId, "en"));
    runtimeRevision = digest(JSON.stringify({ sourceDigest, identity: currentIdentity }));
  }

  function routeBinding(route) {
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

  function retireRoutes(modelIds) {
    if (draining) throw new Error("OpenCode extended host is shutting down");
    if (!Array.isArray(modelIds) || modelIds.length > OPENCODE_MULTI_ROUTE_CAP * 2)
      throw new TypeError("OpenCode retired route set is invalid");
    const retired = [];
    for (const modelId of new Set(modelIds)) {
      if (byModel.delete(modelId)) retired.push(modelId);
    }
    if (retired.length) refreshRuntimeRevision();
    return Object.freeze({ retired: Object.freeze(retired) });
  }

  async function addExistingRoute(route) {
    const old = await createOpenCodeMultiReadOnlyAdapter({ featureDir,
      routes: [route], createTrustedHostTransport, ownerHome,
      configuredProviderIds: providerIdSource });
    adapters.add(old);
    byModel.set(route.modelId, { adapter: old, provenance: "existing",
      providerWide: route.providerWide === true, authority: route.authority,
      route: route.route ?? null, runtimeRevision: openCodeMultiRuntimeRevision([route]) });
  }

  async function addOauthRoute(route) {
    const adapter = await createOpenCodeOauthReadOnlyAdapter({ featureDir,
      runtime: route.runtime, runtimeRevision: route.runtimeRevision });
    adapters.add(adapter);
    byModel.set(route.modelId, { adapter, provenance: "oauth", authority: route.authority,
      route: route.route ?? null, runtimeRevision: route.runtimeRevision });
  }

  // Reconcile the owner's current route set in place. Existing adapters stay
  // retained for live children; removed routes leave the catalog immediately.
  async function replaceRoutes({ existingRoutes: nextExisting = null,
    oauthRoutes: nextOauth = null, configuredProviderIds: nextConfigured = undefined } = {}) {
    if (draining) throw new Error("OpenCode extended host is shutting down");
    if (nextConfigured !== undefined) providerIdSource = nextConfigured;
    if (nextExisting !== null) {
      if (!Array.isArray(nextExisting) || nextExisting.length > OPENCODE_MULTI_ROUTE_CAP)
        throw new TypeError("OpenCode configured route set is invalid");
      for (const route of nextExisting) {
        const current = byModel.get(route?.modelId);
        if (current && current.provenance === "existing" &&
            routeBinding(current) === routeBinding(route)) continue;
        if (current) byModel.delete(route.modelId);
        await addExistingRoute(route);
      }
      existingRoutes = [...nextExisting];
    }
    if (nextOauth !== null) {
      if (!Array.isArray(nextOauth) || nextOauth.length > 3 ||
          nextOauth.some((route) => !exactOauthRoute(route)))
        throw new TypeError("OpenCode configured OAuth route set is invalid");
      for (const route of nextOauth) {
        const current = byModel.get(route.modelId);
        if (current && current.provenance === "oauth" &&
            current.runtimeRevision === route.runtimeRevision) continue;
        if (current) byModel.delete(route.modelId);
        await addOauthRoute(route);
      }
      oauthRoutes = [...nextOauth];
    }
    const retained = new Set([...existingRoutes, ...oauthRoutes].map((route) => route.modelId));
    for (const modelId of [...byModel.keys()])
      if (!retained.has(modelId)) byModel.delete(modelId);
    refreshRuntimeRevision();
    return Object.freeze({ modelIds: Object.freeze([...byModel.keys()]), runtimeRevision });
  }

  async function sourceReady() {
    try { return await realpath(SELF) === SELF &&
      digest(await readFile(SELF)) === sourceDigest; }
    catch { return false; }
  }

  async function readinessCheck({ modelId } = {}) {
    if (draining || !await sourceReady()) return { eligible: false,
      status: draining ? "shutting-down" : "source-changed",
      reason: "OpenCode extended host source is unavailable", modelOptions: [] };
    const activeAdapters = new Set([...byModel]
      .filter(([modelId]) => routeConfigured(modelId))
      .map(([, route]) => route.adapter));
    const readiness = await Promise.all([...activeAdapters].map(async (adapter) => {
      const selected = routeForModel(modelId)?.adapter === adapter;
      // Do not join a display-only aggregate check that may time out the
      // selected route. The inner adapter still shares its exact proof work.
      const key = selected ? modelId : adapter;
      const check = async () => {
        let work = pendingReadiness.get(key);
        if (!work) {
          work = Promise.resolve().then(() => adapter.readinessCheck(selected ? { modelId } : undefined)).catch(() =>
            ({ eligible: false, reason: "OpenCode route readiness check failed" }));
          pendingReadiness.set(key, work);
          work.finally(() => { if (pendingReadiness.get(key) === work) pendingReadiness.delete(key); });
        }
        let timer;
        return Promise.race([work, new Promise((resolve) => {
          timer = setTimeout(() => resolve({ eligible: false,
            reason: selected ? "OpenCode selected route readiness check is still pending; no session was started"
              : "OpenCode route readiness check is pending" }), selected ? 31_000 : 6_000);
        })]).finally(() => clearTimeout(timer));
      };
      // Inventory can join an already-running proof briefly rather than
      // reporting a false failure. Selected dispatch stays on its own bound.
      const ready = await retryPendingOpenCodeInventory(check, { dispatch: typeof modelId === "string" });
      return { adapter, ready };
    }));
    // Runtime identity and confinement are judged per offered route, never
    // across every route: a stale OAuth token on one provider used to flip
    // the whole OpenCode kind to "unverified" until the token refreshed, so
    // the installed panel flapped between ready and unavailable. A route that
    // is not fully verified now simply drops out of the catalog and is named
    // in `routeGaps`; only verified routes are offered, and they are all
    // verified by construction.
    const routeVerified = (ready) => ready?.runtimeIdentityVerified === true &&
      ready?.confinementVerified === true && /^[0-9a-f]{64}$/.test(ready?.runtimeRevision ?? "");
    const available = [];
    const routeGaps = [];
    for (const [modelId, route] of byModel) {
      if (!routeConfigured(modelId)) continue;
      const ready = readiness.find(({ adapter }) => adapter === route.adapter)?.ready;
      if (!routeVerified(ready)) {
        routeGaps.push({ modelId, provenance: route.provenance,
          reason: typeof ready?.reason === "string" && ready.reason.trim()
            ? ready.reason.trim() : "runtime identity or confinement unverified" });
        continue;
      }
      if (route.provenance === "existing") {
        // The old multi adapter has its own aggregate revision/catalog. Only
        // expose a model it returned as eligible under that exact aggregate.
        const options = route.providerWide
          ? ready?.modelOptions?.filter((entry) => entry.id.startsWith(`${modelId.split("/")[0]}/`))
          : ready?.modelOptions?.filter((entry) => entry.id === modelId);
        const option = options?.[0];
        if (ready?.eligible === true &&
            ready.runtimeRevision === route.runtimeRevision &&
            /^[0-9a-f]{64}$/.test(ready.catalogRevision ?? "") &&
            option?.effortOptions?.length > 0 &&
            Number.isFinite(Date.parse(ready.modelDiscovery?.observedAt))) {
          available.push({ modelId, option, options, ready });
        } else {
          routeGaps.push({ modelId, provenance: route.provenance,
            reason: typeof ready?.reason === "string" && ready.reason.trim()
              ? ready.reason.trim() : "model discovery is required for this route" });
        }
      } else if (exactReady(ready, modelId, route.runtimeRevision)) {
        // A historic live proof names the effort exercised by that probe,
        // not the complete current ACP configuration catalog. Keep every
        // effort the exact confined session advertised; createSession still
        // verifies and echoes the owner's selected effort before delivery.
        available.push({ modelId,
          option: ready.modelOptions.find((entry) => entry.id === modelId),
          options: ready.modelOptions, ready });
      } else {
        routeGaps.push({ modelId, provenance: route.provenance,
          reason: typeof ready?.reason === "string" && ready.reason.trim()
            ? ready.reason.trim() : "model discovery is required for this route" });
      }
    }
    const modelOptions = [];
    const seenModels = new Set();
    for (const route of available) {
      for (const option of route.options ?? [route.option]) {
        if (seenModels.has(option.id)) continue;
        seenModels.add(option.id);
        modelOptions.push(option);
      }
    }
    // Independent of catalog freshness: one verified route keeps the host's
    // one-day catalog reusable while the others await rediscovery.
    const runtimeVerified = readiness.some(({ ready }) => routeVerified(ready));
    const gapSummary = routeGaps.map((gap) => `${gap.modelId}: ${gap.reason}`).join("; ").slice(0, 700);
    const observedAt = available.length ? new Date(Math.min(...available.map(
      ({ ready }) => Date.parse(ready.modelDiscovery.observedAt)))).toISOString() : null;
    const eligible = modelOptions.length > 0;
    const currentExisting = available.find(({ modelId }) =>
      existingRoutes.some((route) => route.modelId === modelId));
    const currentOauth = available.find(({ modelId }) =>
      oauthRoutes.some((route) => route.modelId === modelId));
    const primary = currentExisting ?? currentOauth ?? available[0];
    const expectedCliVersion = currentExisting ? DIRECT_KEY_CLI_VERSION :
      currentOauth ? OAUTH_CLI_VERSION : DIRECT_KEY_CLI_VERSION;
    const installedCliVersion = primary?.ready.installedCliVersion ??
      readiness.find(({ ready }) => typeof ready?.installedCliVersion === "string")?.ready.installedCliVersion ?? null;
    const result = { eligible, status: eligible ? "ready" : "model-discovery-required",
      reason: eligible ? null : "Refresh OpenCode's provider model catalog" +
        (gapSummary ? ` (${gapSummary})` : ""),
      routeGaps,
      expectedVersion: ADAPTER_VERSION, installedVersion: ADAPTER_VERSION,
      expectedCliVersion, installedCliVersion,
      cliDriftWarning: installedCliVersion !== null &&
        installedCliVersion !== expectedCliVersion,
      expectedCliVersionsByModel: Object.fromEntries(available.flatMap(({ modelId, option, options }) =>
        (options ?? [option]).map((entry) => [entry.id,
          existingRoutes.some((route) => route.modelId === modelId)
            ? DIRECT_KEY_CLI_VERSION : OAUTH_CLI_VERSION]))),
      cliVersionsByModel: Object.fromEntries(available.flatMap(({ option, options, ready }) =>
        (options ?? [option]).map((entry) => [entry.id, ready.installedCliVersion]))),
      runtimeIdentityVerified: runtimeVerified, confinementVerified: runtimeVerified,
      runtimeRevision, catalogRevision: eligible ?
        digest(JSON.stringify(modelOptions)) : null,
      modelOptions, modelDiscovery: eligible ?
        { source: "acp-session-config", observedAt } : null };
    catalogLease.remember(result);
    return result;
  }

  async function discoverModelOptions({ modelIds } = {}) {
    if (draining || !await sourceReady()) return { refreshed: false,
      reason: "OpenCode extended host source is unavailable" };
    const outcomes = [];
    for (const adapter of adapters) {
      if (![...byModel].some(([modelId, route]) => route.adapter === adapter && routeConfigured(modelId))) continue;
      if (Array.isArray(modelIds) && !modelIds.some((id) => routeForModel(id)?.adapter === adapter)) continue;
      try {
        const outcome = await adapter.discoverModelOptions({ modelIds });
        outcomes.push(outcome);
        if (outcome.refreshed === true) {
          const current = await adapter.readinessCheck();
          if (current.eligible && /^[a-f0-9]{64}$/.test(current.runtimeRevision ?? '')) {
            for (const route of byModel.values()) if (route.adapter === adapter)
              route.runtimeRevision = current.runtimeRevision;
            const currentIdentity = [...byModel].map(([modelId, route]) => ({
              modelId, provenance: route.provenance, runtimeRevision: route.runtimeRevision,
            })).sort((a, b) => a.modelId.localeCompare(b.modelId));
            runtimeRevision = digest(JSON.stringify({ sourceDigest, identity: currentIdentity }));
          }
        }
      } catch { outcomes.push({ refreshed: false }); }
    }
    return { refreshed: outcomes.some((result) => result.refreshed === true),
      ...(outcomes.every((result) => result.refreshed !== true)
        ? { reason: "No OpenCode route returned fresh ACP model options",
          routeOutcomes: outcomes.map((result) => ({ refreshed: result.refreshed === true,
            reason: typeof result.reason === "string" ? result.reason : null })) } : {}) };
  }

  async function createSession(request) {
    if (draining || !await sourceReady()) throw new Error("OpenCode extended host source is unavailable");
    const modelId = request?.selection?.modelId;
    let route = routeForModel(modelId);
    if (byChild.has(request?.childId)) {
      throw new Error("OpenCode child or provider route is not available");
    }
    const combined = await readinessCheck({ modelId });
    if (!combined.eligible ||
        request.selection.runtimeRevision !== combined.runtimeRevision ||
        !catalogLease.permits(request.selection, combined) ||
        !combined.modelOptions.some((model) => model.id === modelId &&
          model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw catalogSelectionRefused("OpenCode selected model/effort or combined catalog changed");
    }
    if (!route) {
      const providerId = modelId?.split("/")[0];
      const matches = oauthRoutes.filter((candidate) => candidate.providerId === providerId &&
        routeConfigured(candidate.modelId));
      if (matches.length === 1) route = { adapter: byModel.get(matches[0].modelId).adapter,
        provenance: "oauth-experimental",
        runtimeRevision: matches[0].runtimeRevision };
    }
    if (!route) throw new Error("OpenCode child has no ready provider route for this model");
    if (request.trustedHost && route.provenance !== 'existing')
      throw new Error('OpenCode trusted-host launch is unavailable for this OAuth provider');
    const scoped = await route.adapter.readinessCheck({ modelId });
    const scopedOption = scoped.modelOptions?.find((model) => model.id === modelId);
    if (!scoped.eligible || !scopedOption?.effortOptions.some((effort) =>
      effort.id === request.selection.effortId)) {
      throw catalogSelectionRefused("OpenCode selected provider route is no longer available");
    }
    const opened = await route.adapter.createSession({ ...request, selection: {
      ...request.selection, runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision } });
    byChild.set(request.childId, route.adapter);
    return opened;
  }

  async function resumeSession(request) {
    if (typeof request?.sessionId !== 'string' || !request.sessionId) throw Error('OpenCode resume requires a prior sessionId');
    if (draining || !await sourceReady()) throw new Error("OpenCode extended host source is unavailable");
    const modelId = request?.selection?.modelId;
    let route = routeForModel(modelId);
    if (byChild.has(request?.childId)) {
      throw new Error("OpenCode child or provider route is not available");
    }
    const combined = await readinessCheck({ modelId });
    if (!combined.eligible ||
        request.selection.runtimeRevision !== combined.runtimeRevision ||
        !catalogLease.permits(request.selection, combined) ||
        !combined.modelOptions.some((model) => model.id === modelId &&
          model.effortOptions.some((effort) => effort.id === request.selection.effortId))) {
      throw catalogSelectionRefused("OpenCode selected model/effort or combined catalog changed");
    }
    if (!route) {
      const providerId = modelId?.split("/")[0];
      const matches = oauthRoutes.filter((candidate) => candidate.providerId === providerId &&
        routeConfigured(candidate.modelId));
      if (matches.length === 1) route = { adapter: byModel.get(matches[0].modelId).adapter,
        provenance: "oauth-experimental",
        runtimeRevision: matches[0].runtimeRevision };
    }
    if (!route) throw new Error("OpenCode child has no ready provider route for this model");
    if (request.trustedHost && route.provenance !== 'existing')
      throw new Error('OpenCode trusted-host resume is unavailable for this OAuth provider');
    const scoped = await route.adapter.readinessCheck({ modelId });
    const scopedOption = scoped.modelOptions?.find((model) => model.id === modelId);
    if (!scoped.eligible || !scopedOption?.effortOptions.some((effort) =>
      effort.id === request.selection.effortId)) {
      throw catalogSelectionRefused("OpenCode selected provider route is no longer available");
    }
    const opened = await route.adapter.resumeSession({ ...request, selection: {
      ...request.selection, runtimeRevision: scoped.runtimeRevision,
      catalogRevision: scoped.catalogRevision } });
    byChild.set(request.childId, route.adapter);
    return opened;
  }

  async function sendMessage(request) {
    const adapter = byChild.get(request?.childId);
    if (!adapter) throw new Error("OpenCode child has no exact live route");
    try {
      const result = await adapter.sendMessage(request);
      if (result.sessionClosed === true) byChild.delete(request.childId);
      return result;
    } catch (error) {
      if (typeof adapter.hasLiveChild === 'function' && !adapter.hasLiveChild(request.childId)) byChild.delete(request.childId);
      throw error;
    }
  }

  async function cancel(request) {
    const adapter = byChild.get(request?.childId);
    if (!adapter) return { cancelled: false, reconciled: false,
      jobId: request?.jobId, descendants: [] };
    const result = await adapter.cancel(request);
    if (result.reconciled === true || typeof adapter.hasLiveChild === 'function' && !adapter.hasLiveChild(request.childId))
      byChild.delete(request.childId);
    return result;
  }

  async function shutdown() {
    draining = true;
    const outcomes = await Promise.all([...adapters].map((adapter) => adapter.shutdown()));
    const cleanedChildIds = outcomes.flatMap((result) => result.cleanedChildIds ?? []);
    for (const childId of cleanedChildIds) byChild.delete(childId);
    return { confirmedEmpty: outcomes.every((result) => result.confirmedEmpty === true) &&
      byChild.size === 0, cleanedChildIds, unconfirmedChildIds: [...byChild.keys()],
      adapterOutcomes: outcomes };
  }

  const readOnlyRole = Object.freeze({ roleId: "opencode-extended-readonly-contributor" });
  const worktreeRole = Object.freeze({ roleId: "opencode-worktree-contributor" });
  return Object.freeze({ kind: "opencode", label: "OpenCode", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    get trustedHost() { return [...adapters].some(adapter => adapter.trustedHost === true); },
    get trustedHostTargetModes() { return [...adapters].some(adapter => adapter.trustedHost === true)
      ? ['read-only', 'isolated-worktree', 'current-branch'] : []; },
    readOnlyRole, worktreeRole,
    get inventoryModelIds() { return [...byModel.keys()]; },
    get inventoryRuntimeRevision() { return runtimeRevision; },
    readinessCheck, discoverModelOptions, providerOptions, replaceRoutes, retireRoutes,
    resolveTarget: ({ targetMode, checkoutWriterProof }) => {
      if (targetMode === "current-branch" && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ""))
        return { target: checkoutWriterProof.checkoutPath };
      if (!["read-only", "isolated-worktree"].includes(targetMode)) throw new Error("OpenCode current-branch writes are not available");
      return { target: "/workspace" };
    }, createSession, resumeSession: witnessResume(resumeSession), sendMessage, cancel, shutdown,
    sessionRuntime: async childId => byChild.has(childId) ? byChild.get(childId).sessionRuntime(childId) : null });
}

// Muse ACP child adapter.
//
// Stability posture: one long-lived agent process per child, no host deadline
// on an ordinary turn, and no automatic re-prompt of any kind.

import { createSessionEffortSetter } from "./host-agent-config.mjs";
import { isBeforeTransportRefusal, witnessLaunch, witnessResume } from "./host-catalog-lease.mjs";
import { createHash, randomUUID } from "node:crypto";
import { agentFailureShape as failureShape, classifyAgentFailure as classifyFailureText, sanitizeAgentSignals,
  agentProviderTurnSignals } from './agent-failure-signals.mjs';
import path from "node:path";
import { lstat, realpath, stat } from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import { isTrustedHostSelection } from './host-trusted-host-access.mjs';
import { fileURLToPath, pathToFileURL } from "node:url";
import { MUSE_AUTHORITY, MUSE_ROLE_ID, SDK_VERSION, validMuseEffortId } from "./host-muse-runtime.mjs";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import { MUSE_SPEED_METHOD, REASONING_SEPARATE, generatedTokens, nonReasoningGenerated,
  summarizeRequestRates } from './host-usage-tokens.mjs';

const ADAPTER_VERSION = SDK_VERSION;
const CLI_VERSION = TESTED_ACP_VERSIONS.muse.cli;
const MAX_OUTPUT_BYTES = 64 * 1024;
const CATALOG_TTL_MS = 10 * 60_000;
const PROMPT_REQUEST_TIMEOUT_MS = null;
const PROMPT_IDLE_TIMEOUT_MS = null;
const REQUEST_TIMEOUT_MS = 60_000;
// Bounded, non-sensitive failure shapes: raw tool output and stderr text never
// reach evidence. Only sizes, hashes and a small classification survive.
const FAILURE_SHAPE_LIMIT = 8, STDERR_TAIL_BYTES = 8 * 1024, FAILURE_CAPTURE_LIMIT = 64;

// The request measurements a set of Muse usage rows carries.
//
// The reasoning count of a request sits beside its output count, so the
// generated count carries both and the non-reasoning count is the output count
// alone. A row without a usable duration is not a measurement.
function museRequestMeasurements(rows) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const requests = [];
  for (const row of rows) {
    const usage = row?.update?._meta?.museUsage;
    if (!usage || typeof usage !== 'object') continue;
    const output = count(usage.requestOutputTokens), reasoning = count(usage.requestReasoningTokens);
    const generated = generatedTokens(output, reasoning);
    if (generated === null || generated <= 0 || !Number.isFinite(usage.durationMs) || usage.durationMs <= 0) continue;
    requests.push({ generatedTokens: generated, durationMs: usage.durationMs,
      // Muse's reasoning count sits beside its output count, so the
      // non-reasoning count is the output count itself.
      nonReasoningTokens: nonReasoningGenerated(output, reasoning, REASONING_SEPARATE) });
  }
  return requests;
}

function museTokenSnapshot(session, rows) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  let cacheComplete = session.museCacheComplete;
  let reasoningComplete = session.museReasoningComplete;
  let reasoningTokens = session.museReasoningTokens;
  for (const row of rows) {
    const usage = row.update._meta.museUsage;
    const reasoning = count(usage.requestReasoningTokens);
    const cached = count(usage.requestCachedTokens), cacheRead = count(usage.requestCacheReadTokens);
    // An older/provider-specific event may report cached tokens without a
    // read/write split. It cannot support an uncached-input calculation.
    if (cached === null || cached > 0 && (cacheRead === null || cacheRead < cached)) cacheComplete = false;
    if (reasoning === null) reasoningComplete = false;
    else reasoningTokens += reasoning;
  }
  const last = rows.at(-1), usage = last.update._meta.museUsage;
  const prompt = count(usage.promptTokens), output = count(usage.outputTokens);
  const read = cacheComplete ? count(usage.cacheReadTokens) : null;
  const write = cacheComplete ? count(usage.cacheWriteTokens) : null;
  const input = prompt !== null && read !== null && write !== null && prompt >= read + write
    ? prompt - read - write : null;
  return { cacheComplete, reasoningComplete, reasoningTokens,
    hasTokens: [input, output, read, write].some(value => value !== null),
    tokens: { inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write,
      reasoningTokens: reasoningComplete ? reasoningTokens : null, source: 'agent-session', observedAt: last.at } };
}

function museUsageRows(updates) {
  return updates.filter(row => row.update?.sessionUpdate === 'session_info_update' &&
    row.update?._meta?.museUsage && typeof row.update._meta.museUsage === 'object');
}

function museUsageEvidence(session, updates) {
  const rows = museUsageRows(updates);
  if (!rows.length) return {};
  const snapshot = museTokenSnapshot(session, rows);
  session.museCacheComplete = snapshot.cacheComplete;
  session.museReasoningComplete = snapshot.reasoningComplete;
  session.museReasoningTokens = snapshot.reasoningTokens;
  for (const row of rows) {
    // Muse reports the reasoning of a request separately from its output, so
    // the rate counts both sides.
    const measured = museRequestMeasurements([row]);
    if (measured.length && session.museRequests.length < 4096) session.museRequests.push(...measured);
    // Every row is folded into the settled token state, even when it lacks a
    // usable duration. The live lane must not count it a second time.
    session.museCountedRows.add(row);
  }
  const last = rows.at(-1), usage = last.update._meta.museUsage;
  const rate = summarizeRequestRates(session.museRequests);
  const result = snapshot.hasTokens
    ? { usageCaptured: { tokens: snapshot.tokens, ...(rate ? { speed: { ...rate, source: 'agent-session',
      method: MUSE_SPEED_METHOD, observedAt: last.at } } : {}) } } : {};
  if (usage.cost?.partial === false && typeof usage.cost.usd === 'number' &&
      Number.isFinite(usage.cost.usd) && usage.cost.usd >= 0) {
    Object.assign(result, { usageUsd: usage.cost.usd, usageSource: 'estimated', usageObservedAt: last.at });
  }
  return result;
}

function providerSnapshot(session) {
  try { return session.instance.providerSnapshot?.() ?? null; } catch { return null; }
}

function clearStderrTail(session) {
  session.stderrTail?.fill(0);
  session.stderrTail = Buffer.alloc(0);
  session.stderrBytes = 0;
}

// One bounded sink shape for both the create window and later turns. Raw
// stderr never persists: only sizes, a hash and a fixed classification token.
function absorbStderr(sink, chunk) {
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  sink.stderrBytes = Math.min(Number.MAX_SAFE_INTEGER, sink.stderrBytes + bytes.length);
  const previous = sink.stderrTail;
  sink.stderrTail = bytes.length >= STDERR_TAIL_BYTES
    ? Buffer.from(bytes.subarray(-STDERR_TAIL_BYTES))
    : Buffer.concat([previous.subarray(-Math.max(0, STDERR_TAIL_BYTES - bytes.length)), bytes]);
  previous.fill(0);
}

function stderrFailureShape(sink) {
  if (!sink?.stderrBytes) return null;
  const tail = sink.stderrTail ?? Buffer.alloc(0);
  return sanitizeAgentSignals({
    stderr: {
      bytes: sink.stderrBytes,
      tailBytes: tail.length,
      sha256: tail.length ? createHash("sha256").update(tail).digest("hex") : null,
      classification: classifyFailureText(tail.toString("utf8")),
    },
  }).stderr;
}

// The core strips rawOutput from retained tool updates, so failure shapes must be
// captured from the live notification. Keep only the bounded shape, never raw output.
function recordToolFailureShape(entries, update, owner) {
  if (!Array.isArray(entries) || typeof owner?.jobId !== "string") return;
  if (!["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) return;
  const jobId = owner.jobId;
  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : null;
  const index = toolCallId === null ? -1
    : entries.findIndex(entry => entry.jobId === jobId && entry.toolCallId === toolCallId);
  if (update.status !== "failed") {
    if (update.status !== undefined && index >= 0) entries.splice(index, 1);
    else if (update.status === undefined && index >= 0 && update.rawOutput !== undefined)
      entries[index] = { ...entries[index], shape: failureShape(update.rawOutput) };
    return;
  }
  const shape = update.rawOutput === undefined && index >= 0
    ? entries[index].shape : failureShape(update.rawOutput);
  const kind = typeof update.kind === "string" ? update.kind.slice(0, 32)
    : (index >= 0 ? entries[index].kind : null);
  const entry = {
    jobId, toolCallId,
    callId: createHash("sha256").update(String(update.toolCallId ?? "")).digest("hex"),
    kind, shape,
  };
  if (index >= 0) entries[index] = entry;
  else if (entries.length < FAILURE_CAPTURE_LIMIT) entries.push(entry);
}

function exactProof(proof) {
  return proof?.eligible === true && proof?.providerId === "meta" &&
    proof?.roleId === MUSE_ROLE_ID && proof?.runtimeIdentityVerified === true &&
    proof?.confinementVerified === true && proof?.providerEgressVerified === true &&
    /^[0-9a-f]{64}$/.test(proof?.runtimeRevision ?? '');
}

function exactOption(job, id, value) {
  const found = job.configSelections.filter((entry) => entry.id === id && entry.type === "select" &&
    entry.options?.some((item) => item.value === value));
  if (found.length !== 1) throw new Error(`Muse ACP did not advertise exactly one ${id} option`);
  return found[0];
}

function echoed(job, id, value) {
  return job.configSelections.some((entry) => entry.id === id && entry.currentValue === value);
}

function freshObservedAt(observedAt) {
  const age = Date.now() - Date.parse(observedAt);
  return Number.isFinite(age) && age >= -5_000 && age <= CATALOG_TTL_MS;
}

function boundedCatalog(value) {
  if (!Array.isArray(value) || !value.length || value.length > 512) return null;
  const models = [], modelIds = new Set();
  for (const model of value) {
    if (typeof model?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model.id) || modelIds.has(model.id) || typeof model.label !== "string" ||
        !model.label.trim() || !Array.isArray(model.effortOptions) || !model.effortOptions.length ||
        model.effortOptions.length > 64) return null;
    modelIds.add(model.id);
    const seen = new Set();
    for (const effort of model.effortOptions) {
      if (!validMuseEffortId(effort?.id) || seen.has(effort.id) || typeof effort.label !== "string" ||
          !effort.label.trim()) return null;
      seen.add(effort.id);
    }
    const effortOptions = model.effortOptions.map(({ id, label }) => ({ id, label: label.trim() }));
    // The model's own advertised context limit, when the CLI's model catalog
    // names one for it. It is part of the published model option, so the panel
    // can show the window that model runs in.
    const contextLimit = Number.isSafeInteger(model.contextLimit) && model.contextLimit > 0
      ? model.contextLimit : null;
    if (effortOptions.length) models.push({ id: model.id, label: model.label.trim(), effortOptions,
      ...(contextLimit === null ? {} : { contextLimit }) });
  }
  return models.length ? models : null;
}

// Match the host's public inventory projection, including property order.
// Effort verification metadata remains available on the adapter; the host
// strips it before hashing the tuple supplied to createSession.
function catalogRevisionFor(models) {
  const publicModels = models.map(({ id, label, effortOptions, verificationStatus, contextLimit }) => ({ id, label,
    effortOptions: effortOptions.map(({ id, label }) => ({ id, label })),
    ...(contextLimit === undefined ? {} : { contextLimit }), verificationStatus }));
  return createHash("sha256").update(JSON.stringify(publicModels)).digest("hex");
}

export async function createMuseReadOnlyAdapter(options = {}) {
  if (typeof options.featureDir !== "string" || !path.isAbsolute(options.featureDir) ||
      typeof options.verifyRuntime !== "function" || typeof options.createConfinedInstance !== "function" ||
      typeof options.probeModelOptions !== "function" || typeof options.shutdownRuntime !== "function" ||
      !/^[0-9a-f]{64}$/.test(options.runtimeRevision ?? "")) {
    throw new TypeError("Muse adapter requires its staged runtime identity");
  }
  const hostCapable = typeof options.createTrustedHostTransport === 'function' &&
    typeof options.trustedHostRuntimeDescriptor === 'function';
  const { AcpControlCore, appendSessionUpdate } = await import(pathToFileURL(path.join(options.featureDir, "acp/core.mjs")).href);
  const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (timer) => clearTimeout(timer) };
  const sessions = new Map();
  const setSessionEffort = createSessionEffortSetter(sessions, session => ({
    id: "thought_level", defaultValue: session.effortId,
  }));
  const pendingInstances = new Set();
  const pendingHostStarts = new Set();
  let cached = null, closing = false;
  let discoveriesStarted = 0, settledDiscovery = 0;
  const cleanupComplete = (instance, cleanup) => cleanup?.status === 'CONFIRMED_EMPTY' &&
    (instance.trustedHost === true ? cleanup.trustedHost?.confirmed === true :
      cleanup.runRootRemoved === true && cleanup.credentialRemoved === true &&
      cleanup.providerEgress?.closed === true && cleanup.providerEgress?.socketRemoved === true);
  const hostCleanup = confirmed => ({ scope: 'owned-process-group', completeHostScope: false,
    descendantsOutsideScope: 'not-observed', ownedProcessGroupEmpty: confirmed });

  async function cleanupUnbound(instance) {
    if (!instance || typeof instance.cleanup !== "function") return false;
    pendingInstances.add(instance);
    try {
      const cleanup = await instance.cleanup();
      const complete = cleanupComplete(instance, cleanup);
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

  async function currentProof({ fresh = false } = {}) {
    const proof = await options.verifyRuntime({ fresh });
    if (cached && cached.runtimeRevision === proof?.runtimeRevision && freshObservedAt(cached.modelDiscovery.observedAt)) {
      const modelOptions = boundedCatalog(cached.modelOptions);
      return { ...proof, ...cached, modelOptions: modelOptions ?? [],
        catalogRevision: modelOptions ? catalogRevisionFor(modelOptions) : null };
    }
    return { ...proof, modelOptions: [], modelDiscovery: null, catalogRevision: null };
  }

  // The verified catalog stays in use while a refresh runs, and when one could
  // not observe anything. A refresh that contradicts it withdraws it, unless one
  // that started later has already settled.
  async function discoverModelOptions() {
    const discovery = ++discoveriesStarted;
    const proof = await options.verifyRuntime({ fresh: true });
    if (!exactProof(proof)) return { refreshed: false, reason: proof?.reason ?? "Muse runtime is not ready" };
    const observed = await options.probeModelOptions();
    const advertised = boundedCatalog(observed?.modelOptions);
    if (!advertised || observed?.providerId !== "meta" || observed?.acpCatalogSnapshotVerified !== true ||
        observed?.cleanupComplete !== true || observed?.providerEgress?.connectAuthority !== MUSE_AUTHORITY ||
        !Array.isArray(observed.providerEgress.evidence) || observed.providerEgress.evidence.some(entry => entry.method !== 'GET' || entry.path !== '/v1/muse-code/models') || observed.providerEgress.closed !== true ||
        observed.providerEgress.socketRemoved !== true || observed?.modelDiscovery?.source !== "acp-session-config" ||
        !freshObservedAt(observed.modelDiscovery.observedAt) || observed.runtimeRevision !== proof.runtimeRevision) {
      if (discovery > settledDiscovery) { settledDiscovery = discovery; cached = null; }
      return { refreshed: false, reason: "Muse ACP model discovery did not match its runtime" };
    }
    if (discovery < settledDiscovery) return cached ? { refreshed: true } :
      { refreshed: false, reason: "A newer Muse model refresh did not match its runtime" };
    settledDiscovery = discovery;
    cached = { modelOptions: advertised, modelDiscovery: observed.modelDiscovery, runtimeRevision: proof.runtimeRevision,
      catalogRevision: catalogRevisionFor(advertised) };
    return { refreshed: true };
  }

  async function readinessCheck(context) {
    await drainPendingInstances();
    let proof;
    try { proof = await currentProof({ fresh: context?.fresh === true }); }
    catch (error) { return { eligible: false, status: "readiness-check-failed", reason: String(error) }; }
    const cleanupPending = pendingInstances.size > 0 ||
      [...sessions.values()].some((session) => session.cancelIntent && !session.cleaned);
    const eligible = !cleanupPending && exactProof(proof) && !!proof.catalogRevision &&
      proof.modelOptions?.length > 0;
    return { eligible, status: eligible ? "ready" : cleanupPending ? "cleanup-required" :
      exactProof(proof) ? "model-discovery-required" : "not-ready",
    reason: eligible ? null : cleanupPending ? "Muse prior child cleanup needs reconciliation" :
      proof.reason ?? "Muse read-only role or model discovery is incomplete",
    expectedVersion: ADAPTER_VERSION, installedVersion: proof.adapterVersion ?? null,
    expectedCliVersion: CLI_VERSION, installedCliVersion: proof.cliVersion ?? null,
    runtimeIdentityVerified: proof.runtimeIdentityVerified === true,
    confinementVerified: proof.confinementVerified === true,
    runtimeRevision: proof.runtimeRevision ?? null, catalogRevision: proof.catalogRevision ?? null,
    modelOptions: proof.modelOptions ?? [], modelDiscovery: proof.modelDiscovery ?? null };
  }

  async function resolveTarget({ targetMode, checkoutWriterProof }) {
    if (targetMode === "current-branch" &&
        path.isAbsolute(checkoutWriterProof?.checkoutPath ?? "")) return { target: checkoutWriterProof.checkoutPath };
    if (!["read-only", "isolated-worktree"].includes(targetMode))
      throw new Error("Muse does not support the selected target");
    return { target: "/workspace" };
  }

  async function release(session) {
    if (session.cleaned) return true;
    if (session.cleanupPending) return session.cleanupPending;
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    session.cancelIntent = true;
    clearStderrTail(session);
    session.instance.revokeProvider?.();
    session.cleanupPending = (async () => {
      try { await session.core.release(session.jobId); } catch {}
      try { session.core.shutdown(); } catch {}
      let cleanup;
      try { cleanup = await session.instance.cleanup(); } catch { return false; }
      const complete = cleanupComplete(session.instance, cleanup);
      if (complete) { session.cleaned = true; sessions.delete(session.childId); }
      return complete;
    })();
    try { return await session.cleanupPending; }
    finally { session.cleanupPending = null; }
  }

  async function createHostInstance({ childId, projectRoot, targetMode, target, worktree,
    checkoutWriterProof, verifyCurrentCheckout, selection, trustedHost, writerScopeAuthority, diagnostics }) {
    if (!hostCapable || !isTrustedHostSelection(trustedHost?.selection))
      throw Error('Muse trusted-host selection is unavailable');
    trustedHost.selection.assertCurrent();
    const selected = trustedHost.selection.snapshot();
    if (selected.accessMode !== 'trusted-full-host' || selected.launchState !== 'ready' ||
        selected.agentKind !== 'muse' || selected.modelId !== selection.modelId || selected.effortId !== selection.effortId)
      throw Error('Muse trusted-host selection does not match this session');
    const identity = await options.trustedHostRuntimeDescriptor({ fresh: true });
    if (!identity?.ok || identity.descriptor?.runtimeDigest !== selected.runtimeDigest)
      throw Error('Muse trusted-host runtime identity changed');
    const root = targetMode === 'isolated-worktree' ? worktree?.path : projectRoot;
    if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || root === '/')
      throw Error('Muse trusted-host workspace is invalid');
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root)
      throw Error('Muse trusted-host workspace is not canonical');
    if (targetMode === 'isolated-worktree') {
      const git = await lstat(path.join(root, '.git')).catch(() => null);
      if (!git?.isDirectory() || git.isSymbolicLink()) throw Error('Muse trusted-host worktree is invalid');
    } else if (targetMode === 'current-branch') {
      const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
      await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
    }
    const rootIdentity = `${info.dev}:${info.ino}`;
    const assertTargetCurrent = () => {
      if (closing) throw Error('Muse adapter is shutting down');
      if (targetMode === 'isolated-worktree' &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== 'function' ||
           writerScopeAuthority.isCurrent() !== true)) throw Error('ACP_WRITER_TARGET_AUTHORIZATION_CHANGED');
      let current;
      try { current = statSync(root); if (realpathSync(root) !== root) throw Error('moved'); }
      catch { throw Error('Muse trusted-host workspace changed'); }
      if (!current.isDirectory() || `${current.dev}:${current.ino}` !== rootIdentity)
        throw Error('Muse trusted-host workspace changed');
    };
    assertTargetCurrent();
    const pending = Promise.resolve().then(() => witnessLaunch(options.createTrustedHostTransport)({
      childId, projectRoot, worktree, targetMode, target, modelId: selection.modelId,
      effortId: selection.effortId, trustedHost, diagnostics,
      workspaceClaim: Object.freeze({ targetMode, root }), assertTargetCurrent }));
    pendingHostStarts.add(pending);
    let launched;
    try { launched = await pending; } finally { pendingHostStarts.delete(pending); }
    const transport = launched?.transport;
    if (!launched?.ok || launched.confined === true || launched.hostAccess?.runHostCommands !== true ||
        launched.hostAccess?.readHost !== true || launched.hostAccess?.writeHost !== true ||
        typeof transport?.reap !== 'function' || closing) {
      if (!closing && transport == null && isBeforeTransportRefusal(launched?.startupError))
        throw launched.startupError;
      if (typeof transport?.reap === 'function') await transport.reap({ allowEscalated: true }).catch(() => {});
      throw Error(`Muse trusted-host launch failed: ${launched?.reason ?? 'unconfirmed'}`);
    }
    return { transport, trustedHost: true, root, assertTargetCurrent,
      cleanup: () => transport.reap() };
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, projectRoot = null, targetMode, target, worktree,
    checkoutWriterProof = null, verifyCurrentCheckout = null, selection, onProgress, onOutputChunk, onPromptResponse,
    diagnostics = null, trustedHost = null, writerScopeAuthority = null, assignment = null }) {
    const hostMode = trustedHost !== null && trustedHost !== undefined;
    if (closing) throw Error('Muse adapter is shutting down');
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('Muse resume requires a prior sessionId');
    if (diagnostics !== null && (targetMode !== 'read-only' || typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_READ_ONLY_PROJECT_REQUIRED');
    if (!await drainPendingInstances()) throw new Error("Muse prior unbound cleanup is unproven");
    const direct = targetMode === "current-branch";
    const writable = targetMode === "isolated-worktree" || direct;
    const directValid = direct &&
      target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function';
    if ((!writable && (targetMode !== "read-only" || target !== "/workspace")) ||
        (writable && !directValid && (targetMode !== "isolated-worktree" || worktree?.lifecycleState !== "active" || worktree.path !== target || worktree.sourcePath !== projectRoot)) || sessions.has(childId))
      throw new Error("Muse child target or identity is invalid");
    let proof = await currentProof({ fresh: false });
    // Discovery can expire during an owner-authorized multi-model run. Refresh
    // it without changing the owner's selection; the exact checks below still
    // reject changed catalogs, runtimes, or unoffered selections.
    if (exactProof(proof) && cached &&
        cached.runtimeRevision === proof.runtimeRevision &&
        selection?.runtimeRevision === proof.runtimeRevision &&
        selection?.catalogRevision === cached.catalogRevision &&
        !freshObservedAt(cached.modelDiscovery.observedAt)) {
      await discoverModelOptions();
      proof = await currentProof({ fresh: true });
    }
    if (!exactProof(proof) || selection?.runtimeRevision !== proof.runtimeRevision ||
        selection?.catalogRevision !== proof.catalogRevision ||
        !proof.modelOptions?.some((model) => model.id === selection.modelId &&
          model.effortOptions.some((effort) => effort.id === selection.effortId))) {
      throw new Error("Muse runtime, owner selection, or catalog changed");
    }
    const instance = hostMode ? await createHostInstance({ childId, projectRoot, targetMode, target, worktree,
      checkoutWriterProof, verifyCurrentCheckout, selection, trustedHost, writerScopeAuthority, diagnostics }) :
      await witnessLaunch(options.createConfinedInstance)({ ...(projectRoot === null ? {} : { projectRoot }), target,
        modelId: selection.modelId, effortId: selection.effortId, targetMode, childId, priorChildId,
        ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(writable ? { worktree } : {}),
        ...(directValid ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        requestEffortId: selection.effortId });
    if (!instance?.transport || typeof instance.cleanup !== "function" ||
        (!hostMode && typeof instance.attestContainment !== "function")) {
      await cleanupUnbound(instance);
      throw new Error("Muse runtime did not supply an owned confined instance");
    }
    let core = null, session = null;
    // The stdio transport buffers sensitive stderr until a single observer is
    // installed. Observe from the start of createSession so the create window
    // (session/start, set_config_option) is classified even when creation fails.
    const createStderr = { stderrBytes: 0, stderrTail: Buffer.alloc(0) };
    let stderrSink = createStderr;
    // Hoisted so the failure path below can retire the assignment server.
    let sessionAssignment = null;
    const assignmentHolder = { retired: false };
    try {
      instance.transport.onSensitiveStderr?.((chunk) => {
        if (session?.cancelIntent) return;
        absorbStderr(stderrSink, chunk);
      });
    } catch { /* stderr capture is unavailable on this transport */ }
    try {
      const containment = hostMode ? null : await instance.attestContainment();
      if (!hostMode && (containment?.workspace !== (direct ? "current-checkout" : writable ? "isolated-writable" : projectRoot ? "project-readonly" : "empty-readonly") ||
          containment?.repositoryMounted !== (projectRoot != null) ||
          containment?.tools !== (writable ? "project-file-write-shell" : projectRoot ? "project-read" : "denied") ||
          writable && (containment.gitMetadataReadOnly !== true || (direct ? containment.checkoutPath : containment.clonePath) !== target) ||
          containment?.directNetwork !== "unavailable")) {
        throw new Error("Muse containment changed before session creation");
      }
      const updates = [];
      const failureCalls = [];
      let promptRequestId = null, remoteFailure = null;
      // Trusted-full-host assignment channel (token-gated host socket; OS
      // trust, not isolation). Registered by send interception before the
      // core exists, composed under the prompt-observing wrapper; retired
      // on release below. Confined instances never use this (the helper
      // refuses them), so the tool is unavailable there.
      let transport = instance.transport;
      if (hostMode && assignment) {
        const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
        const started = await startAdapterTrustedAssignment({ featureDir: options.featureDir,
          coreDir: path.join(options.featureDir, 'acp'),
          // This adapter's featureDir is the scripts tree (for acp/core.mjs),
          // so name the assignment client explicitly.
          clientPath: fileURLToPath(new URL('./host-assignment-mcp-client.mjs', import.meta.url)),
          assignment, launched: { transport, confined: false }, childId, targetMode,
          assertCurrent: () => { if (closing || assignmentHolder.retired) throw Error('Muse session retired'); } });
        if (started !== null) {
          sessionAssignment = started;
          transport = interceptAdapterTrustedAssignment(transport, started);
        }
      }
      // Observe only the exact prompt response, without changing core settlement
      // or exposing the raw RPC error to durable evidence.
      const observedTransport = {
        send(frame) {
          if (frame?.method === 'session/prompt') { promptRequestId = frame.id; remoteFailure = null; }
          if (hostMode && ['session/new', 'session/resume'].includes(frame?.method)) {
            frame = { ...frame, params: { ...frame.params, _meta: { ...frame.params?._meta,
              'codex-desktop/muse-selection': { modelId: selection.modelId, effortId: selection.effortId } } } };
          }
          return transport.send(frame);
        },
        onMessage(handler) {
          transport.onMessage(frame => {
            if (promptRequestId !== null && frame?.id === promptRequestId) {
              if (frame.error) remoteFailure = { code: frame.error.code, kind: frame.error.data?.kind,
                completion: frame.error.data?.completion, sessionRetained: frame.error.data?.sessionRetained,
                shape: failureShape(frame.error) };
              promptRequestId = null;
            }
            handler(frame);
          });
        },
        onClose: handler => transport.onClose(handler),
        close: reason => transport.close(reason),
      };
      const connectionId = `muse_${randomUUID().replaceAll("-", "")}`;
      core = new AcpControlCore({ transport: observedTransport, clock, connectionId, coreInstanceId: connectionId,
        ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
        hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close", "session.resume"],
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        promptRequestTimeoutMs: PROMPT_REQUEST_TIMEOUT_MS,
        promptIdleTimeoutMs: PROMPT_IDLE_TIMEOUT_MS,
        // Every tool call and update is its own evidence event, so the core's
        // 256-event default faulted long agentic turns and lost the session.
        // Muse itself bounds a turn at 4096 items of up to a few updates each.
        maxEventsPerJob: 16_384, compactDiagnosticEvents: true,
        onSessionUpdate(update, owner) {
          appendSessionUpdate(updates, { update, jobId: owner.jobId, at: new Date().toISOString() });
          recordToolFailureShape(failureCalls, update, owner);
          if (typeof onOutputChunk === "function" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
            return onOutputChunk(update.content.text, owner.jobId);
          }
          // A fixed title, as every other adapter uses: the agent's display
          // text carries tool arguments and exceeded the store's 120-character
          // progress bound, which refused the turn and lost the session.
          if (typeof onProgress === "function" && ["tool_call", "tool_call_update"].includes(update?.sessionUpdate))
            onProgress({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: "Agent tool call",
              status: typeof update.status === "string" && /^[a-z_]{1,32}$/.test(update.status) ? update.status : "observed",
              observedAt: new Date().toISOString() });
        },
      });
      await core.initialize();
      let job = resumeSessionId === null
        ? await core.createSession({ cwd: hostMode ? instance.root : "/workspace" })
        : await core.resumeSession({ sessionId: resumeSessionId, cwd: hostMode ? instance.root : "/workspace" });
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core });
      const model = exactOption(job, "model", selection.modelId);
      job = await core.setConfigOption(job.jobId, model.id, selection.modelId);
      const effort = exactOption(job, "thought_level", selection.effortId);
      job = await core.setConfigOption(job.jobId, effort.id, selection.effortId);
      if (!echoed(job, model.id, selection.modelId) || !echoed(job, effort.id, selection.effortId))
        throw new Error("Muse ACP did not echo the owner's model and effort");
      // A refresh may have finished while this session was starting. Other
      // models may change; this one and its runtime may not.
      if (cached?.runtimeRevision !== selection.runtimeRevision || !cached.modelOptions.some(entry =>
        entry.id === selection.modelId && entry.effortOptions.some(option => option.id === selection.effortId)))
        throw new Error("Muse runtime, owner selection, or catalog changed");
      session = { childId, core, instance, jobId: job.jobId, sessionId: job.sessionId, updates, failureCalls,
        assignment: sessionAssignment, assignmentHolder,
        museRequests: [], museCountedRows: new WeakSet(), museReasoningTokens: 0, museReasoningComplete: true, museCacheComplete: true,
        outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES,
        active: null, settled: null, cancelIntent: false, cleanupPending: null, cleaned: false,
        modelId: selection.modelId, effortId: selection.effortId, writable, direct, target, hostMode,
        currentCheckoutProof: direct ? checkoutWriterProof : null,
        selection: Object.freeze({ ...selection }), projectRoot, worktree,
        stderrTail: Buffer.alloc(0), stderrBytes: 0,
        remoteFailure: () => remoteFailure };
      sessions.set(childId, session);
      // Turn signals start clean; the create-window tail stays on createStderr
      // only long enough for a failure classification, then is dropped.
      stderrSink = session;
      clearStderrTail(session);
      createStderr.stderrTail?.fill(0);
      createStderr.stderrTail = Buffer.alloc(0);
      createStderr.stderrBytes = 0;
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId, provider: "meta", model: selection.modelId,
        observedModelId: selection.modelId, observedEffortId: selection.effortId,
        ...(hostMode ? { accessMode: 'trusted-full-host' } : {}),
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        observedConfigSource: "acp-session-config-echo", observedConfigAt: new Date().toISOString(),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      // Classify the create window before teardown erases it. Bounded shape
      // only: sizes, hash and a fixed token — never raw CLI stderr.
      const createSignals = stderrFailureShape(createStderr);
      if (createSignals) {
        const prior = error?.failure && typeof error.failure === "object" ? error.failure : {};
        error.failure = { ...prior, createStderr: createSignals };
        error.failureSignals = { ...(error.failureSignals && typeof error.failureSignals === "object"
          ? error.failureSignals : {}), stderr: createSignals };
      }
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
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Muse resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, assertPromptRouteNotPaused }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId || session.settled || session.cancelIntent)
      throw new Error("Muse child is not the exact idle session");
    const operation = (async () => {
      let cursor = null, usageEvidence = null;
      try {
            // Served proofs are fresh or at most 30s old; reuse the window instead of
        // re-verifying before every prompt. Revision gates below still compare
        // against this session's exact selection.
        const proof = await options.verifyRuntime();
        if (!exactProof(proof) || proof.runtimeRevision !== session.selection.runtimeRevision || session.cancelIntent) throw new Error("Muse role changed or child cancelled before prompt");
        if (session.hostMode) session.instance.assertTargetCurrent();
        if (session.writable && !session.hostMode) {
          const containment = await session.instance.attestContainment();
          if (containment.workspace !== (session.direct ? "current-checkout" : "isolated-writable") || containment.gitMetadataReadOnly !== true ||
              (session.direct ? containment.checkoutPath !== session.target : containment.clonePath !== session.worktree.path)) throw Error("Muse writer containment changed");
        }
        const observed = session.core.observe(jobId);
        if (!echoed(observed, "model", session.modelId) || !echoed(observed, "thought_level", session.promptEffort?.value ?? session.effortId))
          throw new Error("Muse model or effort changed before prompt");
        cursor = session.updates.length;
        if (typeof onLocalWrite === "function") session.instance.transport.onLocalWrite((event) => {
          Promise.resolve().then(() => onLocalWrite(event)).catch(() => {});
        });
        if (session.cancelIntent) throw Error("Muse child cancelled before prompt authorization");
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          if (session.cancelIntent) throw Error('Muse child cancelled before prompt authorization');
        }
        clearStderrTail(session);
        const providerBefore = providerSnapshot(session);
        if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
        session.failureCalls.length = 0;
        session.instance.authorizePrompt?.();
        session.active = session.core.prompt(jobId, text, { allowSilentCompact: text.trim() === "/compact", expectedEffort: session.promptEffort });
        const terminal = await session.active;
        // Capture before host revocation can stop trailing HTTP streams.
        const providerAfter = providerSnapshot(session);
        session.instance.revokeProvider?.();
        session.active = null;
        session.instance.transport.onLocalWrite(null);
        const updates = session.updates.slice(cursor).filter((entry) => entry.jobId === jobId);
        usageEvidence = museUsageEvidence(session, updates);
        const chunks = updates.filter(({ update }) => update?.sessionUpdate === "agent_message_chunk" &&
          update.content?.type === "text" && typeof update.content.text === "string").map(({ update }) => update.content.text);
        if (Buffer.byteLength(chunks.join("")) > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("Muse response exceeded its message bound");
        const messages = chunks.length ? [{ actor: "agent", text: chunks.join(""), messageId: `m_${randomUUID().replaceAll("-", "")}` }] : [];
        // Include RPC errors as well as failed tools and confined stderr.
        // The core retains settlement codes, not arbitrary provider text.
        const tail = session.stderrTail;
        const failureSignals = sanitizeAgentSignals({
          calls: session.failureCalls.filter(entry => entry.jobId === jobId).slice(0, FAILURE_SHAPE_LIMIT)
            .map(({ callId, kind, shape }) => ({ callId, kind, shape })),
          stderr: session.stderrBytes ? { bytes: session.stderrBytes, tailBytes: tail.length,
            sha256: tail.length ? createHash("sha256").update(tail).digest("hex") : null,
            classification: classifyFailureText(tail.toString("utf8")) } : null,
          ...(session.remoteFailure() ? { rpc: session.remoteFailure() } : {}),
          ...(providerBefore && providerAfter ? { provider: agentProviderTurnSignals(providerBefore, providerAfter) } : {}),
        });
        session.failureCalls.length = 0;
        clearStderrTail(session);
        const terminalSummary = { outcome: terminal?.outcome ?? null, completeness: terminal?.completeness ?? null,
          reason: terminal?.reason ?? null, stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
          ...(terminal?.failure ? { failure: terminal.failure } : {}),
 };
        if (terminal?.outcome === "SUCCEEDED" && terminal?.completeness === "COMPLETE" && terminal?.admissible === true) {
          const next = session.core.continueSession(jobId);
          session.jobId = next.jobId;
          const result = { turnComplete: true, sessionClosed: false, nextJobId: next.jobId, messages, terminalSummary, ...usageEvidence };
          session.updates.length = 0;
          return result;
        }
        // The agent answered with an error, refusal, limit or an acknowledged
        // deadline and its session is still consistent: keep the process and
        // let the owner's next message continue the same session.
        const remote = session.remoteFailure();
        const acknowledgedFailure = terminal?.reason !== 'REMOTE_ERROR' ||
          remote?.completion === 'failed' && remote?.sessionRetained === true;
        if (acknowledgedFailure && !session.cancelIntent && session.core.state === "READY" && typeof session.core.recoverSession === "function") {
          let recovered = null;
          try { recovered = session.core.recoverSession(jobId); } catch { recovered = null; }
          if (recovered) {
            session.jobId = recovered.jobId;
            session.updates.length = 0;
            return { turnComplete: false, sessionClosed: false, sessionRetained: true, nextJobId: recovered.jobId,
              messages, terminalSummary, failureSignals, ...usageEvidence };
          }
        }
        const cleanupComplete = await release(session);
        return { turnComplete: false, sessionClosed: cleanupComplete,
          cleanupComplete: cleanupComplete && !session.hostMode,
          ...(session.hostMode ? { hostCleanup: hostCleanup(cleanupComplete) } : {}),
          cancelled: cleanupComplete && terminal?.outcome === "CANCELLED" && terminal?.completeness === "COMPLETE" &&
            terminal?.reason === "CANCELLED_BY_PARENT",
          messages, terminalSummary, failureSignals, ...usageEvidence };
      } catch (error) {
        try {
          if (cursor !== null && error && typeof error === "object") {
            usageEvidence ??= museUsageEvidence(session, session.updates.slice(cursor).filter(entry => entry.jobId === jobId));
            const captured = usageEvidence.usageCaptured ?? {};
            const cost = usageEvidence.usageUsd === undefined ? null : { amount: usageEvidence.usageUsd,
              source: usageEvidence.usageSource, observedAt: usageEvidence.usageObservedAt };
            if (usageEvidence.usageCaptured || cost) error.usageCaptured = { ...captured, ...(cost ? { cost } : {}) };
          }
        } catch { /* Preserve the original prompt failure. */ }
        session.instance.transport.onLocalWrite(null);
        await release(session);
        throw error;
      }
    })();
    const settled = operation.then((result) => ({ cancelled: result.cancelled === true,
      reconciled: result.cleanupComplete === true && !session.hostMode,
      ...(result.hostCleanup ? { hostCleanup: result.hostCleanup } : {}) }),
      () => ({ cancelled: false, reconciled: false }));
    session.settled = settled;
    try { return await operation; }
    finally { if (session.settled === settled) session.settled = null; }
  }

  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId)
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    session.cancelIntent = true;
    session.instance.revokeProvider?.();
    if (!session.settled) {
      const cleanupComplete = await release(session);
      return { cancelled: cleanupComplete, reconciled: cleanupComplete && !session.hostMode, jobId, descendants: [],
        ...(session.hostMode ? { hostCleanup: hostCleanup(cleanupComplete) } : {}) };
    }
    if (session.active) { try { session.core.cancel(jobId); } catch {} }
    let timer;
    const result = await Promise.race([session.settled,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ cancelled: false, reconciled: false }), 30_000); })]);
    clearTimeout(timer);
    return { ...result, jobId, descendants: [] };
  }

  async function shutdown() {
    closing = true;
    await Promise.allSettled([...pendingHostStarts]);
    const children = [...sessions.values()];
    const childIds = children.map((session) => session.childId);
    for (const session of children) {
      session.cancelIntent = true;
      if (session.active) { try { session.core.cancel(session.jobId); } catch {} }
    }
    for (const session of children) {
      if (session.settled) {
        let timer;
        await Promise.race([session.settled, new Promise((resolve) => { timer = setTimeout(resolve, 30_000); })]);
        clearTimeout(timer);
      }
      for (let attempt = 0; attempt < 3 && !session.cleaned; attempt += 1) await release(session);
    }
    for (let attempt = 0; attempt < 3 && pendingInstances.size > 0; attempt += 1) await drainPendingInstances();
    let runtimeResult = null;
    try { runtimeResult = await options.shutdownRuntime(); } catch {}
    for (const session of [...sessions.values()]) await release(session);
    await drainPendingInstances();
    const confirmedEmpty = runtimeResult?.confirmedEmpty === true && sessions.size === 0 && pendingInstances.size === 0;
    return { confirmedEmpty, cleanedChildIds: childIds.filter((id) => !sessions.has(id)),
      remainingChildIds: [...sessions.keys()], pendingInstances: pendingInstances.size,
      runtimeConfirmedEmpty: runtimeResult?.confirmedEmpty === true,
      remainingRuntimeInstances: runtimeResult?.remainingOwnedInstances ?? null };
  }

  // The token counts and request rate this child's own session has measured so far.
  //
  // The settled tier records the rate only when the turn ends, so a turn that
  // runs for minutes would leave the panel with nothing to show for the whole
  // time. The live lane needs the rate while the turn is still running, and it
  // is the same measurement the settled tier reports, so the host validates it
  // the same way. A session that has measured no request reports nothing
  // rather than a zero rate.
  function liveUsage({ childId } = {}) {
    const session = sessions.get(childId);
    if (!session) return null;
    // The rows the session has already folded into its own measurement are
    // counted once, and the rows of the turn that is still running are added
    // to it, so the live rate is the same measurement the settled tier will
    // report for this session.
    const pending = (session.updates ?? []).filter(row => !session.museCountedRows.has(row));
    const rate = summarizeRequestRates([...session.museRequests, ...museRequestMeasurements(pending)]);
    const rows = museUsageRows(pending);
    const snapshot = rows.length ? museTokenSnapshot(session, rows) : null;
    if (!rate && !snapshot?.hasTokens) return null;
    return { ...(rate ? { speed: { ...rate, source: 'agent-session', method: MUSE_SPEED_METHOD,
      observedAt: new Date().toISOString() } } : {}),
    ...(snapshot?.hasTokens ? { tokens: snapshot.tokens } : {}) };
  }

  return Object.freeze({ kind: "muse", label: "Muse", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    trustedHost: hostCapable,
    trustedHostTargetModes: Object.freeze(hostCapable ? ['read-only', 'isolated-worktree', 'current-branch'] : []),
    readOnlyRole: { roleId: "muse-readonly-contributor" },
    worktreeRole: { roleId: "muse-worktree-contributor" },
    readinessCheck, discoverModelOptions, resolveTarget, createSession, resumeSession: witnessResume(resumeSession), sendMessage, setSessionEffort, cancel, shutdown,
    liveUsage,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.selection.runtimeRevision,
        installed: (await options.verifyRuntime())?.runtimeRevision ?? null } : null;
    },
    hasLiveChild: (childId) => sessions.has(childId) });
}

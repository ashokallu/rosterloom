// ACP lifecycle for the existing Desktop-owned vibe-acp server.

import { validAcpMemoryToolArgs } from './host-memory-access.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { lstat, realpath, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  VIBE_ACP_CLI_VERSION, VIBE_CATALOG_MAX_AGE_MS, diffVibeCatalog, normalizeVibeCatalog, vibeCatalogFingerprint, vibeModelFingerprint,
  vibeModelOptions,
} from './host-vibe-catalog.mjs';
import { assertVibeSessionSelection, configureVibeSession, observeVibeSessionAccount, vibePermissionOptionId,
  vibePermissionPolicy } from './host-vibe-acp-session.mjs';
import { VIBE_READ_ONLY_TARGET, VIBE_TRUSTED_TARGET_MODES } from './host-vibe-trusted.mjs';
import { vibeCredentialAccountBinding } from './host-vibe-credential.mjs';
import { beforeTransportRefusal, isBeforeTransportRefusal, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { VIBE_SPEED_METHOD, summarizeRequestRates } from './host-usage-tokens.mjs';

const HASH = /^[a-f0-9]{64}$/u;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_MODELS = 512;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const READ_ROLE = 'vibe-readonly-contributor';
const VIBE_HOST_DIAGNOSTICS_TOOLS = new Set([
  'codex-project-tools_host_diagnostics',
  'mcp_codex_project_tools.host_diagnostics',
]);
const VIBE_RESEARCH_TOOLS = new Set([
  'codex-project-tools_shell', 'codex-project-tools_web_search',
  'mcp_codex_project_tools.shell', 'mcp_codex_project_tools.web_search',
]);
const VIBE_MEMORY_TOOLS = new Map([
  ['codex-project-tools_memory_search', 'memory_search'], ['mcp_codex_project_tools.memory_search', 'memory_search'],
  ['codex-project-tools_memory_read', 'memory_read'], ['mcp_codex_project_tools.memory_read', 'memory_read'],
]);
const VIBE_BROWSER_TOOLS = new Set([
  'codex-project-tools_browser',
  'mcp_codex_project_tools.browser',
]);
const DISCOVERY_REASONS = new Set(['VIBE_RUNTIME_UNAVAILABLE', 'VIBE_CATALOG_UNAVAILABLE',
  'VIBE_CATALOG_INVALID', 'VIBE_CATALOG_CLOCK_INVALID', 'VIBE_CATALOG_CHANGED',
  'VIBE_CATALOG_ACCOUNT_MISMATCH', 'VIBE_CATALOG_SESSION_UNAVAILABLE', 'VIBE_CREDENTIAL_BINDING_CHANGED',
  'VIBE_ACCOUNT_OBSERVER_UNAVAILABLE', 'VIBE_ACCOUNT_BINDING_MISMATCH', 'VIBE_TRUSTED_HOST_UNAVAILABLE',
  'VIBE_TRUSTED_LAUNCH_REFUSED', 'VIBE_REPOSITORY_CONFIG_PRESENT', 'VIBE_CREDENTIAL_NOT_CONFIGURED',
  'VIBE_CREDENTIAL_OIDC_UNSUPPORTED', 'VIBE_CREDENTIAL_HELPER_UNAVAILABLE', 'VIBE_TARGET_MODE_UNSUPPORTED',
  'VIBE_CONFINEMENT_UNVERIFIED', 'VIBE_ADAPTER_CLOSING', 'VIBE_MODELS_UNAVAILABLE',
  'VIBE_DISCOVERY_CLEANUP_UNCONFIRMED', 'VIBE_MODE_ECHO_MISMATCH', 'VIBE_MODE_NOT_ADVERTISED',
  'VIBE_SESSION_ID_MISMATCH', 'VIBE_MODEL_ECHO_MISMATCH', 'VIBE_SELECTION_ECHO_MISMATCH']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const boundedText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256 &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const safeReason = error => DISCOVERY_REASONS.has(error?.message) ? error.message : 'VIBE_DISCOVERY_UNAVAILABLE';

function monotonicTick() {
  try {
    const value = process.hrtime.bigint();
    if (typeof value === 'bigint' && value >= 0n) return value;
  } catch {}
  throw Error('VIBE_CATALOG_CLOCK_INVALID');
}

function proofIdentity(proof) {
  return [proof.runtimeDigest, proof.accountBindingDigest, proof.runtimeRevision];
}

function validProof(proof) {
  return proof?.eligible === true && proof.confinementVerified === true &&
    typeof proof.cliVersion === 'string' && proof.cliVersion.length > 0 &&
    [proof.runtimeDigest, proof.accountBindingDigest, proof.runtimeRevision]
      .every(value => typeof value === 'string' && HASH.test(value));
}

function terminalSummary(terminal) {
  return { outcome: terminal?.outcome ?? null, completeness: terminal?.completeness ?? null,
    reason: terminal?.reason ?? null, stopReason: terminal?.stopReason ?? null,
    cleanup: terminal?.cleanup ?? null, ...(terminal?.failure ? { failure: terminal.failure } : {}) };
}

function ownerMcpToolName(name, ownerMcpServers) {
  if (!Array.isArray(ownerMcpServers) || typeof name !== 'string' || name.length === 0 || name.length > 256) {
    return false;
  }
  return ownerMcpServers.some((server) => {
    if (typeof server !== 'string' || server.length === 0 || server === 'codex-project-tools') return false;
    const normalized = server.replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
      .replaceAll('-', '_').toLowerCase();
    for (const prefix of new Set([server, server.replaceAll('-', '_'), normalized])) {
      if (name.startsWith(`mcp_${prefix}.`) || name.startsWith(`mcp__${prefix}__`) ||
          name.startsWith(`${prefix}_`)) return name.length > prefix.length + 1;
    }
    return false;
  });
}

// Vibe asks permission by call id only. Rejoin that id to the observed managed
// MCP tool to its managed project server. The server itself enforces the
// workspace mode and the owner's selected diagnostics categories. Owner MCP
// names are accepted only when the host transport advertises that exact server.
export function vibeProjectToolPermission({ permission, job, updates, approved,
  allowResearch = false, allowDiagnostics = true, allowBrowser = false, ownerMcpServers = null } = {}) {
  if (permission?._meta != null || permission?.sessionId !== job?.sessionId ||
      job?.stopIntent !== 'NONE' || !permission.toolCall || !Array.isArray(permission.options) ||
      !Array.isArray(updates) ||
      Object.keys(permission.toolCall).some(key => key !== 'toolCallId')) return null;
  const id = permission.toolCall.toolCallId;
  if (!boundedText(id) || !(approved instanceof Set) || approved.has(id)) return null;
  const matching = updates.filter(row => row.jobId === job.jobId && row.update?.toolCallId === id);
  if (!matching.length) return null;
  const call = Object.assign({}, ...matching.map(row => row.update));
  const name = call._meta?.tool_name;
  const managed = allowDiagnostics && VIBE_HOST_DIAGNOSTICS_TOOLS.has(name) ||
    allowResearch && (VIBE_RESEARCH_TOOLS.has(name) ||
      validAcpMemoryToolArgs(VIBE_MEMORY_TOOLS.get(name), call.rawInput)) ||
    allowBrowser === true && VIBE_BROWSER_TOOLS.has(name);
  if (call.kind !== 'other' || !['pending', 'in_progress'].includes(call.status) ||
      !(managed || ownerMcpToolName(name, ownerMcpServers)) ||
      call._meta?.effect_kind !== 'tool' ||
      !call.rawInput || typeof call.rawInput !== 'object' || Array.isArray(call.rawInput)) return null;
  const once = permission.options.filter(option => option.kind === 'allow_once');
  if (once.length !== 1) return null;
  approved.add(id);
  return once[0].optionId;
}

export async function createVibeAdapter({ featureDir, coreDir = path.join(featureDir, 'acp'), runtime, trustedRuntime = null,
  clock = performance } = {}) {
  if (typeof featureDir !== 'string' || !path.isAbsolute(featureDir) ||
      typeof coreDir !== 'string' || !path.isAbsolute(coreDir) ||
      typeof clock?.now !== 'function' ||
      !runtime || ['verifyRuntime', 'readCatalog', 'observeSessionCatalog', 'confirmSessionAccount',
        'createConfinedTransport', 'shutdown']
        .some(name => typeof runtime[name] !== 'function')) throw TypeError('VIBE_RUNTIME_INTERFACE_REQUIRED');
  // This check must be provider-free. A production runtime owns the signature,
  // closure and confinement checks; the adapter only keeps their exact result.
  const initial = await runtime.verifyRuntime({ fresh: true });
  if (!validProof(initial)) throw Error('VIBE_RUNTIME_UNAVAILABLE');
  let initialIdentity = proofIdentity(initial);
  const { AcpControlCore, appendSessionUpdate } = await import(pathToFileURL(path.join(coreDir, 'core.mjs')).href);
  const sessions = new Map(), pendingChildren = new Set(), pendingLaunches = new Set(), transports = new Set();
  let catalog = null, discoveryPending = null, closing = false, unownedLaunches = 0;
  // The trusted-host route takes the host's ordinary selection and revalidates it
  // against the confined catalog above. It keeps only its own transports.
  const trustedCapable = trustedRuntime !== null && trustedRuntime.available === true;
  const trustedTransports = new Set();

  // Reuse the runtime's short-lived observation between launch steps; the
  // launcher and the prompt boundary still request fresh verification.
  async function proof({ fresh = true } = {}) {
    const value = await runtime.verifyRuntime({ fresh });
    if (!validProof(value)) {
      throw Error('VIBE_RUNTIME_UNAVAILABLE');
    }
    const identity = proofIdentity(value);
    if (identity.some((part, index) => part !== initialIdentity[index])) {
      initialIdentity = identity;
      catalog = null;
    }
    return value;
  }

  async function catalogSnapshot(current) {
    const observed = await runtime.readCatalog();
    const timestamp = typeof observed?.observedAt === 'string' ? Date.parse(observed.observedAt) : NaN;
    const now = Date.now();
    const age = now - timestamp;
    if (observed?.schema !== 1 || observed.source !== 'vibe-account-catalog' ||
        observed.runtimeDigest !== current.runtimeDigest || observed.accountBindingDigest !== current.accountBindingDigest ||
        !Number.isSafeInteger(now) || !Number.isSafeInteger(timestamp) || age < 0 || age >= VIBE_CATALOG_MAX_AGE_MS ||
        !Array.isArray(observed.payload?.models) || observed.payload.models.length > MAX_CATALOG_MODELS) {
      throw Error('VIBE_CATALOG_UNAVAILABLE');
    }
    let serialized, payload;
    try {
      serialized = JSON.stringify(observed.payload);
      if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > MAX_CATALOG_BYTES) throw Error();
      payload = JSON.parse(serialized);
    } catch { throw Error('VIBE_CATALOG_INVALID'); }
    const { models } = normalizeVibeCatalog(payload, current.effortCapabilities);
    if (models.some(model => !boundedText(model.id) || !boundedText(model.label) ||
        model.aliases.length > 128 || model.aliases.some(alias => !boundedText(alias)) ||
        model.advertisedLevels.length > 32)) throw Error('VIBE_CATALOG_INVALID');
    try { diffVibeCatalog([], models); } catch { throw Error('VIBE_CATALOG_INVALID'); }
    const identity = digest(['vibe-account-catalog-v2', ...proofIdentity(current),
      vibeCatalogFingerprint(models), digest(['vibe-catalog-payload-v1', serialized])]);
    const modelIdentity = slug => digest(['vibe-account-model-v1', ...proofIdentity(current),
      vibeModelFingerprint({ models, payload, slug })]);
    return { models, identity, modelIdentity, observedAt: observed.observedAt, age };
  }

  async function currentCatalog({ fresh = true } = {}) {
    const current = await proof({ fresh });
    const observed = await catalogSnapshot(current);
    const tick = monotonicTick();
    // This is a process-local elapsed-time bound. It is not a durable,
    // suspend-aware clock or proof of the catalog's host provenance.
    if (!catalog || tick < catalog.issuedTick ||
        tick - catalog.issuedTick >= catalog.remainingNs) throw Error('VIBE_SELECTION_STALE');
    // Offer only the discovered models whose own entry is unchanged. A change to
    // another entry retires that model, not the whole catalog.
    const modelOptions = catalog.identity === observed.identity ? catalog.modelOptions
      : catalog.modelOptions.filter(model => catalog.modelIdentities.get(model.id) === observed.modelIdentity(model.id));
    if (!modelOptions.length) throw Error('VIBE_SELECTION_STALE');
    const revision = modelOptions.length === catalog.modelOptions.length ? catalog.revision
      : digest(['vibe-selection-remaining-v1', catalog.revision, modelOptions.map(model => model.id)]);
    return { current, observed, modelOptions, revision };
  }

  const offersSelection = ({ modelOptions }, selected) => modelOptions.some(model => model.id === selected.modelId &&
    model.effortOptions.some(effort => effort.id === selected.effortId));

  async function reapTransport(transport) {
    try {
      const cleanup = await transport.reap({ allowEscalated: true });
      if (cleanup?.status === 'CONFIRMED_EMPTY' && (cleanup.runRootRemoved === true || trustedTransports.has(transport))) {
        transports.delete(transport);
        trustedTransports.delete(transport);
      }
      return cleanup;
    } catch { return { status: 'UNCONFIRMED', runRootRemoved: false }; }
  }

  async function launch(options) {
    if (closing) throw Error('VIBE_ADAPTER_CLOSING');
    const pending = Promise.resolve().then(() => {
      if (closing) throw Error('VIBE_ADAPTER_CLOSING');
      return witnessLaunch(() => runtime.createConfinedTransport(options))();
    });
    pendingLaunches.add(pending);
    let launched;
    try { launched = await pending; } finally { pendingLaunches.delete(pending); }
    const transport = launched?.transport;
    if (typeof transport?.reap === 'function') transports.add(transport);
    else unownedLaunches += 1;
    const mountVerified = options.targetMode === 'isolated-worktree'
      ? launched?.isolatedWorktreeMountVerified === true : launched?.readOnlyMountVerified === true;
    if (closing || launched?.confined !== true || !mountVerified ||
        typeof transport?.reap !== 'function') {
      if (typeof transport?.reap === 'function') await reapTransport(transport);
      throw Error(closing ? 'VIBE_ADAPTER_CLOSING' : 'VIBE_CONFINEMENT_UNVERIFIED');
    }
    return launched;
  }

  function makeCore(transport, onSessionUpdate, onUnexpectedOutput = null, permissionDecision = null, onPromptResponse = null) {
    const connectionId = `vibe_${randomUUID().replaceAll('-', '')}`;
    const core = new AcpControlCore({ transport, connectionId, coreInstanceId: connectionId,
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume', 'session.load'],
      sessionReadExtensions: ['_identity/read', '_account/read'],
      requireTextResponse: true, requestTimeoutMs: 30_000, promptRequestTimeoutMs: null,
      promptIdleTimeoutMs: null, promptToolIdleTimeoutMs: null, maxEventsPerJob: 4096, compactDiagnosticEvents: true,
      clock: { schedule: setTimeout, cancel: clearTimeout }, ...(onSessionUpdate ? { onSessionUpdate } : {}),
      ...(typeof onPromptResponse === 'function' ? { onPromptResponse } : {}),
      ...(permissionDecision ? { permissionDecision } : {}),
      ...(typeof onUnexpectedOutput === 'function' ? { onUnexpectedOutput } : {}) });
    return { core, connectionId };
  }

  async function release(session) {
    if (session.releasing) return session.releasing;
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    const operation = (async () => {
      if (!session.coreStopped) {
        if (session.jobId) {
          try { session.wireReleased = (await session.core.release(session.jobId)).released === true; }
          catch (error) { session.releaseFault = typeof error?.code === 'string' ? error.code : 'RELEASE_FAILED'; }
        } else session.wireReleased = true;
        try { session.core.shutdown(); } catch {}
        session.coreStopped = true;
      }
      const cleanup = await reapTransport(session.transport);
      // A trusted session's transport reports group emptiness without a run root, and
      // reapTransport may already have dropped it from the trusted set: the session's own flag decides.
      const reconciled = cleanup?.status === 'CONFIRMED_EMPTY' &&
        (cleanup.runRootRemoved === true || session.trusted === true);
      if (reconciled && session.childId && sessions.get(session.childId) === session) sessions.delete(session.childId);
      return { reconciled, cleanupComplete: reconciled && session.wireReleased === true, cleanup,
        wireReleased: session.wireReleased === true, releaseFault: session.releaseFault ?? null };
    })();
    session.releasing = operation;
    try { return await operation; } finally { if (session.releasing === operation) session.releasing = null; }
  }

  async function discoverModelOptions() {
    if (closing) return { refreshed: false, reason: 'VIBE_ADAPTER_CLOSING' };
    if (discoveryPending) return discoveryPending;
    const operation = (async () => {
      let session, launched;
      try {
        const initial = await proof({ fresh: false });
        launched = await launch({ discovery: true, targetMode: 'read-only', target: '/workspace' });
        const launchedProof = await proof({ fresh: false });
        if (proofIdentity(launchedProof).some((part, index) => part !== proofIdentity(initial)[index]))
          throw Error('VIBE_RUNTIME_UNAVAILABLE');
        const built = makeCore(launched.transport);
        session = { ...built, transport: launched.transport, jobId: null };
        await session.core.initialize();
        const job = await session.core.createSession({ cwd: '/workspace' });
        session.jobId = job.jobId;
        await runtime.confirmSessionAccount({ transport: session.transport, core: session.core, jobId: job.jobId });
        await runtime.observeSessionCatalog({ transport: session.transport });
        const observed = await catalogSnapshot(initial);
        const modelOptions = vibeModelOptions(observed.models).filter(model => model.available).map(model => ({
          id: model.id, label: model.label,
          effortOptions: model.effortOptions.map(effort => ({ id: effort.id, label: effort.label })),
        }));
        if (!modelOptions.length) throw Error('VIBE_MODELS_UNAVAILABLE');
        await runtime.observeSessionCatalog({ transport: session.transport });
        const current = await proof({ fresh: false }), latest = await catalogSnapshot(current);
        if (closing || latest.identity !== observed.identity) throw Error('VIBE_CATALOG_CHANGED');
        const issuedTick = monotonicTick();
        const remainingNs = BigInt(VIBE_CATALOG_MAX_AGE_MS - latest.age) * 1_000_000n;
        const done = await release(session); session = null;
        if (!done.cleanupComplete) throw Error('VIBE_DISCOVERY_CLEANUP_UNCONFIRMED');
        const finalProof = await proof({ fresh: false }), finalSnapshot = await catalogSnapshot(finalProof);
        const finalTick = monotonicTick();
        if (closing || finalSnapshot.identity !== observed.identity || finalTick < issuedTick ||
            finalTick - issuedTick >= remainingNs) throw Error('VIBE_CATALOG_CHANGED');
        const modelIdentities = new Map(modelOptions.map(model => [model.id, observed.modelIdentity(model.id)]));
        catalog = { identity: observed.identity, modelOptions, modelIdentities, observedAt: finalSnapshot.observedAt,
          issuedTick, remainingNs, revision: digest(['vibe-selection-v2', modelOptions, [...modelIdentities]]) };
        return { refreshed: true };
      } catch (error) {
        catalog = null;
        if (session) await release(session);
        else if (launched) await reapTransport(launched.transport);
        return { refreshed: false, reason: safeReason(error) };
      }
    })();
    discoveryPending = operation;
    try { return await operation; } finally { if (discoveryPending === operation) discoveryPending = null; }
  }

  async function readinessCheck(context) {
    let runtimeProof, current, offered;
    try {
      if (!closing) {
        runtimeProof = await proof({ fresh: context?.fresh === true });
        if (catalog) {
          offered = await currentCatalog({ fresh: false });
          current = offered.current;
        }
      }
    } catch {}
    return { eligible: Boolean(current),
      status: current ? 'ready' : runtimeProof ? 'model-discovery-required' : 'not-ready',
      reason: current ? null : runtimeProof ? 'Refresh Mistral Vibe models for this account'
        : 'Vibe runtime or account is unavailable',
      expectedVersion: VIBE_ACP_CLI_VERSION, installedVersion: runtimeProof?.cliVersion ?? null,
      expectedCliVersion: VIBE_ACP_CLI_VERSION, installedCliVersion: runtimeProof?.cliVersion ?? null,
      runtimeIdentityVerified: Boolean(runtimeProof), confinementVerified: Boolean(runtimeProof),
      runtimeRevision: runtimeProof?.runtimeRevision ?? null, catalogRevision: current ? offered.revision : null,
      modelOptions: current ? structuredClone(offered.modelOptions) : [],
      // One digest per offered model binds its own entry to this account and
      // runtime, so the host can tell a change to it from changes to others.
      modelIdentities: current ? Object.fromEntries(offered.modelOptions.map(({ id }) =>
        [id, offered.observed.modelIdentity(id)])) : {},
      modelDiscovery: current ? { source: 'acp-session-config', observedAt: catalog.observedAt } : null };
  }

  async function resolveTarget({ targetMode } = {}) {
    if (!['read-only', 'isolated-worktree'].includes(targetMode)) throw Error('VIBE_TARGET_MODE_UNSUPPORTED');
    return { target: '/workspace' };
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, parentTaskId, projectRoot = null, targetMode, target, worktree = null, selection,
    onOutputChunk, onUnexpectedOutput, onProgress, onPromptResponse, diagnostics = null } = {}) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('Vibe resume requires a prior sessionId');
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot))) {
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    }
    const writable = targetMode === 'isolated-worktree' && worktree?.lifecycleState === 'active' &&
      typeof target === 'string' && path.isAbsolute(target) && target === worktree.path;
    if (!(targetMode === 'read-only' && target === '/workspace') && !writable) {
      throw Error('VIBE_TARGET_MODE_UNSUPPORTED');
    }
    if (closing || !boundedText(childId) || !boundedText(parentTaskId) || sessions.has(childId) || pendingChildren.has(childId)) {
      throw Error('VIBE_CHILD_UNAVAILABLE');
    }
    const selected = Object.freeze({ modelId: selection?.modelId, effortId: selection?.effortId,
      catalogRevision: selection?.catalogRevision, runtimeRevision: selection?.runtimeRevision,
      toolNetworkDisabled: selection?.toolNetworkDisabled === true });
    pendingChildren.add(childId);
    let session, launched;
    try {
      const available = await currentCatalog({ fresh: false }), { current, observed } = available;
      if (selected.catalogRevision !== available.revision || selected.runtimeRevision !== current.runtimeRevision ||
          !offersSelection(available, selected)) throw Error('VIBE_SELECTION_STALE');
      const modelIdentity = observed.modelIdentity(selected.modelId);
      launched = await launch({ childId, ...(priorChildId ? { priorChildId } : {}), parentTaskId, projectRoot, targetMode, target, worktree,
        modelId: selected.modelId, effortId: selected.effortId,
        runtimeRevision: selected.runtimeRevision, catalogRevision: selected.catalogRevision, selection: selected,
        ...(diagnostics === null ? {} : { diagnostics }) });
      const launchedProof = await proof({ fresh: false });
      if (proofIdentity(launchedProof).some((part, index) => part !== proofIdentity(current)[index]))
        throw Error('VIBE_RUNTIME_UNAVAILABLE');
      const updates = [], outputWrites = [];
      const permissionPolicy = writable ? vibePermissionPolicy({ targetMode }) : null;
      const projectToolApprovals = new Set();
      const built = makeCore(launched.transport, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
            typeof onOutputChunk === 'function') {
          const write = Promise.resolve().then(() => onOutputChunk(update.content.text, owner.jobId));
          outputWrites.push(write);
          return write;
        }
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
          onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: update.title ?? 'Vibe tool call',
            status: update.status ?? 'observed', observedAt: new Date().toISOString() });
        }
      }, onUnexpectedOutput, projectRoot !== null ? (permission, job) =>
        vibeProjectToolPermission({ permission, job, updates, approved: projectToolApprovals,
          allowResearch: true, allowDiagnostics: diagnostics !== null,
          allowBrowser: launched.transport.projectToolsBrowserEnabled === true,
          ownerMcpServers: launched.transport.ownerMcpServers ?? null }) ??
        (permissionPolicy ? vibePermissionOptionId({ policy: permissionPolicy, options: permission.options }) : null)
        : permissionPolicy ? permission => vibePermissionOptionId({ policy: permissionPolicy, options: permission.options }) : null, onPromptResponse);
      session = { ...built, childId, transport: launched.transport, jobId: null, updates, outputWrites,
        cancelIntent: false, turn: null, prompt: null, modelIdentity,
        lastCompletionTokens: 0, turnRates: [] };
      const initialized = await session.core.initialize();
      const effective = initialized?.capabilities instanceof Set ? initialized.capabilities : new Set(Array.isArray(initialized?.capabilities) ? initialized.capabilities : []);
      let job;
      if (resumeSessionId === null) {
        job = await session.core.createSession({ cwd: '/workspace' });
      } else if (effective.has('session.resume')) {
        job = await session.core.resumeSession({ sessionId: resumeSessionId, cwd: '/workspace' });
      } else if (effective.has('session.load')) {
        // Vibe (upstream) advertises session/load but not session/resume,
        // like Pi: reconnect via load, which replays history and is the only
        // persisted-path this agent offers. The host store stays authoritative.
        job = await session.core.loadSession({ sessionId: resumeSessionId, cwd: '/workspace' });
      } else {
        throw Object.assign(new Error('Vibe resume is not supported by this agent'), { code: 'resume_not_supported' });
      }
      session.jobId = job.jobId;
      await runtime.confirmSessionAccount({ transport: session.transport, core: session.core, jobId: job.jobId });
      await runtime.observeSessionCatalog({ transport: session.transport });
      const launchedCatalog = await catalogSnapshot(await proof({ fresh: false }));
      if (closing || launchedCatalog.modelIdentity(selected.modelId) !== modelIdentity) throw Error('VIBE_CATALOG_CHANGED');
      const configured = await configureVibeSession({ core: session.core, jobId: job.jobId, targetMode,
        slug: selected.modelId, effortId: selected.effortId, models: observed.models });
      await runtime.observeSessionCatalog({ transport: session.transport });
      const latest = await currentCatalog({ fresh: false });
      if (closing || latest.observed.modelIdentity(selected.modelId) !== modelIdentity || !offersSelection(latest, selected)) {
        throw Error('VIBE_SELECTION_STALE');
      }
      Object.assign(session, { sessionId: job.sessionId, expected: configured.expected, selection: selected });
      sessions.set(childId, session);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId,
        provider: 'mistral-vibe', model: selected.modelId, observedModelId: selected.modelId,
        observedEffortId: selected.effortId, observedConfigSource: 'acp-session-config-echo',
        observedConfigAt: new Date().toISOString(),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      if (session) await release(session);
      else if (launched) await reapTransport(launched.transport);
      throw error;
    } finally { pendingChildren.delete(childId); }
  }

  async function createSession(options) {
    if (options?.trustedHost) return openTrustedSession({ ...options, sessionId: null });
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('Vibe resume requires a prior sessionId');
    if (options.trustedHost) return openTrustedSession({ ...options, sessionId: options.sessionId });
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, assertPromptRouteNotPaused } = {}) {
    const session = sessions.get(childId);
    if (closing || !session || session.sessionId !== sessionId || session.jobId !== jobId || session.turn || session.cancelIntent) {
      throw Error('VIBE_CHILD_UNAVAILABLE');
    }
    const operation = (async () => {
      try {
        if (session.trusted === true) await trustedSessionCurrent(session);
        else {
          const latest = await currentCatalog();
          if (latest.observed.modelIdentity(session.selection.modelId) !== session.modelIdentity ||
              !offersSelection(latest, session.selection) ||
              latest.current.runtimeRevision !== session.selection.runtimeRevision ||
              session.cancelIntent || closing) throw Error('VIBE_SELECTION_STALE');
        }
        assertVibeSessionSelection({ core: session.core, jobId, expected: session.expected });
        const writes = [];
        session.transport.onLocalWrite?.(event => {
          if (event.method === 'session/prompt' && typeof onLocalWrite === 'function') {
            writes.push(Promise.resolve().then(() => onLocalWrite(event)));
          }
        });
        await assertPromptRouteNotPaused?.();
        if (session.cancelIntent || closing) throw Error('VIBE_CHILD_UNAVAILABLE');
        const promptStarted = clock.now();
        session.prompt = session.core.prompt(jobId, text, { allowSilentCompact: true });
        const terminal = await session.prompt;
        const promptDurationMs = clock.now() - promptStarted;
        session.prompt = null;
        session.transport.onLocalWrite?.(null);
        await Promise.all(writes);
        const outputResults = await Promise.allSettled(session.outputWrites);
        const outputFailure = outputResults.find(result => result.status === 'rejected');
        if (outputFailure) throw outputFailure.reason;
        let bytes = 0;
        const chunks = [];
        for (const row of session.updates) {
          if (row.jobId !== jobId || row.update?.sessionUpdate !== 'agent_message_chunk' || row.update.content?.type !== 'text') continue;
          bytes += Buffer.byteLength(row.update.content.text ?? '');
          if (bytes > MAX_OUTPUT_BYTES) throw Error('VIBE_OUTPUT_LIMIT');
          chunks.push(row.update.content.text);
        }
        const messages = chunks.length ? [{ actor: 'agent', text: chunks.join(''),
          messageId: `m_${randomUUID().replaceAll('-', '')}` }] : [];
        // Vibe 3.0.4 reports cumulative session counts in the ACP update's
        // metadata. Its prompt count includes cache reads; its dollar value is
        // calculated from the model's price table, so it is an estimate.
        const usageObservation = session.updates.filter(row => row.jobId === jobId &&
          row.update?.sessionUpdate === 'usage_update').at(-1);
        const usage = usageObservation?.update, meta = usage?._meta;
        const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
        const prompt = count(meta?.promptTokens), cached = count(meta?.cachedTokens), output = count(meta?.completionTokens);
        const input = prompt !== null && cached !== null && cached <= prompt ? prompt - cached : null;
        const tokens = { inputTokens: input, outputTokens: output, cacheReadTokens: cached,
          source: 'acp-usage-update', observedAt: usageObservation?.observedAt ?? null };
        // Vibe's count is cumulative. Measure the delta over this whole ACP
        // turn, which may contain several model calls and tool execution. This
        // is an estimated turn throughput, not a provider request or decode rate.
        const previousOutput = session.lastCompletionTokens;
        session.lastCompletionTokens = output;
        let speed = null;
        if (terminal?.outcome === 'SUCCEEDED' && previousOutput !== null && output !== null &&
            output > previousOutput && Number.isFinite(promptDurationMs) && promptDurationMs > 0 &&
            session.turnRates.length < 4096) {
          session.turnRates.push({ generatedTokens: output - previousOutput, durationMs: promptDurationMs });
          const summary = summarizeRequestRates(session.turnRates);
          if (summary) speed = { ...summary, source: 'agent-session', method: VIBE_SPEED_METHOD,
            observedAt: usageObservation.observedAt };
        }
        const usageEvidence = {
          ...(usageObservation ? { usageObservation } : {}),
          ...([input, output, cached].some(value => value !== null) || speed
            ? { usageCaptured: { tokens, ...(speed ? { speed } : {}) } } : {}),
          ...(usage?.cost?.currency === 'USD' && Number.isFinite(usage.cost.amount) && usage.cost.amount > 0
            ? { usageUsd: usage.cost.amount, usageSource: 'estimated', usageObservedAt: usageObservation.observedAt } : {}),
        };
        const originalTerminalJson = JSON.stringify(terminal);
        if (terminal?.outcome === 'SUCCEEDED' && terminal.completeness === 'COMPLETE' &&
            terminal.admissible === true && !session.cancelIntent && !closing) {
          const next = session.core.continueSession(jobId);
          session.jobId = next.jobId; session.updates.length = 0; session.outputWrites.length = 0;
          const result = { turnComplete: true, sessionClosed: false, nextJobId: next.jobId,
            terminalSummary: terminalSummary(terminal), originalTerminalJson, messages, ...usageEvidence };
          return result;
        }
        // Same-session recovery for a verified empty result: this adapter
        // already requires a text response, and the ACP core proves
        // EMPTY_RESULT recoverable on a live, READY session (typed terminal
        // reason, cleanup NOT_REQUIRED, exact session binding). Only that
        // verified case is retained; every other failure still closes.
        if (!closing && !session.cancelIntent && session.core.state === 'READY' &&
            typeof session.core.recoverSession === 'function' &&
            terminal?.outcome === 'FAILED' && terminal.completeness === 'COMPLETE' &&
            terminal.reason === 'EMPTY_RESULT' && terminal.stopReason === 'NORMAL_COMPLETION') {
          let recovered = null;
          try { recovered = session.core.recoverSession(jobId); } catch { recovered = null; }
          if (recovered) {
            session.jobId = recovered.jobId; session.updates.length = 0; session.outputWrites.length = 0;
            return { turnComplete: false, sessionClosed: false, sessionRetained: true,
              nextJobId: recovered.jobId, terminalSummary: terminalSummary(terminal),
              originalTerminalJson, messages, ...usageEvidence };
          }
        }
        const done = await release(session);
        return { turnComplete: false, sessionClosed: done.reconciled, cleanupComplete: done.cleanupComplete,
          cancelled: done.cleanupComplete && session.cancelIntent && terminal?.outcome === 'CANCELLED' &&
            terminal.completeness === 'COMPLETE' && terminal.reason === 'CANCELLED_BY_PARENT',
          terminalSummary: terminalSummary(terminal), originalTerminalJson, messages, ...usageEvidence };
      } catch (error) {
        session.transport.onLocalWrite?.(null);
        await release(session);
        throw error;
      }
    })();
    session.turn = operation;
    try { return await operation; } finally { if (session.turn === operation) session.turn = null; }
  }

  async function settleBefore(operation, deadline) {
    const remaining = Math.max(0, deadline - performance.now());
    if (remaining === 0) return { completed: false };
    let timer;
    const result = await Promise.race([
      Promise.resolve(operation).then(value => ({ completed: true, value }), () => ({ completed: true, value: null })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ completed: false }), remaining); }),
    ]);
    clearTimeout(timer);
    return result;
  }

  async function cancel({ childId, sessionId, jobId, timeoutMs = 15_000 } = {}) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) {
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    session.cancelIntent = true;
    const timeout = Math.max(1, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 15_000, 15_000));
    if (!session.turn) {
      const result = await settleBefore(release(session), performance.now() + timeout);
      return { cancelled: result.value?.cleanupComplete === true, reconciled: result.value?.reconciled === true,
        jobId, descendants: [], wireReleased: result.value?.wireReleased ?? null,
        reapStatus: result.value?.cleanup?.status ?? null, releaseFault: result.value?.releaseFault ?? null };
    }
    try { if (session.prompt) session.core.cancel(jobId); } catch {}
    const result = await settleBefore(session.turn, performance.now() + timeout);
    return { cancelled: result.value?.cancelled === true, reconciled: result.value?.cleanupComplete === true,
      jobId, descendants: [] };
  }

  async function shutdown({ deadlineMs = 30_000 } = {}) {
    closing = true;
    const deadline = performance.now() + Math.max(1000, Math.min(Number.isFinite(deadlineMs) ? deadlineMs : 30_000, 60_000));
    const children = [...sessions.keys()];
    const operations = [...sessions.entries()].map(([childId, session]) =>
      cancel({ childId, sessionId: session.sessionId, jobId: session.jobId, timeoutMs: Math.max(1, deadline - performance.now()) }));
    if (discoveryPending) operations.push(discoveryPending);
    operations.push(...pendingLaunches);
    await settleBefore(Promise.allSettled(operations), deadline);
    if (performance.now() < deadline) await settleBefore(Promise.all([...transports].map(reapTransport)), deadline);
    let runtimeCleanup = null;
    if (performance.now() < deadline) {
      runtimeCleanup = (await settleBefore(Promise.resolve().then(() => runtime.shutdown()), deadline)).value ?? null;
    }
    let trustedCleanup = null;
    if (trustedRuntime !== null && performance.now() < deadline) {
      trustedCleanup = (await settleBefore(Promise.resolve().then(() => trustedRuntime.shutdown()), deadline)).value ?? null;
    }
    return { confirmedEmpty: sessions.size === 0 && pendingChildren.size === 0 && pendingLaunches.size === 0 &&
        transports.size === 0 && unownedLaunches === 0 && !discoveryPending &&
        runtimeCleanup?.confirmedEmpty === true && (trustedRuntime === null || trustedCleanup?.confirmedEmpty === true),
      cleanedChildIds: children.filter(childId => !sessions.has(childId)),
      unreconciledChildIds: [...sessions.keys()], unreconciledTransportCount: transports.size,
      pendingLaunchCount: pendingLaunches.size, unownedLaunchCount: unownedLaunches };
  }

  // Trusted-host route. A proof, a launch and a session here never consult the
  // confined runtime, and no confined check applies to them.
  async function trustedProofNow({ fresh = false } = {}) {
    const value = await trustedRuntime.trustedProof({ fresh });
    if (value?.eligible !== true || value.trusted !== true || value.confinementVerified === true ||
        typeof value.cliVersion !== 'string' || value.cliVersion.length === 0 || value.effortCapabilities == null ||
        !HASH.test(value.runtimeDigest ?? '') || !HASH.test(value.runtimeRevision ?? '')) {
      throw Error('VIBE_RUNTIME_UNAVAILABLE');
    }
    return value;
  }

  async function resolveTrustedTarget({ targetMode, target, projectRoot, worktree } = {}) {
    const stale = () => Error('VIBE_SELECTION_STALE');
    const canonical = value => typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value;
    let root;
    if (targetMode === 'read-only') {
      // The host passes the adapter's ordinary read-only target (its sandbox name)
      // with the selected folder; the trusted folder is the selected one.
      if (!canonical(projectRoot) || (target !== projectRoot && target !== VIBE_READ_ONLY_TARGET)) throw stale();
      root = projectRoot;
    } else if (targetMode === 'isolated-worktree') {
      if (worktree?.lifecycleState !== 'active' || !canonical(worktree.path) || target !== worktree.path) throw stale();
      root = worktree.path;
    } else throw Error('VIBE_TARGET_MODE_UNSUPPORTED');
    const [real, info] = await Promise.all([realpath(root), stat(root)]).catch(() => { throw stale(); });
    if (real !== root || !info.isDirectory()) throw stale();
    if (targetMode === 'isolated-worktree') {
      // An isolated writer owns an independent Git directory, as the confined route requires.
      const git = await lstat(path.join(root, '.git')).catch(() => null);
      if (!git?.isDirectory()) throw stale();
    }
    return { root, claim: Object.freeze({ targetMode, root }), identity: `${info.dev}:${info.ino}` };
  }

  // Only an advertised, complete host grant may launch. Anything less is a
  // refused launch, and a transport that could not be proven is reaped.
  async function launchTrusted(options) {
    if (closing) throw Error('VIBE_ADAPTER_CLOSING');
    const pending = Promise.resolve().then(() => {
      if (closing) throw Error('VIBE_ADAPTER_CLOSING');
      return witnessLaunch(() => trustedRuntime.createTrustedTransport(options))();
    });
    pendingLaunches.add(pending);
    let launched;
    try { launched = await pending; } finally { pendingLaunches.delete(pending); }
    const transport = launched?.transport;
    const refusedBeforeTransport = launched?.ok === false && transport == null &&
      isBeforeTransportRefusal(launched?.startupError);
    const provenUnstarted = refusedBeforeTransport || (launched?.ok === false && transport == null &&
      launched?.cleanup?.confirmed === true && launched?.cleanup?.executionPossible === false);
    if (typeof transport?.reap === 'function') {
      transports.add(transport);
      trustedTransports.add(transport);
    } else if (!provenUnstarted) unownedLaunches += 1;
    const confirmed = launched?.ok === true && launched.confined !== true &&
      launched.hostAccess?.runHostCommands === true && launched.hostAccess?.readHost === true &&
      launched.hostAccess?.writeHost === true && typeof transport?.reap === 'function';
    if (closing || !confirmed) {
      if (!closing && refusedBeforeTransport) throw launched.startupError;
      if (typeof transport?.reap === 'function') await reapTransport(transport);
      const reason = typeof launched?.reason === 'string' && /^[a-z0-9-]{1,100}$/u.test(launched.reason)
        ? launched.reason : 'host-access-unconfirmed';
      const failure = Error(closing ? 'VIBE_ADAPTER_CLOSING' : `VIBE_TRUSTED_LAUNCH_REFUSED: ${reason}`);
      throw provenUnstarted ? beforeTransportRefusal(failure) : failure;
    }
    return launched;
  }

  // Revalidates the host's ordinary selection against the confined catalog: the
  // catalog must still offer it. A launch also needs the selection's own catalog
  // revision; an open session is held to the model entry it was launched with.
  async function trustedCatalogCurrent(selected, launchedIdentity = null) {
    const available = await currentCatalog({ fresh: true }), { current, observed } = available;
    const modelIdentity = observed.modelIdentity(selected.modelId);
    if ((launchedIdentity === null ? selected.catalogRevision !== available.revision : modelIdentity !== launchedIdentity) ||
        selected.runtimeRevision !== current.runtimeRevision || !offersSelection(available, selected))
      throw Error('VIBE_SELECTION_STALE');
    return { current, observed, modelIdentity };
  }

  // The launched descriptor must be the one the host granted, the grant must still
  // be current, and the owner's credential must be the one the catalog is bound to.
  async function trustedIdentityCurrent({ trustedHost, selected, normal }) {
    const trusted = await trustedProofNow({ fresh: true });
    const grant = trustedHost?.selection?.snapshot?.();
    if (!grant || grant.accessMode !== 'trusted-full-host' || grant.agentKind !== 'vibe' ||
        grant.runtimeDigest !== trusted.runtimeDigest || grant.modelId !== selected.modelId ||
        grant.effortId !== selected.effortId) throw Error('VIBE_TRUSTED_IDENTITY_MISMATCH');
    try { trustedHost.selection.assertCurrent(); } catch { throw Error('VIBE_SELECTION_STALE'); }
    const credential = await trustedRuntime.observeCredential();
    const binding = vibeCredentialAccountBinding({ source: credential.source,
      credentialBindingDigest: credential.credentialBindingDigest });
    if (binding !== normal.current.accountBindingDigest) throw Error('VIBE_ACCOUNT_BINDING_MISMATCH');
    return { trusted, credential };
  }

  // Re-checked before every prompt: the trusted descriptor, the host grant, the
  // confined catalog and the owner's account binding must still be the ones the
  // session opened under, and the target must still be the one launched.
  async function trustedSessionCurrent(session) {
    const trusted = await trustedProofNow({ fresh: true });
    const normal = await trustedCatalogCurrent(session.selection, session.modelIdentity);
    try { session.trustedHost.selection.assertCurrent(); } catch { throw Error('VIBE_SELECTION_STALE'); }
    if (closing || session.cancelIntent || trusted.runtimeDigest !== session.runtimeDigest ||
        normal.current.accountBindingDigest !== session.accountBindingDigest) throw Error('VIBE_SELECTION_STALE');
    session.assertTargetCurrent();
  }

  async function openTrustedSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, parentTaskId,
    projectRoot = null, targetMode, target, worktree = null, selection, trustedHost, onOutputChunk, onUnexpectedOutput, onProgress,
    onPromptResponse, diagnostics = null, assignment = null } = {}) {
    if (!trustedCapable) throw Error('VIBE_TRUSTED_HOST_UNAVAILABLE');
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot))) {
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    }
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) {
      throw Error('Vibe resume requires a prior sessionId');
    }
    if (closing || !boundedText(childId) || !boundedText(parentTaskId) || sessions.has(childId) || pendingChildren.has(childId)) {
      throw Error('VIBE_CHILD_UNAVAILABLE');
    }
    const selected = Object.freeze({ modelId: selection?.modelId, effortId: selection?.effortId,
      catalogRevision: selection?.catalogRevision, runtimeRevision: selection?.runtimeRevision });
    pendingChildren.add(childId);
    let session = null, launched = null;
    let sessionAssignment = null;
    const assignmentHolder = { retired: false };
    try {
      const normal = await trustedCatalogCurrent(selected);
      const { trusted, credential } = await trustedIdentityCurrent({ trustedHost, selected, normal });
      const hostTarget = await resolveTrustedTarget({ targetMode, target, projectRoot, worktree });
      // The shared trusted-host launcher attaches its project-tool and owner MCP
      // bridge. Pass the host's diagnostic broker through so its selected
      // categories remain available under the same policy as confined sessions.
      launched = await launchTrusted({ childId, projectRoot, worktree, targetMode, target, trustedHost,
        workspaceClaim: hostTarget.claim, diagnostics });
      // Trusted-full-host assignment channel (token-gated host socket; OS
      // trust, not isolation). Registered by send interception before the
      // core exists; retired on release below.
      if (assignment) {
        const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
        const started = await startAdapterTrustedAssignment({ featureDir, coreDir,
          clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
          assignment, launched, childId, targetMode,
          assertCurrent: () => { if (closing || assignmentHolder.retired) throw Error('Vibe session retired'); } });
        if (started !== null) {
          sessionAssignment = started;
          launched = { ...launched, transport: interceptAdapterTrustedAssignment(launched.transport, started) };
        }
      }
      const updates = [], outputWrites = [];
      const permissionPolicy = targetMode === 'isolated-worktree' ? vibePermissionPolicy({ targetMode }) : null;
      const projectToolApprovals = new Set();
      const built = makeCore(launched.transport, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
            typeof onOutputChunk === 'function') {
          const write = Promise.resolve().then(() => onOutputChunk(update.content.text, owner.jobId));
          outputWrites.push(write);
          return write;
        }
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
          onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId,
            toolClass: update?.kind, title: update.title ?? 'Vibe tool call', status: update.status ?? 'observed',
            observedAt: new Date().toISOString() });
        }
      }, onUnexpectedOutput, projectRoot !== null ? (permission, job) =>
        vibeProjectToolPermission({ permission, job, updates, approved: projectToolApprovals,
          allowResearch: true, allowDiagnostics: diagnostics !== null,
          allowBrowser: launched.transport.projectToolsBrowserEnabled === true,
          ownerMcpServers: launched.transport.ownerMcpServers ?? null }) ??
        (permissionPolicy ? vibePermissionOptionId({ policy: permissionPolicy, options: permission.options }) : null)
        : permissionPolicy ? permission => vibePermissionOptionId({ policy: permissionPolicy, options: permission.options }) : null,
      onPromptResponse);
      session = { ...built, childId, transport: launched.transport, jobId: null, updates, outputWrites, trusted: true,
        assignment: sessionAssignment, assignmentHolder,
        accessMode: 'trusted-full-host', trustedHost, runtimeDigest: trusted.runtimeDigest,
        accountBindingDigest: normal.current.accountBindingDigest, modelIdentity: normal.modelIdentity,
        assertTargetCurrent: launched.assertTargetCurrent, cancelIntent: false, turn: null, prompt: null,
        lastCompletionTokens: 0, turnRates: [] };
      const initialized = await session.core.initialize();
      const effective = initialized?.capabilities instanceof Set ? initialized.capabilities
        : new Set(Array.isArray(initialized?.capabilities) ? initialized.capabilities : []);
      let job;
      if (resumeSessionId === null) job = await session.core.createSession({ cwd: hostTarget.root });
      else if (effective.has('session.resume')) job = await session.core.resumeSession({ sessionId: resumeSessionId, cwd: hostTarget.root });
      else if (effective.has('session.load')) job = await session.core.loadSession({ sessionId: resumeSessionId, cwd: hostTarget.root });
      else throw Object.assign(new Error('Vibe resume is not supported by this agent'), { code: 'resume_not_supported' });
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core: session.core });
      session.jobId = job.jobId;
      session.assertTargetCurrent();
      // The session's own account observation must be valid, as the confined route
      // requires, and the owner's credential must not change while the session opens.
      await observeVibeSessionAccount({ core: session.core, jobId: job.jobId, credentialSource: credential.source,
        credentialBindingDigest: credential.credentialBindingDigest });
      const again = await trustedRuntime.observeCredential();
      if (again.source !== credential.source || again.credentialBindingDigest !== credential.credentialBindingDigest) {
        throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
      }
      const configured = await configureVibeSession({ core: session.core, jobId: job.jobId, targetMode,
        slug: selected.modelId, effortId: selected.effortId, models: normal.observed.models });
      const latest = await trustedCatalogCurrent(selected, session.modelIdentity);
      if (closing || latest.current.accountBindingDigest !== session.accountBindingDigest) throw Error('VIBE_SELECTION_STALE');
      Object.assign(session, { sessionId: job.sessionId, expected: configured.expected, selection: selected });
      sessions.set(childId, session);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId, provider: 'mistral-vibe',
        model: selected.modelId, observedModelId: selected.modelId, observedEffortId: selected.effortId,
        observedConfigSource: 'acp-session-config-echo', observedConfigAt: new Date().toISOString(),
        accessMode: 'trusted-full-host',
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      try { assignmentHolder.retired = true; await sessionAssignment?.close(); } catch {}
      if (session) await release(session);
      else if (launched) await reapTransport(launched.transport);
      throw error;
    } finally { pendingChildren.delete(childId); }
  }

  return Object.freeze({ kind: 'vibe', label: 'Mistral Vibe', resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    readOnlyRole: { roleId: READ_ROLE }, worktreeRole: { roleId: 'vibe-worktree-contributor' },
    readinessCheck, discoverModelOptions,
    trustedHost: trustedCapable, trustedHostTargetModes: trustedCapable ? VIBE_TRUSTED_TARGET_MODES : Object.freeze([]),
    resolveTarget, createSession, resumeSession: witnessResume(resumeSession), sendMessage, cancel, shutdown,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      if (!session) return null;
      const replaced = session.trusted === true && (await trustedProofNow()).runtimeDigest !== session.runtimeDigest;
      return { launched: session.selection.runtimeRevision,
        installed: replaced ? null : (await runtime.verifyRuntime({ fresh: false }))?.runtimeRevision ?? null };
    } });
}

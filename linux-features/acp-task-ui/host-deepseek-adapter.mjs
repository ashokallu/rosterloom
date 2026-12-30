// Official DeepSeek ACP v1. The shared core owns wire/session state; this
// adapter owns exact selections, its native runtime and child ownership.
import { createHash, randomUUID } from 'node:crypto';
import { DEEPSEEK_CLI_VERSION } from './host-deepseek-runtime.mjs';
import { lstat, realpath } from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepSeekSelectionId } from './host-deepseek-broker.mjs';
import { deepSeekCustomModelId } from './host-deepseek-custom-providers.mjs';
import { isTrustedHostSelection } from './host-trusted-host-access.mjs';
import { beforeTransportRefusal, isBeforeTransportRefusal, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { createSessionEffortSetter } from './host-agent-config.mjs';

const DEEPSEEK_PROVIDER = 'deepseek-official';

// The locator that names this child's own usage home.
//
// A confined child reads the broker's record from a host-owned directory of
// its own. That record holds every request of the session, so it names no
// session file.
//
// A trusted-host child has no broker at all: the harness writes its own
// session store into the owner's own DeepSeek data directory, and the
// session id names the directory of this child inside that store.
export function deepSeekUsageLocator(session, sessionId) {
  const root = typeof session?.usageHome === 'string' && session.usageHome.length > 0
    ? session.usageHome : null;
  if (root === null) return null;
  if (session?.sharedUsageHome === true) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    return { agentKind: 'deepseek', root, sessionId, store: 'session' };
  }
  return { agentKind: 'deepseek', root };
}
const EMPTY_EFFORT_WIRE = '__codex_dsh_empty_effort__';
const DEFAULT_EFFORT_ID = 'provider-default';
const HOST_ACCESS_MODE = 'trusted-full-host';
// Process authority is independent of the selected workspace target.
const HOST_WORKSPACE_TARGETS = ['read-only', 'isolated-worktree', 'current-branch'];

function hostRefusal(reason, detail = null) {
  return Object.assign(Error(`DeepSeek trusted-host launch refused: ${reason}` +
    (detail ? ` (${String(detail).slice(0, 200)})` : '')),
  { code: 'TRUSTED_HOST_REFUSED', reason, accessMode: HOST_ACCESS_MODE });
}
const MODEL_CATALOG_TTL_MS = 24 * 60 * 60_000;
const RUNTIME_DIGEST = /^[a-f0-9]{64}$/u;

const selector = (job, id) => {
  const matches = job.configSelections.filter(x => x.id === id && x.type === 'select');
  return matches.length === 1 && matches[0].options.length > 0 &&
    matches[0].options.length <= (id === 'model' ? 512 : 32) ? matches[0] : null;
};
const selected = (job, id, value) => selector(job, id)?.currentValue === value;

export async function selectDeepSeekNativeModel(core, job, chosen, isClosing = () => false) {
  // DSH can start a session before its credential service has populated a
  // custom provider's model list. Re-selecting the already active model asks
  // DSH to rebuild that list without sending a provider request.
  const deadline = Date.now() + 3000;
  while (!selector(job, 'model')?.options.some(option => option.value === chosen.wireValue)) {
    if (isClosing() || chosen.providerId === DEEPSEEK_PROVIDER || Date.now() >= deadline)
      throw Error('DeepSeek did not advertise the selected provider model; check its credentials and refresh models');
    await new Promise(resolve => setTimeout(resolve, 100));
    job = core.observe(job.jobId);
    const current = selector(job, 'model');
    if (!current) throw Error('DeepSeek model selector is unavailable');
    if (current.options.some(option => option.value === chosen.wireValue)) break;
    job = await core.setConfigOption(job.jobId, 'model', current.currentValue);
  }
  return core.setConfigOption(job.jobId, 'model', chosen.wireValue);
}

// DSH uses an empty ACP selection value for a provider's default reasoning
// effort. The shared ACP core requires non-empty values, so translate only
// this DSH option at the transport boundary and translate it back on send.
export function deepSeekEffortTransport(transport) {
  const adapt = frame => {
    const config = frame?.result?.configOptions ?? frame?.params?.update?.configOptions;
    if (!Array.isArray(config)) return frame;
    const effort = config.find(row => row?.id === 'reasoning_effort' && row.type === 'select');
    if (!effort || !Array.isArray(effort.options)) return frame;
    const choices = effort.options.flatMap(row => Array.isArray(row?.options) ? row.options : [row]);
    if (!choices.some(row => row?.value === '') || choices.some(row => row?.value === EMPTY_EFFORT_WIRE)) return frame;
    const copy = structuredClone(frame);
    const copied = (copy.result?.configOptions ?? copy.params?.update?.configOptions)
      .find(row => row?.id === 'reasoning_effort' && row.type === 'select');
    if (copied.currentValue === '') copied.currentValue = EMPTY_EFFORT_WIRE;
    for (const row of copied.options) {
      for (const choice of Array.isArray(row?.options) ? row.options : [row])
        if (choice?.value === '') choice.value = EMPTY_EFFORT_WIRE;
    }
    return copy;
  };
  return {
    onMessage: handler => transport.onMessage(frame => handler(adapt(frame))),
    onClose: handler => transport.onClose(handler),
    send: frame => transport.send(frame?.method === 'session/set_config_option' &&
      frame.params?.configId === 'reasoning_effort' && frame.params?.value === EMPTY_EFFORT_WIRE
      ? { ...frame, params: { ...frame.params, value: '' } } : frame),
    close: reason => transport.close(reason),
  };
}
function wireModel(value) {
  try {
    const decoded = JSON.parse(value);
    return Array.isArray(decoded) && decoded.length === 2 &&
      typeof decoded[0] === 'string' && isDeepSeekSelectionId(decoded[1]) ? decoded : null;
  } catch { return null; }
}
export function deepSeekModelValue(value, customProviders = {}) {
  const route = wireModel(value);
  if (!route) return null;
  if (route[0] === DEEPSEEK_PROVIDER) return route[1];
  return Object.hasOwn(customProviders, route[0]) ? deepSeekCustomModelId(route[0], route[1]) : null;
}
const publicModel = row => ({ id: row.id, label: row.label, effortOptions: row.effortOptions,
  ...(row.providerId === DEEPSEEK_PROVIDER ? {} : { providerId: row.providerId }) });
const summary = terminal => ({ outcome: terminal?.outcome ?? null,
  completeness: terminal?.completeness ?? null, reason: terminal?.reason ?? null,
  stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
  ...(terminal?.failure ? { failure: terminal.failure } : {}) });

// This upper bound remains available for slow provider and transport starts.
const DEEPSEEK_DISPATCH_ACK_TIMEOUT_MS = 60_000;

export async function createDeepSeekAdapter({ featureDir, coreDir = path.join(featureDir, 'acp'),
  runtime, createTrustedHostTransport = null, eagerStartupDiscovery = false, onStartupDiscovery = null,
  ownerHome: ownerHomeOption = null } = {}) {
  if (createTrustedHostTransport !== null && typeof createTrustedHostTransport !== 'function')
    throw new TypeError('DeepSeek trusted-host transport must be a host-provided function');
  // The route is offered only when the host supplied the launcher callback and
  // the runtime can name its pinned identity. Neither alone is a launch path.
  // One rule for Send, create and resume: the approved launch is the live one, or
  // the runtime proves it can still run unchanged for this model's provider.
  async function approvedLaunchState(identity, runtimeDigest, selection, chosen) {
    if (identity?.held === true || identity?.ok !== true)
      return { state: 'unavailable', reason: identity?.reason ?? null };
    const live = identity.descriptor?.runtimeDigest === runtimeDigest;
    // A custom provider needs the runtime's proof even for the live launch.
    if (live && chosen?.providerId === DEEPSEEK_PROVIDER) return { state: 'current' };
    if (typeof runtime.verifyApprovedTrustedHostLaunch !== 'function')
      return live ? { state: 'unavailable', reason: 'the selected provider could not be verified' } : { state: 'stale' };
    return await runtime.verifyApprovedTrustedHostLaunch({ runtimeDigest,
      teamwork: selection?.deepSeekTeamwork === true, providerId: chosen?.providerId });
  }
  // The owner can revoke the selection while its launch is being verified.
  function assertHostSelectionCurrent(selected) {
    try { selected.assertCurrent(); }
    catch (error) { throw hostRefusal('selection-changed', error?.message); }
  }
  const hostRoute = typeof createTrustedHostTransport === 'function' &&
    typeof runtime?.trustedHostRuntimeDescriptor === 'function' &&
    typeof runtime?.trustedHostPreflight === 'function';
  const initial = await runtime.verifyRuntime({ fresh: true });
  if (!initial.eligible) throw Error(initial.reason ?? 'DeepSeek runtime is unavailable');
  let runtimeRevision = initial.runtimeRevision;
  let initialRuntimeDigest = initial.runtimeDigest;
  const runtimeRole = { roleId: 'deepseek-official-readonly-contributor', runtimeRevision };
  const { AcpControlCore, appendSessionUpdate } = await import(pathToFileURL(path.join(coreDir, 'core.mjs')).href);
  const sessions = new Map(), pending = new Set();
  let catalog = null, closing = false, lastModelDiscoveryFailed = false;
  const setWireSessionEffort = createSessionEffortSetter(sessions, session => ({
    id: session.effortWireValues ? 'reasoning_effort' : null,
    defaultValue: session.effortWireValues?.[session.selection.effortId],
  }));
  async function setSessionEffort(params) {
    const session = sessions.get(params.childId);
    const idle = () => !closing && !session?.active && !session?.cancelling;
    if (!idle()) return { outcome: 'not-idle' };
    const requested = params.effortId ?? session?.selection.effortId;
    const choices = session?.effortWireValues;
    // A stale session or job is classified by the shared setter (not-idle)
    // before the effort is judged, as for every other adapter.
    const current = session && session.sessionId === params.sessionId && session.jobId === params.jobId &&
      !session.cancelIntent;
    if (current && (!choices || !Object.hasOwn(choices, requested))) return { outcome: 'unsupported' };
    const result = await setWireSessionEffort({ ...params, effortId: choices?.[requested],
      authorize: () => idle() && params.authorize() });
    return result.outcome === 'confirmed' ? { ...result, observedEffortId: requested } : result;
  }
  async function proof(fresh = true) {
    const p = await runtime.verifyRuntime({ fresh });
    if (!p.eligible) throw Error('DeepSeek runtime is unavailable');
    if (p.runtimeRevision !== runtimeRevision) {
      if (!RUNTIME_DIGEST.test(p.runtimeRevision ?? '') || !RUNTIME_DIGEST.test(p.runtimeDigest ?? '') ||
          p.runtimeDigest === initialRuntimeDigest) throw Error('DeepSeek runtime changed without a new identity');
      runtimeRevision = p.runtimeRevision;
      initialRuntimeDigest = p.runtimeDigest;
      runtimeRole.runtimeRevision = runtimeRevision;
      catalog = null;
    }
    return p;
  }
  // The runtime digest covers observed launch inputs and helper bytes, not
  // the entire installed dependency tree, OS, kernel, mounts,
  // credentials, target, catalog or provider grant. It is
  // an input observation, not a complete route identity. proof(false) may use
  // the runtime's bounded cache; a changed or malformed proof yields no value.
  function verifiedRuntimeInputsIdentity(p) {
    if (p?.eligible !== true || p.runtimeIdentityVerified !== true ||
        p.runtimeRevision !== runtimeRevision || typeof p.runtimeRevision !== 'string' ||
        !RUNTIME_DIGEST.test(p.runtimeRevision) || p.runtimeDigest !== initialRuntimeDigest ||
        typeof p.runtimeDigest !== 'string' || !RUNTIME_DIGEST.test(p.runtimeDigest)) return null;
    return Object.freeze({ provider: DEEPSEEK_PROVIDER, runtimeDigest: p.runtimeDigest });
  }
  // Transports the host launcher created for trusted-host sessions. The adapter
  // owns their cleanup: shutdown reaps whatever is not yet confirmed empty.
  const hostTransports = new Set(), pendingHostLaunches = new Set();
  async function launchHostTransport(options, trustedHost) {
    const pendingLaunch = Promise.resolve().then(() => witnessLaunch(createTrustedHostTransport)({ ...options, trustedHost }));
    pendingHostLaunches.add(pendingLaunch);
    let launched;
    try { launched = await pendingLaunch; } finally { pendingHostLaunches.delete(pendingLaunch); }
    const transport = launched?.transport;
    if (typeof transport?.reap === 'function') {
      hostTransports.add(transport);
      const originalReap = transport.reap.bind(transport);
      transport.reap = async (...args) => {
        const result = await originalReap(...args);
        if (result?.status === 'CONFIRMED_EMPTY') hostTransports.delete(transport);
        return result;
      };
    }
    if (closing) {
      try { await transport?.reap?.(); } catch {}
      throw Error('DeepSeek adapter shut down during trusted-host launch');
    }
    return launched;
  }
  // The broker's per-prompt request budget and usage record belong to the
  // confined route. A trusted-host session has none of them, so these are
  // explicit no-ops rather than a pretended broker. The pre-open check still
  // runs, so a current-checkout recheck is preserved at every prompt boundary.
  const hostPromptBoundary = Object.freeze({
    brokerSnapshot: () => Object.freeze({ broker: 'not-used-by-trusted-host' }),
    revokeBrokerRequests: () => Object.freeze({ revoked: false, activeRequests: 0 }),
    async beginPrompt(jobId, beforeOpen) { if (typeof beforeOpen === 'function') await beforeOpen(); return null; },
    async endPrompt() {},
  });
  async function connect(options, onUpdate, permissionDecision = null, onUnexpectedOutput = null, onPromptResponse = null,
    trustedHost = null, startupDiscoveryProof = null, sessionRuntimeProof = null, onStartupPhase = null) {
    const hostMode = trustedHost !== null;
    const launched = hostMode ? await launchHostTransport(options, trustedHost)
      : startupDiscoveryProof !== null && typeof runtime.createStartupDiscoveryTransport === 'function'
        ? await witnessLaunch(() => runtime.createStartupDiscoveryTransport(startupDiscoveryProof))()
        : sessionRuntimeProof !== null && typeof runtime.createConfinedTransportWithProof === 'function'
          ? await witnessLaunch(() => runtime.createConfinedTransportWithProof(options, sessionRuntimeProof))()
        : await witnessLaunch(() => runtime.createConfinedTransport(options))();
    if (hostMode) {
      // A host launch never degrades: anything short of a started, host-capable
      // process is an error, and nothing here starts a confined process instead.
      const started = launched?.ok === true && launched.confined !== true &&
        launched.hostAccess?.runHostCommands === true && launched.hostAccess?.readHost === true &&
        launched.hostAccess?.writeHost === true && typeof launched.transport?.reap === 'function';
      if (!started) {
        if (launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
          throw launched.startupError;
        try { await launched?.transport?.reap?.({ allowEscalated: true }); } catch {}
        // A refusal after the transport existed may have left a process; the
        // launcher's own cleanup account travels with the error.
        const failure = Object.assign(hostRefusal(launched?.reason ?? 'launch-unconfirmed', launched?.detail),
          { launchCleanup: launched?.cleanup ?? null });
        // These two launcher checks happen before it reserves or spawns a
        // process. A transport, even on an error result, makes that uncertain.
        if (launched?.transport == null &&
            ['route-mismatch', 'runtime-descriptor-unavailable'].includes(launched?.reason))
          throw beforeTransportRefusal(failure);
        throw failure;
      }
    } else if (!launched.confined || typeof launched.transport?.reap !== 'function' ||
        ['revokeBrokerRequests', 'beginPrompt', 'endPrompt'].some(key => typeof launched[key] !== 'function')) {
      await launched.transport?.reap?.({ allowEscalated: true }); throw Error('DeepSeek transport is not confined');
    }
    // Trusted-full-host assignment channel (token-gated host socket; OS
    // trust, not isolation). Registered by send interception before the
    // core exists; retired on release below. Confined launches never use
    // this (the helper refuses them), so the tool is unavailable there.
    let assignment = null;
    const assignmentHolder = { retired: false };
    if (options.assignment && hostMode) {
      try {
        const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
        const started = await startAdapterTrustedAssignment({ featureDir, coreDir,
          clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
          assignment: options.assignment, launched, childId: options.childId,
          targetMode: options.targetMode,
          assertCurrent: () => { if (closing || assignmentHolder.retired) throw Error('DeepSeek session retired'); } });
        if (started !== null) {
          assignment = started;
          launched.transport = interceptAdapterTrustedAssignment(launched.transport, started);
        }
      } catch (error) {
        assignmentHolder.retired = true;
        try { await assignment?.close(); } catch {}
        try { await launched.transport.reap({ allowEscalated: true }); } catch {}
        throw error;
      }
    }
    // The adapter does not create a writer scope for a host launch. One the
    // shared launcher supplies is validated and used like a confined one.
    const writerScopeController = launched.writerScopeController ?? null;
    let core = null;
    try {
      if (writerScopeController !== null &&
          ['release', 'observe', 'releaseObservation', 'snapshot', 'retire'].some(key =>
            typeof writerScopeController[key] !== 'function')) {
        throw Error('DeepSeek writer scope is unavailable');
      }
      const connectionId = 'deepseek_' + randomUUID().replaceAll('-', '');
      core = new AcpControlCore({ transport: deepSeekEffortTransport(launched.transport), connectionId, coreInstanceId: connectionId,
        hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
        requestTimeoutMs: 30000, promptRequestTimeoutMs: null, promptIdleTimeoutMs: null,
        promptToolIdleTimeoutMs: null, maxEventsPerJob: 4096, compactDiagnosticEvents: true,
        clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
        ...(onUpdate ? { onSessionUpdate: onUpdate } : {}),
        ...(typeof onPromptResponse === 'function' ? { onPromptResponse } : {}),
        ...(typeof onUnexpectedOutput === 'function' ? { onUnexpectedOutput } : {}),
        ...(permissionDecision ? { permissionDecision } : {}) });
      if (writerScopeController !== null) {
        const released = await writerScopeController.release();
        if (released?.ok !== true || released?.writeCompleted !== true ||
            released?.intentRecorded !== true || released?.authoritative !== false)
          throw Error('DeepSeek writer scope release is unconfirmed');
      }
      try { onStartupPhase?.('acp-initialize-begin'); } catch {}
      await core.initialize();
      // A trusted-host child has no broker: the harness writes its own session
      // store into the owner's own DeepSeek data directory, and that store is
      // where this child's own measurement lives.
      const ownerStore = hostMode && typeof ownerHomeOption === 'string' && ownerHomeOption.length > 0
        ? path.join(ownerHomeOption, '.dsh') : null;
      return { ...launched, ...(hostMode ? hostPromptBoundary : {}), core, connectionId, writerScopeController,
        assignment, assignmentHolder,
        ...(ownerStore === null ? {} : { usageHome: ownerStore, sharedUsageHome: true }) };
    }
    catch (error) {
      try { assignmentHolder.retired = true; } catch {}
      try { await assignment?.close(); } catch {}
      try { core?.shutdown(); } catch {}
      try { await writerScopeController?.retire?.(); } catch {}
      try { await launched.transport.reap({ allowEscalated: true }); } catch {}
      throw error;
    }
  }
  // `closed` lets the adapter drop its record of a session. `cancelConfirmed`
  // is the strongest cancellation claim each mode supports: a confined run needs
  // its complete cleanup, a trusted-host run only its owned group observed empty.
  const closed = done => done.hostCleanup ? done.hostCleanup.ownedProcessGroupEmpty === true : done.reconciled === true;
  const cancelConfirmed = done => done.hostCleanup ? done.wireReleased === true && closed(done) : done.cleanupComplete === true;
  async function release(session) {
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    session.revokeBrokerRequests();
    let wireReleased = false;
    if (session.jobId && session.core.observe(session.jobId).phase === 'TERMINAL') {
      // The terminal may be incomplete while already accepted output is still
      // being persisted. Drain it before the core's release/shutdown fence;
      // this does not turn the failed turn into a complete result.
      await session.core.waitForOutputCallbacks(session.jobId);
    }
    try { wireReleased = (await session.core.release(session.jobId)).released === true; } catch {}
    session.core.shutdown();
    const cleanup = await session.transport.reap();
    // A confined run is reconciled once its group is empty and its run root is
    // removed. A trusted-host run has no run root and no confinement: the
    // launcher can confirm only that the process group it owns is empty. That
    // closes the session record, but it is not a reconciled or complete cleanup:
    // descendants that left the group, host-wide effects and the files the run
    // changed are unobserved. The host owner, not this adapter, tracks them.
    const hostMode = session.hostAccess != null;
    const groupEmpty = cleanup.status === 'CONFIRMED_EMPTY' &&
      (hostMode ? cleanup.trustedHost?.confirmed === true : cleanup.runRootRemoved === true);
    const reconciled = hostMode ? false : groupEmpty;
    return { wireReleased, reconciled, cleanupComplete: hostMode ? false : wireReleased && reconciled,
      cleanup, broker: session.brokerSnapshot(),
      ...(hostMode ? { hostCleanup: Object.freeze({ scope: 'owned-process-group',
        ownedProcessGroupEmpty: groupEmpty, completeHostScope: false,
        descendantsOutsideScope: cleanup.trustedHost?.descendantsOutsideScope ?? 'not-observed',
        effectInventory: 'unproven' }) } : {}) };
  }
  async function discover(startupDiscoveryProof = null) {
    if (closing) return { refreshed: false, reason: 'DeepSeek is shutting down' };
    let session;
    try {
      const initialProof = await proof(false);
      session = await connect({ discovery: true }, null, null, null, null, null, startupDiscoveryProof);
      // Launch has just verified the complete runtime freshly. Reuse that
      // result and check it against this adapter's runtime before discovery.
      const launchProof = await proof(false);
      if (launchProof.runtimeRevision !== initialProof.runtimeRevision ||
          (session.runtimeRevision && session.runtimeRevision !== initialProof.runtimeRevision))
        throw Error('DeepSeek installation changed during discovery; retry');
      let job = await session.core.createSession({ cwd: '/workspace' }); session.jobId = job.jobId;
      const models = selector(job, 'model');
      if (!models) throw Error('DeepSeek did not advertise a model selector');
      const customProviders = session.providerConfigDigests ?? {};
      const modelOptions = [];
      for (const option of models.options) {
        const id = deepSeekModelValue(option.value, customProviders);
        if (id === null) continue;
        const [providerId, upstreamModelId] = wireModel(option.value);
        job = await session.core.setConfigOption(job.jobId, 'model', option.value);
        if (!selected(job, 'model', option.value)) throw Error('DeepSeek did not confirm model selection');
        const efforts = selector(job, 'reasoning_effort');
        if (efforts?.options.some(x => !isDeepSeekSelectionId(x.value)) ||
            !efforts && job.configSelections.some(x => x.id === 'reasoning_effort')) throw Error('DeepSeek effort selector changed');
        const allowed = efforts ? efforts.options.map(x => ({
          id: x.value === EMPTY_EFFORT_WIRE ? DEFAULT_EFFORT_ID : x.value, label: x.name,
        })) : [{ id: DEFAULT_EFFORT_ID, label: 'Provider default' }];
        if (new Set(allowed.map(x => x.id)).size !== allowed.length) throw Error('DeepSeek effort values are ambiguous');
        const label = providerId === DEEPSEEK_PROVIDER ? option.name
          : `${option.groupName ?? providerId} · ${option.name}`.slice(0, 256);
        modelOptions.push({ id, label, wireValue: option.value, providerId, upstreamModelId,
          providerConfigDigest: customProviders[providerId] ?? null, hasEffortSelector: !!efforts,
          effortWireValues: Object.fromEntries(allowed.map((row, index) => [row.id, efforts?.options[index]?.value ?? null])),
          effortOptions: allowed });
      }
      if (!modelOptions.length || new Set(modelOptions.map(row => row.id)).size !== modelOptions.length)
        throw Error('DeepSeek has no unambiguous configured model routes');
      const done = await release(session); session = null;
      if (!done.cleanupComplete) throw Error('DeepSeek discovery cleanup is unproven');
      if ((await proof()).runtimeRevision !== initialProof.runtimeRevision)
        throw Error('DeepSeek installation changed during discovery; retry');
      const publicCatalog = modelOptions.map(publicModel);
      const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      // A custom provider's endpoint, headers and key are not in its public row.
      // Binding them makes an edited provider a changed catalog.
      const customRoutes = modelOptions.filter(row => row.providerConfigDigest !== null)
        .map(row => [row.id, row.providerConfigDigest]);
      catalog = { modelOptions, observedAt: new Date().toISOString(),
        modelIdentities: Object.fromEntries(modelOptions.map(row => [row.id, sha256(['deepseek-route-v1',
          row.providerId, row.upstreamModelId, row.wireValue, row.providerConfigDigest, row.effortWireValues])])),
        catalogRevision: sha256(customRoutes.length ? ['deepseek-custom-routes-v1', publicCatalog, customRoutes] : publicCatalog) };
      lastModelDiscoveryFailed = false;
      return { refreshed: true };
    } catch (error) {
      if (session) await release(session).catch(() => {});
      lastModelDiscoveryFailed = true;
      return { refreshed: false, reason: error.message };
    }
  }
  async function discoverModelOptions() { return discover(); }
  async function readinessCheck(context) {
    let p; try { p = await proof(context?.fresh === true); } catch {}
    const observedInputs = verifiedRuntimeInputsIdentity(p);
    const verifiedRuntimeInputs = p?.sandboxConfigured === true ? observedInputs : null;
    const catalogCurrent = !!catalog && Date.now() - Date.parse(catalog.observedAt) < MODEL_CATALOG_TTL_MS;
    const eligible = !!verifiedRuntimeInputs && catalogCurrent;
    return { eligible, status: eligible ? 'ready' : verifiedRuntimeInputs ? 'model-discovery-required' : 'not-ready',
      reason: eligible ? null : lastModelDiscoveryFailed && verifiedRuntimeInputs
        ? 'DeepSeek model discovery failed; use Refresh models to retry'
        : 'DeepSeek needs a ready runtime and model discovery',
      expectedVersion: DEEPSEEK_CLI_VERSION, installedVersion: p?.cliVersion ?? null,
      expectedCliVersion: DEEPSEEK_CLI_VERSION, installedCliVersion: p?.cliVersion ?? null,
      runtimeIdentityVerified: !!verifiedRuntimeInputs, confinementVerified: !!verifiedRuntimeInputs,
      verifiedRuntimeInputs,
      runtimeRevision: verifiedRuntimeInputs ? p.runtimeRevision : null, catalogRevision: catalog?.catalogRevision ?? null,
      modelOptions: eligible ? catalog.modelOptions.map(publicModel) : [],
      modelIdentities: eligible ? catalog.modelIdentities : {},
      modelDiscovery: catalog ? { source: 'acp-session-config', observedAt: catalog.observedAt,
        billing: 'metered-api-key', provider: DEEPSEEK_PROVIDER } : null };
  }
  async function createSession(options) {
    const { childId, targetMode, target, worktree, selection, projectRoot, onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse,
      preparedInputs, checkoutWriterProof, verifyCurrentCheckout, diagnostics = null,
      parentTaskId = null, writerScopeAuthority = null, trustedHost = null, onStartupPhase = null, assignment = null } = options;
    const hostMode = trustedHost !== null && trustedHost !== undefined;
    // Recheck the workspace identity captured for this launch before frames;
    // this check does not establish identity across separate launches.
    let hostTargetIdentity = null;
    let hostTargetRoot = null;
    if (hostMode && HOST_WORKSPACE_TARGETS.includes(targetMode)) {
      hostTargetRoot = targetMode === 'isolated-worktree' ? worktree?.path :
        targetMode === 'current-branch' ? checkoutWriterProof?.checkoutPath : projectRoot;
      if (typeof hostTargetRoot === 'string' && path.isAbsolute(hostTargetRoot)) {
        try {
          const info = statSync(hostTargetRoot);
          if (realpathSync(hostTargetRoot) !== hostTargetRoot) throw Error('moved');
          if (!info.isDirectory()) throw Error('not a directory');
          hostTargetIdentity = `${info.dev}:${info.ino}`;
        } catch { throw hostRefusal('workspace-not-canonical', hostTargetRoot); }
      }
    }
    const assertTargetCurrent = () => {
      if (closing) throw Error('DeepSeek adapter is shutting down');
      if (hostMode && targetMode === 'isolated-worktree' &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== 'function' ||
           writerScopeAuthority.isCurrent() !== true)) throw Error('ACP_WRITER_TARGET_AUTHORIZATION_CHANGED');
      if (hostMode && hostTargetRoot !== null) {
        let info;
        try { info = statSync(hostTargetRoot); if (realpathSync(hostTargetRoot) !== hostTargetRoot) throw Error('moved'); }
        catch { throw Error('trusted-host workspace target changed'); }
        if (!info.isDirectory() || `${info.dev}:${info.ino}` !== hostTargetIdentity) throw Error('trusted-host workspace target changed');
      }
    };
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (closing || sessions.has(childId) || pending.has(childId) || typeof childId !== 'string') throw Error('DeepSeek child already owned or shutting down');
    pending.add(childId);
    let session;
    try {
      // Fail fast on a stale writer scope before the expensive closure digest
      // and trusted-host preflight. The post-proof check below still applies;
      // this keeps a stale authority from holding the worktree for seconds.
      assertTargetCurrent();
      let hostSelection = null;
      if (hostMode) {
        // Cheap, exact refusals come first and touch neither the closure nor
        // any process. The launcher repeats its own authorization afterwards;
        // this adapter only starts the host route for the exact tuple it was
        // selected for, and a refusal never becomes a confined launch.
        if (!hostRoute) throw hostRefusal('adapter-route-unavailable');
        if (!isTrustedHostSelection(trustedHost.selection)) throw hostRefusal('selection-not-host-owned');
        try { trustedHost.selection.assertCurrent(); hostSelection = trustedHost.selection.snapshot(); }
        catch (error) { throw hostRefusal('selection-changed', error?.message); }
        if (hostSelection.accessMode !== HOST_ACCESS_MODE || hostSelection.launchState !== 'ready' ||
            hostSelection.agentKind !== 'deepseek' || hostSelection.modelId !== selection?.modelId ||
            hostSelection.effortId !== selection?.effortId) throw hostRefusal('selection-mismatch');
        if (!HOST_WORKSPACE_TARGETS.includes(targetMode)) throw hostRefusal('workspace-target-required',
          'choose a supported workspace target');
      }
      try { onStartupPhase?.('runtime-verification-begin'); } catch {}
      const sessionRuntimeProof = await proof();
      const chosen = catalog?.modelOptions.find(x => x.id === selection?.modelId);
      const targetMatches = targetMode === 'isolated-worktree'
        ? worktree?.lifecycleState === 'active' && typeof worktree.path === 'string' &&
          path.isAbsolute(worktree.path) && target === worktree.path
        : targetMode === 'current-branch' ? target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function'
        : targetMode === 'read-only' && target === '/workspace';
      if (!chosen || !chosen.effortOptions.some(x => x.id === selection.effortId) ||
          selection.catalogRevision !== catalog.catalogRevision || selection.runtimeRevision !== runtimeRevision ||
          !targetMatches) throw Error('DeepSeek selection or target is stale');
      assertTargetCurrent();
      let workspaceClaim = null;
      if (hostMode) {
        // The route registered by the host must be the pinned runtime this
        // adapter just verified, not merely one registered under this kind.
        // proof() above verified the closure fresh; reuse that result.
        const identity = await runtime.trustedHostRuntimeDescriptor({ fresh: false,
          teamwork: selection?.deepSeekTeamwork === true });
        // A held route has no evidence for this closure and Node. It is
        // reported as held with its exact reason, never launched or replaced.
        if (identity?.held === true) throw hostRefusal('route-held', identity.reason);
        const approved = await approvedLaunchState(identity, hostSelection.runtimeDigest, selection, chosen);
        if (approved.state !== 'current')
          throw beforeTransportRefusal(hostRefusal('runtime-mismatch', approved.changedInput ?? approved.reason));
        assertHostSelectionCurrent(trustedHost.selection);
        const preflight = await runtime.trustedHostPreflight({ providerId: chosen.providerId,
          providerConfigDigest: chosen.providerConfigDigest });
        if (preflight?.ok !== true) throw hostRefusal('credential-unavailable', preflight?.reason);
        // The exact workspace becomes both the ACP session cwd and the declared
        // claim, so it must be an existing canonical directory: a symlink or
        // missing path would let the session act somewhere other than the claim.
        const root = targetMode === 'isolated-worktree' ? worktree.path :
          targetMode === 'current-branch' ? checkoutWriterProof.checkoutPath : projectRoot;
        try {
          const info = await lstat(root);
          if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) throw Error('not canonical');
        } catch { throw hostRefusal('workspace-not-canonical', root); }
        // The declared workspace is independent of the process authority.
        workspaceClaim = Object.freeze({ targetMode, root });
        if (targetMode === 'current-branch') {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
      }
      const updates = [];
      try { onStartupPhase?.('adapter-transport-begin'); } catch {}
      session = await connect({ childId, targetMode, projectRoot, worktree, selection,
        // Prepared inputs are verified below for a host launch: the confined
        // mount view they otherwise attest does not exist without a sandbox.
        ...(hostMode ? {} : { preparedInputs }),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(targetMode === 'current-branch' ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        ...(writerScopeAuthority === null ? {} : { writerScopeAuthority }),
        ...(hostMode ? { workspaceClaim, assertTargetCurrent } : {}),
        ...(assignment ? { assignment } : {}),
        parentTaskId,
        target: targetMode === 'isolated-worktree' ? worktree?.path : target,
        modelId: selection.modelId, effortId: selection.effortId, providerId: chosen.providerId,
        upstreamModelId: chosen.upstreamModelId, providerConfigDigest: chosen.providerConfigDigest }, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return onOutputChunk?.(update.content.text, owner.jobId);
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind,
          title: update.title ?? 'DeepSeek native tool', status: update.status ?? 'observed', observedAt: new Date().toISOString() });
      }, null, onUnexpectedOutput, onPromptResponse, hostMode ? trustedHost : null, null, sessionRuntimeProof, onStartupPhase);
      if (hostMode) {
        assertTargetCurrent();
        // The process is bound; nothing has been prompted. Recheck the inputs
        // and checkout it will act on, and release it if either changed.
        if (targetMode === 'current-branch') {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
        if (preparedInputs) {
          const { verifyHarnessView } = await import('./host-input-staging.mjs');
          const view = await verifyHarnessView({ targetRoot: workspaceClaim.root, guestRoot: null, ...preparedInputs });
          if (!view.ok) throw hostRefusal('prepared-inputs-changed', view.reason);
        }
      }
      // A host session gets its workspace through the ACP session. A confined
      // one sees its target mounted at /workspace.
      try { onStartupPhase?.('acp-session-begin'); } catch {}
      let job = await session.core.createSession({ cwd: hostMode ? workspaceClaim.root : '/workspace' }); session.jobId = job.jobId;
      if (session.assignment) session.assignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core: session.core });
      try { onStartupPhase?.('acp-configuration-begin'); } catch {}
      job = await selectDeepSeekNativeModel(session.core, job, chosen, () => closing);
      if (chosen.hasEffortSelector) job = await session.core.setConfigOption(job.jobId, 'reasoning_effort', chosen.effortWireValues[selection.effortId]);
      if (!selected(job, 'model', chosen.wireValue) ||
          chosen.hasEffortSelector && !selected(job, 'reasoning_effort', chosen.effortWireValues[selection.effortId]) ||
          !chosen.hasEffortSelector && selector(job, 'reasoning_effort') || closing) throw Error('DeepSeek selection echo or ownership changed');
      assertTargetCurrent();
      Object.assign(session, { sessionId: job.sessionId, updates, selection, active: null, promptActive: false, cancelling: false,
        assertTargetCurrent: hostMode ? assertTargetCurrent : null,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        // The child's own home on the host. It is the only place the host may
        // look for this child's DeepSeek usage artifact.
        usageHome: typeof session.usageHome === 'string' ? session.usageHome : null });
      session.effortWireValues = chosen.hasEffortSelector ? chosen.effortWireValues : null;
      sessions.set(childId, session);
      const usageArtifact = deepSeekUsageLocator(session, job.sessionId);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId,
        provider: chosen.providerId, model: selection.modelId, observedModelId: selection.modelId,
        ...(session.writerScopeController === null ? {} : {
          writerScopeGeneration: session.writerScopeController.snapshot(),
          observeWriterScope: () => session.writerScopeController.observe(),
          releaseWriterScopeObservation: () => session.writerScopeController.releaseObservation(),
        }),
        ...(hostMode ? { accessMode: HOST_ACCESS_MODE } : {}),
        ...(session.assignment ? { assignment: session.assignment } : {}),
        observedEffortId: selection.effortId, observedConfigSource: 'acp-session-config-echo', observedConfigAt: new Date().toISOString(),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }) };
    } catch (error) { if (session) await release(session).catch(() => {}); throw error; }
    finally { pending.delete(childId); }
  }
  async function resumeSession(options) {
    const { childId, sessionId: resumeSessionId, priorChildId, targetMode, target, worktree, selection, projectRoot, onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse,
      preparedInputs, checkoutWriterProof, verifyCurrentCheckout, diagnostics = null,
      parentTaskId = null, writerScopeAuthority = null, trustedHost = null, onStartupPhase = null, assignment = null } = options;
    const hostMode = trustedHost !== null && trustedHost !== undefined;
    // Recheck the workspace identity captured for this launch before frames;
    // this check does not establish identity across separate launches.
    let hostTargetIdentity = null;
    let hostTargetRoot = null;
    if (hostMode && HOST_WORKSPACE_TARGETS.includes(targetMode)) {
      hostTargetRoot = targetMode === 'isolated-worktree' ? worktree?.path :
        targetMode === 'current-branch' ? checkoutWriterProof?.checkoutPath : projectRoot;
      if (typeof hostTargetRoot === 'string' && path.isAbsolute(hostTargetRoot)) {
        try {
          const info = statSync(hostTargetRoot);
          if (realpathSync(hostTargetRoot) !== hostTargetRoot) throw Error('moved');
          if (!info.isDirectory()) throw Error('not a directory');
          hostTargetIdentity = `${info.dev}:${info.ino}`;
        } catch { throw Error('trusted-host workspace target changed'); }
      }
    }
    const assertTargetCurrent = () => {
      if (closing) throw Error('DeepSeek adapter is shutting down');
      if (hostMode && targetMode === 'isolated-worktree' &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== 'function' ||
           writerScopeAuthority.isCurrent() !== true)) throw Error('ACP_WRITER_TARGET_AUTHORIZATION_CHANGED');
      if (hostMode && hostTargetRoot !== null) {
        let info;
        try { info = statSync(hostTargetRoot); if (realpathSync(hostTargetRoot) !== hostTargetRoot) throw Error('moved'); }
        catch { throw Error('trusted-host workspace target changed'); }
        if (!info.isDirectory() || `${info.dev}:${info.ino}` !== hostTargetIdentity) throw Error('trusted-host workspace target changed');
      }
    };
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (closing || sessions.has(childId) || pending.has(childId) || typeof childId !== 'string') throw Error('DeepSeek child already owned or shutting down');
    if (typeof resumeSessionId !== 'string' || resumeSessionId.length === 0) throw Error('DeepSeek resume requires a prior sessionId');
    pending.add(childId);
    let session;
    try {
      assertTargetCurrent();
      let hostSelection = null;
      if (hostMode) {
        if (!hostRoute) throw hostRefusal('adapter-route-unavailable');
        if (!isTrustedHostSelection(trustedHost.selection)) throw hostRefusal('selection-not-host-owned');
        try { trustedHost.selection.assertCurrent(); hostSelection = trustedHost.selection.snapshot(); }
        catch (error) { throw hostRefusal('selection-changed', error?.message); }
        if (hostSelection.accessMode !== HOST_ACCESS_MODE || hostSelection.launchState !== 'ready' ||
            hostSelection.agentKind !== 'deepseek' || hostSelection.modelId !== selection?.modelId ||
            hostSelection.effortId !== selection?.effortId) throw hostRefusal('selection-mismatch');
        if (!HOST_WORKSPACE_TARGETS.includes(targetMode)) throw hostRefusal('workspace-target-required',
          'choose a supported workspace target');
      }
      try { onStartupPhase?.('runtime-verification-begin'); } catch {}
      const sessionRuntimeProof = await proof();
      const chosen = catalog?.modelOptions.find(x => x.id === selection?.modelId);
      const targetMatches = targetMode === 'isolated-worktree'
        ? worktree?.lifecycleState === 'active' && typeof worktree.path === 'string' &&
          path.isAbsolute(worktree.path) && target === worktree.path
        : targetMode === 'current-branch' ? target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function'
        : targetMode === 'read-only' && target === '/workspace';
      if (!chosen || !chosen.effortOptions.some(x => x.id === selection.effortId) ||
          selection.catalogRevision !== catalog.catalogRevision || selection.runtimeRevision !== runtimeRevision ||
          !targetMatches) throw Error('DeepSeek selection or target is stale');
      assertTargetCurrent();
      let workspaceClaim = null;
      if (hostMode) {
        const identity = await runtime.trustedHostRuntimeDescriptor({ fresh: false,
          teamwork: selection?.deepSeekTeamwork === true });
        if (identity?.held === true) throw hostRefusal('route-held', identity.reason);
        const approved = await approvedLaunchState(identity, hostSelection.runtimeDigest, selection, chosen);
        if (approved.state !== 'current')
          throw hostRefusal('runtime-mismatch', approved.changedInput ?? approved.reason);
        assertHostSelectionCurrent(trustedHost.selection);
        const preflight = await runtime.trustedHostPreflight({ providerId: chosen.providerId,
          providerConfigDigest: chosen.providerConfigDigest });
        if (preflight?.ok !== true) throw hostRefusal('credential-unavailable', preflight?.reason);
        const root = targetMode === 'isolated-worktree' ? worktree.path :
          targetMode === 'current-branch' ? checkoutWriterProof.checkoutPath : projectRoot;
        try {
          const info = await lstat(root);
          if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) throw Error('not canonical');
        } catch { throw hostRefusal('workspace-not-canonical', root); }
        workspaceClaim = Object.freeze({ targetMode, root });
        if (targetMode === 'current-branch') {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
      }
      const updates = [];
      try { onStartupPhase?.('adapter-transport-begin'); } catch {}
      session = await connect({ childId, ...(priorChildId ? { priorChildId } : {}), targetMode, projectRoot, worktree, selection,
        ...(hostMode ? {} : { preparedInputs }),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(targetMode === 'current-branch' ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        ...(writerScopeAuthority === null ? {} : { writerScopeAuthority }),
        ...(hostMode ? { workspaceClaim, assertTargetCurrent } : {}),
        ...(assignment ? { assignment } : {}),
        parentTaskId,
        target: targetMode === 'isolated-worktree' ? worktree?.path : target,
        modelId: selection.modelId, effortId: selection.effortId, providerId: chosen.providerId,
        upstreamModelId: chosen.upstreamModelId, providerConfigDigest: chosen.providerConfigDigest }, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return onOutputChunk?.(update.content.text, owner.jobId);
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind,
          title: update.title ?? 'DeepSeek native tool', status: update.status ?? 'observed', observedAt: new Date().toISOString() });
      }, null, onUnexpectedOutput, onPromptResponse, hostMode ? trustedHost : null, null, sessionRuntimeProof, onStartupPhase);
      if (hostMode) {
        assertTargetCurrent();
        if (preparedInputs) {
          const { verifyHarnessView } = await import('./host-input-staging.mjs');
          const view = await verifyHarnessView({ targetRoot: workspaceClaim.root, guestRoot: null, ...preparedInputs });
          if (!view.ok) throw hostRefusal('prepared-inputs-changed', view.reason);
        }
      }
      try { onStartupPhase?.('acp-session-begin'); } catch {}
      let job = await session.core.resumeSession({ sessionId: resumeSessionId, cwd: hostMode ? workspaceClaim.root : '/workspace' }); session.jobId = job.jobId;
      if (session.assignment) session.assignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core: session.core });
      try { onStartupPhase?.('acp-configuration-begin'); } catch {}
      job = await selectDeepSeekNativeModel(session.core, job, chosen, () => closing);
      if (chosen.hasEffortSelector) job = await session.core.setConfigOption(job.jobId, 'reasoning_effort', chosen.effortWireValues[selection.effortId]);
      if (!selected(job, 'model', chosen.wireValue) ||
          chosen.hasEffortSelector && !selected(job, 'reasoning_effort', chosen.effortWireValues[selection.effortId]) ||
          !chosen.hasEffortSelector && selector(job, 'reasoning_effort') || closing) throw Error('DeepSeek selection echo or ownership changed');
      assertTargetCurrent();
      Object.assign(session, { sessionId: job.sessionId, updates, selection, active: null, promptActive: false, cancelling: false,
        assertTargetCurrent: hostMode ? assertTargetCurrent : null,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        usageHome: typeof session.usageHome === 'string' ? session.usageHome : null });
      session.effortWireValues = chosen.hasEffortSelector ? chosen.effortWireValues : null;
      sessions.set(childId, session);
      const usageArtifact = deepSeekUsageLocator(session, job.sessionId);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId,
        provider: chosen.providerId, model: selection.modelId, observedModelId: selection.modelId,
        ...(hostMode ? { accessMode: HOST_ACCESS_MODE } : {}),
        ...(session.assignment ? { assignment: session.assignment } : {}),
        observedEffortId: selection.effortId, observedConfigSource: 'acp-session-config-echo', observedConfigAt: new Date().toISOString(),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        resumed: true, resumedFromSessionId: resumeSessionId };
    } catch (error) { if (session) await release(session).catch(() => {}); throw error; }
    finally { pending.delete(childId); }
  }
  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, assertPromptRouteNotPaused, captureUsageArtifact }) {
    const session = sessions.get(childId);
    if (closing || !session || session.active || session.cancelling || session.sessionId !== sessionId || session.jobId !== jobId) throw Error('DeepSeek prompt does not own the available session');
    session.promptStarted = false; session.lastCleanup = null;
    const operation = (async () => {
      try {
        if ((await proof()).runtimeRevision !== session.selection.runtimeRevision) throw Error('DeepSeek runtime changed before prompt');
        if (closing || session.cancelling) throw Error('DeepSeek prompt retired before invocation');
        const current = session.core.observe(jobId);
        session.assertTargetCurrent?.();
        const model = catalog.modelOptions.find(x => x.id === session.selection.modelId);
        if (!model || !selected(current, 'model', model.wireValue) ||
            model.hasEffortSelector && !selected(current, 'reasoning_effort', session.promptEffort?.value ?? model.effortWireValues[session.selection.effortId]) ||
            !model.hasEffortSelector && selector(current, 'reasoning_effort')) throw Error('DeepSeek selection changed before prompt');
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          if (closing || session.cancelling) throw Error('DeepSeek prompt retired before invocation');
          session.assertTargetCurrent?.();
        }
        const start = session.updates.length, writes = [];
        session.transport.onLocalWrite?.(event => {
          if (event.method === 'session/prompt' && onLocalWrite) writes.push(Promise.resolve(onLocalWrite(event)));
        });
        const promptScope = await session.beginPrompt(jobId, async () => {
          if (closing || session.cancelling) throw Error('DeepSeek prompt retired before invocation');
          if (session.currentCheckoutProof) {
            const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
            await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          }
          if (closing || session.cancelling) throw Error('DeepSeek prompt retired before invocation');
        });
        let terminal;
        try {
          if (closing || session.cancelling) throw Error('DeepSeek prompt retired before invocation');
          if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
          session.promptActive = true; session.promptStarted = true;
          terminal = await session.core.prompt(jobId, text, { expectedEffort: session.promptEffort });
        } finally { session.promptActive = false; await session.endPrompt(promptScope); }
        const originalTerminalJson = JSON.stringify(terminal);
        session.transport.onLocalWrite?.(null); await Promise.all(writes);
        const turn = session.updates.slice(start).filter(x => x.jobId === jobId);
        const output = turn.filter(x => x.update.sessionUpdate === 'agent_message_chunk' && x.update.content?.type === 'text')
          .map(x => x.update.content.text).join('');
        if (Buffer.byteLength(output) > 4 * 1024 * 1024) throw Error('DeepSeek turn output exceeded its bound');
        const messages = output ? [{ actor: 'agent', text: output, messageId: 'm_' + randomUUID().replaceAll('-', '') }] : [];
        const complete = terminal.outcome === 'SUCCEEDED' && terminal.completeness === 'COMPLETE' && terminal.admissible === true;
        session.lastTurnUpdates = turn.map(x => x.update);
        // The DeepSeek harness never reports its own token split, so the
        // artifact tier reads what the host's own broker recorded from the
        // provider's usage block. The adapter only names the child's home;
        // the host resolves the file and parses it.
        //
        // The locator is the one this route's own session published, so the
        // settled capture names the same store the live lane reads. A
        // trusted-host child has no broker: its measurement lives in the
        // harness's own session store, which the session id names. A locator
        // that named only the home would resolve nothing there.
        const usageArtifact = deepSeekUsageLocator(session, sessionId);
        // The adapter releases this run before the host persists the result,
        // and the release removes the child's home, so the artifact is read
        // while the home still exists.
        const cancelBeforeCapture = session.cancelling === true;
        const usageCaptured = usageArtifact && typeof captureUsageArtifact === 'function'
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
        const cancelledDuringCapture = !cancelBeforeCapture && session.cancelling === true;
        if (!closing && complete && !session.cancelling) {
          const next = session.core.continueSession(jobId); session.jobId = next.jobId; session.updates.length = 0;
          return { turnComplete: true, sessionClosed: false, nextJobId: next.jobId, terminalSummary: summary(terminal), originalTerminalJson, messages, ...usageEvidence };
        }
        const done = await release(session);
        session.lastCleanup = done;
        if (closed(done)) sessions.delete(childId);
        return { turnComplete: false, sessionClosed: closed(done), ...done,
          cancelled: cancelConfirmed(done) && (terminal.outcome === 'CANCELLED' || cancelledDuringCapture),
          terminalSummary: summary(terminal), originalTerminalJson, messages, ...usageEvidence };
      } catch (error) {
        session.transport.onLocalWrite?.(null);
        // A turn that failed after the provider consumed tokens still has a
        // split. It is captured before the release removes the child's home
        // and attached to the error, so the host can persist the cost of a
        // turn that already cost tokens.
        try {
          // The locator is the one this route's own session published, so the
          // failure path captures the same store the live lane reads.
          const usageArtifact = deepSeekUsageLocator(session, sessionId);
          if (usageArtifact !== null &&
              typeof captureUsageArtifact === 'function' && error && typeof error === 'object') {
            const captured = await captureUsageArtifact(usageArtifact);
            if (captured) {
              error.usageArtifact = usageArtifact;
              error.usageCaptured = captured;
            }
          }
        } catch {}
        const done = await release(session);
        session.lastCleanup = done;
        if (closed(done)) sessions.delete(childId);
        throw error;
      }
    })();
    session.active = operation;
    try { return await operation; } finally { if (session.active === operation) session.active = null; }
  }
  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) return { cancelled: false, reconciled: false, jobId };
    session.cancelling = true;
    session.revokeBrokerRequests();
    if (session.active) {
      if (session.promptActive) try { session.core.cancel(jobId); } catch {}
      try { const result = await session.active; return { cancelled: result.cancelled === true, reconciled: result.reconciled === true, jobId, descendants: [],
        ...(result.hostCleanup ? { hostCleanup: result.hostCleanup } : {}) }; }
      catch { return { cancelled: !session.promptStarted && session.lastCleanup != null && cancelConfirmed(session.lastCleanup),
        reconciled: session.lastCleanup?.reconciled === true, jobId, descendants: [] }; }
    }
    const done = await release(session);
    if (closed(done)) sessions.delete(childId);
    // A trusted-host cancel is never `reconciled`: its descendants and host-wide
    // effects are unobserved, so the empty list below is not an observation.
    return { cancelled: cancelConfirmed(done), reconciled: done.reconciled, jobId, descendants: [],
      ...(done.hostCleanup ? { hostCleanup: done.hostCleanup } : {}) };
  }
  async function shutdown() {
    closing = true;
    await Promise.allSettled([...sessions].map(([childId, s]) => cancel({ childId, sessionId: s.sessionId, jobId: s.jobId })));
    await Promise.allSettled([...pendingHostLaunches]);
    await Promise.allSettled([...hostTransports].map(transport => transport.reap({ allowEscalated: true })));
    const result = await runtime.shutdown();
    return { confirmedEmpty: result.confirmedEmpty && !sessions.size && !pending.size &&
        !hostTransports.size && !pendingHostLaunches.size,
      unreconciledChildIds: [...sessions.keys()],
      unreconciledHostTransportCount: hostTransports.size,
      // `confirmedEmpty` covers the process groups this adapter owns. It says
      // nothing about descendants outside them or host-wide effects.
      ...(hostRoute ? { hostScope: 'owned-process-groups-only' } : {}) };
  }
  if (eagerStartupDiscovery === true) {
    try { onStartupDiscovery?.('begin'); } catch {}
    const result = await discover(initial);
    try { onStartupDiscovery?.('settled', result?.refreshed === true); } catch {}
  }
  return Object.freeze({ kind: 'deepseek', label: 'DeepSeek Harness', resumeNeedsSessionHome: true,
    toolNetworkIsolation: true,
    trustedHost: hostRoute,
    // Exactly the workspace targets createSession launches with host authority.
    trustedHostTargetModes: Object.freeze(hostRoute ? [...HOST_WORKSPACE_TARGETS] : []),
    preparedInputs: true,
    dispatchAckTimeoutMs: DEEPSEEK_DISPATCH_ACK_TIMEOUT_MS,
    readOnlyRole: runtimeRole, worktreeRole: { roleId: 'deepseek-worktree' },
    readinessCheck, discoverModelOptions,
    // The comparison createSession and resumeSession repeat at launch, offered
    // before the host reserves an intent, a child or a session.
    ...(hostRoute ? { verifyTrustedHostBinding: async ({ runtimeDigest, agentConfig } = {}) => {
      const identity = await runtime.trustedHostRuntimeDescriptor({ fresh: true,
        teamwork: agentConfig?.deepSeekTeamwork === true });
      return await approvedLaunchState(identity, runtimeDigest, agentConfig,
        catalog?.modelOptions.find(x => x.id === agentConfig?.modelId));
    } } : {}),
    resolveTarget: async ({ targetMode, checkoutWriterProof }) => {
      if (targetMode === 'current-branch' && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? '')) return { target: checkoutWriterProof.checkoutPath };
      if (!['read-only', 'isolated-worktree'].includes(targetMode)) throw Error('DeepSeek target mode is unsupported');
      return { target: '/workspace' };
    }, createSession, resumeSession: witnessResume(resumeSession), sendMessage, setSessionEffort, cancel, shutdown,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.selection.runtimeRevision,
        installed: (await runtime.verifyRuntime({ fresh: false }))?.runtimeRevision ?? null } : null;
    },
  });
}

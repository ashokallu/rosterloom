// Official Mcode ACP v1. The shared core owns wire/session state; this
// adapter owns exact selections, its native runtime and child ownership.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isBeforeTransportRefusal, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { MCODE_REFUSAL_REASONS } from './host-mcode-broker.mjs';
import { MCODE_CREDENTIAL_ERRORS, readMcodeCredential } from './host-mcode-credential.mjs';
import { MCODE_CLI_VERSION, mcodeTrustedHostDataDir } from './host-mcode-runtime.mjs';
import { usageTokensFromObservation } from './host-usage-tokens.mjs';
import { isTrustedHostSelection } from './host-trusted-host-access.mjs';
import { MCODE_XIAOMI_MODEL_IDS } from './host-mcode-xiaomi.mjs';
import { createSessionEffortSetter } from './host-agent-config.mjs';

const MCODE_PROVIDER = 'mcode-official';
const RUNTIME_DIGEST = /^[a-f0-9]{64}$/u;
const MODEL_CATALOG_TTL_MS = 24 * 60 * 60_000;
const HOST_ACCESS_MODE = 'trusted-full-host';

function mcodeSignInGuidance(code) {
  switch (code) {
    case MCODE_CREDENTIAL_ERRORS.unavailable:
      return 'MiniMax Code has no usable sign-in. Run `mcode login` in a terminal, then select Refresh models.';
    case MCODE_CREDENTIAL_ERRORS.expired:
      return 'MiniMax Code sign-in has expired. Select Refresh session, or run `mcode login`, then select Refresh models.';
    case MCODE_CREDENTIAL_ERRORS.epoch:
      return 'MiniMax Code could not verify the saved sign-in. Run `mcode login` in a terminal, then select Refresh models.';
    default:
      return null;
  }
}

async function mcodeDiscoveryAuthBlock(files) {
  if (!files?.credential) return null;
  try {
    await readMcodeCredential(files);
    return null;
  } catch (error) {
    const code = error.code === 'ENOENT' ? MCODE_CREDENTIAL_ERRORS.unavailable : error.code;
    return mcodeSignInGuidance(code) ?? 'MiniMax Code could not read its private sign-in store. Check sign-in with `mcode login`, then select Refresh models.';
  }
}

// The target modes this adapter really starts under host authority. Each mode
// has its own proof below; the list is advertised only when the launch path
// exists.
export const MCODE_TRUSTED_HOST_TARGET_MODES = Object.freeze(['read-only', 'isolated-worktree', 'current-branch']);
// An empty owned process group is the only cleanup the launcher observes. It
// is reported as exactly that, never as whole-host cleanup, so descendants
// that left the group or effects outside it stay visibly unobserved.
const HOST_CLEANUP_SCOPE = Object.freeze({ scope: 'owned-process-group', completeHostScope: false,
  descendantsOutsideScope: 'not-observed' });

const canonicalDirectory = value => typeof value === 'string' && value.length < 4096 && path.isAbsolute(value) &&
  path.normalize(value) === value && value !== '/' && !value.endsWith('/') && !value.includes('\0');

// Authority and workspace are separate inputs. The host session runs as the
// desktop user wherever the owner pointed it; this proves only which workspace
// was granted and that it is still that workspace. It binds, mounts and
// reclassifies nothing.
async function resolveHostTarget({ targetMode, target, projectRoot, worktree, checkoutWriterProof, verifyCurrentCheckout }) {
  const stale = () => Error('Mcode selection or target is stale');
  let root;
  if (targetMode === 'read-only') {
    if (!canonicalDirectory(projectRoot) || target !== '/workspace') throw stale();
    root = projectRoot;
  } else if (targetMode === 'isolated-worktree') {
    if (worktree?.lifecycleState !== 'active' || !canonicalDirectory(worktree.path) || target !== worktree.path) throw stale();
    root = worktree.path;
  } else if (targetMode === 'current-branch') {
    if (!canonicalDirectory(projectRoot) || target !== projectRoot || target !== checkoutWriterProof?.checkoutPath ||
        typeof verifyCurrentCheckout !== 'function') throw stale();
    root = projectRoot;
  } else throw stale();
  const [real, info] = await Promise.all([realpath(root), stat(root)]).catch(() => { throw stale(); });
  if (real !== root || !info.isDirectory()) throw stale();
  if (targetMode === 'isolated-worktree') {
    // An isolated writer owns an independent Git directory, as the confined route requires.
    const git = await lstat(path.join(root, '.git')).catch(() => null);
    if (!git?.isDirectory()) throw stale();
  } else if (targetMode === 'current-branch') {
    const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
    await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
  }
  return { root, claim: Object.freeze({ targetMode, root }), identity: `${info.dev}:${info.ino}` };
}

// Explicit full-host authority has no permission prompts to arbitrate: the
// owner's live selection is the grant. Answer a request only for the exact
// session while the job is not stopping, and only with its single allow-once
// option; anything else is left to the core's default refusal.
export function mcodeTrustedHostPermission(permission, job) {
  if (job?.stopIntent !== 'NONE' || permission?.sessionId !== job.sessionId ||
      typeof permission?.toolCall?.toolCallId !== 'string' || !Array.isArray(permission.options)) return null;
  const once = permission.options.filter(option => option?.kind === 'allow_once' && typeof option.optionId === 'string' &&
    option.optionId.length > 0);
  return once.length === 1 ? once[0].optionId : null;
}

// A host launch is only a host launch when the launcher says the process runs
// with the owner's own authority. A sandbox, a partial authority or a refusal
// is never reported as host access.
const hostAccessConfirmed = launched => launched?.ok === true && launched.confined !== true &&
  launched.hostAccess?.runHostCommands === true && launched.hostAccess?.readHost === true &&
  launched.hostAccess?.writeHost === true && typeof launched.transport?.reap === 'function';

const selector = (job, id) => {
  const matches = job.configSelections.filter(x => x.id === id && x.type === 'select');
  return matches.length === 1 && matches[0].options.length > 0 && matches[0].options.length <= 32 ? matches[0] : null;
};
const selected = (job, id, value) => selector(job, id)?.currentValue === value;
export function mcodeModelValue(value, xiaomiProfile = null) {
  if (typeof value !== 'string') return null;
  // Mcode 0.8.3 switched the model selector from encoded keys to model IDs.
  const match = /^minimax\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:#[A-Za-z0-9._-]{1,128})?$/u.exec(value) ??
    /^m:minimax:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):v:[A-Za-z0-9._-]*$/u.exec(value);
  if (match) return `minimax/${match[1]}`;
  if (!xiaomiProfile) return null;
  const custom = /^custom_provider:([a-z0-9-]+)\/([a-z0-9.-]+)(?:#[A-Za-z0-9._-]{1,128})?$/u.exec(value) ??
    /^m:custom_provider%3A([a-z0-9-]+):([a-z0-9.-]+):v:[A-Za-z0-9._-]*$/u.exec(value);
  return custom && custom[1] === xiaomiProfile.id && xiaomiProfile.models.includes(custom[2])
    ? `xiaomi-token-plan-sgp/${custom[2]}` : null;
}
// Bounded refusal vocabulary: what the host refused and why, without any
// provider text. The broker owns this one list; the adapter filters against
// it rather than keeping a second copy that could drift.
const MCODE_REFUSAL_TOKENS = MCODE_REFUSAL_REASONS;

const summary = terminal => ({ outcome: terminal?.outcome ?? null,
  completeness: terminal?.completeness ?? null, reason: terminal?.reason ?? null,
  stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
  ...(terminal?.failure ? { failure: terminal.failure } : {}) });

// Per-turn provider evidence. The counters are deltas across this turn, so a
// prior turn's refusals cannot be read as this turn's cause. The bounded host
// refusal reason travels separately in the failure, which the child service
// renders into the failure detail.
export function mcodeFailureSignals(before, after) {
  if (!before || !after) return null;
  const delta = key => Number.isSafeInteger(before[key]) && before[key] >= 0 &&
    Number.isSafeInteger(after[key]) && after[key] >= before[key] ? after[key] - before[key] : null;
  // Rejected includes responses refused after an upstream error, so these
  // counters can overlap. They are evidence, not a root-cause classification.
  return { provider: { requests: delta('requests'), brokerRefusals: delta('rejected'),
    upstreamFailures: delta('upstreamErrors'), responses: [] } };
}

// The locator that names this child's own usage homes.
//
// The settled artifact lives in the harness's own home, because that is where
// the MiniMax Code CLI writes its accounting. The live measurement of the
// running request lives in a home of the host's own, because the harness can
// write into its own home and must not be able to forge a measurement. A
// session without a live home names none, and the panel then keeps the settled
// measurement only.
//
// A trusted-host session has no private home at all: the CLI writes into the
// owner's own MiniMax Code store, which holds every session the owner has
// ever run. That store is read where it lies rather than copied, so the
// locator names it as the owner's shared store.
export function mcodeUsageLocator(session, sessionId) {
  const root = typeof session?.usageHome === 'string' && session.usageHome.length > 0
    ? session.usageHome : null;
  if (root === null) return null;
  const liveRoot = typeof session?.liveUsageHome === 'string' && session.liveUsageHome.length > 0
    ? session.liveUsageHome : null;
  const shared = session?.sharedUsageHome === true;
  return { agentKind: 'mcode', root, sessionId,
    ...(shared ? { store: 'shared' } : {}),
    ...(liveRoot === null ? {} : { liveRoot }) };
}

export async function createMcodeAdapter({ featureDir, coreDir = path.join(featureDir, 'acp'),
  runtime, createTrustedHostTransport = null, ownerHome: ownerHomeOption = null } = {}) {
  if (createTrustedHostTransport !== null && typeof createTrustedHostTransport !== 'function')
    throw new TypeError('Mcode trusted-host transport must be a function');
  // Capability needs the launcher plus the runtime's own route identity and
  // credential preflight. Without them the dispatcher sees an unsupported
  // adapter, not a sandbox pretending to be host access.
  const trustedHostCapable = typeof createTrustedHostTransport === 'function' &&
    typeof runtime?.trustedHostRuntimeDescriptor === 'function' &&
    typeof runtime?.trustedHostPreflight === 'function';
  const initial = await runtime.verifyRuntime({ fresh: true });
  if (!initial.eligible) throw Error(initial.reason ?? 'Mcode runtime is unavailable');
  let runtimeRevision = initial.runtimeRevision;
  let admittedRuntimeDigest = initial.runtimeDigest;
  const runtimeRole = { roleId: 'mcode-official-readonly-contributor', runtimeRevision };
  const { AcpControlCore, appendSessionUpdate } = await import(pathToFileURL(path.join(coreDir, 'core.mjs')).href);
  const sessions = new Map(), pending = new Set();
  const hostTransports = new Set(), hostLaunches = new Set();
  // An empty owned process group does not prove that a trusted-host child
  // left no detached descendants. Retain that obligation across drain calls.
  const unconfirmedHostChildren = new Set();
  let catalog = null, closing = false;
  const setWireSessionEffort = createSessionEffortSetter(sessions, session => ({
    id: session.supportsEffort ? 'thinkingEffort' : null, defaultValue: session.selection.effortId,
  }));
  function setSessionEffort(params) {
    const session = sessions.get(params.childId);
    const idle = () => !closing && !session?.active && !session?.cancelling;
    if (!idle()) return { outcome: 'not-idle' };
    return setWireSessionEffort({ ...params, authorize: () => idle() && params.authorize() });
  }
  async function proof(fresh = true) {
    const p = await runtime.verifyRuntime({ fresh });
    if (!p.eligible) throw Error('Mcode runtime is unavailable');
    if (p.runtimeRevision !== runtimeRevision) {
      if (!RUNTIME_DIGEST.test(p.runtimeRevision ?? '') || !RUNTIME_DIGEST.test(p.runtimeDigest ?? '') ||
          p.runtimeDigest === admittedRuntimeDigest) throw Error('Mcode runtime changed without a new identity');
      runtimeRevision = p.runtimeRevision;
      admittedRuntimeDigest = p.runtimeDigest;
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
        !RUNTIME_DIGEST.test(p.runtimeRevision) || p.runtimeDigest !== admittedRuntimeDigest ||
        typeof p.runtimeDigest !== 'string' || !RUNTIME_DIGEST.test(p.runtimeDigest)) return null;
    return Object.freeze({ provider: MCODE_PROVIDER, runtimeDigest: p.runtimeDigest });
  }
  // The host route never reaches the confined runtime, and a refused or failed
  // host launch is an error: there is no fallback to a sandbox, because the
  // owner asked for host authority and a sandbox would misstate it.
  async function launchTrusted({ trustedHost, childId, projectRoot, worktree, targetMode, target, modelId, effortId,
    hostTarget, diagnostics, writerScopeAuthority }) {
    if (!trustedHostCapable) throw Error('Mcode trusted-host launch is unavailable');
    // The owner's own selection is the authority. It must name this exact
    // agent, model and effort, and it must still be live.
    if (!isTrustedHostSelection(trustedHost?.selection)) throw Error('Mcode trusted-host selection is not host-owned');
    let hostSelection;
    try { trustedHost.selection.assertCurrent(); hostSelection = trustedHost.selection.snapshot(); }
    catch (error) { throw Error(`Mcode trusted-host selection changed: ${error?.message ?? 'unavailable'}`); }
    if (hostSelection.accessMode !== HOST_ACCESS_MODE || hostSelection.launchState !== 'ready' ||
        hostSelection.agentKind !== 'mcode' || hostSelection.modelId !== modelId ||
        hostSelection.effortId !== effortId) throw Error('Mcode trusted-host selection does not match this session');
    // The route registered by the host must be the pinned runtime this adapter
    // just verified, not merely one registered under this kind.
    const identity = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
    if (identity?.ok !== true || !identity.descriptor)
      throw Error(`Mcode trusted-host runtime identity is unavailable: ${identity?.reason ?? 'unverified'}`);
    if (identity.descriptor.runtimeDigest !== hostSelection.runtimeDigest)
      throw Error('Mcode trusted-host runtime identity does not match the registered route');
    // The owner's own credential store must be present, private and canonical
    // before a host process starts with the owner's authority.
    const preflight = await runtime.trustedHostPreflight();
    if (preflight?.ok !== true)
      throw Error(`Mcode trusted-host credential is unavailable: ${preflight?.reason ?? 'unverified'}`);
    // Synchronous on purpose: the shared launcher asks before the process
    // starts and before every outgoing work frame. It fails closed when the
    // adapter is closing or the granted directory is no longer the one that
    // was proven.
    const assertTargetCurrent = () => {
      if (closing) throw Error('Mcode adapter is shutting down');
      if (targetMode === 'isolated-worktree' &&
          (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== 'function' ||
           writerScopeAuthority.isCurrent() !== true)) throw Error('ACP_WRITER_TARGET_AUTHORIZATION_CHANGED');
      let info;
      try { info = statSync(hostTarget.root); if (realpathSync(hostTarget.root) !== hostTarget.root) throw Error('moved'); }
      catch { throw Error('trusted-host workspace target changed'); }
      if (!info.isDirectory() || `${info.dev}:${info.ino}` !== hostTarget.identity) throw Error('trusted-host workspace target changed');
    };
    assertTargetCurrent();
    const pendingLaunch = Promise.resolve().then(() => witnessLaunch(createTrustedHostTransport)({
      childId, projectRoot, worktree, targetMode, target, modelId, effortId, trustedHost, diagnostics,
      workspaceClaim: hostTarget.claim, assertTargetCurrent }));
    hostLaunches.add(pendingLaunch);
    let launched;
    try { launched = await pendingLaunch; } finally { hostLaunches.delete(pendingLaunch); }
    const transport = launched?.transport;
    if (typeof transport?.reap === 'function') {
      unconfirmedHostChildren.add(childId);
      const originalReap = transport.reap.bind(transport);
      hostTransports.add(transport);
      transport.reap = async (...args) => {
        const result = await originalReap(...args);
        if (result?.status === 'CONFIRMED_EMPTY') hostTransports.delete(transport);
        return result;
      };
    }
    if (!hostAccessConfirmed(launched) || closing) {
      if (!closing && transport == null && isBeforeTransportRefusal(launched?.startupError))
        throw launched.startupError;
      try { await transport?.reap?.(); } catch {}
      throw Error(closing ? 'Mcode adapter shut down during trusted-host launch'
        : `Mcode trusted-host launch refused: ${typeof launched?.reason === 'string' ? launched.reason : 'host access was not confirmed'}`);
    }
    // No broker exists on this route: the shape the session code relies on is
    // supplied with inert members instead of branching in every caller. The
    // CLI reaches the provider with the owner's own login on the host network.
    //
    // The CLI also writes its own turn accounting into the owner's own
    // MiniMax Code store, because a host session has no private data
    // directory. That store is where this child's own rows live, and the
    // session id picks them out of it.
    const ownerStore = typeof ownerHomeOption === 'string' && ownerHomeOption.length > 0
      ? mcodeTrustedHostDataDir(ownerHomeOption) : null;
    return { transport, confined: false, hostAccess: launched.hostAccess, accessMode: HOST_ACCESS_MODE, assertTargetCurrent,
      workspace: hostTarget.root, brokerSnapshot: () => null, requestSpeed: () => null,
      usageHome: ownerStore, sharedUsageHome: ownerStore !== null,
      revokeBrokerRequests: () => ({ revoked: false }),
      async beginPrompt(_jobId, beforeOpen) { if (typeof beforeOpen === 'function') await beforeOpen(); return null; },
      async endPrompt() {} };
  }
  async function connect(options, onUpdate, permissionDecision = null, onUnexpectedOutput = null, onPromptResponse = null) {
    const hostMode = options.trustedHost !== null && options.trustedHost !== undefined;
    const launched = hostMode ? await launchTrusted(options) : await witnessLaunch(() => runtime.createConfinedTransport(options))();
    if (!hostMode && (!launched.confined || typeof launched.transport?.reap !== 'function' ||
        ['revokeBrokerRequests', 'beginPrompt', 'endPrompt'].some(key => typeof launched[key] !== 'function'))) {
      await launched.transport?.reap?.({ allowEscalated: true }); throw Error('Mcode transport is not confined');
    }
    // Trusted-full-host assignment channel (token-gated host socket; OS
    // trust, not isolation). Registered by send interception before the
    // core exists; retired on release below.
    let assignment = null;
    const assignmentHolder = { retired: false };
    if (options.assignment && hostMode) {
      try {
        const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
        const started = await startAdapterTrustedAssignment({ featureDir, coreDir,
          clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
          assignment: options.assignment, launched, childId: options.childId,
          targetMode: options.targetMode,
          assertCurrent: () => { if (closing || assignmentHolder.retired) throw Error('Mcode session retired'); } });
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
    let core = null;
    try {
      const connectionId = 'mcode_' + randomUUID().replaceAll('-', '');
      core = new AcpControlCore({ transport: launched.transport, connectionId, coreInstanceId: connectionId,
        hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
        requestTimeoutMs: 30000, promptRequestTimeoutMs: null, promptIdleTimeoutMs: null,
        promptToolIdleTimeoutMs: null, maxEventsPerJob: 4096, compactDiagnosticEvents: true,
        clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
        ...(onUpdate ? { onSessionUpdate: onUpdate } : {}),
        ...(typeof onPromptResponse === 'function' ? { onPromptResponse } : {}),
        ...(typeof onUnexpectedOutput === 'function' ? { onUnexpectedOutput } : {}),
        ...(permissionDecision ? { permissionDecision } : {}) });
      await core.initialize(); return { ...launched, core, connectionId, assignment, assignmentHolder };
    }
    catch (error) {
      try { assignmentHolder.retired = true; } catch {}
      try { await assignment?.close(); } catch {}
      try { core?.shutdown(); } catch {}
      try { await launched.transport.reap({ allowEscalated: true }); } catch {}
      throw error;
    }
  }
  async function release(session) {
    session.revokeBrokerRequests();
    let wireReleased = false;
    if (session.jobId && session.core.observe(session.jobId).phase === 'TERMINAL') {
      // A failed or interrupted turn remains incomplete, but its accepted
      // output callbacks must settle before the core can release the session.
      await session.core.waitForOutputCallbacks(session.jobId);
    }
    try { wireReleased = (await session.core.release(session.jobId)).released === true; } catch {}
    session.core.shutdown();
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    const cleanup = await session.transport.reap();
    // A host session owns no run root. Its proof is the launch layer's observed
    // empty owned process group, which is narrower than the whole host; that
    // scope stays visible on `cleanup.trustedHost` rather than being widened.
    const hostMode = session.accessMode === HOST_ACCESS_MODE;
    const empty = cleanup.status === 'CONFIRMED_EMPTY' && (hostMode
      ? cleanup.trustedHost?.confirmed === true : cleanup.runRootRemoved === true);
    // Reaping the owned process group does not prove that detached host
    // descendants have stopped. Keep transport closure separate from the
    // stronger cleanup proof used to permit another writer or auto-resume.
    return { wireReleased, transportStopped: empty, reconciled: empty && !hostMode,
      cleanupComplete: wireReleased && empty && !hostMode,
      cleanup, broker: session.brokerSnapshot(),
      ...(hostMode ? { hostCleanup: { ...HOST_CLEANUP_SCOPE, ownedProcessGroupEmpty: empty } } : {}) };
  }
  async function discoverModelOptions() {
    if (closing) return { refreshed: false, reason: 'Mcode is shutting down' };
    let session;
    try {
      const p = await proof();
      const authBlock = await mcodeDiscoveryAuthBlock(p.files);
      if (authBlock) return { refreshed: false, reason: authBlock };
      session = await connect({ discovery: true });
      let job = await session.core.createSession({ cwd: '/workspace' }); session.jobId = job.jobId;
      const models = selector(job, 'model');
      if (!models || !models.options.some(x => mcodeModelValue(x.value, p.xiaomiProfile) !== null))
        throw Error('Mcode advertised no supported models');
      // Multiple wire variants can describe the same model. Prefer the
      // native thinking variant where offered; otherwise use the first one.
      const byModel = new Map();
      for (const option of models.options) {
        const id = mcodeModelValue(option.value, p.xiaomiProfile);
        if (id && (!byModel.has(id) || /[:#]thinking$/.test(option.value))) byModel.set(id, option);
      }
      const modelOptions = [];
      for (const [id, option] of byModel) {
        job = await session.core.setConfigOption(job.jobId, 'model', option.value);
        if (!selected(job, 'model', option.value)) throw Error('Mcode did not confirm model selection');
        const efforts = selector(job, 'thinkingEffort');
        // A CLI model with no effort selector uses its native default. The
        // shared child UI requires one display value for such models.
        const effortOptions = efforts ? efforts.options.map(x => ({ id: x.value, label: x.name }))
          : [{ id: 'default', label: 'Default' }];
        const xiaomiLabel = id.startsWith('xiaomi-token-plan-sgp/') ? MCODE_XIAOMI_MODEL_IDS[id.split('/')[1]] : null;
        modelOptions.push({ id, label: xiaomiLabel ?? option.name, wireValue: option.value,
          supportsEffort: !!efforts, effortOptions });
      }
      const done = await release(session); session = null;
      if (!done.cleanupComplete) throw Error('Mcode discovery cleanup is unproven');
      if ((await proof()).runtimeRevision !== p.runtimeRevision) throw Error('Mcode installation changed during discovery; retry');
      const publicCatalog = modelOptions.map(({ wireValue, supportsEffort, ...row }) => row);
      catalog = { modelOptions,
        modelIdentities: Object.fromEntries(modelOptions.map(row => [row.id, createHash('sha256')
          .update(JSON.stringify(['mcode-route-v1', row.wireValue, row.supportsEffort])).digest('hex')])),
        observedAt: new Date().toISOString(),
        catalogRevision: createHash('sha256').update(JSON.stringify(publicCatalog)).digest('hex') };
      return { refreshed: true };
    } catch (error) {
      if (session) await release(session).catch(() => {});
      // The sign-in store can vanish between the preflight and the read; report that as
      // the same sign-in guidance instead of leaking the raw filesystem error.
      const code = error?.code === 'ENOENT' ? MCODE_CREDENTIAL_ERRORS.unavailable : error?.code;
      return { refreshed: false, reason: mcodeSignInGuidance(code) ?? error?.message ?? 'MiniMax Code model discovery failed' };
    }
  }
  async function readinessCheck(context) {
    let p; try { p = await proof(context?.fresh === true); } catch {}
    const observedInputs = verifiedRuntimeInputsIdentity(p);
    const verifiedRuntimeInputs = p?.sandboxConfigured === true ? observedInputs : null;
    const authBlock = verifiedRuntimeInputs ? await mcodeDiscoveryAuthBlock(p.files) : null;
    const catalogCurrent = !!catalog && Date.now() - Date.parse(catalog.observedAt) < MODEL_CATALOG_TTL_MS;
    const eligible = !!verifiedRuntimeInputs && !authBlock && catalogCurrent;
    return { eligible, status: eligible ? 'ready' : verifiedRuntimeInputs ? 'model-discovery-required' : 'not-ready',
      reason: eligible ? null : authBlock ?? (verifiedRuntimeInputs
        ? 'MiniMax Code models have not been loaded. Select Refresh models to retry discovery.'
        : 'MiniMax Code runtime verification failed. Select Check eligibility to retry startup.'),
      expectedVersion: MCODE_CLI_VERSION, installedVersion: p?.cliVersion ?? null,
      expectedCliVersion: MCODE_CLI_VERSION, installedCliVersion: p?.cliVersion ?? null,
      runtimeIdentityVerified: !!verifiedRuntimeInputs, confinementVerified: !!verifiedRuntimeInputs,
      verifiedRuntimeInputs,
      runtimeRevision: verifiedRuntimeInputs ? p.runtimeRevision : null, catalogRevision: catalog?.catalogRevision ?? null,
      modelOptions: eligible ? catalog.modelOptions.map(({ wireValue, supportsEffort, ...row }) => row) : [],
      modelIdentities: eligible ? catalog.modelIdentities : {},
      modelDiscovery: catalog ? { source: 'acp-session-config', observedAt: catalog.observedAt,
        billing: 'managed-plan', provider: MCODE_PROVIDER } : null };
  }
  async function createSession(options) {
    const { childId, targetMode, target, worktree, selection, projectRoot, onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse, onAvailableCommands, preparedInputs, checkoutWriterProof, verifyCurrentCheckout, diagnostics = null, trustedHost = null, writerScopeAuthority = null, assignment = null } = options;
    const hostAccess = trustedHost !== null && trustedHost !== undefined;
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (closing || sessions.has(childId) || pending.has(childId) || typeof childId !== 'string') throw Error('Mcode child already owned or shutting down');
    pending.add(childId);
    let session;
    try {
      await proof();
      const chosen = catalog?.modelOptions.find(x => x.id === selection?.modelId);
      // Host authority and the workspace target are separate inputs. The host
      // route proves the exact canonical target for its mode and never mounts,
      // binds or reclassifies it.
      const targetMatches = hostAccess ? MCODE_TRUSTED_HOST_TARGET_MODES.includes(targetMode)
        : targetMode === 'isolated-worktree'
        ? worktree?.lifecycleState === 'active' && typeof worktree.path === 'string' &&
          path.isAbsolute(worktree.path) && target === worktree.path
        : targetMode === 'current-branch' ? target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function'
        : targetMode === 'read-only' && target === '/workspace';
      if (!chosen || !chosen.effortOptions.some(x => x.id === selection.effortId) ||
          selection.catalogRevision !== catalog.catalogRevision || selection.runtimeRevision !== runtimeRevision ||
          !targetMatches) throw Error('Mcode selection or target is stale');
      const hostTarget = hostAccess ? await resolveHostTarget({ targetMode, target, projectRoot, worktree,
        checkoutWriterProof, verifyCurrentCheckout }) : null;
      const updates = [];
      session = await connect({ childId, targetMode, projectRoot, worktree, selection, preparedInputs,
        ...(assignment ? { assignment } : {}),
        ...(hostAccess ? { trustedHost, hostTarget, writerScopeAuthority } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(targetMode === 'current-branch' ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        target: targetMode === 'isolated-worktree' ? worktree?.path : target,
        modelId: selection.modelId, effortId: selection.effortId }, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        // The session slash menu consumes published command lists; the
        // host catalog replaces the previous list for this session binding.
        if (update?.sessionUpdate === 'available_commands_update' && typeof onAvailableCommands === 'function') {
          try { onAvailableCommands(update, owner); } catch { /* Menu state never disturbs the turn. */ }
        }
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return onOutputChunk?.(update.content.text, owner.jobId);
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind,
          title: update.title ?? 'Mcode native tool', status: update.status ?? 'observed', observedAt: new Date().toISOString() });
      }, hostAccess ? mcodeTrustedHostPermission : null, onUnexpectedOutput, onPromptResponse);
      if (hostAccess) {
        // The process is bound; nothing has been prompted. Recheck the
        // workspace it will act on, and release it if that changed.
        session.assertTargetCurrent();
        if (preparedInputs) {
          const { verifyHarnessView } = await import('./host-input-staging.mjs');
          const view = await verifyHarnessView({ targetRoot: hostTarget.root, guestRoot: hostTarget.root, ...preparedInputs });
          if (!view?.ok || view?.guestVerified !== true)
            throw Error(`Mcode host prepared inputs changed: ${view?.reason ?? 'unverified'}`);
        }
      }
      // A host session works in the exact granted workspace; the confined one
      // works in its guest mount.
      let job = await session.core.createSession({ cwd: hostAccess ? hostTarget.root : '/workspace' }); session.jobId = job.jobId;
      if (session.assignment) session.assignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core: session.core });
      job = await session.core.setConfigOption(job.jobId, 'model', chosen.wireValue);
      if (chosen.supportsEffort) job = await session.core.setConfigOption(job.jobId, 'thinkingEffort', selection.effortId);
      if (!selected(job, 'model', chosen.wireValue) ||
          (chosen.supportsEffort && !selected(job, 'thinkingEffort', selection.effortId)) || closing) throw Error('Mcode selection echo or ownership changed');
      session.assertTargetCurrent?.();
      Object.assign(session, { sessionId: job.sessionId, updates, selection, active: null, promptActive: false, cancelling: false,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        // The child's own home on the host. It is the only place the host may
        // look for this child's MiniMax Code usage artifact. A host session has
        // no per-child home: its store is the owner's own.
        usageHome: typeof session.usageHome === 'string' ? session.usageHome : null,
        // The host's own home for the live measurement of the running request.
        liveUsageHome: typeof session.liveUsageHome === 'string' ? session.liveUsageHome : null,
        // A host session's accounting lives in the owner's own store, which
        // holds every session the owner has run.
        sharedUsageHome: session.sharedUsageHome === true });
      session.supportsEffort = chosen.supportsEffort;
      sessions.set(childId, session);
      const usageArtifact = mcodeUsageLocator(session, job.sessionId);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId,
        provider: MCODE_PROVIDER, model: selection.modelId, observedModelId: selection.modelId,
        observedEffortId: selection.effortId, observedConfigSource: 'acp-session-config-echo', observedConfigAt: new Date().toISOString(),
        ...(hostAccess ? { accessMode: HOST_ACCESS_MODE } : {}),
        ...(session.assignment ? { assignment: session.assignment } : {}),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }) };
    } catch (error) { if (session) await release(session).catch(() => {}); throw error; }
    finally { pending.delete(childId); }
  }
  // Reattach to a prior ACP session without replaying history. The wire path
  // is `session/resume`; the agent must advertise `sessionCapabilities.resume`
  // or the core fails closed with CAPABILITY_DENIED. Host routing that
  // supplies the durable binding is separate; this entry proves the adapter
  // half. Live persistence across process death remains Pending Verification.
  async function resumeSession(options) {
    const { childId, sessionId: resumeSessionId, priorChildId, targetMode, target, worktree, selection, projectRoot,
      onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse, onAvailableCommands, preparedInputs, checkoutWriterProof,
      verifyCurrentCheckout, diagnostics = null, trustedHost = null, writerScopeAuthority = null, assignment = null } = options;
    const hostAccess = trustedHost !== null && trustedHost !== undefined;
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (closing || sessions.has(childId) || pending.has(childId) || typeof childId !== 'string') throw Error('Mcode child already owned or shutting down');
    if (typeof resumeSessionId !== 'string' || resumeSessionId.length === 0) throw Error('Mcode resume requires a prior sessionId');
    pending.add(childId);
    let session;
    try {
      await proof();
      const chosen = catalog?.modelOptions.find(x => x.id === selection?.modelId);
      const targetMatches = hostAccess ? MCODE_TRUSTED_HOST_TARGET_MODES.includes(targetMode)
        : targetMode === 'isolated-worktree'
        ? worktree?.lifecycleState === 'active' && typeof worktree.path === 'string' &&
          path.isAbsolute(worktree.path) && target === worktree.path
        : targetMode === 'current-branch' ? target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function'
        : targetMode === 'read-only' && target === '/workspace';
      if (!chosen || !chosen.effortOptions.some(x => x.id === selection.effortId) ||
          selection.catalogRevision !== catalog.catalogRevision || selection.runtimeRevision !== runtimeRevision ||
          !targetMatches) throw Error('Mcode selection or target is stale');
      const hostTarget = hostAccess ? await resolveHostTarget({ targetMode, target, projectRoot, worktree,
        checkoutWriterProof, verifyCurrentCheckout }) : null;
      const updates = [];
      session = await connect({ childId, priorChildId, targetMode, projectRoot, worktree, selection, preparedInputs,
        ...(assignment ? { assignment } : {}),
        ...(hostAccess ? { trustedHost, hostTarget, writerScopeAuthority } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(targetMode === 'current-branch' ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        target: targetMode === 'isolated-worktree' ? worktree?.path : target,
        modelId: selection.modelId, effortId: selection.effortId }, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        // The session slash menu consumes published command lists; the
        // host catalog replaces the previous list for this session binding.
        if (update?.sessionUpdate === 'available_commands_update' && typeof onAvailableCommands === 'function') {
          try { onAvailableCommands(update, owner); } catch { /* Menu state never disturbs the turn. */ }
        }
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return onOutputChunk?.(update.content.text, owner.jobId);
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind,
          title: update.title ?? 'Mcode native tool', status: update.status ?? 'observed', observedAt: new Date().toISOString() });
      }, hostAccess ? mcodeTrustedHostPermission : null, onUnexpectedOutput, onPromptResponse);
      if (hostAccess) {
        session.assertTargetCurrent();
        if (preparedInputs) {
          const { verifyHarnessView } = await import('./host-input-staging.mjs');
          const view = await verifyHarnessView({ targetRoot: hostTarget.root, guestRoot: hostTarget.root, ...preparedInputs });
          if (!view?.ok || view?.guestVerified !== true)
            throw Error(`Mcode host prepared inputs changed: ${view?.reason ?? 'unverified'}`);
        }
      }
      // A host session works in the exact granted workspace; the confined one
      // works in its guest mount.
      let job = await session.core.resumeSession({ sessionId: resumeSessionId, cwd: hostAccess ? hostTarget.root : '/workspace' }); session.jobId = job.jobId;
      if (session.assignment) session.assignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core: session.core });
      job = await session.core.setConfigOption(job.jobId, 'model', chosen.wireValue);
      if (chosen.supportsEffort) job = await session.core.setConfigOption(job.jobId, 'thinkingEffort', selection.effortId);
      if (!selected(job, 'model', chosen.wireValue) ||
          (chosen.supportsEffort && !selected(job, 'thinkingEffort', selection.effortId)) || closing) throw Error('Mcode selection echo or ownership changed');
      session.assertTargetCurrent?.();
      Object.assign(session, { sessionId: job.sessionId, updates, selection, active: null, promptActive: false, cancelling: false,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
        usageHome: typeof session.usageHome === 'string' ? session.usageHome : null,
        liveUsageHome: typeof session.liveUsageHome === 'string' ? session.liveUsageHome : null,
        // A host session's accounting lives in the owner's own store, which
        // holds every session the owner has run.
        sharedUsageHome: session.sharedUsageHome === true });
      session.supportsEffort = chosen.supportsEffort;
      sessions.set(childId, session);
      const usageArtifact = mcodeUsageLocator(session, job.sessionId);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId,
        provider: MCODE_PROVIDER, model: selection.modelId, observedModelId: selection.modelId,
        observedEffortId: selection.effortId, observedConfigSource: 'acp-session-config-echo', observedConfigAt: new Date().toISOString(),
        ...(hostAccess ? { accessMode: HOST_ACCESS_MODE } : {}),
        ...(session.assignment ? { assignment: session.assignment } : {}),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        resumed: true, resumedFromSessionId: resumeSessionId };
    } catch (error) { if (session) await release(session).catch(() => {}); throw error; }
    finally { pending.delete(childId); }
  }
  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, assertPromptRouteNotPaused, captureUsageArtifact }) {
    const session = sessions.get(childId);
    if (closing || !session || session.active || session.cancelling || session.sessionId !== sessionId || session.jobId !== jobId) throw Error('Mcode prompt does not own the available session');
    session.promptStarted = false; session.lastCleanup = null;
    const operation = (async () => {
      let brokerBefore = null;
      try {
        if ((await proof()).runtimeRevision !== session.selection.runtimeRevision) throw Error('Mcode runtime changed before prompt');
        if (closing || session.cancelling) throw Error('Mcode prompt retired before invocation');
        // The host workspace authority is re-checked immediately before the
        // turn, so a workspace that changed since the launch never receives
        // work.
        session.assertTargetCurrent?.();
        const current = session.core.observe(jobId);
        const model = catalog.modelOptions.find(x => x.id === session.selection.modelId);
        if (!model || !selected(current, 'model', model.wireValue) ||
            (model.supportsEffort && !selected(current, 'thinkingEffort', session.promptEffort?.value ?? session.selection.effortId))) throw Error('Mcode selection changed before prompt');
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          if (closing || session.cancelling) throw Error('Mcode prompt retired before invocation');
        }
        const start = session.updates.length, writes = [];
        session.transport.onLocalWrite?.(event => {
          if (event.method === 'session/prompt' && onLocalWrite) writes.push(Promise.resolve(onLocalWrite(event)));
        });
        brokerBefore = session.brokerSnapshot();
        const promptScope = await session.beginPrompt(jobId, async () => {
          if (closing || session.cancelling) throw Error('Mcode prompt retired before invocation');
          session.assertTargetCurrent?.();
          if (session.currentCheckoutProof) {
            const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
            await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          }
          if (closing || session.cancelling) throw Error('Mcode prompt retired before invocation');
          session.assertTargetCurrent?.();
        });
        let terminal;
        try {
          if (closing || session.cancelling) throw Error('Mcode prompt retired before invocation');
          if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
          session.promptActive = true; session.promptStarted = true;
          terminal = await session.core.prompt(jobId, text, { expectedEffort: session.promptEffort });
        } finally { session.promptActive = false; await session.endPrompt(promptScope); }
        const originalTerminalJson = JSON.stringify(terminal);
        session.transport.onLocalWrite?.(null); await Promise.all(writes);
        const turn = session.updates.slice(start).filter(x => x.jobId === jobId);
        const output = turn.filter(x => x.update.sessionUpdate === 'agent_message_chunk' && x.update.content?.type === 'text')
          .map(x => x.update.content.text).join('');
        if (Buffer.byteLength(output) > 4 * 1024 * 1024) throw Error('Mcode turn output exceeded its bound');
        const messages = output ? [{ actor: 'agent', text: output, messageId: 'm_' + randomUUID().replaceAll('-', '') }] : [];
        const complete = terminal.outcome === 'SUCCEEDED' && terminal.completeness === 'COMPLETE' && terminal.admissible === true;
        session.lastTurnUpdates = turn.map(x => x.update);
        // The artifact tier reads this child's own MiniMax Code usage store
        // inside this child's own home. The adapter only names that home; the
        // host resolves the store and parses it, so the adapter never reads an
        // artifact and never imports the reader.
        const usageArtifact = mcodeUsageLocator(session, session.sessionId);
        // The adapter releases this run before the host persists the result,
        // and the release removes the child's home, so the artifact is read
        // while the home still exists.
        const cancelBeforeCapture = session.cancelling === true;
        let usageCaptured = usageArtifact && typeof captureUsageArtifact === 'function'
          ? await captureUsageArtifact(usageArtifact) : null;
        const measuredSpeed = session.requestSpeed?.();
        if (usageCaptured && measuredSpeed) usageCaptured = { ...usageCaptured,
          speed: { ...measuredSpeed, source: 'broker-observed', method: 'mcode-broker-v1', observedAt: new Date().toISOString() } };
        const usageEvidence = {
          ...(usageArtifact ? { usageArtifact } : {}),
          ...(usageCaptured ? { usageCaptured } : {}),
          ...(!usageCaptured && measuredSpeed ? { usageSpeed: { ...measuredSpeed, source: 'broker-observed',
            method: 'mcode-broker-v1', observedAt: new Date().toISOString() } } : {}),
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
        if (done.transportStopped) sessions.delete(childId);
        // The broker's bounded refusal reason is the only thing that tells a
        // revoked credential apart from a refused route. Carry it in the
        // failure and in the provider evidence.
        const refusal = MCODE_REFUSAL_TOKENS.includes(done.broker?.lastRefusal) ? done.broker.lastRefusal : null;
        const failed = summary(terminal);
        if (failed.failure && refusal) failed.failure = { ...failed.failure, refusal };
        return { turnComplete: false, sessionClosed: done.transportStopped, ...done,
          cancelled: done.cleanupComplete && (terminal.outcome === 'CANCELLED' || cancelledDuringCapture),
          terminalSummary: failed,
          failureSignals: mcodeFailureSignals(brokerBefore, done.broker),
          originalTerminalJson, messages, ...usageEvidence };
      } catch (error) {
        session.transport.onLocalWrite?.(null);
        // A turn that failed after the provider consumed tokens still has a
        // split. It is captured before the release removes the child's home
        // and attached to the error, so the host can persist the cost of a
        // turn that already cost tokens.
        try {
          const usageHome = session.usageHome;
          if (typeof usageHome === 'string' && usageHome.length > 0 &&
              typeof captureUsageArtifact === 'function' && error && typeof error === 'object') {
            const locator = mcodeUsageLocator(session, session.sessionId);
            const captured = locator === null ? null : await captureUsageArtifact(locator);
            if (captured) {
              error.usageArtifact = locator;
              const speed = session.requestSpeed?.();
              error.usageCaptured = speed ? { ...captured,
                speed: { ...speed, source: 'broker-observed', method: 'mcode-broker-v1', observedAt: new Date().toISOString() } } : captured;
            }
          }
        } catch {}
        try {
          const speed = session.requestSpeed?.();
          if (speed && error && typeof error === 'object') error.usageSpeed = { ...speed, source: 'broker-observed',
            method: 'mcode-broker-v1', observedAt: new Date().toISOString() };
        } catch { /* Preserve the original prompt failure. */ }
        const done = await release(session);
        session.lastCleanup = done;
        if (done.transportStopped) sessions.delete(childId);
        if (done.hostCleanup && error && typeof error === 'object') {
          try { error.hostCleanup = done.hostCleanup; } catch {}
        }
        const failureSignals = mcodeFailureSignals(brokerBefore, done.broker);
        if (failureSignals && error && typeof error === 'object') {
          try { error.failureSignals = failureSignals; } catch { /* Preserve the original failure. */ }
        }
        throw error;
      }
    })();
    session.active = operation;
    try { return await operation; } finally { if (session.active === operation) session.active = null; }
  }
  // The request rate the broker has measured for this child's session so far.
  //
  // The child's own store records the token counts of every request but no
  // request duration, so the artifact tier can never carry a rate: only the
  // broker, which measures the provider request window itself, can. The live
  // lane needs that rate while the turn is still running, and it is the same
  // measurement the settled tier reports, so the host validates it the same
  // way. A session with no measured request reports nothing rather than a
  // zero rate.
  function liveUsage({ childId } = {}) {
    const session = sessions.get(childId);
    const measured = session?.requestSpeed?.();
    if (!measured) return null;
    return { ...measured, source: 'broker-observed', method: 'mcode-broker-v1',
      observedAt: new Date().toISOString() };
  }
  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) return { cancelled: false, reconciled: false, jobId };
    session.cancelling = true;
    session.revokeBrokerRequests();
    if (session.active) {
      if (session.promptActive) try { session.core.cancel(jobId); } catch {}
      try { const result = await session.active; return { cancelled: result.cancelled === true, reconciled: result.reconciled === true, jobId, descendants: [], ...(result.hostCleanup ? { hostCleanup: result.hostCleanup } : {}) }; }
      catch { return { cancelled: !session.promptStarted && session.lastCleanup?.cleanupComplete === true,
        reconciled: session.lastCleanup?.reconciled === true, jobId, descendants: [], ...(session.lastCleanup?.hostCleanup ? { hostCleanup: session.lastCleanup.hostCleanup } : {}) }; }
    }
    const done = await release(session);
    if (done.transportStopped) sessions.delete(childId);
    return { cancelled: done.cleanupComplete, reconciled: done.reconciled, jobId, descendants: [], ...(done.hostCleanup ? { hostCleanup: done.hostCleanup } : {}) };
  }
  async function shutdown() {
    closing = true;
    const entries = [...sessions];
    const cancelled = await Promise.allSettled(entries.map(([childId, s]) => cancel({ childId, sessionId: s.sessionId, jobId: s.jobId })));
    const cleanedChildIds = entries.filter(([childId, s], index) => !unconfirmedHostChildren.has(childId) && s.accessMode !== HOST_ACCESS_MODE &&
      cancelled[index].status === 'fulfilled' && cancelled[index].value?.reconciled === true).map(([childId]) => childId);
    // A host launch in flight settles into its createSession, which sees
    // closing and reaps it. Any host transport still owned is reaped here.
    await Promise.allSettled([...hostLaunches]);
    await Promise.allSettled([...hostTransports].map(transport => transport.reap({ allowEscalated: true })));
    const result = await runtime.shutdown();
    const ownedProcessesConfirmedEmpty = result.confirmedEmpty === true && !sessions.size && !pending.size &&
      !hostTransports.size && !hostLaunches.size;
    return { confirmedEmpty: ownedProcessesConfirmedEmpty && !unconfirmedHostChildren.size,
      ownedProcessesConfirmedEmpty,
      cleanedChildIds, unconfirmedChildIds: [...new Set([...sessions.keys(), ...unconfirmedHostChildren])],
      unreconciledChildIds: [...new Set([...sessions.keys(), ...unconfirmedHostChildren])] };
  }
  return Object.freeze({ kind: 'mcode', label: 'MiniMax Code', resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    // Advertised only when the host injected its trusted launcher and the
    // runtime can name its own pinned identity. The host still owns route
    // qualification, the owner selection and the grant.
    trustedHost: trustedHostCapable,
    trustedHostTargetModes: trustedHostCapable ? MCODE_TRUSTED_HOST_TARGET_MODES : Object.freeze([]),
    preparedInputs: true,
    readOnlyRole: runtimeRole, worktreeRole: { roleId: 'mcode-worktree' },
    readinessCheck, discoverModelOptions,
    ...(typeof runtime.probeProviderHealth === 'function'
      ? { probeProviderHealth: runtime.probeProviderHealth } : {}),
    resolveTarget: async ({ targetMode, checkoutWriterProof }) => {
      if (targetMode === 'current-branch' && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? '')) return { target: checkoutWriterProof.checkoutPath };
      if (!['read-only', 'isolated-worktree'].includes(targetMode)) throw Error('Mcode target mode is unsupported');
      return { target: '/workspace' };
    }, createSession, resumeSession: witnessResume(resumeSession), sendMessage, setSessionEffort, cancel, shutdown, liveUsage,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.selection.runtimeRevision,
        installed: (await runtime.verifyRuntime({ fresh: false }))?.runtimeRevision ?? null } : null;
    },
  });
}

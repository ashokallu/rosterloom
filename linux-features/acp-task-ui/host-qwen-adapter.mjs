// Official Qwen ACP v1. The shared core owns wire/session state; this
// adapter owns exact selections, its native runtime and child ownership.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isBeforeTransportRefusal, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { isQwenEffortId } from './host-qwen-broker.mjs';
import { qwenProjectToolPermission } from './host-qwen-native.mjs';
import { QWEN_CLI_VERSION } from './host-qwen-runtime.mjs';

const selector = (job, id) => {
  const matches = job.configSelections.filter(x => x.id === id && x.type === 'select');
  return matches.length === 1 && matches[0].options.length > 0 && matches[0].options.length <= 32 ? matches[0] : null;
};
const selected = (job, id, value) => selector(job, id)?.currentValue === value;
export function qwenModelValue(value, models = []) {
  const match = typeof value === 'string' && /^([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})\(openai\)$/.exec(value);
  return match && models.some(row => (typeof row === 'string' ? row : row.id) === match[1]) ? match[1] : null;
}
const summary = terminal => ({ outcome: terminal?.outcome ?? null,
  completeness: terminal?.completeness ?? null, reason: terminal?.reason ?? null,
  stopReason: terminal?.stopReason ?? null, cleanup: terminal?.cleanup ?? null,
  ...(terminal?.failure ? { failure: terminal.failure } : {}) });

// Explicit full-host authority has no permission prompts to arbitrate: the
// owner's live selection is the grant. Answer a request only for the exact
// session while the job is not stopping, and only with its single allow-once
// option; anything else is left to the core's default refusal.
export function qwenTrustedHostPermission(permission, job) {
  if (job?.stopIntent !== 'NONE' || permission?.sessionId !== job.sessionId ||
      typeof permission?.toolCall?.toolCallId !== 'string' || !Array.isArray(permission.options)) return null;
  const once = permission.options.filter(option => option?.kind === 'allow_once' && typeof option.optionId === 'string');
  return once.length === 1 ? once[0].optionId : null;
}

// The target modes this adapter really starts under host authority. Each has its
// own proof below; the list is advertised only when the launch path exists.
export const QWEN_TRUSTED_HOST_TARGET_MODES = Object.freeze(['read-only', 'isolated-worktree', 'current-branch']);
const HOST_CLEANUP_SCOPE = Object.freeze({ scope: 'owned-process-group', completeHostScope: false,
  descendantsOutsideScope: 'not-observed' });
const canonicalDirectory = value => typeof value === 'string' && value.length < 4096 && path.isAbsolute(value) &&
  path.normalize(value) === value && value !== '/' && !value.endsWith('/') && !value.includes('\0');

// Authority and workspace are separate inputs. The host session runs as the
// desktop user wherever the owner pointed it; this proves only which workspace
// was granted and that it is still that workspace. It binds, mounts and
// reclassifies nothing.
async function resolveHostTarget({ targetMode, target, projectRoot, worktree, checkoutWriterProof, verifyCurrentCheckout }) {
  const stale = () => Error('Qwen selection or target is stale');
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

// An empty owned process group is the only cleanup the launcher observes. It is
// reported as exactly that, never as whole-host cleanup, so descendants that
// left the group or effects outside it stay visibly unobserved.
const hostScope = session => session?.accessMode === 'trusted-full-host' ? { hostCleanup: HOST_CLEANUP_SCOPE } : {};

const hostAccessConfirmed = launched => launched?.ok === true && launched.confined !== true &&
  launched.hostAccess?.runHostCommands === true && launched.hostAccess?.readHost === true &&
  launched.hostAccess?.writeHost === true && typeof launched.transport?.reap === 'function';

// The artifact this child's usage measurement is read from.
//
// A confined child writes its own Qwen session inside its own private sandbox
// home.
//
// A host-authority child has no private usage home: the CLI writes into the
// owner's own Qwen history, where every project keeps its chats. There the
// session id names this child's own chat file, so the owner's home plus that
// id is this child's artifact and no other child's.
export function qwenUsageArtifactLocator({ hostAccess = false, usageHome = null, ownerHome, sessionId = null } = {}) {
  if (hostAccess) {
    if (typeof ownerHome !== 'string' || ownerHome.length === 0 ||
        typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256) return null;
    return { agentKind: 'qwen', root: ownerHome, sessionId };
  }
  return typeof usageHome === 'string' && usageHome.length > 0
    ? { agentKind: 'qwen', root: usageHome, sessionId } : null;
}

export async function createQwenAdapter({ featureDir, coreDir = path.join(featureDir, 'acp'),
  runtime, createTrustedHostTransport = null, ownerHome: ownerHomeOption = null,
  createAssignmentTransport = null } = {}) {
  if (createTrustedHostTransport !== null && typeof createTrustedHostTransport !== 'function')
    throw new TypeError('Qwen trusted-host transport must be a function');
  if (createAssignmentTransport !== null && typeof createAssignmentTransport !== 'function')
    throw new TypeError('Qwen assignment transport must be a function');
  // The owner's own home. A host-authority session has no private usage home
  // of its own: the CLI writes into the owner's Qwen history, and the session
  // id names that child's own chat file there.
  const ownerHome = ownerHomeOption ?? os.homedir();
  if (typeof ownerHome !== 'string' || !path.isAbsolute(ownerHome))
    throw new TypeError('Qwen adapter requires an absolute owner home');
  // Capability needs the launcher plus both runtime proofs: the pinned profile
  // and the credential-isolation verdict. Without them the dispatcher sees an
  // unsupported adapter, not a sandbox pretending to be host access.
  const trustedHostCapable = typeof createTrustedHostTransport === 'function' &&
    typeof runtime?.verifyTrustedHostProfile === 'function' &&
    typeof runtime?.trustedHostIsolationProof === 'function';
  const verifiesApproval = typeof runtime?.verifyApprovedTrustedHostLaunch === 'function';
  const hostTransports = new Set(), hostLaunches = new Set();
  // An empty owned process group does not prove detached descendants stopped.
  // Retain that obligation even after the transport itself has been reaped.
  const unconfirmedHostChildren = new Set();
  const initial = await runtime.verifyRuntime({ fresh: true });
  if (!initial.eligible) throw Error(initial.reason ?? 'Qwen runtime is unavailable');
  let runtimeRevision = initial.runtimeRevision;
  const runtimeRole = { roleId: 'qwen-code-official-readonly-contributor', runtimeRevision };
  const { AcpControlCore, appendSessionUpdate } = await import(pathToFileURL(path.join(coreDir, 'core.mjs')).href);
  const sessions = new Map(), pending = new Set();
  let catalog = null, closing = false;
  async function proof(fresh = true) {
    const p = await runtime.verifyRuntime({ fresh });
    if (!p.eligible) throw Error(p.reason ?? 'Qwen runtime is unavailable');
    if (p.runtimeRevision !== runtimeRevision) {
      runtimeRevision = p.runtimeRevision;
      runtimeRole.runtimeRevision = runtimeRevision;
      catalog = null;
    }
    return p;
  }
  // The host route never reaches the confined runtime, and a refused or failed
  // host launch is an error: there is no fallback to a sandbox, because the
  // owner asked for host authority and a sandbox would misstate it.
  async function launchTrusted({ trustedHost, childId, projectRoot, worktree, targetMode, target, modelId, effortId,
    hostTarget, diagnostics, writerScopeAuthority }) {
    if (!trustedHostCapable) throw Error('Qwen trusted-host launch is unavailable');
    if (verifiesApproval) {
      // The approved launch is checked, with its own profile and isolation
      // proof, not whatever the owner's present catalog would produce.
      const approved = await runtime.verifyApprovedTrustedHostLaunch({
        runtimeDigest: trustedHost.selection.snapshot().runtimeDigest, modelId });
      if (approved?.state !== 'current')
        throw Error(`Qwen trusted-host approval cannot be used: ${approved?.changedInput ?? approved?.reason ?? 'runtime-mismatch'}`);
      trustedHost.selection.assertCurrent();
    } else {
      const profile = await runtime.verifyTrustedHostProfile();
      if (profile?.ok !== true) throw Error(`Qwen trusted-host profile is unavailable: ${profile?.reason ?? 'unverified'}`);
      // The owner's credential must not be handed to a process that repository
      // configuration could redirect. No recorded proof for this pinned runtime
      // means no launch.
      const isolation = await runtime.trustedHostIsolationProof();
      if (isolation?.ok !== true) throw Error(`Qwen trusted-host credential isolation is unproven: ${isolation?.reason ?? 'unverified'}`);
    }
    // Synchronous on purpose: the shared launcher asks before the process starts
    // and before every outgoing work frame. It fails closed when the adapter is
    // closing or the granted directory is no longer the one that was proven.
    const assertTargetCurrent = () => {
      if (closing) throw Error('Qwen adapter is shutting down');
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
      throw Error(closing ? 'Qwen adapter shut down during trusted-host launch'
        : `Qwen trusted-host launch refused: ${typeof launched?.reason === 'string' ? launched.reason : 'host access was not confirmed'}`);
    }
    // No broker exists on this route: the shape the session code relies on is
    // supplied with inert members instead of branching in every caller.
    return { transport, confined: false, hostAccess: launched.hostAccess, accessMode: 'trusted-full-host', assertTargetCurrent,
      workspace: hostTarget.root, brokerSnapshot: () => null, requestSpeed: () => null,
      revokeBrokerRequests: () => ({ revoked: false }),
      async beginPrompt(_jobId, beforeOpen) { if (typeof beforeOpen === 'function') await beforeOpen(); return null; },
      async endPrompt() {} };
  }
  async function connect(options, onUpdate, permissionDecision = null, onUnexpectedOutput = null, onPromptResponse = null) {
    let launched;
    if (options.trustedHost) launched = await launchTrusted(options);
    else {
      launched = await witnessLaunch(() => runtime.createConfinedTransport(options))();
      if (!launched.confined || typeof launched.transport?.reap !== 'function' ||
          ['revokeBrokerRequests', 'beginPrompt', 'endPrompt'].some(key => typeof launched[key] !== 'function')) {
        await launched.transport?.reap?.({ allowEscalated: true }); throw Error('Qwen transport is not confined');
      }
    }
    // Progress-only assignment channel. Confined launches authenticate
    // with the kernel verifier (sandbox ancestor); trusted-full-host
    // launches authenticate with a host token over OS-level trust (no
    // isolation claim). Both listen before the core is constructed and
    // register the tools by send interception on session/new|load|resume.
    let assignment = null;
    const assignmentHolder = { retired: false };
    try {
      if (options.assignment) {
        const binding = options.assignment.binding;
        const assertCurrent = () => { if (closing || assignmentHolder.retired) throw Error('Qwen session retired'); };
        const { attachMcpRegistration } = await import('./host-qwen-assignment.mjs');
        if (typeof createAssignmentTransport === 'function') {
          assignment = await createAssignmentTransport({ childId: options.childId,
            targetMode: options.targetMode, usageHome: launched.usageHome,
            transport: launched.transport, binding });
        } else if (launched.confined) {
          const { startQwenAssignment } = await import('./host-qwen-assignment.mjs');
          const runtimeProof = await proof();
          assignment = await startQwenAssignment({ featureDir, childId: options.childId,
            targetMode: options.targetMode, usageHome: launched.usageHome,
            writableHostPaths: [launched.runRoot, launched.sandboxHome, launched.workspaceHostPath, options.target].filter(Boolean),
            runRoot: launched.runRoot, workspaceHostPath: options.target ?? launched.workspaceHostPath,
            socketDir: launched.assignmentSocketDir ?? undefined, files: runtimeProof.files,
            transport: launched.transport, binding, assertCurrent, resume: options.assignment.resume === true,
            storageChildId: options.assignment.storageChildId });
        } else {
          const { startTrustedAssignment } = await import('./host-assignment-trusted.mjs');
          assignment = await startTrustedAssignment({ featureDir, coreDir,
            childId: options.childId, targetMode: options.targetMode,
            binding, assertCurrent });
        }
        // Agent-facing registration applies to whichever path produced the
        // assignment; without it the agent never sees the tools.
        if (assignment !== null)
          launched.transport = attachMcpRegistration(launched.transport, assignment.mcpServers);
      }
    } catch (error) {
      assignmentHolder.retired = true;
      try { launched.revokeBrokerRequests(); } catch {}
      try { await assignment?.close(); } catch {}
      try { await launched.transport.reap({ allowEscalated: true }); } catch {}
      throw error;
    }
    let core = null;
    try {
      const connectionId = 'qwen_' + randomUUID().replaceAll('-', '');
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
      assignmentHolder.retired = true;
      try { await assignment?.close(); } catch {}
      try { launched.revokeBrokerRequests(); } catch {}
      try { core?.shutdown(); } catch {}
      try { await launched.transport.reap({ allowEscalated: true }); } catch {}
      throw error;
    }
  }
  async function release(session) {
    if (session.assignmentHolder) session.assignmentHolder.retired = true;
    session.revokeBrokerRequests();
    let wireReleased = false;
    if (session.jobId && session.core.observe(session.jobId).phase === 'TERMINAL') {
      // Failed prompts can settle before accepted output finishes persisting.
      await session.core.waitForOutputCallbacks(session.jobId);
    }
    try { wireReleased = (await session.core.release(session.jobId)).released === true; } catch {}
    session.core.shutdown();
    // Retirement for the progress-only assignment channel: revoke witnesses
    // and unlink the socket before the sandbox is reaped. Never blocks
    // release: a hung assignment close must not hang the session.
    try { await session.assignment?.close(); } catch {}
    const cleanup = await session.transport.reap();
    // A host session owns no run root. Its proof is the launch layer's observed
    // empty owned process group, which is narrower than the whole host; that
    // scope stays visible on `cleanup.trustedHost` rather than being widened.
    const hostMode = session.accessMode === 'trusted-full-host';
    const empty = cleanup.status === 'CONFIRMED_EMPTY' && (hostMode
      ? cleanup.trustedHost?.confirmed === true : cleanup.runRootRemoved === true);
    return { wireReleased, transportStopped: empty, reconciled: empty && !hostMode,
      cleanupComplete: wireReleased && empty && !hostMode,
      cleanup, broker: session.brokerSnapshot(),
      ...(hostMode ? { hostCleanup: { ...HOST_CLEANUP_SCOPE, ownedProcessGroupEmpty: empty } } : {}) };
  }
  async function discoverModelOptions() {
    if (closing) return { refreshed: false, reason: 'Qwen is shutting down' };
    let session;
    try {
      const discoveryProof = await proof();
      const configured = typeof runtime.configuredModels === 'function' ? await runtime.configuredModels() : [];
      session = await connect({ discovery: true });
      let job = await session.core.createSession({ cwd: '/workspace' }); session.jobId = job.jobId;
      const models = selector(job, 'model');
      if (!models || !models.options.some(x => qwenModelValue(x.value, configured) !== null)) throw Error('Qwen advertised an unsupported provider/model');
      const modelOptions = [];
      for (const option of models.options.filter(x => qwenModelValue(x.value, configured))) {
        job = await session.core.setConfigOption(job.jobId, 'model', option.value);
        if (!selected(job, 'model', option.value)) throw Error('Qwen did not confirm model selection');
        const efforts = selector(job, 'reasoning_effort');
        const id = qwenModelValue(option.value, configured);
        const allowed = efforts?.options.filter(x => isQwenEffortId(x.value)) ?? [];
        modelOptions.push({ id, label: option.name, wireValue: option.value,
          effortOptions: allowed.length ? allowed.map(x => ({ id: x.value, label: x.name })) : [{ id: 'default', label: 'Default' }] });
      }
      const done = await release(session); session = null;
      if (!done.cleanupComplete) throw Error('Qwen discovery cleanup is unproven');
      if ((await proof()).runtimeRevision !== discoveryProof.runtimeRevision)
        throw Error('Qwen installation changed during discovery; retry');
      const publicCatalog = modelOptions.map(({ wireValue, ...row }) => row);
      // The owner's per-model settings also shape a launch. A name does not.
      const settings = id => {
        const row = configured.find(entry => (typeof entry === 'string' ? entry : entry.id) === id);
        if (row === null || typeof row !== 'object') return null;
        const { name, ...rest } = row; return rest;
      };
      catalog = { modelOptions, observedAt: new Date().toISOString(),
        modelIdentities: Object.fromEntries(modelOptions.map(row => [row.id, createHash('sha256')
          .update(JSON.stringify(['qwen-route-v1', row.wireValue, settings(row.id)])).digest('hex')])),
        catalogRevision: createHash('sha256').update(JSON.stringify(publicCatalog)).digest('hex') };
      return { refreshed: true };
    } catch (error) {
      if (session) await release(session).catch(() => {});
      return { refreshed: false, reason: 'Qwen model discovery failed' };
    }
  }
  async function readinessCheck(context) {
    let p; try { p = await proof(context?.fresh === true); } catch {}
    const eligible = !!p && !!catalog && Date.now() - Date.parse(catalog.observedAt) < 10 * 60_000;
    return { eligible, status: eligible ? 'ready' : p ? 'model-discovery-required' : 'not-ready',
      reason: eligible ? null : 'Qwen needs a ready runtime and model discovery',
      expectedVersion: QWEN_CLI_VERSION, installedVersion: p?.cliVersion ?? null,
      expectedCliVersion: QWEN_CLI_VERSION, installedCliVersion: p?.cliVersion ?? null,
      runtimeIdentityVerified: !!p, confinementVerified: eligible,
      runtimeRevision: p?.runtimeRevision ?? null, catalogRevision: catalog?.catalogRevision ?? null,
      modelOptions: eligible ? catalog.modelOptions.map(({ wireValue, ...row }) => row) : [],
      modelIdentities: eligible ? catalog.modelIdentities : {},
      modelDiscovery: catalog ? { source: 'acp-session-config', observedAt: catalog.observedAt,
        billing: 'managed-plan', provider: 'qwen-official' } : null };
  }
  async function createSession(options) {
    const { childId, targetMode, target, worktree, selection, projectRoot, onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse, preparedInputs, checkoutWriterProof, verifyCurrentCheckout, diagnostics = null, writerScopeAuthority = null, trustedHost = null, assignment = null } = options;
    const hostAccess = trustedHost !== null;
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (closing || sessions.has(childId) || pending.has(childId) || typeof childId !== 'string') throw Error('Qwen child already owned or shutting down');
    pending.add(childId);
    let session;
    try {
      await proof();
      const chosen = catalog?.modelOptions.find(x => x.id === selection?.modelId);
      // Host authority and the workspace target are separate inputs. The host
      // route proves the exact canonical target for its mode (resolveHostTarget)
      // and never mounts, binds or reclassifies it.
      const targetMatches = hostAccess ? QWEN_TRUSTED_HOST_TARGET_MODES.includes(targetMode)
        : targetMode === 'isolated-worktree'
        ? worktree?.lifecycleState === 'active' && typeof worktree.path === 'string' &&
          path.isAbsolute(worktree.path) && target === worktree.path
        : targetMode === 'current-branch' ? target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function'
        : targetMode === 'read-only' && target === '/workspace';
      if (!chosen || !chosen.effortOptions.some(x => x.id === selection.effortId) ||
          selection.catalogRevision !== catalog.catalogRevision || selection.runtimeRevision !== runtimeRevision ||
          !targetMatches) throw Error('Qwen selection or target is stale');
      const hostTarget = hostAccess ? await resolveHostTarget({ targetMode, target, projectRoot, worktree,
        checkoutWriterProof, verifyCurrentCheckout }) : null;
      const updates = [], projectApprovals = new Set();
      session = await connect({ childId, ...(assignment ? { assignment } : {}), targetMode, projectRoot, worktree, selection, preparedInputs,
        ...(hostAccess ? { trustedHost, hostTarget, writerScopeAuthority } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(targetMode === 'current-branch' ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        target: targetMode === 'isolated-worktree' ? worktree?.path : target,
        modelId: selection.modelId, effortId: selection.effortId }, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return onOutputChunk?.(update.content.text, owner.jobId);
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind,
          title: update.title ?? 'Qwen native tool', status: update.status ?? 'observed', observedAt: new Date().toISOString() });
      }, hostAccess ? qwenTrustedHostPermission : (permission, job) => {
        const toolName = permission?.toolCall?._meta?.toolName;
        if (typeof toolName === 'string' && toolName.startsWith('mcp__codex-assignment__')) {
          try { return session?.assignment?.ledger?.admit(permission, job, updates) ?? null; } catch { return null; }
        }
        return session?.transport?.projectToolsEnabled === true
          ? qwenProjectToolPermission(permission, job, updates, projectApprovals,
            session.transport.ownerMcpServers ?? null,
            session.transport.projectToolsBrowserEnabled === true) : null;
      }, onUnexpectedOutput, onPromptResponse);
      if (hostAccess) {
        session.assertTargetCurrent();
        if (targetMode === 'current-branch') {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
        if (preparedInputs) {
          const { verifyHarnessView } = await import('./host-input-staging.mjs');
          const view = await verifyHarnessView({ targetRoot: hostTarget.root, guestRoot: hostTarget.root, ...preparedInputs });
          if (!view.ok) throw Error(`Qwen host prepared inputs changed: ${view.reason}`);
        }
      }
      // Progress-only assignment channel: register the tools agent-facing
      // (mcpServers on session/new) when the parent requested one. The
      // server listens before the core call so the sandbox relay can
      // connect on demand. Trusted-host launches have no sandbox ancestor
      // for the kernel verifier and stay without assignment tools.
      // The agent-facing tools were registered by send interception before
      // this call (see below); the core option path is denied by design.
      let job = await session.core.createSession({ cwd: hostAccess ? hostTarget.root : '/workspace' }); session.jobId = job.jobId;
      if (session.assignment) session.assignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId,
        ...(session.confined === false ? { core: session.core } : {}) });
      job = await session.core.setConfigOption(job.jobId, 'model', chosen.wireValue);
      if (selection.effortId !== 'default') job = await session.core.setConfigOption(job.jobId, 'reasoning_effort', selection.effortId);
      if (!selected(job, 'model', chosen.wireValue) ||
          (selection.effortId !== 'default' && !selected(job, 'reasoning_effort', selection.effortId)) || closing) throw Error('Qwen selection echo or ownership changed');
      session.assertTargetCurrent?.();
      Object.assign(session, { sessionId: job.sessionId, updates, selection, active: null, promptActive: false, cancelling: false,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null });
      // The artifact this child's measurement is read from. A host-authority
      // session has no private home, so this names the owner's own history
      // and the session id that picks this child's chat file out of it.
      const usageArtifact = qwenUsageArtifactLocator({ hostAccess, usageHome: session.usageHome,
        ownerHome, sessionId: job.sessionId });
      session.usageArtifact = usageArtifact;
      sessions.set(childId, session);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId,
        provider: 'qwen-official', model: selection.modelId, observedModelId: selection.modelId,
        observedEffortId: selection.effortId, ...(hostAccess ? { accessMode: 'trusted-full-host' } : {}),
        observedConfigSource: 'acp-session-config-echo', observedConfigAt: new Date().toISOString(),
        // The child's own usage artifact, published at session open so the
        // host can read it while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }) };
    } catch (error) { if (session) await release(session).catch(() => {}); throw error; }
    finally { pending.delete(childId); }
  }
  async function resumeSession(options) {
    const { childId, sessionId: resumeSessionId, priorChildId, targetMode, target, worktree, selection, projectRoot, onProgress, onOutputChunk, onUnexpectedOutput, onPromptResponse, preparedInputs, checkoutWriterProof, verifyCurrentCheckout, diagnostics = null, writerScopeAuthority = null, trustedHost = null, assignment = null } = options;
    const hostAccess = trustedHost !== null;
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (closing || sessions.has(childId) || pending.has(childId) || typeof childId !== 'string') throw Error('Qwen child already owned or shutting down');
    if (typeof resumeSessionId !== 'string' || resumeSessionId.length === 0) throw Error('Qwen resume requires a prior sessionId');
    pending.add(childId);
    let session;
    try {
      await proof();
      const chosen = catalog?.modelOptions.find(x => x.id === selection?.modelId);
      const targetMatches = hostAccess ? QWEN_TRUSTED_HOST_TARGET_MODES.includes(targetMode)
        : targetMode === 'isolated-worktree'
        ? worktree?.lifecycleState === 'active' && typeof worktree.path === 'string' &&
          path.isAbsolute(worktree.path) && target === worktree.path
        : targetMode === 'current-branch' ? target === projectRoot && target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === 'function'
        : targetMode === 'read-only' && target === '/workspace';
      if (!chosen || !chosen.effortOptions.some(x => x.id === selection.effortId) ||
          selection.catalogRevision !== catalog.catalogRevision || selection.runtimeRevision !== runtimeRevision ||
          !targetMatches) throw Error('Qwen selection or target is stale');
      const hostTarget = hostAccess ? await resolveHostTarget({ targetMode, target, projectRoot, worktree,
        checkoutWriterProof, verifyCurrentCheckout }) : null;
      const updates = [], projectApprovals = new Set();
      session = await connect({ childId, ...(assignment ? { assignment } : {}), ...(priorChildId ? { priorChildId } : {}), targetMode, projectRoot, worktree, selection, preparedInputs,
        ...(hostAccess ? { trustedHost, hostTarget, writerScopeAuthority } : {}),
        ...(diagnostics === null ? {} : { diagnostics }),
        ...(targetMode === 'current-branch' ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        target: targetMode === 'isolated-worktree' ? worktree?.path : target,
        modelId: selection.modelId, effortId: selection.effortId }, (update, owner) => {
        appendSessionUpdate(updates, { update, jobId: owner.jobId, observedAt: new Date().toISOString() });
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return onOutputChunk?.(update.content.text, owner.jobId);
        if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) onProgress?.({ kind: 'tool-call', toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind,
          title: update.title ?? 'Qwen native tool', status: update.status ?? 'observed', observedAt: new Date().toISOString() });
      }, hostAccess ? qwenTrustedHostPermission : (permission, job) => {
        const toolName = permission?.toolCall?._meta?.toolName;
        if (typeof toolName === 'string' && toolName.startsWith('mcp__codex-assignment__')) {
          try { return session?.assignment?.ledger?.admit(permission, job, updates) ?? null; } catch { return null; }
        }
        return session?.transport?.projectToolsEnabled === true
          ? qwenProjectToolPermission(permission, job, updates, projectApprovals,
            session.transport.ownerMcpServers ?? null,
            session.transport.projectToolsBrowserEnabled === true) : null;
      }, onUnexpectedOutput, onPromptResponse);
      if (hostAccess) session.assertTargetCurrent();
      // Session resume re-registers the same interception (fresh server on
      // the new sandbox home, same lane scope so reports persist).
      let job = await session.core.resumeSession({ sessionId: resumeSessionId, cwd: hostAccess ? hostTarget.root : '/workspace' }); session.jobId = job.jobId;
      if (session.assignment) session.assignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId,
        ...(session.confined === false ? { core: session.core } : {}) });
      job = await session.core.setConfigOption(job.jobId, 'model', chosen.wireValue);
      if (selection.effortId !== 'default') job = await session.core.setConfigOption(job.jobId, 'reasoning_effort', selection.effortId);
      if (!selected(job, 'model', chosen.wireValue) ||
          (selection.effortId !== 'default' && !selected(job, 'reasoning_effort', selection.effortId)) || closing) throw Error('Qwen selection echo or ownership changed');
      session.assertTargetCurrent?.();
      Object.assign(session, { sessionId: job.sessionId, updates, selection, active: null, promptActive: false, cancelling: false,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null });
      // The artifact this child's measurement is read from. A host-authority
      // session has no private home, so this names the owner's own history
      // and the session id that picks this child's chat file out of it.
      const usageArtifact = qwenUsageArtifactLocator({ hostAccess, usageHome: session.usageHome,
        ownerHome, sessionId: job.sessionId });
      session.usageArtifact = usageArtifact;
      sessions.set(childId, session);
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId: session.connectionId,
        provider: 'qwen-official', model: selection.modelId, observedModelId: selection.modelId,
        observedEffortId: selection.effortId, ...(hostAccess ? { accessMode: 'trusted-full-host' } : {}),
        observedConfigSource: 'acp-session-config-echo', observedConfigAt: new Date().toISOString(),
        // The child's own usage artifact, published at session open so the
        // host can read it while the turn is still running.
        ...(usageArtifact === null ? {} : { usageArtifact }),
        resumed: true, resumedFromSessionId: resumeSessionId };
    } catch (error) { if (session) await release(session).catch(() => {}); throw error; }
    finally { pending.delete(childId); }
  }
  async function sendMessage({ childId, sessionId, jobId, text, onLocalWrite, verifyCurrentCheckout, captureUsageArtifact, assertPromptRouteNotPaused }) {
    const session = sessions.get(childId);
    if (closing || !session || session.active || session.cancelling || session.sessionId !== sessionId || session.jobId !== jobId) throw Error('Qwen prompt does not own the available session');
    session.promptStarted = false; session.lastCleanup = null;
    const operation = (async () => {
      try {
        if ((await proof()).runtimeRevision !== session.selection.runtimeRevision) throw Error('Qwen runtime changed before prompt');
        if (closing || session.cancelling) throw Error('Qwen prompt retired before invocation');
        session.assertTargetCurrent?.();
        const current = session.core.observe(jobId);
        const model = catalog.modelOptions.find(x => x.id === session.selection.modelId);
        if (!selected(current, 'model', model.wireValue) ||
            (session.selection.effortId !== 'default' && !selected(current, 'reasoning_effort', session.selection.effortId))) throw Error('Qwen selection changed before prompt');
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          if (closing || session.cancelling) throw Error('Qwen prompt retired before invocation');
        }
        const start = session.updates.length, writes = [];
        session.transport.onLocalWrite?.(event => {
          if (event.method === 'session/prompt' && onLocalWrite) writes.push(Promise.resolve(onLocalWrite(event)));
        });
        const promptScope = await session.beginPrompt(jobId, async () => {
          if (closing || session.cancelling) throw Error('Qwen prompt retired before invocation');
          session.assertTargetCurrent?.();
          if (session.currentCheckoutProof) {
            const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
            await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          }
          if (closing || session.cancelling) throw Error('Qwen prompt retired before invocation');
          session.assertTargetCurrent?.();
        });
        let terminal;
        try {
          if (closing || session.cancelling) throw Error('Qwen prompt retired before invocation');
          if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
          session.promptActive = true; session.promptStarted = true;
          terminal = await session.core.prompt(jobId, text);
        } finally {
          session.promptActive = false;
          // A confined witness is valid only for the just-settled job. Keep
          // the session socket for the next prompt, but retire this ledger
          // before asynchronous prompt cleanup begins.
          if (session.confined !== false) session.assignment?.retire();
          await session.endPrompt(promptScope);
        }
        const originalTerminalJson = JSON.stringify(terminal);
        session.transport.onLocalWrite?.(null); await Promise.all(writes);
        const turn = session.updates.slice(start).filter(x => x.jobId === jobId);
        const output = turn.filter(x => x.update.sessionUpdate === 'agent_message_chunk' && x.update.content?.type === 'text')
          .map(x => x.update.content.text).join('');
        if (Buffer.byteLength(output) > 4 * 1024 * 1024) throw Error('Qwen turn output exceeded its bound');
        const messages = output ? [{ actor: 'agent', text: output, messageId: 'm_' + randomUUID().replaceAll('-', '') }] : [];
        const complete = terminal.outcome === 'SUCCEEDED' && terminal.completeness === 'COMPLETE' && terminal.admissible === true;
        session.lastTurnUpdates = turn.map(x => x.update);
        // The artifact tier reads this child's own Qwen session: inside this
        // child's own sandbox home, or inside the owner's own history when the
        // child runs with host authority. The adapter only names that artifact;
        // the host resolves the file and parses it.
        const usageArtifact = session.usageArtifact ?? null;
        const usageEvidence = usageArtifact ? { usageArtifact } : {};
        // Capture before either branch can release the sandbox: the host owns
        // the parse, but only the adapter knows the last moment the home is
        // still present.
        if (usageArtifact && typeof captureUsageArtifact === "function") {
          usageEvidence.usageCaptured = await captureUsageArtifact(usageArtifact);
        }
        const speed = session.requestSpeed?.();
        if (speed && !usageEvidence.usageCaptured?.speed) {
          const measured = { ...speed, source: 'broker-observed', method: 'qwen-broker-v1', observedAt: new Date().toISOString() };
          if (usageEvidence.usageCaptured) usageEvidence.usageCaptured = {
            ...usageEvidence.usageCaptured,
            speed: measured,
          };
          else usageEvidence.usageSpeed = measured;
        }
        if (!closing && complete) {
          const next = session.core.continueSession(jobId); session.jobId = next.jobId; session.updates.length = 0;
          if (session.confined !== false && session.assignment)
            session.assignment.attachJob({ jobId: next.jobId, sessionId: next.sessionId });
          return { turnComplete: true, sessionClosed: false, nextJobId: next.jobId, terminalSummary: summary(terminal), originalTerminalJson, messages, ...usageEvidence };
        }
        const done = await release(session);
        session.lastCleanup = done;
        if (done.transportStopped) sessions.delete(childId);
        return { turnComplete: false, sessionClosed: done.transportStopped, ...done,
          cancelled: done.cleanupComplete && terminal.outcome === 'CANCELLED', terminalSummary: summary(terminal), originalTerminalJson, messages, ...usageEvidence };
      } catch (error) {
        session.transport.onLocalWrite?.(null);
        try {
          if (error && typeof error === 'object') {
            const usageArtifact = session.usageArtifact ?? null;
            if (usageArtifact !== null && typeof captureUsageArtifact === 'function') {
              const captured = await captureUsageArtifact(usageArtifact);
              if (captured) { error.usageArtifact = usageArtifact; error.usageCaptured = captured; }
            }
          }
        } catch { /* Preserve the original prompt failure. */ }
        try {
          const speed = session.requestSpeed?.();
          if (speed && error && typeof error === 'object' && !error.usageCaptured?.speed) error.usageSpeed = { ...speed, source: 'broker-observed',
            method: 'qwen-broker-v1', observedAt: new Date().toISOString() };
        } catch { /* Preserve the original prompt failure. */ }
        const done = await release(session);
        session.lastCleanup = done;
        if (done.transportStopped) sessions.delete(childId);
        if (done.hostCleanup && error && typeof error === 'object') {
          try { error.hostCleanup = done.hostCleanup; } catch {}
        }
        throw error;
      }
    })();
    session.active = operation;
    try { return await operation; } finally { if (session.active === operation) session.active = null; }
  }
  // The request rate the broker has measured for this child's session so far.
  //
  // The host reads the CLI's response-duration telemetry separately. When it
  // is unavailable, the confined route can still supply its broker measurement.
  // A trusted-host session has no broker and never invents a zero rate.
  function liveUsage({ childId } = {}) {
    const session = sessions.get(childId);
    const measured = session?.requestSpeed?.();
    if (!measured) return null;
    return { ...measured, source: 'broker-observed', method: 'qwen-broker-v1',
      observedAt: new Date().toISOString() };
  }
  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) return { cancelled: false, reconciled: false, jobId };
    session.cancelling = true;
    session.revokeBrokerRequests();
    if (session.active) {
      if (session.promptActive) try { session.core.cancel(jobId); } catch {}
      try { const result = await session.active; return { cancelled: result.cancelled === true, reconciled: result.reconciled === true, jobId, descendants: [], ...hostScope(session), ...(result.hostCleanup ? { hostCleanup: result.hostCleanup } : {}) }; }
      catch { return { cancelled: !session.promptStarted && session.lastCleanup?.cleanupComplete === true,
        reconciled: session.lastCleanup?.reconciled === true, jobId, descendants: [], ...hostScope(session),
        ...(session.lastCleanup?.hostCleanup ? { hostCleanup: session.lastCleanup.hostCleanup } : {}) }; }
    }
    const done = await release(session);
    if (done.transportStopped) sessions.delete(childId);
    return { cancelled: done.cleanupComplete, reconciled: done.reconciled, jobId, descendants: [],
      ...(done.hostCleanup ? { hostCleanup: done.hostCleanup } : {}) };
  }
  async function shutdown() {
    closing = true;
    await Promise.allSettled([...sessions].map(([childId, s]) => cancel({ childId, sessionId: s.sessionId, jobId: s.jobId })));
    await Promise.allSettled([...hostLaunches]);
    await Promise.allSettled([...hostTransports].map(transport => transport.reap()));
    const result = await runtime.shutdown();
    const ownedProcessesConfirmedEmpty = result.confirmedEmpty === true && !sessions.size && !pending.size &&
      !hostTransports.size && !hostLaunches.size;
    return { confirmedEmpty: ownedProcessesConfirmedEmpty && !unconfirmedHostChildren.size,
      ownedProcessesConfirmedEmpty,
      unreconciledChildIds: [...new Set([...sessions.keys(), ...unconfirmedHostChildren])] };
  }
  return Object.freeze({ kind: 'qwen-code', label: 'Qwen Code', resumeNeedsSessionHome: true,
    trustedHost: trustedHostCapable,
    toolNetworkIsolation: true,
    trustedHostTargetModes: trustedHostCapable ? QWEN_TRUSTED_HOST_TARGET_MODES : Object.freeze([]),
    preparedInputs: true,
    readOnlyRole: runtimeRole, worktreeRole: { roleId: 'qwen-code-worktree' },
    readinessCheck, discoverModelOptions,
    resolveTarget: async ({ targetMode, checkoutWriterProof }) => {
      if (targetMode === 'current-branch' && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? '')) return { target: checkoutWriterProof.checkoutPath };
      if (!['read-only', 'isolated-worktree'].includes(targetMode)) throw Error('Qwen target mode is unsupported');
      return { target: '/workspace' };
    }, createSession, resumeSession: witnessResume(resumeSession), sendMessage, cancel, shutdown, liveUsage,
    // The comparison a trusted launch repeats, offered before the host reserves
    // an intent, a child or a session.
    ...(trustedHostCapable && verifiesApproval ? { verifyTrustedHostBinding: ({ runtimeDigest, agentConfig } = {}) =>
      runtime.verifyApprovedTrustedHostLaunch({ runtimeDigest, modelId: agentConfig?.modelId }) } : {}),
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.selection.runtimeRevision,
        installed: (await runtime.verifyRuntime({ fresh: false }))?.runtimeRevision ?? null } : null;
    },
  });
}

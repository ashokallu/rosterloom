import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MIMO_CLI_VERSION,
  MIMO_READ_ROLE,
  MIMO_TRUSTED_HOST_TARGET_MODES,
  mimoModelOptions,
  mimoCancellationComplete,
} from "./host-mimo-contract.mjs";
import { isBeforeTransportRefusal, witnessLaunch, witnessResume } from "./host-catalog-lease.mjs";
import { assertMimoNativeSelection } from "./host-mimo-native.mjs";

const TRUSTED_HOST_ACCESS_MODE = "trusted-full-host";

// The selected host session already holds the desktop user's authority, and
// the owner's selection is the permission input. A residual native question is
// answered once for this exact session, never with a standing allow.
function trustedHostPermission(permission, job) {
  if (job.stopIntent !== "NONE" || permission?.sessionId !== job.sessionId ||
      typeof permission.toolCall?.toolCallId !== "string" || !Array.isArray(permission.options)) return null;
  const once = permission.options.filter(option => option?.kind === "allow_once" &&
    typeof option.optionId === "string" && option.optionId.length > 0);
  return once.length === 1 ? once[0].optionId : null;
}

function trustedHostStarted(launched) {
  return launched?.ok !== false && launched?.confined !== true &&
    launched?.hostAccess?.readHost === true && launched.hostAccess.writeHost === true &&
    launched.hostAccess.runHostCommands === true && typeof launched.transport?.reap === "function";
}

function allowWriterShellDelete(permission) {
  const tool = permission?.toolCall;
  const input = tool?.rawInput;
  if (tool?.title !== 'bash_delete' || !['other', 'execute'].includes(tool.kind) ||
      typeof input?.command !== 'string' || !input.command.trim() ||
      !Array.isArray(input.deletes) || input.deletes.length === 0 ||
      input.deletes.some(value => typeof value !== 'string')) return null;
  const allow = permission.options?.filter(option => option.kind === 'allow_once' &&
    typeof option.optionId === 'string' && option.optionId.length > 0);
  return allow?.length === 1 ? allow[0].optionId : null;
}

export async function createMimoAdapter({
  featureDir,
  coreDir = path.join(featureDir, "acp"),
  runtime,
  createTrustedHostTransport = null,
} = {}) {
  if (createTrustedHostTransport !== null && typeof createTrustedHostTransport !== "function")
    throw TypeError("MiMo trusted-host transport must be a host-owned function");
  const initial = await runtime.verifyRuntime();
  if (!initial.eligible) throw Error(initial.reason ?? "MiMo runtime is unavailable");
  const { AcpControlCore, appendSessionUpdate } = await import(
    pathToFileURL(path.join(coreDir, "core.mjs")).href
  );
  // Advertised only when the host injected its launcher and this runtime can
  // attach the parent broker the host configuration names.
  const hostCapable = typeof createTrustedHostTransport === "function" &&
    typeof runtime.prepareTrustedHostSession === "function";
  const sessions = new Map(),
    pending = new Set(),
    hostLaunches = new Set(),
    hostTransports = new Set();
  let catalog = null,
    discoveriesStarted = 0,
    publishedDiscovery = 0,
    closing = false,
    hostSessionsStarted = 0,
    runtimeRevision = initial.runtimeRevision;
  async function proof({ fresh = true } = {}) {
    const value = await runtime.verifyRuntime({ fresh });
    if (!value.eligible) throw Error(value.reason ?? 'MIMO_RUNTIME_UNAVAILABLE');
    if (value.runtimeRevision !== runtimeRevision) { catalog = null; runtimeRevision = value.runtimeRevision; }
    return value;
  }
  async function connect(options, onUpdate, onUnexpectedOutput = null, onPromptResponse = null) {
    const launched = await witnessLaunch(() => runtime.createConfinedTransport(options))();
    if (!launched.confined || typeof launched.transport?.reap !== "function")
      throw Error("MIMO_TRANSPORT_UNCONFINED");
    const session = await attach(launched, options, onUpdate, onUnexpectedOutput, onPromptResponse);
    session.launchedRevision = launched.runtimeRevision;
    return session;
  }
  // The two launchers are never interchangeable: a host selection reaches only
  // the host launcher, and a refused host launch is an error, not a sandbox.
  async function launchTrustedHost({ trustedHost, childId, parentTaskId, targetMode, target, worktree,
    projectRoot, diagnostics, modelId, effortId, hostCwd, assertTargetCurrent }) {
    const hostSession = await runtime.prepareTrustedHostSession({ childId, modelId, effortId });
    let launched;
    try {
      const launch = Promise.resolve().then(() => witnessLaunch(createTrustedHostTransport)({
        childId, parentTaskId, targetMode, target, worktree, projectRoot, diagnostics, modelId, effortId,
        workspaceClaim: { targetMode, root: hostCwd }, assertTargetCurrent, trustedHost,
      }));
      hostLaunches.add(launch);
      try { launched = await launch; } finally { hostLaunches.delete(launch); }
    } catch (error) {
      // The launcher could not say whether anything ran: hold the host route.
      await hostSession.close({ ownedGroupEmpty: false }).catch(() => {});
      throw error;
    }
    if (!trustedHostStarted(launched)) {
      let ownedGroupEmpty;
      if (launched?.cleanup?.executionPossible === true)
        ownedGroupEmpty = launched.cleanup.wireCleanup?.status === "CONFIRMED_EMPTY";
      else if (typeof launched?.transport?.reap === "function") {
        try { ownedGroupEmpty = (await launched.transport.reap({ allowEscalated: true }))?.status === "CONFIRMED_EMPTY"; }
        catch { ownedGroupEmpty = false; }
      } else ownedGroupEmpty = launched?.ok === false;
      await hostSession.close({ ownedGroupEmpty }).catch(() => {});
      if (launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
        throw launched.startupError;
      const reason = typeof launched?.reason === "string" && launched.reason ? `: ${launched.reason}` : "";
      throw Object.assign(Error(`MiMo transport did not confirm trusted host access${reason}`),
        { code: "MIMO_TRUSTED_HOST_LAUNCH_REFUSED", launchReason: launched?.reason ?? null });
    }
    const transport = launched.transport;
    const originalReap = transport.reap.bind(transport);
    let cleanup = null;
    hostTransports.add(transport);
    hostSessionsStarted++;
    transport.reap = (...args) => (cleanup ??= (async () => {
      let result;
      try { result = await originalReap(...args); }
      catch (error) {
        await hostSession.close({ ownedGroupEmpty: false }).catch(() => {});
        throw error;
      }
      const ownedGroupEmpty = result?.status === "CONFIRMED_EMPTY";
      let broker;
      try { broker = await hostSession.close({ ownedGroupEmpty }); }
      catch (error) { broker = { brokerClosed: false, reason: error.message }; }
      const status = ownedGroupEmpty && broker.brokerClosed === true ? "CONFIRMED_EMPTY" : "UNPROVEN";
      if (status === "CONFIRMED_EMPTY") hostTransports.delete(transport);
      // An empty owned process group is the only scope observed. It is not a
      // whole-host cleanup or stable-inventory proof.
      return { ...result, status, brokerClosed: broker.brokerClosed === true,
        providerEgress: broker.providerEgress ?? null, hostScopeConfirmed: false };
    })());
    return {
      transport,
      confined: false,
      accessMode: TRUSTED_HOST_ACCESS_MODE,
      hostAccess: { ...launched.hostAccess },
      usageHome: hostSession.usageHome,
      brokerSnapshot: hostSession.brokerSnapshot,
      beginPrompt: hostSession.beginPrompt,
      endPrompt: hostSession.endPrompt,
      stopNewBrokerRequests: hostSession.stopNewBrokerRequests,
      revokeBrokerRequests: hostSession.revokeBrokerRequests,
    };
  }
  async function attach(launched, options, onUpdate, onUnexpectedOutput = null, onPromptResponse = null) {
    const hostAccess = launched.accessMode === TRUSTED_HOST_ACCESS_MODE;
    const connectionId = "mimo_" + randomUUID().replaceAll("-", "");
    let session = null;
    let core = null;
    try {
      core = new AcpControlCore({
        transport: launched.transport,
        connectionId,
        coreInstanceId: connectionId,
        hostCapabilities: [
          "session.new",
          "session.prompt",
          "session.cancel",
          "session.update",
          "session.close",
          "session.resume",
        ],
        requestTimeoutMs: 30000,
        promptRequestTimeoutMs: null,
        promptIdleTimeoutMs: null,
        promptToolIdleTimeoutMs: null,
        maxEventsPerJob: 4096, compactDiagnosticEvents: true,
        clock: { schedule: setTimeout, cancel: clearTimeout },
        ...(hostAccess ? { permissionDecision: trustedHostPermission }
          : ["isolated-worktree", "current-branch"].includes(options.targetMode)
            ? { permissionDecision: allowWriterShellDelete } : {}),
        ...(onUpdate ? { onSessionUpdate: onUpdate } : {}),
        ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
        ...(typeof onUnexpectedOutput === "function" ? { onUnexpectedOutput } : {}),
      });
      session = { ...launched, core, connectionId };
      await core.initialize();
      return session;
    } catch (error) {
      try { core?.shutdown(); } catch {}
      try { await launched.transport.reap({ allowEscalated: true }); } catch {}
      throw error;
    }
  }
  async function release(session) {
    try { if (session.assignmentHolder) session.assignmentHolder.retired = true; } catch {}
    try { await session.assignment?.close(); } catch {}
    session.revokeBrokerRequests();
    let wireReleased = false;
    if (session.jobId && session.core.observe(session.jobId).phase === "TERMINAL") {
      // A failed turn can settle before accepted output finishes persisting.
      // Drain those callbacks before release without changing the terminal result.
      await session.core.waitForOutputCallbacks(session.jobId);
    }
    try {
      wireReleased =
        (await session.core.release(session.jobId)).released === true;
    } catch {}
    session.core.shutdown();
    const cleanup = await session.transport.reap({ allowEscalated: true });
    const reconciled = cleanup.status === "CONFIRMED_EMPTY" &&
      (session.accessMode === TRUSTED_HOST_ACCESS_MODE ? cleanup.brokerClosed === true
        : cleanup.runRootRemoved === true);
    return { reconciled, cleanupComplete: reconciled && wireReleased, cleanup };
  }
  async function discoverModelOptions() {
    if (closing) return { refreshed: false, reason: "MiMo is shutting down" };
    const discovery = ++discoveriesStarted;
    let session;
    try {
      const { runtimeRevision: observedRevision } = await proof();
      session = await connect({ discovery: true });
      let job = await session.core.createSession({ cwd: "/workspace" });
      session.jobId = job.jobId;
      const modelOptions = mimoModelOptions(job);
      const { launchedRevision } = session;
      const done = await release(session);
      session = null;
      if (!done.cleanupComplete) throw Error("MIMO_DISCOVERY_CLEANUP_UNPROVEN");
      // These rows belong to the runtime that was launched, and nothing else has
      // to notice an update between the check above and that launch.
      if (launchedRevision !== observedRevision || observedRevision !== runtimeRevision) throw Error("MIMO_RUNTIME_CHANGED_DURING_DISCOVERY");
      // A refresh that started later has already published what it observed.
      if (discovery < publishedDiscovery) return { refreshed: true };
      publishedDiscovery = discovery;
      const publicCatalog = modelOptions.map(({ wireValues, ...row }) => row);
      catalog = {
        modelOptions,
        observedAt: new Date().toISOString(),
        modelIdentities: Object.fromEntries(modelOptions.map((row) => [row.id, createHash("sha256")
          .update(JSON.stringify(["mimo-route-v1", row.wireValues])).digest("hex")])),
        catalogRevision: createHash("sha256")
          .update(JSON.stringify(publicCatalog))
          .digest("hex"),
      };
      return { refreshed: true };
    } catch (error) {
      if (session) await release(session);
      return { refreshed: false, reason: error.message };
    }
  }
  async function readinessCheck(context) {
    let p;
    try {
      p = await proof({ fresh: context?.fresh === true });
    } catch {}
    const eligible =
      !!p && !!catalog && Date.now() - Date.parse(catalog.observedAt) < 600000;
    return {
      eligible,
      status: eligible ? "ready" : p ? "model-discovery-required" : "not-ready",
      reason: eligible
        ? null
        : "MiMo needs a ready runtime and model discovery",
      expectedVersion: MIMO_CLI_VERSION,
      installedVersion: p?.cliVersion ?? null,
      expectedCliVersion: MIMO_CLI_VERSION,
      installedCliVersion: p?.cliVersion ?? null,
      runtimeIdentityVerified: !!p,
      confinementVerified: eligible,
      runtimeRevision: p?.runtimeRevision ?? null,
      catalogRevision: catalog?.catalogRevision ?? null,
      modelOptions: eligible
        ? catalog.modelOptions.map(({ wireValues, ...row }) => row)
        : [],
      modelIdentities: eligible ? catalog.modelIdentities : {},
      modelDiscovery: catalog
        ? {
            source: "acp-session-config",
            observedAt: catalog.observedAt,
            provider: "xiaomi",
            billing: "token-plan",
          }
        : null,
    };
  }
  async function openSession(options) {
    const {
      childId,
      sessionId: resumeSessionId = null,
      selection,
      targetMode,
      target,
      projectRoot,
      onOutputChunk,
      onUnexpectedOutput,
      onPromptResponse,
      onProgress,
      worktree,
      preparedInputs,
      checkoutWriterProof,
      verifyCurrentCheckout,
      diagnostics = null,
      trustedHost = null,
      writerScopeAuthority = null,
      parentTaskId = null,
      assignment = null,
    } = options;
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('MiMo resume requires a prior sessionId');
    if (closing || sessions.has(childId) || pending.has(childId) || !childId)
      throw Error("MIMO_CHILD_NOT_AVAILABLE");
    const hostAccess = trustedHost !== null && trustedHost !== undefined;
    if (hostAccess && (typeof trustedHost !== "object" || trustedHost.selection == null || !hostCapable))
      throw Error("MIMO_TRUSTED_HOST_UNAVAILABLE: trusted-host selection or host launcher is unavailable");
    pending.add(childId);
    let session;
    let sessionAssignment = null;
    const assignmentHolder = { retired: false };
    try {
      await proof();
      const model = catalog?.modelOptions.find(
        (row) => row.id === selection?.modelId,
      );
      const directTargetValid = targetMode === "current-branch" && target === projectRoot &&
        target === checkoutWriterProof?.checkoutPath && typeof verifyCurrentCheckout === "function";
      if (
        !(targetMode === "read-only" && target === "/workspace" || targetMode === "isolated-worktree" &&
          worktree?.lifecycleState === "active" && typeof worktree.path === "string" &&
          path.isAbsolute(worktree.path) && target === worktree.path || directTargetValid) ||
        !model ||
        !model.wireValues[selection.effortId] ||
        selection.catalogRevision !== catalog.catalogRevision ||
        selection.runtimeRevision !== runtimeRevision
      )
        throw Error("MIMO_EXACT_READ_SELECTION_REQUIRED");
      // Host authority describes the process, not the workspace. The target
      // only chooses the exact directory the host session starts in.
      let hostCwd = null;
      let hostTargetIdentity = null;
      const assertTargetCurrent = () => {
        if (hostAccess && targetMode === "isolated-worktree" &&
            (writerScopeAuthority?.schema !== 1 || typeof writerScopeAuthority.isCurrent !== "function" ||
              writerScopeAuthority.isCurrent() !== true)) throw Error("ACP_WRITER_TARGET_AUTHORIZATION_CHANGED");
        if (hostAccess && hostTargetIdentity !== null) {
          try {
            const info = statSync(hostCwd);
            if (!info.isDirectory() || realpathSync(hostCwd) !== hostCwd ||
                `${info.dev}:${info.ino}` !== hostTargetIdentity) throw Error("changed");
          } catch { throw Error("trusted-host workspace target changed"); }
        }
      };
      const assertHostTarget = async () => {
        assertTargetCurrent();
        if (directTargetValid) {
          const { assertCurrentCheckoutPrompt } = await import("./host-project-context.mjs");
          await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
        }
        if ((await realpath(hostCwd).catch(() => null)) !== hostCwd)
          throw Error("MIMO_TRUSTED_HOST_WORKSPACE_REQUIRED");
        if (targetMode === "isolated-worktree" && !(await lstat(path.join(hostCwd, ".git")).catch(() => null))?.isDirectory())
          throw Error("MIMO_INDEPENDENT_GIT_REQUIRED");
      };
      if (hostAccess) {
        const absolute = (value) => typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value;
        hostCwd = targetMode === "read-only" ? (absolute(projectRoot) ? projectRoot : null)
          : absolute(target) ? target : null;
        if (hostCwd === null) throw Error("MIMO_TRUSTED_HOST_WORKSPACE_REQUIRED");
        try {
          const info = statSync(hostCwd);
          if (!info.isDirectory() || realpathSync(hostCwd) !== hostCwd) throw Error("changed");
          hostTargetIdentity = `${info.dev}:${info.ino}`;
        } catch { throw Error("trusted-host workspace target changed"); }
        await assertHostTarget();
      }
      const updates = [];
      const launchOptions = {
        targetMode,
        target,
        projectRoot,
        childId, worktree, selection, preparedInputs, diagnostics,
        ...(targetMode === "current-branch" ? { checkoutWriterProof, verifyCurrentCheckout } : {}),
        modelId: model.id,
        effortId: selection.effortId,
      };
      let hostLaunch = null;
      if (hostAccess) {
        hostLaunch = await launchTrustedHost({ trustedHost, childId, parentTaskId, targetMode, target,
          worktree, projectRoot, diagnostics, modelId: model.id, effortId: selection.effortId, hostCwd, assertTargetCurrent });
        try {
          if (closing) throw Error("MIMO_SESSION_RETIRED");
          // Recheck the exact workspace after the process started and before
          // any ACP session can use it.
          await assertHostTarget();
          if (preparedInputs) {
            const { verifyHarnessView } = await import(pathToFileURL(path.join(featureDir, "host-input-staging.mjs")).href);
            const view = await verifyHarnessView({ targetRoot: hostCwd, guestRoot: hostCwd, ...preparedInputs });
            if (view?.ok !== true || view.guestVerified !== true)
              throw Error(`MIMO_PREPARED_HOST_INPUT_UNVERIFIED: ${view?.reason ?? "unverified"}`);
          }
        } catch (error) {
          hostLaunch.revokeBrokerRequests();
          try { hostLaunch.transport.close?.(); } catch {}
          try { await hostLaunch.transport.reap({ allowEscalated: true }); } catch {}
          throw error;
        }
      }
      const observe = (update, owner) => {
          appendSessionUpdate(updates, {
            update,
            jobId: owner.jobId,
            observedAt: new Date().toISOString(),
          });
          if (
            update.sessionUpdate === "agent_message_chunk" &&
            update.content?.type === "text"
          )
            return onOutputChunk?.(update.content.text, owner.jobId);
          if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) onProgress?.({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind,
            title: update.title ?? "MiMo native tool", status: update.status ?? "observed", observedAt: new Date().toISOString() });
        };
      // Trusted-full-host assignment channel (token-gated host socket; OS
      // trust, not isolation). Registered by send interception before the
      // core exists; retired on release below. Confined launches never use
      // this (the helper refuses them), so the tool is unavailable there.
      if (hostAccess && assignment) {
        try {
          const { startAdapterTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
          const started = await startAdapterTrustedAssignment({ featureDir, coreDir,
            clientPath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-assignment-mcp-client.mjs'),
            assignment, launched: hostLaunch, childId, targetMode,
            assertCurrent: () => { if (closing || assignmentHolder.retired) throw Error('MiMo session retired'); } });
          if (started !== null) {
            sessionAssignment = started;
            hostLaunch = { ...hostLaunch, transport: interceptAdapterTrustedAssignment(hostLaunch.transport, started) };
          }
        } catch (error) {
          try { hostLaunch.revokeBrokerRequests(); } catch {}
          try { hostLaunch.transport.close(); } catch {}
          try { await hostLaunch.transport.reap({ allowEscalated: true }); } catch {}
          throw error;
        }
      }
      session = hostLaunch === null
        ? await connect(launchOptions, observe, onUnexpectedOutput, onPromptResponse)
        : await attach(hostLaunch, launchOptions, observe, onUnexpectedOutput, onPromptResponse);
      // A host session starts in the exact workspace; the confined one in its
      // guest mount.
      let job = resumeSessionId === null
        ? await session.core.createSession({ cwd: hostAccess ? hostCwd : "/workspace" })
        : await session.core.resumeSession({ sessionId: resumeSessionId, cwd: hostAccess ? hostCwd : "/workspace" });
      if (sessionAssignment) sessionAssignment.attachJob({ jobId: job.jobId, sessionId: job.sessionId, core: session.core });
      session.jobId = job.jobId;
      job = await session.core.setConfigOption(
        job.jobId,
        "model",
        model.wireValues[selection.effortId],
      );
      job = await session.core.setConfigOption(job.jobId, "mode", "build");
      assertMimoNativeSelection(job, model.wireValues[selection.effortId], targetMode, { trustedHost: hostAccess });
      if (closing) throw Error("MIMO_SESSION_RETIRED");
      if (hostAccess) await assertHostTarget();
      // A refresh may have finished while this session was starting. Other
      // models may change; this one and its runtime may not.
      if (selection.runtimeRevision !== runtimeRevision || !catalog?.modelOptions.some((entry) => entry.id === model.id &&
          entry.wireValues[selection.effortId] === model.wireValues[selection.effortId]))
        throw Error("MIMO_EXACT_READ_SELECTION_REQUIRED");
      Object.assign(session, {
        assignment: sessionAssignment, assignmentHolder,
        assertTargetCurrent: hostAccess ? assertTargetCurrent : null,
        hostCwd,
        sessionId: job.sessionId,
        updates,
        selection,
        model: { ...model, wireValue: model.wireValues[selection.effortId] },
        active: null,
        cancelling: false,
        promptDrainError: null,
        targetMode,
        currentCheckoutProof: targetMode === 'current-branch' ? checkoutWriterProof : null,
      });
      sessions.set(childId, session);
      return {
        sessionId: job.sessionId,
        jobId: job.jobId,
        connectionId: session.connectionId,
        provider: "xiaomi",
        ...(sessionAssignment ? { assignment: sessionAssignment } : {}),
        model: model.id,
        ...(hostAccess ? { accessMode: TRUSTED_HOST_ACCESS_MODE, hostAccess: { ...session.hostAccess } } : {}),
        observedModelId: model.id,
        observedEffortId: selection.effortId,
        observedConfigSource: "acp-session-config-echo",
        observedConfigAt: new Date().toISOString(),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(typeof session.usageHome === "string" && session.usageHome.length > 0
          ? { usageArtifact: { agentKind: "mimo", root: session.usageHome, sessionId: job.sessionId } } : {}),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }),
      };
    } catch (error) {
      try { assignmentHolder.retired = true; await sessionAssignment?.close(); } catch {}
      if (session) await release(session);
      throw error;
    } finally {
      pending.delete(childId);
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('MiMo resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function sendMessage({
    childId,
    sessionId,
    jobId,
    text,
    onLocalWrite,
    verifyCurrentCheckout,
    assertPromptRouteNotPaused,
    captureUsageArtifact,
  }) {
    const session = sessions.get(childId);
    if (
      closing ||
      !session ||
      session.active ||
      session.cancelling ||
      session.promptDrainError ||
      session.sessionId !== sessionId ||
      session.jobId !== jobId
    )
      throw Error("MIMO_PROMPT_OWNERSHIP_REQUIRED");
    const operation = (async () => {
      try {
        if ((await proof()).runtimeRevision !== session.selection.runtimeRevision)
          throw Error("MIMO_RUNTIME_CHANGED");
        if (closing || session.cancelling) throw Error("MIMO_PROMPT_RETIRED");
        const current = session.core.observe(jobId);
        assertMimoNativeSelection(
          current,
          session.model.wireValue,
          session.targetMode,
          { trustedHost: session.accessMode === TRUSTED_HOST_ACCESS_MODE },
        );
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
          if (closing || session.cancelling) throw Error("MIMO_PROMPT_RETIRED");
        }
        if (session.accessMode === TRUSTED_HOST_ACCESS_MODE) {
          // Recheck the host workspace authority immediately before the prompt.
          session.assertTargetCurrent?.();
          if ((await realpath(session.hostCwd).catch(() => null)) !== session.hostCwd)
            throw Error("MIMO_TRUSTED_HOST_WORKSPACE_REQUIRED");
          session.assertTargetCurrent?.();
          if (closing || session.cancelling) throw Error("MIMO_PROMPT_RETIRED");
        }
        const start = session.updates.length,
          writes = [];
        session.transport.onLocalWrite?.((event) => {
          if (event.method === "session/prompt" && onLocalWrite)
            writes.push(Promise.resolve(onLocalWrite(event)));
        });
        if (typeof assertPromptRouteNotPaused === 'function') await assertPromptRouteNotPaused();
        session.beginPrompt(jobId);
        let terminal;
        try {
          terminal = await session.core.prompt(jobId, text);
        } finally {
          try {
            await session.endPrompt();
          } catch (error) {
            // Keep the prompt's outcome and prevent reuse even if release is unproven.
            session.promptDrainError = error instanceof Error ? error : Error("MIMO_PROMPT_DRAIN_FAILED");
          }
        }
        const drainError = session.promptDrainError;
        session.transport.onLocalWrite?.(null);
        await Promise.all(writes);
        const output = session.updates
          .slice(start)
          .filter(
            (row) =>
              row.jobId === jobId &&
              row.update.sessionUpdate === "agent_message_chunk" &&
              row.update.content?.type === "text",
          )
          .map((row) => row.update.content.text)
          .join("");
        if (Buffer.byteLength(output) > 4 * 1024 * 1024)
          throw Error("MIMO_OUTPUT_BOUND_EXCEEDED");
        const messages = output
          ? [
              {
                actor: "agent",
                text: output,
                messageId: "m_" + randomUUID().replaceAll("-", ""),
              },
            ]
          : [];
        const originalTerminalJson = JSON.stringify(terminal);
        const terminalSummary = {
            outcome: terminal.outcome,
            completeness: terminal.completeness,
            reason: terminal.reason,
            stopReason: terminal.stopReason,
          };
        // The private MiMo SQLite store is removed when this process is
        // released, so capture its session-specific totals before cleanup.
        const usageArtifact = typeof session.usageHome === "string" && session.usageHome.length > 0
          ? { agentKind: "mimo", root: session.usageHome, sessionId: session.sessionId } : null;
        const usageCaptured = usageArtifact && typeof captureUsageArtifact === "function"
          ? await captureUsageArtifact(usageArtifact) : null;
        const usageEvidence = { ...(usageArtifact ? { usageArtifact } : {}),
          ...(usageCaptured ? { usageCaptured } : {}) };
        session.lastTurnUpdates = session.updates.slice(start).filter(row => row.jobId === jobId).map(row => row.update);
        if (
          !closing &&
          !session.cancelling &&
          !drainError &&
          terminal.outcome === "SUCCEEDED" &&
          terminal.completeness === "COMPLETE" &&
          terminal.admissible === true
        ) {
          const next = session.core.continueSession(jobId);
          session.jobId = next.jobId;
          session.updates.length = 0;
          return {
            messages,
            turnComplete: true,
            sessionClosed: false,
            nextJobId: next.jobId,
            terminalSummary,
            originalTerminalJson,
            ...usageEvidence,
          };
        }
        const done = await release(session);
        if (done.reconciled) sessions.delete(childId);
        return {
          ...done,
          messages,
          turnComplete: false,
          sessionClosed: done.reconciled,
          cancelled: done.cleanupComplete && mimoCancellationComplete(terminal),
          ...(drainError ? { promptDrainError: drainError.message } : {}),
          terminalSummary,
          originalTerminalJson,
          ...usageEvidence,
        };
      } catch (error) {
        session.transport.onLocalWrite?.(null);
        // Preserve usage already incurred by a failed prompt before release
        // removes the session's private database.
        try {
          if (typeof session.usageHome === "string" && session.usageHome.length > 0 &&
              typeof captureUsageArtifact === "function" && error && typeof error === "object") {
            const usageArtifact = { agentKind: "mimo", root: session.usageHome, sessionId: session.sessionId };
            const captured = await captureUsageArtifact(usageArtifact);
            if (captured) {
              error.usageArtifact = usageArtifact;
              error.usageCaptured = captured;
            }
          }
        } catch { /* Preserve the original prompt failure. */ }
        const done = await release(session);
        if (error && typeof error === "object") {
          try {
            error.sessionClosed = done.reconciled === true;
            error.cleanupComplete = done.cleanupComplete === true;
            if (session.promptDrainError && error !== session.promptDrainError)
              error.promptDrainError = session.promptDrainError.message;
          } catch { /* Preserve the original prompt failure. */ }
        }
        if (done.reconciled) sessions.delete(childId);
        throw error;
      }
    })();
    session.active = operation;
    try {
      return await operation;
    } finally {
      if (session.active === operation) session.active = null;
    }
  }
  // A host session's reconciliation covers its owned process group only, as
  // the shared launcher reports; descendants that left it are not observed.
  const hostScope = (session) => session.accessMode === TRUSTED_HOST_ACCESS_MODE
    ? { hostScope: { scope: "owned-process-group", completeHostScope: false,
      descendantsOutsideScope: "not-observed" } } : {};
  async function cancel({ childId, sessionId, jobId }) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId)
      return { cancelled: false, reconciled: false, jobId };
    session.cancelling = true;
    session.stopNewBrokerRequests();
    if (session.active) {
      // Let the native abort settle before tearing down its provider stream.
      // The core's cancel grace bounds this wait; release always revokes it.
      if (session.core.observe(jobId).phase === "TURN_ACTIVE")
        session.core.cancel(jobId);
      try {
        const result = await session.active;
        return {
          cancelled: result.cancelled === true,
          reconciled: result.reconciled === true,
          ...(result.promptDrainError ? { promptDrainError: result.promptDrainError } : {}),
          jobId,
          descendants: [],
          ...hostScope(session),
        };
      } catch {
        return { cancelled: false, reconciled: !sessions.has(childId), jobId, ...hostScope(session) };
      }
    }
    const done = await release(session);
    if (done.reconciled) sessions.delete(childId);
    return {
      cancelled: done.cleanupComplete,
      reconciled: done.reconciled,
      jobId,
      descendants: [],
      ...hostScope(session),
    };
  }
  return {
    kind: "mimo",
    toolNetworkIsolation: true,
    label: "MiMo Code",
    resumeUnsupported: true,
    // Advertised only when the host injected its launcher and the runtime can
    // keep the key in the parent broker. The host still owns the route, the
    // owner selection and the grant.
    trustedHost: hostCapable,
    trustedHostTargetModes: hostCapable ? [...MIMO_TRUSTED_HOST_TARGET_MODES] : [],
    readOnlyRole: { roleId: MIMO_READ_ROLE },
    preparedInputs: true,
    worktreeRole: { roleId: "mimo-worktree" },
    readinessCheck,
    discoverModelOptions,
    resolveTarget: async ({ targetMode = "read-only", checkoutWriterProof } = {}) => {
      if (targetMode === "current-branch" && path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ""))
        return { target: checkoutWriterProof.checkoutPath };
      if (!["read-only", "isolated-worktree"].includes(targetMode)) throw Error("MIMO_TARGET_MODE_INVALID");
      return { target: "/workspace" };
    },
    createSession,
    resumeSession: witnessResume(resumeSession),
    sendMessage,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.selection.runtimeRevision,
        installed: (await runtime.verifyRuntime({ fresh: false }))?.runtimeRevision ?? null } : null;
    },
    cancel,
    async shutdown() {
      closing = true;
      for (const session of sessions.values()) {
        session.cancelling = true;
        session.stopNewBrokerRequests();
        if (
          session.active &&
          session.core.observe(session.jobId).phase === "TURN_ACTIVE"
        )
          session.core.cancel(session.jobId);
      }
      await Promise.allSettled(
        [...sessions.values()].map(async (session) => {
          if (session.active) await session.active.catch(() => {});
          const done = await release(session);
          if (done.reconciled)
            for (const [id, value] of sessions)
              if (value === session) sessions.delete(id);
        }),
      );
      // A host launch in flight settles into its createSession, which sees
      // closing and reaps it. Any host transport still owned is reaped here.
      await Promise.allSettled([...hostLaunches]);
      await Promise.allSettled([...hostTransports].map((transport) => transport.reap({ allowEscalated: true })));
      const done = await runtime.shutdown();
      return {
        confirmedEmpty:
          !sessions.size && !pending.size && !hostTransports.size && done.confirmedEmpty === true,
        ...(hostSessionsStarted > 0 ? { trustedHostScopeConfirmed: false } : {}),
      };
    },
  };
}

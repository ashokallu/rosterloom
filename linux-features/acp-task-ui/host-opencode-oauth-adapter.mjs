// Additive current OpenCode OAuth read-only child adapter. Each provider route
// requires a live baseline route; fresh same-provider CLI models remain
// experimental until the confined ACP session echoes them before a prompt.

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { createCatalogLease, catalogSelectionRefused, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
import { normalizeOpenCodeModelEfforts, openCodeEffortControl } from './host-opencode-adapter.mjs';
import { pathToFileURL } from "node:url";

const CATALOG_TTL_MS = 24 * 60 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const WRITE_OBSERVATION_GRACE_MS = 1_000;
const AUTHORITIES = Object.freeze({ xai: "api.x.ai:443",
  openai: "chatgpt.com:443", opencode: "opencode.ai:443" });

function exactRoute(route, runtime) {
  return ["xai", "openai", "opencode"].includes(route.providerId) &&
    route.providerId === runtime.providerId && route.modelId === runtime.modelId &&
    route.connectAuthority === AUTHORITIES[route.providerId] &&
    route.connectAuthority === runtime.prerequisite.authority &&
    /^[0-9a-f]{64}$/.test(route.runtimeRevision ?? "");
}

function exactProof(proof, role) {
  return proof?.eligible === true && proof.providerId === role.providerId &&
    proof.modelId === role.modelId &&
    proof.adapterVersion === "current-oauth-v1" &&
    typeof proof.cliVersion === "string" && proof.cliVersion.length > 0 && proof.cliVersion.length <= 128 &&
    proof.runtimeIdentityVerified === true &&
    proof.confinementVerified === true &&
    proof.providerEgressVerified === true &&
    proof.runtimeRevision === role.runtimeRevision;
}

function exactCleanup(result) {
  return result?.status === "CONFIRMED_EMPTY" && result.remainingMembers === 0 &&
    result.runRootRemoved === true && result.providerEgress?.closed === true &&
    result.providerEgress?.socketRemoved === true &&
    result.providerEgress?.remainingPeers === 0;
}

function option(job, id, selected) {
  const matches = job.configSelections.filter((entry) => entry.id === id &&
    entry.type === "select" && entry.options?.some((item) => item.value === selected));
  if (matches.length !== 1) throw new Error(`OpenCode OAuth ACP did not advertise selected ${id}`);
  return matches[0];
}

function echo(job, id, selected) {
  return job.configSelections.some((entry) => entry.id === id &&
    entry.currentValue === selected);
}

export async function createOpenCodeOauthReadOnlyAdapter({ featureDir,
  runtime, runtimeRevision } = {}) {
  const route = { roleId: "opencode-oauth-readonly-contributor", providerId: runtime?.providerId,
    modelId: runtime?.modelId, connectAuthority: runtime?.prerequisite?.authority, runtimeRevision };
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof runtime?.verifyRuntime !== "function" ||
      typeof runtime?.createConfinedInstance !== "function" ||
      typeof runtime?.probeModelOptions !== "function" ||
      typeof runtime?.drainRetainedInstances !== "function" ||
      !exactRoute(route, runtime)) {
    throw new TypeError("OpenCode OAuth adapter needs an exact live, source-bound provider/model route");
  }
  const { AcpControlCore, appendSessionUpdate } = await import(pathToFileURL(path.join(featureDir,
    "acp/core.mjs")).href);
  const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout };
  const sessions = new Map();
  let cached = null;
  const catalogLease = createCatalogLease();
  let draining = false;

  async function closeSession(session, { allowEscalated = false } = {}) {
    let released = false;
    try { released = (await session.core.release(session.jobId)).released === true; } catch {}
    try { session.core.shutdown(); } catch {}
    let cleanup;
    try { cleanup = await session.instance.cleanup({ allowEscalated }); } catch {}
    if (!exactCleanup(cleanup)) {
      try { cleanup = await session.instance.cleanup({ allowEscalated }); } catch {}
    }
    return { released, cleanupComplete: exactCleanup(cleanup) };
  }

  async function proof({ fresh = false, acceptChanged = false } = {}) {
    const current = await runtime.verifyRuntime({ fresh });
    if (acceptChanged && current?.runtimeRevision !== route.runtimeRevision &&
        /^[a-f0-9]{64}$/.test(current?.runtimeRevision ?? '') &&
        exactProof(current, { ...route, runtimeRevision: current.runtimeRevision })) {
      route.runtimeRevision = current.runtimeRevision;
      cached = null;
    }
    if (!exactProof(current, route)) {
      // Keep the runtime's own reason (a stale token, a missing model in the
      // CLI listing) so the extended kind can name the exact route gap; the
      // generic line covers only a proof that passed the runtime yet does not
      // match this route.
      return { ...current, eligible: false,
        reason: typeof current?.reason === "string" && current.reason.trim()
          ? current.reason.trim()
          : "OpenCode OAuth provider/model route source changed or is unavailable" };
    }
    return current;
  }

  async function discoverModelOptions() {
    if (draining) return { refreshed: false, reason: "OpenCode OAuth host is shutting down" };
    const current = await proof({ fresh: true, acceptChanged: true });
    if (!exactProof(current, route)) return { refreshed: false, reason: current.reason };
    let observed;
    try { observed = await runtime.probeModelOptions(); }
    catch (error) { return { refreshed: false,
      reason: `OpenCode OAuth ACP model probe failed: ${error instanceof Error
        ? error.message : "unknown failure"}` }; }
    const observedAt = observed?.modelDiscovery?.observedAt;
    const age = Date.now() - Date.parse(observedAt);
    const options = observed?.modelOptions;
    if (observed?.runtimeRevision !== route.runtimeRevision ||
        !['acp-session-config+current-cli-list', 'acp-session-config+registered-native-route'].includes(observed?.modelDiscovery?.source) ||
        !Number.isFinite(age) || age < -5_000 || age > CATALOG_TTL_MS ||
        !Array.isArray(options) || options.length < 1 || options.length > 512 ||
        new Set(options.map((entry) => entry.id)).size !== options.length ||
        !options.some((entry) => entry.id === runtime.modelId) ||
        options.some((entry) => !entry.id.startsWith(`${runtime.providerId}/`) ||
          !Array.isArray(entry.effortOptions) || entry.effortOptions.length < 1 ||
          entry.effortOptions.length > 32)) {
      return { refreshed: false, reason: "OpenCode OAuth ACP catalog is not fresh or exact" };
    }
    const modelOptions = options.map(model => normalizeOpenCodeModelEfforts({ ...model,
      effortOptions: model.effortOptions.map(effort => ({ ...effort })) }));
    cached = { modelOptions, modelDiscovery: observed.modelDiscovery,
      catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
      runtimeRevision: route.runtimeRevision };
    catalogLease.remember(cached);
    return { refreshed: true };
  }

  async function readinessCheck(context) {
    if (draining) return { eligible: false, status: "shutting-down",
      reason: "OpenCode OAuth host is shutting down" };
    let current;
    try { current = await proof({ fresh: context?.fresh === true }); }
    catch { return { eligible: false, status: "route-check-failed",
      reason: "OpenCode OAuth runtime proof failed" }; }
    const runtimeReady = exactProof(current, route);
    const age = Date.now() - Date.parse(cached?.modelDiscovery?.observedAt);
    if (!Number.isFinite(age) || age < -5_000 || age > CATALOG_TTL_MS) cached = null;
    const eligible = runtimeReady && cached?.runtimeRevision === route.runtimeRevision;
    return { eligible, status: eligible ? "ready" : runtimeReady
      ? "model-discovery-required" : "not-ready",
      reason: eligible ? null : runtimeReady
        ? "Refresh the selected OpenCode OAuth ACP model/effort before use" : current.reason,
      expectedVersion: null, installedVersion: current?.adapterVersion ?? null,
      expectedCliVersion: null, installedCliVersion: current?.cliVersion ?? null,
      executableSha256: current?.executableSha256 ?? null,
      cliDriftWarning: current?.cliDriftWarning ?? null,
      runtimeIdentityVerified: current?.runtimeIdentityVerified === true,
      confinementVerified: current?.confinementVerified === true,
      runtimeRevision: current?.runtimeRevision ?? null,
      catalogRevision: eligible ? cached.catalogRevision : null,
      modelOptions: eligible ? cached.modelOptions : [],
      modelDiscovery: eligible ? cached.modelDiscovery : null };
  }

  async function resolveTarget({ targetMode, checkoutWriterProof } = {}) {
    if (targetMode === 'isolated-worktree' && ['xai', 'opencode'].includes(runtime.providerId)) return { target: '/workspace' };
    if (targetMode === 'current-branch' && ['xai', 'opencode'].includes(runtime.providerId) &&
        path.isAbsolute(checkoutWriterProof?.checkoutPath ?? ''))
      return { target: checkoutWriterProof.checkoutPath };
    if (targetMode !== "read-only") {
      throw new Error("OpenCode OAuth does not support the selected write target");
    }
    return { target: "/workspace" };
  }

  async function openSession({ childId, sessionId: resumeSessionId = null, priorChildId = null, projectRoot = null, parentTaskId, targetMode,
    target, worktree = null, checkoutWriterProof = null, verifyCurrentCheckout = null, selection, onProgress, onOutputChunk, onPromptResponse, onOpenCodeRetry, onAvailableCommands, diagnostics = null } = {}) {
    if (resumeSessionId !== null && (typeof resumeSessionId !== 'string' || !resumeSessionId)) throw Error('OpenCode OAuth resume requires a prior sessionId');
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    const currentCheckout = targetMode === 'current-branch';
    const writable = targetMode === 'isolated-worktree' || currentCheckout;
    if (currentCheckout && (target !== projectRoot || target !== checkoutWriterProof?.checkoutPath ||
        typeof verifyCurrentCheckout !== 'function' ||
        JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof)))
      throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_UNAVAILABLE');
    const sandboxTarget = currentCheckout || writable && worktree?.lifecycleState === 'active' && target === worktree?.path ? '/workspace' : !writable ? target : null;
    if (draining || !['read-only', 'isolated-worktree', 'current-branch'].includes(targetMode) || sandboxTarget !== "/workspace" ||
        typeof childId !== "string" || sessions.has(childId)) {
      throw new Error("OpenCode OAuth child identity or confined target is invalid");
    }
    const current = await proof({ fresh: true });
    const available = await readinessCheck();
    if (!exactProof(current, route) || !available.eligible ||
        selection?.runtimeRevision !== route.runtimeRevision ||
        !catalogLease.permits(selection, available) ||
        !available.modelOptions.some((model) => model.id === selection?.modelId &&
          model.effortOptions.some((entry) => entry.id === selection.effortId))) {
      throw catalogSelectionRefused("OpenCode OAuth selected model, effort, catalog, or route changed");
    }
    const instance = await witnessLaunch(runtime.createConfinedInstance)({ ...(projectRoot === null ? {} : { projectRoot }), childId, ...(priorChildId ? { priorChildId } : {}), parentTaskId,
      target: sandboxTarget, targetMode, worktree, modelId: selection.modelId, effortId: selection.effortId,
      ...(selection?.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
      ...(diagnostics === null ? {} : { diagnostics }),
      ...(currentCheckout ? { checkoutWriterProof, verifyCurrentCheckout } : {}) });
    let core;
    try {
      const containment = await instance.attestContainment();
      if (containment.workspace !== (currentCheckout ? 'exact-current-checkout-writable' : writable ? 'exact-working-tree-writable' : projectRoot ? "project-readonly" : "empty-readonly") ||
          containment.repositoryMounted !== (writable || projectRoot != null) ||
          containment.directNetwork !== "unavailable" ||
          !writable && (containment.tools !== (projectRoot ? "project-read" : "denied") ||
            containment.permissions !== (projectRoot ? "project-read" : "denied")) ||
          writable && (containment.developmentShell !== 'approved-broker-workspace-no-credentials-no-network' ||
            containment.gitMetadata !== 'hidden-run-owned-readonly-placeholder' ||
            containment.parentCheckoutMounted !== currentCheckout || containment.siblingWorktreesMounted !== false) ||
          containment.providerEgress?.connectAuthority !== route.connectAuthority ||
          instance.version !== current.cliVersion) {
        throw new Error("OpenCode OAuth confined instance changed before ACP session");
      }
      if (currentCheckout) {
        if (typeof instance.assertWriteTarget !== 'function' || typeof instance.attestFileOperations !== 'function')
          throw Error('OPENCODE_CURRENT_CHECKOUT_CONFINEMENT_UNAVAILABLE');
        await instance.assertWriteTarget();
      }
      const updates = [];
      const permissionModule = writable ? await import(pathToFileURL(path.join(featureDir, "acp/opencode-tool-contract.mjs")).href) : null;
      const permissions = writable ? permissionModule.createOpenCodePermissionController(currentCheckout ? target : worktree.path, instance.shellBroker,
        id => core.observe(id).phase === 'TURN_ACTIVE' && core.observe(id).stopIntent === 'NONE') : null;
      const connectionId = `opencode_oauth_${randomUUID().replaceAll("-", "")}`;
      core = new AcpControlCore({ transport: instance.transport, clock,
        connectionId, coreInstanceId: connectionId,
        ...(typeof onPromptResponse === "function" ? { onPromptResponse } : {}),
        onOpenCodeRetry: (retry, jobId) => onOpenCodeRetry?.(retry, jobId),
        hostCapabilities: ["session.new", "session.prompt", "session.cancel",
          "session.update", "session.close", "session.resume"], promptRequestTimeoutMs: null, promptIdleTimeoutMs: null,
        promptToolIdleTimeoutMs: null,
        // Every tool call and update is its own evidence event, so the core's
        // 256-event default faulted long agentic turns and lost the session.
        maxEventsPerJob: 4096, compactDiagnosticEvents: true,
        permissionDecision: permissions ? (permission, owner) => permissions.decide(permission, owner) : undefined,
        onSessionUpdate(update, owner) {
          const activeOwner = core.observe(owner.jobId);
          permissions?.observe(update, activeOwner);
          appendSessionUpdate(updates, { update,
            jobId: owner.jobId, at: new Date().toISOString() });
          // The session slash menu consumes published command lists; the
          // host catalog replaces the previous list for this session binding.
          if (update?.sessionUpdate === "available_commands_update" && typeof onAvailableCommands === "function") {
            try { onAvailableCommands(update, owner); } catch { /* Menu state never disturbs the turn. */ }
          }
          if (typeof onOutputChunk === "function" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
            return onOutputChunk(update.content.text, owner.jobId);
          }

          if (typeof onProgress === "function" &&
              (update?.sessionUpdate === "tool_call" ||
                update?.sessionUpdate === "tool_call_update")) {
            onProgress({ kind: "tool-call", toolCallEvent: update?.sessionUpdate, toolCallId: update?.toolCallId, toolClass: update?.kind, title: "OpenCode OAuth agent tool call",
              status: update.status ?? "observed", observedAt: new Date().toISOString() });
          }
        },
      });
      await core.initialize();
      let job = resumeSessionId === null
        ? await core.createSession({ cwd: sandboxTarget })
        : await core.resumeSession({ sessionId: resumeSessionId, cwd: sandboxTarget });
      const modeValue = writable ? 'isolated-worktree-contributor' : 'readonly-contributor';
      const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(featureDir, 'acp/opencode-adapter.mjs')).href);
      job = await waitForOpenCodeSessionConfig(core, job, { mode: modeValue, model: selection.modelId });
      const mode = option(job, "mode", modeValue);
      job = await core.setConfigOption(job.jobId, mode.id, modeValue);
      if (currentCheckout) await instance.attestFileOperations();
      const model = option(job, "model", selection.modelId);
      job = await core.setConfigOption(job.jobId, model.id, selection.modelId);
      const effort = openCodeEffortControl(job, selection.modelId)
        ? option(job, "effort", selection.effortId) : null;
      if (!effort && selection.effortId !== "default")
        throw new Error("OpenCode OAuth ACP did not advertise selected effort");
      if (effort) job = await core.setConfigOption(job.jobId, effort.id,
        selection.effortId);
      if (!echo(job, mode.id, modeValue) ||
          !echo(job, model.id, selection.modelId) ||
          (effort && !echo(job, effort.id, selection.effortId))) {
        throw new Error("OpenCode OAuth ACP did not echo restricted mode/model/effort");
      }
      sessions.set(childId, { core, instance, permissions, modeValue, currentCheckout,
        currentCheckoutProof: currentCheckout ? checkoutWriterProof : null, updates, outputLimit: typeof onOutputChunk === "function" ? 16 * 1024 * 1024 : MAX_OUTPUT_BYTES,
        active: null, turnSettled: null, cancelIntent: false,
        runtimeRevision: selection.runtimeRevision, sessionId: job.sessionId, jobId: job.jobId,
        modelId: selection.modelId, effortId: selection.effortId,
        modeId: mode.id, modelConfigId: model.id,
        effortConfigId: effort?.id ?? null });
      return { sessionId: job.sessionId, jobId: job.jobId, connectionId,
        provider: route.providerId, model: selection.modelId,
        // The binding already records the echoed model. The combined config
        // observation requires an effort echo as well.
        ...(effort ? { observedModelId: selection.modelId, observedEffortId: selection.effortId,
          observedConfigSource: "acp-session-config-echo", observedConfigAt: new Date().toISOString() } : {}),
        // The child's own usage home, published at session open so the host
        // can read this child's artifact while the turn is still running.
        ...(typeof instance?.usageHome === "string" && instance.usageHome.length > 0
          ? { usageArtifact: { agentKind: "opencode", root: instance.usageHome, sessionId: job.sessionId } } : {}),
        ...(resumeSessionId === null ? {} : { resumed: true, resumedFromSessionId: resumeSessionId }) };
    } catch (error) {
      try { core?.shutdown(); } catch {}
      await instance.cleanup();
      throw error;
    }
  }

  async function createSession(options) {
    return openSession({ ...options, sessionId: null });
  }

  async function resumeSession(options) {
    if (typeof options?.sessionId !== 'string' || !options.sessionId) throw Error('OpenCode OAuth resume requires a prior sessionId');
    return openSession({ ...options, sessionId: options.sessionId });
  }

  async function sendMessage({ childId, sessionId, jobId, text,
    onLocalWrite, verifyCurrentCheckout, captureUsageArtifact, assertPromptRouteNotPaused } = {}) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId ||
        session.jobId !== jobId || session.turnSettled ||
        session.cancelIntent) {
      throw new Error("OpenCode OAuth child is not the exact idle live session");
    }
    const operation = (async () => {
      try {
        const current = await proof({ fresh: true });
        if (session.cancelIntent) {
          const closed = await closeSession(session);
          if (closed.cleanupComplete) sessions.delete(childId);
          return { turnComplete: false, sessionClosed: true,
            cleanupComplete: closed.cleanupComplete,
            cancelled: closed.released && closed.cleanupComplete, messages: [] };
        }
        const observed = session.core.observe(jobId);
        if (!exactProof(current, route) ||
            current.runtimeRevision !== session.runtimeRevision ||
            !echo(observed, session.modeId, session.modeValue) ||
            !echo(observed, session.modelConfigId, session.modelId) ||
            (session.effortConfigId &&
              !echo(observed, session.effortConfigId, session.effortId))) {
          throw new Error("OpenCode OAuth route or selected ACP configuration changed before prompt");
        }
        if (session.currentCheckout) {
          if (typeof session.instance.assertWriteTarget !== 'function') throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_CHANGED');
          await session.instance.assertWriteTarget();
          const containment = await session.instance.attestContainment();
          if (containment.workspace !== 'exact-current-checkout-writable' || containment.parentCheckoutMounted !== true ||
              containment.gitMetadata !== 'hidden-run-owned-readonly-placeholder') throw Error('OPENCODE_CURRENT_CHECKOUT_CONFINEMENT_CHANGED');
          await session.instance.attestFileOperations();
        }
        if (session.currentCheckoutProof) {
          const { assertCurrentCheckoutPrompt } = await import('./host-project-context.mjs');
          await assertCurrentCheckoutPrompt(session.currentCheckoutProof, verifyCurrentCheckout);
        }
        const cursor = session.updates.length;
        if (session.cancelIntent) throw new Error("OpenCode OAuth child was cancelled before prompt");
        let writeSeen = false;
        let writeWindowOpen = typeof session.instance.transport.onLocalWrite === "function";
        let resolveWrite;
        const writeSettled = new Promise((resolve) => { resolveWrite = resolve; });
        const writeObservations = [];
        session.instance.transport.onLocalWrite?.((event) => {
          if (!writeWindowOpen || writeSeen || event?.method !== "session/prompt") return;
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
        session.instance.transport.onLocalWrite?.(null);
        await Promise.all(writeObservations);
        if (promptError) throw promptError;

        const chunks = [];
        let bytes = 0;
        for (const { update, jobId: owner } of session.updates.slice(cursor)) {
          if (owner !== jobId || update?.sessionUpdate !== "agent_message_chunk" ||
              update.content?.type !== "text") continue;
          bytes += Buffer.byteLength(update.content.text);
          if (bytes > (session.outputLimit ?? MAX_OUTPUT_BYTES)) throw new Error("OpenCode OAuth response exceeded the child message bound");
          chunks.push(update.content.text);
        }
        const messages = chunks.length ? [{ actor: "agent", text: chunks.join(""),
          messageId: `m_${randomUUID().replaceAll("-", "")}` }] : [];
        const usage = session.updates.slice(cursor).filter(({ update, jobId: owner }) =>
          owner === jobId && update?.sessionUpdate === "usage_update" &&
          update.cost?.currency === "USD" && Number.isFinite(update.cost?.amount) &&
          update.cost.amount >= 0).at(-1);
        const reportedCost = usage?.update.cost.amount > 0 ? { usageUsd: usage.update.cost.amount,
          usageSource: "estimated", usageObservedAt: usage.at } : {};
        const usageObservation = session.updates.slice(cursor)
          .filter(({ update, jobId: owner }) => owner === jobId && update?.sessionUpdate === "usage_update").at(-1);
        if (usageObservation) reportedCost.usageObservation = usageObservation;
        // The artifact tier reads this child's own OpenCode session inside
        // this run's isolated home. The adapter only names that home; the
        // host resolves the file and parses it.
        const usageHome = session.instance?.usageHome;
        if (typeof usageHome === "string" && usageHome.length > 0) {
          reportedCost.usageArtifact = { agentKind: "opencode", root: usageHome, sessionId: session.sessionId };
        }
        // The closed-session paths below remove the run root before the host
        // persists the result, so capture the artifact while the home is
        // still present. The host still owns the parse and validation.
        if (reportedCost.usageArtifact && typeof captureUsageArtifact === "function") {
          reportedCost.usageCaptured = await captureUsageArtifact(reportedCost.usageArtifact);
        }
        const terminalSummary = { outcome: terminal?.outcome ?? null,
          completeness: terminal?.completeness ?? null,
          admissible: terminal?.admissible === true,
          reason: terminal?.reason ?? null,
          stopReason: terminal?.stopReason ?? null,
          ...(terminal?.failure ? { failure: terminal.failure } : {}) };
        const originalTerminalJson = JSON.stringify(terminal);
        if (terminal?.outcome === "SUCCEEDED" &&
            terminal?.completeness === "COMPLETE" && terminal?.admissible === true) {
          const continued = session.core.continueSession(jobId);
          session.jobId = continued.jobId;
          session.updates.length = 0;
          const result = { turnComplete: true, sessionClosed: false,
            nextJobId: continued.jobId, messages, terminalSummary, originalTerminalJson,
            toolEvidence: session.permissions?.snapshot() ?? [], ...reportedCost };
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
        if (closed.cleanupComplete) sessions.delete(childId);
        return { turnComplete: false, sessionClosed: true,
          cleanupComplete: closed.cleanupComplete,
          cancelled: terminal?.outcome === "CANCELLED" &&
            terminal?.completeness === "COMPLETE" &&
            terminal?.stopReason === "CANCEL_REQUESTED" &&
            terminal?.reason === "CANCELLED_BY_PARENT" &&
            closed.released && closed.cleanupComplete,
          messages, terminalSummary, originalTerminalJson, ...reportedCost };
      } catch (error) {
        session.instance.transport.onLocalWrite?.(null);
        session.active = null;
        session.cancelIntent = true;
        const closed = await closeSession(session, { allowEscalated: true });
        if (closed.cleanupComplete) sessions.delete(childId);
        throw error;
      }
    })();
    const settled = operation.then((result) => ({ cancelled: result.cancelled === true,
      reconciled: result.cleanupComplete === true }), () => ({ cancelled: false,
      reconciled: false }));
    session.turnSettled = settled;
    try { return await operation; }
    finally { if (session.turnSettled === settled) session.turnSettled = null; }
  }

  async function cancel({ childId, sessionId, jobId } = {}) {
    const session = sessions.get(childId);
    if (!session || session.sessionId !== sessionId || session.jobId !== jobId) {
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    session.cancelIntent = true;
    if (!session.turnSettled) {
      const closed = await closeSession(session);
      if (closed.cleanupComplete) sessions.delete(childId);
      return { cancelled: closed.released && closed.cleanupComplete,
        reconciled: closed.cleanupComplete, jobId, descendants: [] };
    }
    if (session.active) try { session.core.cancel(jobId); } catch {}
    let timer;
    const timeout = Symbol("cancel-timeout");
    const settled = await Promise.race([session.turnSettled,
      new Promise((resolve) => { timer = setTimeout(() => resolve(timeout), 15_000); })]);
    clearTimeout(timer);
    if (settled === timeout) {
      const closed = await closeSession(session, { allowEscalated: true });
      if (closed.cleanupComplete) sessions.delete(childId);
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    }
    return { cancelled: settled.cancelled, reconciled: settled.reconciled,
      jobId, descendants: [] };
  }

  async function shutdown() {
    draining = true;
    const cleanedChildIds = [];
    const unconfirmedChildIds = [];
    for (const [childId, session] of sessions) {
      session.cancelIntent = true;
      if (session.active) try { session.core.cancel(session.jobId); } catch {}
      const closed = await closeSession(session, { allowEscalated: true });
      if (closed.cleanupComplete) {
        sessions.delete(childId);
        cleanedChildIds.push(childId);
      } else unconfirmedChildIds.push(childId);
    }
    let drained;
    try { drained = await runtime.drainRetainedInstances(); } catch {}
    return { confirmedEmpty: sessions.size === 0 &&
      drained?.confirmedEmpty === true,
      cleanedChildIds, unconfirmedChildIds, runtimeDrain: drained };
  }

  return Object.freeze({ kind: "opencode", label: "OpenCode OAuth", resumeNeedsSessionHome: true, toolNetworkIsolation: true,
    readOnlyRole: route,
    readinessCheck, discoverModelOptions, resolveTarget,
    createSession, resumeSession: witnessResume(resumeSession), sendMessage, cancel, shutdown,
    // Observed only: the host compares the two before it sends a follow-up.
    sessionRuntime: async childId => {
      const session = sessions.get(childId);
      return session ? { launched: session.runtimeRevision,
        installed: (await runtime.verifyRuntime({ fresh: false }))?.runtimeRevision ?? null } : null;
    },
    hasLiveChild: (childId) => sessions.has(childId) });
}

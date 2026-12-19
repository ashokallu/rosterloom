// Imported by the main-owned loader only. This is not an IPC action.
import { createHostTaskContextResolver } from "./host-task-context-resolver.mjs";

export async function dispatchNative(host, origin, args, witnesses) {
  const allowed = origin.tool === "acp_cancel_child_task" ? ["child_id"] :
    origin.tool === "acp_dispatch_child_transfer" ? ["transfer_id", "intent_id", "write_scope"] :
    origin.tool === "acp_autopilot" ? ["action", "child_id", "message", "completion", "intent_id", "write_scope",
      "limit", "offset", "cursor", "until_ready", "wait_seconds", "complete", "prompt_message_id",
      "include_history", "history_view", "history_before_seq", "history_limit", "artifact_sha256", "artifact_bytes", "artifact_offset"] :
    ["agent_kind", "model_id", "effort_id", "session_effort_id", "message", "purpose_label", "child_id",
      "reopen_child_id", "recovery_first", "resume_child_id", "target_mode", "access_mode", "council_role", "phase_id", "source_revision",
      "completion", "intent_id", "inputs", "write_scope", "replace_write_scope", "refresh_workspace", "project_folder", "read_only_branch"];
  if (Object.keys(args).some((key) => !allowed.includes(key))) {
    const failure = { ok: false, error: "unknown native ACP argument", code: "native_argument_invalid",
      operation: origin.tool, projection: "compact-failure",
      source: { threadId: origin.threadId, turnId: origin.turnId, callId: origin.callId },
      delivery: "not-dispatched", nextAction: "Use a fresh current local core request with valid arguments.",
      errorTextComplete: true, diagnosticTextOmitted: false };
    // The main ingress serializes this exact frame. Only validated source IDs
    // can exceed the target; arbitrary arguments never enter the diagnostic.
    if (Buffer.byteLength(JSON.stringify({ success: false,
      contentItems: [{ type: "inputText", text: JSON.stringify(failure) }] })) > 2048)
      failure.budgetFloorExceeded = true;
    return failure;
  }
  if (origin.tool === "acp_send_child_task" &&
      ["child_id", "reopen_child_id", "resume_child_id"].filter(key => args[key] != null).length > 1) {
    return { ok: false, error: "child, reopen and resume identifiers are mutually exclusive",
      code: "native_argument_invalid", operation: origin.tool, projection: "compact-failure",
      source: { threadId: origin.threadId, turnId: origin.turnId, callId: origin.callId },
      delivery: "not-dispatched" };
  }
  origin.assertCurrent();
  await origin.assertSource?.();
  if (["acp_send_child_task", "acp_dispatch_child_transfer"].includes(origin.tool) ||
      origin.tool === "acp_autopilot" && args.action === "send") {
    const claim = { parentTaskId: origin.threadId, sourceHostId: origin.hostId, sourceCallId: origin.callId };
    const resolve = createHostTaskContextResolver({
      getAuthenticatedCall: () => { origin.assertCurrent(); return claim; },
      readLocalThread: origin.readThread,
    });
    let checkout, projectless = false;
    async function hasProjectlessGrant() {
      if (origin.tool === "acp_send_child_task" && args.child_id != null &&
          typeof host.nativeRetainedPromptProjectless === "function" &&
          await host.nativeRetainedPromptProjectless({ conversationId: origin.threadId, sourceThreadId: origin.threadId,
            sourceTurnId: origin.turnId, sourceHostId: origin.hostId, sourceCallId: origin.callId,
            childId: args.child_id }, origin)) return true;
      if (origin.tool === "acp_autopilot" && typeof host.nativeAutopilotProjectless === "function") {
        return host.nativeAutopilotProjectless({ conversationId: origin.threadId, sourceThreadId: origin.threadId,
          sourceTurnId: origin.turnId, sourceHostId: origin.hostId, sourceCallId: origin.callId,
          childId: args.child_id }, origin);
      }
      if (origin.tool === "acp_send_child_task" &&
          (args.target_mode == null || ["read-only", "isolated-worktree", "current-branch"].includes(args.target_mode)) &&
          typeof host.codexGrant === "function") {
        try {
          const grant = await host.codexGrant({ conversationId: origin.threadId, sourceThreadId: origin.threadId,
            sourceTurnId: origin.turnId, sourceHostId: origin.hostId, sourceCallId: origin.callId });
          if (grant.ok !== true || grant.json?.projectRoot !== null) return false;
          if (args.target_mode !== "current-branch") return true;
          // A projectless direct writer is valid only when the owner granted
          // a writable folder. The service still resolves the exact tuple and
          // rechecks that folder before any launch or prompt.
          return (grant.json.agents ?? []).some(agent => agent.targetMode === "current-branch" &&
            agent.workspace?.access === "read-write" &&
            (args.agent_kind == null || args.agent_kind === agent.kind) &&
            (args.model_id == null || args.model_id === agent.modelId) &&
            (args.effort_id == null || args.effort_id === agent.effortId));
        } catch { /* A missing grant never permits a projectless continuation. */ }
      }
      return false;
    }
    // The selected project belongs to the grant, not the thread's ambient
    // cwd. This also covers continuations that omit their existing target mode.
    projectless = await hasProjectlessGrant();
    if (!projectless) {
      try { checkout = await resolve(claim); }
      catch {
        projectless = await hasProjectlessGrant();
        if (!projectless) {
          // Resolution happens before nativeSend can reserve a child or contact a
          // provider. Never apply this classification to failures after nativeSend.
          return { ok: false, error: "native source checkout could not be resolved",
            code: "native_source_unresolved", operation: origin.tool,
            projection: "compact-failure",
            source: { threadId: origin.threadId, turnId: origin.turnId, callId: origin.callId },
            delivery: "not-dispatched",
            nextAction: "Check the current local thread checkout before making a fresh request.",
            errorTextComplete: true, diagnosticTextOmitted: true };
        }
      }
    }
    if (projectless) {
      const activeOrigin = origin;
      origin = Object.freeze({ ...activeOrigin, checkout: null,
        assertCheckout: async () => { throw Error("no project checkout is available"); },
        retainFollowUpTurn: async (getCommittedTurnId) => {
          activeOrigin.assertCurrent();
          await activeOrigin.assertSource?.();
          if (typeof activeOrigin.acquireFollowUpTurnLease !== "function")
            throw Error("native follow-up turn lease is unavailable");
          const lease = activeOrigin.acquireFollowUpTurnLease(getCommittedTurnId);
          const bind = (view) => ({ checkout: null, assertCurrent: view.assertCurrent,
            assertCheckout: async () => { throw Error("no project checkout is available"); } });
          return Object.freeze({ ...bind(lease), release: lease.release,
            forQueuedFollowUpTurn: (turnId) => Object.freeze(bind(lease.forQueuedFollowUpTurn(turnId))) });
        } });
    }
    if (checkout) {
      const activeOrigin = origin;
      const bindOrigin = (pinnedCheckout) => Object.freeze({ ...activeOrigin, checkout: pinnedCheckout,
      assertCheckout: async ({ allowHeadChange = false } = {}) => {
        await activeOrigin.assertSource?.();
        const current = await resolve(claim);
        if (current.checkoutIdentity !== pinnedCheckout.checkoutIdentity || (!allowHeadChange && current.head !== pinnedCheckout.head))
          throw Error("native source checkout changed");
        await activeOrigin.assertSource?.();
      },
      rebindCheckoutForQueuedFollowUp: async () => {
        await activeOrigin.assertSource?.();
        const current = await resolve(claim);
        if (current.checkoutIdentity !== pinnedCheckout.checkoutIdentity ||
            current.checkoutRoot !== pinnedCheckout.checkoutRoot)
          throw Error("native source checkout changed");
        await activeOrigin.assertSource?.();
        return bindOrigin(current);
      },
      retainFollowUpTurn: async (getCommittedTurnId) => {
        activeOrigin.assertCurrent();
        await activeOrigin.assertSource?.();
        if (typeof activeOrigin.acquireFollowUpTurnLease !== "function")
          throw Error("native follow-up turn lease is unavailable");
        const lease = activeOrigin.acquireFollowUpTurnLease(getCommittedTurnId);
        const bind = (view, leaseCheckout = pinnedCheckout) => {
          const resolveLease = createHostTaskContextResolver({
            getAuthenticatedCall: () => { view.assertCurrent(); return claim; },
            readLocalThread: view.readThread,
          });
          return { checkout: leaseCheckout, assertCurrent: view.assertCurrent,
            assertCheckout: async ({ allowHeadChange = false } = {}) => {
              const current = await resolveLease(claim);
              if (current.checkoutIdentity !== leaseCheckout.checkoutIdentity || (!allowHeadChange && current.head !== leaseCheckout.head))
                throw Error("native source checkout changed");
              view.assertCurrent();
            },
            rebindCheckoutForQueuedFollowUp: async () => {
              const current = await resolveLease(claim);
              if (current.checkoutIdentity !== leaseCheckout.checkoutIdentity ||
                  current.checkoutRoot !== leaseCheckout.checkoutRoot)
                throw Error("native source checkout changed");
              view.assertCurrent();
              return Object.freeze(bind(view, current));
            } };
        };
        return Object.freeze({ ...bind(lease), release: lease.release,
          forQueuedFollowUpTurn: (turnId) => Object.freeze(bind(lease.forQueuedFollowUpTurn(turnId))) });
      } });
      origin = bindOrigin(checkout);
    }
  }
  const params = { conversationId: origin.threadId, sourceThreadId: origin.threadId,
    sourceTurnId: origin.turnId, sourceHostId: origin.hostId, sourceCallId: origin.callId };
  const fields = { agent_kind: "agentKind", model_id: "modelId", effort_id: "effortId", session_effort_id: "sessionEffortId",
    purpose_label: "label", child_id: "childId", reopen_child_id: "reopenChildId", recovery_first: "recoveryFirst", resume_child_id: "resumeChildId",
    target_mode: "targetMode", access_mode: "accessMode", council_role: "councilRole", phase_id: "phaseId",
    source_revision: "sourceRevision", read_only_branch: "readOnlyBranch", message: "message", completion: "completion",
    intent_id: "intentId", inputs: "inputs", write_scope: "writeScope", replace_write_scope: "replaceWriteScope", transfer_id: "transferId",
    refresh_workspace: "refreshWorkspace", project_folder: "projectFolder", action: "action", limit: "limit", offset: "offset", cursor: "cursor",
    until_ready: "untilReady", wait_seconds: "waitSeconds", complete: "complete", prompt_message_id: "promptMessageId",
    include_history: "includeHistory", history_view: "historyView", history_before_seq: "historyBeforeSeq",
    history_limit: "historyLimit", artifact_sha256: "artifactSha256", artifact_bytes: "artifactBytes",
    artifact_offset: "artifactOffset" };
  for (const [from, to] of Object.entries(fields)) if (Object.hasOwn(args, from)) params[to] = args[from];
  if (origin.tool === "acp_cancel_child_task") return host.nativeCancel(params, origin, witnesses);
  if (origin.tool === "acp_dispatch_child_transfer") return host.nativeDispatchTransfer(params, origin, witnesses);
  if (origin.tool === "acp_autopilot") return host.nativeAutopilot(params, origin, witnesses);
  return host.nativeSend(params, origin, witnesses);
}

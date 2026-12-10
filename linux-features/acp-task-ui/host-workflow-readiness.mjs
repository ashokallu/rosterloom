// Host-side readiness evaluator for ACP start, send and resume workflows.
//
// Evaluates readiness strictly from host-observed prerequisites.
//
// Invariants:
//   * A known host blocker must produce LOW.
//   * Unknown, unverified or uncertain evidence must never produce HIGH (produces MEDIUM).
//   * HIGH requires all required host prerequisites to be positively verified.
//   * Evaluator never implies provider acceptance, network reachability,
//     or successful remote session restoration.

/**
 * ACP workflow action types supported by the readiness evaluator.
 */
export const WORKFLOW_ACTIONS = Object.freeze({
  START: 'start',
  SEND: 'send',
  RESUME: 'resume',
});

/**
 * Host-side readiness levels.
 */
export const READINESS_LEVELS = Object.freeze({
  HIGH: 'HIGH',
  MEDIUM: 'MEDIUM',
  LOW: 'LOW',
});

/**
 * Standard disclaimer emphasizing that host readiness reflects verified local
 * prerequisites only, without implying remote provider acceptance or restoration.
 */
export const HOST_READINESS_DISCLAIMER =
  'Verified host prerequisites only; does not imply provider acceptance or successful restoration.';

const UNCERTAIN_DELIVERY_STATES = new Set([
  'uncertain',
  'invoked-unconfirmed',
  'local-write-unconfirmed',
]);

const CONFIRMED_DELIVERY_STATES = new Set([
  'complete',
  'delivered',
  'response-observed',
  'local-write-complete',
]);

function normalizeString(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Only an active worktree record with a path satisfies the writer resume
// prerequisite. A missing, pathless, removed or non-active record is
// an unreconciled worktree, not a resumable one.
function hasActiveWorktreeRecord(worktree) {
  return worktree !== null && typeof worktree === 'object' && !Array.isArray(worktree) &&
    typeof worktree.path === 'string' && worktree.path.trim().length > 0 &&
    worktree.lifecycleState === 'active';
}

function normalizeWorkflow(rawWorkflow, rawAction) {
  const norm = normalizeString(rawWorkflow) ?? normalizeString(rawAction);
  if (!norm) return null;
  const lower = norm.toLowerCase();
  if (lower === 'start') return WORKFLOW_ACTIONS.START;
  if (lower === 'send') return WORKFLOW_ACTIONS.SEND;
  if (lower === 'resume') return WORKFLOW_ACTIONS.RESUME;
  return null;
}

function resolveAccessMode(input) {
  if (input.accessMode) {
    const norm = normalizeString(input.accessMode);
    if (norm === 'trusted-full-host') return 'trusted-full-host';
    if (norm === 'sandbox' || norm === 'ordinary') return 'ordinary';
  }
  if (input.trustedHost != null) return 'trusted-full-host';
  return 'ordinary';
}

function resolveDeliveryStatus(input) {
  if (typeof input.delivery === 'string') return normalizeString(input.delivery);
  if (input.delivery && typeof input.delivery === 'object') {
    return normalizeString(input.delivery.status) ?? normalizeString(input.delivery.value);
  }
  return normalizeString(input.deliveryStatus);
}

function resolveCleanupStatus(input) {
  if (typeof input.cleanup === 'string') return normalizeString(input.cleanup);
  if (input.cleanup && typeof input.cleanup === 'object') {
    return normalizeString(input.cleanup.status) ?? normalizeString(input.cleanup.state);
  }
  return normalizeString(input.cleanupStatus);
}

function normalizeAccessModeValue(value) {
  const norm = normalizeString(value);
  if (norm === 'trusted-full-host') return 'trusted-full-host';
  if (norm === 'sandbox' || norm === 'ordinary') return 'ordinary';
  return null;
}

// A follow-up continues the selection saved in the child record. A request
// that names a different tuple must be a blocker, not a HIGH verdict that
// dispatch will refuse. Missing request values are not compared: the host
// derives them from the same saved record.
function collectSelectionMismatches(requested, saved, workflow) {
  const mismatches = [];
  if (!saved) return mismatches;
  for (const field of ['agentKind', 'modelId', 'effortId', 'targetMode', 'accessMode']) {
    const requestedValue = normalizeString(requested?.[field]);
    const savedValue = normalizeString(saved?.[field]);
    if (requestedValue === null || savedValue === null) continue;
    if (requestedValue !== savedValue) {
      mismatches.push(
        `Cannot ${workflow}: requested ${field} "${requestedValue}" does not match the saved child session ${field} "${savedValue}"`
      );
    }
  }
  return mismatches;
}

function checkAgentAuthorized(grant, agent, input = {}) {
  if (!grant) return { ok: true };
  const kind = normalizeString(agent?.kind ?? input.agentKind);

  if (!kind) {
    if (grant.agentConfigs && ((grant.agentConfigs instanceof Map && grant.agentConfigs.size > 0) || (Array.isArray(grant.agentConfigs) && grant.agentConfigs.length > 0))) {
      return { ok: true, incomplete: true, reason: 'Agent selection is incomplete; no exact model and effort tuple specified' };
    }
    return { ok: true };
  }

  // 1. Agent kind authorization
  if (grant.agentKinds) {
    const hasKind = grant.agentKinds instanceof Set
      ? grant.agentKinds.has(kind)
      : Array.isArray(grant.agentKinds) && grant.agentKinds.includes(kind);
    if (!hasKind) {
      return { ok: false, reason: `Agent kind "${kind}" is not authorized by the current grant` };
    }
  }

  // 2. Locate configurations for this agent kind in grant.agentConfigs
  const configsForKind = [];
  if (grant.agentConfigs instanceof Map) {
    for (const [key, cfg] of grant.agentConfigs.entries()) {
      if (cfg && (cfg.kind === kind || key === kind)) {
        configsForKind.push({ key, config: cfg });
      }
    }
  } else if (Array.isArray(grant.agentConfigs)) {
    for (const cfg of grant.agentConfigs) {
      if (cfg && cfg.kind === kind) {
        const key = JSON.stringify([cfg.kind, cfg.modelId, cfg.effortId]);
        configsForKind.push({ key, config: cfg });
      }
    }
  } else if (grant.agentConfigs && typeof grant.agentConfigs === 'object') {
    for (const [key, cfg] of Object.entries(grant.agentConfigs)) {
      if (cfg && (cfg.kind === kind || key === kind)) {
        configsForKind.push({ key, config: cfg });
      }
    }
  }

  if (!grant.agentConfigs) {
    return { ok: true };
  }

  if (configsForKind.length === 0) {
    return { ok: false, reason: `Agent kind "${kind}" has no granted model and effort configuration in the current grant` };
  }

  const modelId = normalizeString(agent?.modelId ?? input.modelId);
  const effortId = normalizeString(agent?.effortId ?? input.effortId);

  // 3. Incomplete selection check: model or effort omitted
  if (!modelId || !effortId) {
    if (modelId) {
      const modelMatch = configsForKind.some(c => c.config.modelId === modelId);
      if (!modelMatch) {
        return { ok: false, reason: `Model "${modelId}" does not match granted model for agent "${kind}"` };
      }
    }
    return {
      ok: true,
      incomplete: true,
      reason: `Agent "${kind}" model or reasoning effort selection is incomplete; exact tuple unconfirmed`,
    };
  }

  // 4. Exact tuple lookup [kind, modelId, effortId]
  const tupleKey = JSON.stringify([kind, modelId, effortId]);
  const requestedTargetMode = normalizeString(input.targetMode ?? agent?.targetMode);
  const explicitAccessMode = normalizeString(input.accessMode ?? agent?.accessMode);
  const normalizedExplicitAccess = !explicitAccessMode ? null
    : (explicitAccessMode === 'trusted-full-host' ? 'trusted-full-host' : 'ordinary');
  const tupleTrusted = grant.trustedHosts instanceof Map && grant.trustedHosts.has(tupleKey);
  const configAccess = (cfg) => {
    if (cfg?.accessMode === 'trusted-full-host') return 'trusted-full-host';
    if (cfg?.accessMode === 'sandboxed') return 'ordinary';
    return tupleTrusted ? 'trusted-full-host' : 'ordinary';
  };
  let matchedConfig = null;
  if (grant.agentConfigs instanceof Map && grant.agentConfigs.has(tupleKey)) {
    matchedConfig = grant.agentConfigs.get(tupleKey) ?? null;
  }
  if (!matchedConfig) {
    let matching = configsForKind.filter(c =>
      c.key === tupleKey || (c.config.modelId === modelId && c.config.effortId === effortId)
    );
    // Deduplicate identical choice identities (e.g. legacy maps keyed by both tupleKey and kind).
    const seenMatching = new Set();
    matching = matching.filter(c => {
      const id = JSON.stringify([
        c.config.kind ?? kind, c.config.modelId, c.config.effortId,
        configAccess(c.config), normalizeString(c.config.targetMode) ?? 'read-only',
      ]);
      if (seenMatching.has(id)) return false;
      seenMatching.add(id);
      return true;
    });
    if (matching.length === 0) {
      const modelMatch = configsForKind.some(c => c.config.modelId === modelId);
      if (!modelMatch) {
        return { ok: false, reason: `Model "${modelId}" does not match granted model for agent "${kind}"` };
      }
      return {
        ok: false,
        reason: `Reasoning effort "${effortId}" is not authorized for agent "${kind}" and model "${modelId}" under the current grant`,
      };
    }
    if (matching.length > 1) {
      if (requestedTargetMode) {
        matching = matching.filter(c => (normalizeString(c.config.targetMode) ?? 'read-only') === requestedTargetMode);
        if (matching.length === 0) {
          return {
            ok: false,
            reason: `Requested target mode "${requestedTargetMode}" is not granted for agent "${kind}", model "${modelId}", and effort "${effortId}"`,
          };
        }
      }
      if (normalizedExplicitAccess) {
        matching = matching.filter(c => configAccess(c.config) === normalizedExplicitAccess);
        if (matching.length === 0) {
          return {
            ok: false,
            reason: `Requested access mode "${explicitAccessMode}" is not granted for agent "${kind}", model "${modelId}", and effort "${effortId}"`,
          };
        }
      }
      if (matching.length > 1) {
        return {
          ok: false,
          incomplete: true,
          reason: `Multiple access or target choices are granted for agent "${kind}", model "${modelId}", and effort "${effortId}"; supply targetMode and accessMode`,
        };
      }
    }
    matchedConfig = matching[0].config;
  }

  // 5. Target Mode check
  const grantedTargetMode = normalizeString(matchedConfig.targetMode) ?? 'read-only';
  if (requestedTargetMode && requestedTargetMode !== grantedTargetMode) {
    return {
      ok: false,
      reason: `Requested target mode "${requestedTargetMode}" does not match granted target mode "${grantedTargetMode}" for agent "${kind}"`,
    };
  }

  // 6. Access Mode check
  // Dispatch binds trusted-host access to the exact model and effort tuple.
  // A different selection for the same agent kind is not evidence of access.
  const grantedAccessMode = configAccess(matchedConfig);

  const requestedAccessMode = resolveAccessMode(input);

  if (explicitAccessMode) {
    if (normalizedExplicitAccess !== grantedAccessMode) {
      return {
        ok: false,
        reason: `Requested access mode "${explicitAccessMode}" does not match granted access mode "${grantedAccessMode}" for agent "${kind}"`,
      };
    }
  } else if (requestedAccessMode !== grantedAccessMode) {
    if (requestedAccessMode === 'trusted-full-host' && grantedAccessMode !== 'trusted-full-host') {
      return {
        ok: false,
        reason: `Trusted-host access requested but grant authorizes ordinary sandbox access only for agent "${kind}"`,
      };
    }
  }

  return { ok: true, config: matchedConfig, grantedTargetMode, grantedAccessMode };
}

/**
 * Evaluates host-side workflow readiness for ACP start, send, or resume.
 *
 * @param {Object} input - Workflow inputs and host evidence
 * @returns {Object} Evaluator outcome { level, reasons, blockers, verifiedPrerequisites, unknownEvidence, ... }
 */
export function evaluateHostWorkflowReadiness(input = {}) {
  const workflow = normalizeWorkflow(input.workflow, input.action);
  if (!workflow) {
    const raw = input.workflow ?? input.action ?? 'unspecified';
    return {
      level: READINESS_LEVELS.LOW,
      reasons: [`Unsupported or unspecified ACP workflow action: "${raw}"`],
      blockers: [`Unsupported or unspecified ACP workflow action: "${raw}"`],
      verifiedPrerequisites: [],
      unknownEvidence: [],
      disclaimer: HOST_READINESS_DISCLAIMER,
      providerAcceptance: 'unconfirmed',
      restorationGuaranteed: false,
    };
  }

  const blockers = [];
  const unknownEvidence = [];
  const verifiedPrerequisites = [];

  const evidence = input.evidence ?? {};
  const isExplicitlyVerified = (flag) => flag === true;
  const isExplicitlyFailed = (flag) => flag === false;

  // 1. Host runtime status
  if (input.draining === true) {
    blockers.push('Host is draining for Desktop shutdown; dispatch is rejected');
  } else if (input.draining === false || isExplicitlyVerified(evidence.hostRunning)) {
    verifiedPrerequisites.push('Host is active and not draining');
  } else {
    unknownEvidence.push('Host lifecycle draining state is unverified');
  }

  // 2. Turn grant evaluation, by route. A follow-up to a saved session on the
  // ordinary access route dispatches from the saved settings, so a missing,
  // revoked or superseded grant only changes the receipt's grantState there.
  // START, trusted access and grant-derived routes still need the live grant.
  const grant = input.grant ?? null;
  const grantStatus = normalizeString(input.grantStatus);
  const savedChild = input.session ?? input.child ?? input.priorChild ?? null;
  const savedFollowUp = (workflow === WORKFLOW_ACTIONS.SEND || workflow === WORKFLOW_ACTIONS.RESUME) &&
    savedChild !== null;
  const trustedSaved = normalizeString(savedChild?.accessMode) === 'trusted-full-host';
  const grantNeeded = !savedFollowUp || trustedSaved || input.grantDerivedRoute === true;

  if (grantStatus === 'missing' || (grant === null && grantStatus !== 'active')) {
    if (grantNeeded) blockers.push('ACP turn grant is missing; workflow is unauthorized');
  } else if (grant?.revoked === true || grantStatus === 'revoked') {
    if (grantNeeded) blockers.push('ACP turn grant has been revoked');
  } else if (grantStatus === 'superseded') {
    if (grantNeeded) blockers.push('ACP turn grant was superseded by a later submission');
  } else if (grantStatus === 'denied' || grantStatus === 'unauthorized') {
    blockers.push('ACP turn grant was explicitly denied or unauthorized');
  } else if (input.grantChangedWithoutApproval === true) {
    if (grantNeeded) blockers.push('ACP grant changed and requires explicit approval before dispatch');
    else unknownEvidence.push('ACP grant changed since the saved session; the follow-up uses the saved settings');
  } else {
    // Check if grant is verified vs unknown
    const grantVerified = (isExplicitlyVerified(input.grantVerified) || isExplicitlyVerified(evidence.grant) ||
      (grantStatus === 'active' && input.grantVerified === undefined && evidence.grant === undefined)) &&
      input.grantVerified !== false && evidence.grant !== false;

    if (!grantVerified) {
      unknownEvidence.push('Turn grant validity is unconfirmed or pending commit');
    } else {
      verifiedPrerequisites.push('Active non-revoked turn grant committed');
    }

    if (grantStatus === 'changed' && !input.grantBaselineVerified && !isExplicitlyVerified(evidence.grantBaseline)) {
      unknownEvidence.push('Grant changed from prior baseline; change comparison is pending review');
    }

    // Agent authorization under grant
    const agent = input.agent ?? input.agentConfig ?? (input.agentKind ? { kind: input.agentKind, modelId: input.modelId, effortId: input.effortId, targetMode: input.targetMode, accessMode: input.accessMode } : null);
    const authCheck = checkAgentAuthorized(grant, agent, input);
    if (!authCheck.ok && savedFollowUp && !trustedSaved && grant !== null) {
      // The grant covers only part of the saved tuple. Dispatch still sends from the
      // saved settings and reports grantState "partial", so this is unknown, not blocked.
      unknownEvidence.push('ACP turn grant covers only part of the saved session tuple; the follow-up reports grantState partial');
    } else if (!authCheck.ok) {
      blockers.push(authCheck.reason);
    } else if (authCheck.incomplete) {
      unknownEvidence.push(authCheck.reason);
    } else if (agent) {
      verifiedPrerequisites.push(`Agent "${agent.kind ?? 'selected'}" is authorized under current grant`);
    }
  }

  // 3. Owner route pause policy
  if (input.routePaused === true || input.adapter?.paused === true) {
    blockers.push('Agent route is paused by owner policy');
  } else if (input.routePaused === false || isExplicitlyVerified(evidence.routeNotPaused)) {
    verifiedPrerequisites.push('Agent route is not paused');
  } else {
    unknownEvidence.push('Owner route pause check is unconfirmed');
  }

  // 4. Target mode & Workspace / Project root
  const targetMode = normalizeString(input.targetMode);
  if (targetMode === 'current-branch') {
    if (input.directBranchProofMismatch === true) {
      blockers.push('Resolved run target does not match proven branch checkout');
    } else if (input.directBranchProof == null && input.currentCheckoutValid !== true && !isExplicitlyVerified(evidence.currentCheckout)) {
      blockers.push('Current-branch target mode requires verified direct branch checkout proof');
    } else {
      verifiedPrerequisites.push('Direct branch checkout proof matches target checkout');
    }
    // START on a current-branch target has exactly two host-derived confirmations. A grant
    // that records this tuple confirms it through the granted start; otherwise the owner's
    // boolean per-send acknowledgement confirms the explicit route. Anything else, including
    // a missing, revoked or superseded grant, stays held.
    if (workflow === WORKFLOW_ACTIONS.START) {
      if (input.directBranchConfirmation === 'grant') {
        verifiedPrerequisites.push('Host-verified turn grant confirms the current checkout for this start');
      } else if (input.directBranchConfirmation === 'explicit') {
        verifiedPrerequisites.push('Per-send direct-branch acknowledgement is present for this start');
      } else {
        blockers.push('Current-branch START requires a host-verified grant confirmation or the per-send direct-branch acknowledgement; confirm direct-branch mode for this start');
      }
    }
  }

  if (input.projectRoot != null) {
    if (input.projectRootValid === false || input.projectRootExists === false) {
      blockers.push('Project root directory is invalid or inaccessible');
    } else if (input.projectRootIdentityChanged === true) {
      blockers.push('Project root filesystem identity changed unexpectedly');
    } else {
      const isProjectRootVerified = (isExplicitlyVerified(input.projectRootVerified) || isExplicitlyVerified(evidence.projectRoot)) &&
        input.projectRootVerified !== false && evidence.projectRoot !== false;
      if (isProjectRootVerified) {
        verifiedPrerequisites.push('Project root directory validated and accessible');
      } else {
        unknownEvidence.push('Project root accessibility and permissions are unverified');
      }
    }
  }

  // 5. Access Mode: Sandbox vs. Trusted-Host
  const accessMode = resolveAccessMode(input);
  if (accessMode === 'trusted-full-host') {
    const trusted = input.trustedHost ?? null;
    if (!trusted && !input.trustedHostRoute) {
      blockers.push('Trusted-host access requested but no trusted-host route is configured');
    } else if (trusted) {
      if (trusted.launchReady === false) {
        blockers.push(`Trusted-host route is not launch-ready: ${trusted.launchReason ?? 'route hold active'}`);
      }
      if (trusted.runtimeDigestVerified === false || trusted.digestMismatch === true) {
        blockers.push('Trusted-host runtime digest mismatch or unverified');
      }
      if (trusted.osUidValid === false) {
        blockers.push('Host OS UID identity is unavailable or mismatched');
      }
      if (trusted.bootIdValid === false) {
        blockers.push('Host boot ID is invalid or changed');
      }
      if (trusted.workspaceIdentityValid === false || trusted.workspaceIdentityChanged === true) {
        blockers.push('Trusted-host workspace identity is invalid or changed; linked replacement required');
      }

      // If no trusted-host blockers, check verification
      if (!blockers.some(b => b.includes('Trusted-host') || b.includes('Host OS UID') || b.includes('Host boot ID'))) {
        const trustedVerified = isExplicitlyVerified(input.trustedHostVerified) ||
          (trusted.launchReady === true &&
           trusted.runtimeDigestVerified === true &&
           trusted.osUidValid === true &&
           trusted.bootIdValid === true &&
           trusted.workspaceIdentityValid === true);
        if (trustedVerified) {
          verifiedPrerequisites.push('Trusted-host route, digests, OS identity and workspace verified');
        } else {
          unknownEvidence.push('Trusted-host route launch readiness or runtime digest unconfirmed');
        }
      }
    }
  } else {
    // Sandbox / Ordinary access mode
    const sandbox = input.sandbox ?? null;
    if (sandbox?.confinementAvailable === false || sandbox?.confinementFailed === true) {
      blockers.push('Sandbox confinement environment is unavailable or failed');
    } else {
      const isSandboxVerified = (isExplicitlyVerified(input.sandboxVerified) || isExplicitlyVerified(sandbox?.confinementVerified) || isExplicitlyVerified(evidence.sandbox)) &&
        input.sandboxVerified !== false && sandbox?.confinementVerified !== false && evidence.sandbox !== false;
      if (isSandboxVerified) {
        verifiedPrerequisites.push('Sandbox process confinement verified');
      } else {
        unknownEvidence.push('Sandbox confinement environment is unverified');
      }
    }
  }

  // 6. Adapter host-readiness interface
  const adapter = input.adapter ?? null;
  const adapterStatus = normalizeString(adapter?.status ?? adapter?.readinessCheck?.status);
  if (adapterStatus === 'failed' || adapterStatus === 'readiness-check-failed') {
    blockers.push(`Adapter readiness check failed: ${adapter?.reason ?? adapter?.readinessCheck?.reason ?? 'unknown error'}`);
  } else if (adapterStatus === 'pending' || adapterStatus === 'checking' || adapterStatus === 'readiness-check-timed-out') {
    unknownEvidence.push(`Adapter readiness check is ${adapterStatus}`);
  } else {
    const isAdapterVerified = (adapterStatus === 'ready' || isExplicitlyVerified(input.adapterVerified) || isExplicitlyVerified(evidence.adapter)) &&
      input.adapterVerified !== false && evidence.adapter !== false;
    if (isAdapterVerified) {
      verifiedPrerequisites.push('Adapter host readiness check passed');
    } else {
      unknownEvidence.push('Adapter host interface readiness is unverified');
    }
  }

  // 7. Retained failures and unreconciled checkouts.
  // A known retained failure or unreconciled prior writer is a blocker.
  // "No unreconciled prior failure" may only be verified from an explicit
  // host observation: a bare `retainedFailure === false` is a default, not
  // evidence, and must stay unknown.
  const session = input.session ?? input.child ?? null;
  const sessionStatus = normalizeString(session?.status ?? input.status);

  if (input.retainedFailure === true || input.priorWriterUnreconciled === true) {
    blockers.push('Retained failure or unreconciled prior writer fences checkout; reconciliation required');
  } else if (sessionStatus === 'reconciliation-required') {
    blockers.push('Session requires reconciliation before dispatch');
  } else if (input.retainedFailureObserved === true) {
    verifiedPrerequisites.push('No unreconciled prior failure or checkout fence held');
  } else {
    unknownEvidence.push('Prior failure retention status is unverified; an explicit host observation is required');
  }

  // 8. Cleanup state. Only a resume continues a prior session's cleanup
  // obligations: START creates a fresh session, and SEND only requires an open
  // live binding, not a prior session-cleanup receipt.
  if (workflow === WORKFLOW_ACTIONS.RESUME) {
    const cleanupStatus = resolveCleanupStatus(input);
    if (cleanupStatus === 'failed') {
      blockers.push('Prior session cleanup failed');
    } else if (cleanupStatus === 'held') {
      blockers.push('Session cleanup obligations are held and unrecovered');
    } else if (cleanupStatus === 'uncertain' || cleanupStatus === 'in-progress') {
      unknownEvidence.push(`Session cleanup is ${cleanupStatus}; confirmed-empty state unproven`);
    } else {
      const isCleanupVerified = (cleanupStatus === 'confirmed-empty' || cleanupStatus === 'complete' || isExplicitlyVerified(input.cleanupVerified) || isExplicitlyVerified(evidence.cleanup)) &&
        input.cleanupVerified !== false && evidence.cleanup !== false;
      if (isCleanupVerified) {
        verifiedPrerequisites.push('Session cleanup confirmed complete');
      } else {
        unknownEvidence.push('Session cleanup verification is unconfirmed');
      }
    }
  }

  // 9. Delivery state. A prior prompt delivery only matters when a prior
  // session is continued (send/resume); START has no prior delivery.
  if (workflow !== WORKFLOW_ACTIONS.START) {
    const deliveryStatus = resolveDeliveryStatus(input);
    const isDeliveryUncertain = input.uncertain === true ||
      input.deliveryUncertain === true ||
      UNCERTAIN_DELIVERY_STATES.has(deliveryStatus);

    if (deliveryStatus === 'failed') {
      blockers.push('Prior prompt delivery failed at host transport layer');
    } else if (isDeliveryUncertain) {
      unknownEvidence.push(`Prompt delivery is uncertain (status: "${deliveryStatus ?? 'uncertain'}"); receipt unconfirmed`);
    } else {
      const isDeliveryVerified = (CONFIRMED_DELIVERY_STATES.has(deliveryStatus) || isExplicitlyVerified(input.deliveryVerified) || isExplicitlyVerified(evidence.delivery)) &&
        input.deliveryVerified !== false && evidence.delivery !== false;
      if (isDeliveryVerified) {
        verifiedPrerequisites.push('Prompt delivery settled and confirmed');
      } else {
        unknownEvidence.push('Prompt delivery confirmation state is unverified');
      }
    }
  }

  // 10. Workflow-specific prerequisites
  if (workflow === WORKFLOW_ACTIONS.START) {
    // Start specific checks
    const isStartVerified = (isExplicitlyVerified(input.startPrerequisitesVerified) || isExplicitlyVerified(evidence.start)) &&
      input.startPrerequisitesVerified !== false && evidence.start !== false;
    if (isStartVerified) {
      verifiedPrerequisites.push('Start parameters and run target resolved');
    } else {
      unknownEvidence.push('Start parameters and initial target resolution are unverified');
    }
  } else if (workflow === WORKFLOW_ACTIONS.SEND) {
    // Send specific checks
    const childId = normalizeString(input.childId ?? session?.childId);
    if (input.sessionNotFound === true || session?.notFound === true) {
      blockers.push(`Child session "${childId ?? 'session'}" was not found on host`);
    } else if (!childId && !session) {
      blockers.push('Send requires an active session or child ID');
    } else {
      const sessionClosed = input.sessionClosed === true || session?.sessionClosed === true;
      const closedStatus = sessionStatus === 'succeeded' || sessionStatus === 'closed' ||
        sessionStatus === 'completed' || sessionStatus === 'complete';
      if (sessionStatus === 'cancelled' || sessionStatus === 'cancelling') {
        blockers.push('Cannot send prompt to a cancelled or cancelling session');
      } else if (sessionStatus === 'failed') {
        blockers.push('Cannot send prompt to a failed session without recovery');
      } else if (sessionClosed || closedStatus) {
        blockers.push('Cannot send a follow-up to a closed session: a closed session cannot receive a follow-up');
      }

      // A checkout lock is only evidence when the host observed it; an
      // unobserved lock state must stay unknown instead of assumed unlocked.
      if (input.checkoutLockedByOther === true) {
        blockers.push('Checkout lock is held by another active writer');
      } else if (input.checkoutLockObserved === true && input.checkoutLockedByOther === false) {
        verifiedPrerequisites.push('Checkout lock is not held by another active writer');
      } else {
        unknownEvidence.push('Checkout lock ownership by another active writer is unobserved');
      }

      const isSessionVerified = (isExplicitlyVerified(input.sessionVerified) || isExplicitlyVerified(evidence.session)) &&
        input.sessionVerified !== false && evidence.session !== false;
      if (isSessionVerified) {
        verifiedPrerequisites.push(`Active session binding confirmed for child "${childId ?? 'session'}"`);
      } else {
        unknownEvidence.push('Active session binding verification is unconfirmed');
      }
    }
  } else if (workflow === WORKFLOW_ACTIONS.RESUME) {
    // Resume specific checks
    const resumeChildId = normalizeString(input.resumeChildId ?? input.childId ?? session?.childId);
    if (input.priorChildNotFound === true || input.sessionNotFound === true || session?.notFound === true) {
      blockers.push(`Prior child session "${resumeChildId ?? 'session'}" was not found on host`);
    } else if (!resumeChildId && !session && !input.priorChild) {
      blockers.push('Resume requires an existing prior child task or session ID');
    } else {
      const resumeUnavailableReason = normalizeString(input.resumeUnavailable);
      // A writer child (isolated-worktree) resumes only from its own active
      // worktree record. The host hint and this prerequisite name the same
      // reason, so the blocker is emitted once.
      const priorWorktreeUnreconciled = normalizeString(input.priorChild?.targetMode) === 'isolated-worktree' &&
        !hasActiveWorktreeRecord(input.priorChild.worktree);
      const unavailableReason = resumeUnavailableReason ?? (priorWorktreeUnreconciled ? 'worktree-not-reconciled' : null);
      if (input.resumeUnavailable === true || unavailableReason !== null) {
        blockers.push(unavailableReason !== null
          ? `Resume is unavailable for the prior child session: ${unavailableReason}`
          : 'Resume is unavailable for the prior child session');
      }
      if (input.bindingMismatch === true) {
        blockers.push('Resume expected binding does not match recorded session binding');
      }
      if (input.sessionHomeIdentityChanged === true || input.sessionHomeIdentityValid === false) {
        blockers.push('Session home identity changed or unavailable; cannot resume existing session');
      }
      if (sessionStatus === 'running') {
        blockers.push('Cannot resume a session that is actively running');
      }

      const isResumeVerified = (isExplicitlyVerified(input.resumeVerified) ||
        (isExplicitlyVerified(input.sessionHomeVerified) && isExplicitlyVerified(input.priorChildVerified))) &&
        input.resumeVerified !== false && input.sessionHomeVerified !== false && input.priorChildVerified !== false;
      if (isResumeVerified) {
        verifiedPrerequisites.push('Prior child record, expected binding and session home verified');
      } else {
        unknownEvidence.push('Prior child record integrity or session home identity is unconfirmed');
      }
    }
  }

  // 11. Selection mismatches recorded by the inspection path. A saved child
  // session is the follow-up authority; a request that disagrees is a blocker.
  for (const reason of Array.isArray(input.selectionMismatchReasons) ? input.selectionMismatchReasons : []) {
    if (normalizeString(reason) !== null) blockers.push(reason);
  }

  // Stable renderer surface: a single decision with the actual reason and the
  // available retry/next action. This survives durable revision adoption,
  // owner settlement and catalog/runtime refresh that the check itself may
  // observe, so the panel does not require a second check to retry.
  const extractRetryHint = (text) => {
    const lower = String(text ?? '').toLowerCase();
    return lower.includes('prior-owner-unverified') || lower.includes('reconciliation-required') ||
      lower.includes('worktree-not-reconciled') ? 'retry_resume_after_reconciliation' :
      lower.includes('runtime revision') || lower.includes('catalog revision') ? 'retry_resume_with_adopted_runtime' :
      lower.includes('checkout') ? 'retry_or_start_replacement' : null;
  };
  const stableDecisionFor = (level) => level === READINESS_LEVELS.HIGH ? 'resumable' :
    level === READINESS_LEVELS.LOW ? 'blocked' : 'needs-review';

  // Decision logic:
  // 1. Any known blocker forces LOW.
  if (blockers.length > 0) {
    const decision = stableDecisionFor(READINESS_LEVELS.LOW);
    const actualReason = blockers[0] ?? 'Resume is blocked';
    const retryHint = extractRetryHint(actualReason);
    const retryable = retryHint !== null || actualReason.toLowerCase().includes('prior-owner-unverified');
    const nextAction = retryHint === 'retry_resume_after_reconciliation' ? 'retry_resume' :
      retryHint === 'retry_resume_with_adopted_runtime' ? 'resume_with_adopted_runtime' :
      retryHint === 'retry_or_start_replacement' ? 'start_linked_replacement' :
      (workflow === WORKFLOW_ACTIONS.RESUME && actualReason.includes('writer')) ? 'wait_for_writer_or_start_replacement' : 'start_linked_replacement';
    return {
      level: READINESS_LEVELS.LOW,
      decision,
      reason: actualReason,
      retryable,
      nextAction,
      runtimeAdoption: input.runtimeAdoption ?? null,
      catalogAdoption: input.catalogAdoption ?? null,
      reasons: blockers,
      blockers,
      verifiedPrerequisites,
      unknownEvidence,
      disclaimer: HOST_READINESS_DISCLAIMER,
      providerAcceptance: 'unconfirmed',
      restorationGuaranteed: false,
    };
  }

  // 2. Any unknown evidence or uncertain delivery forces MEDIUM (never HIGH).
  if (unknownEvidence.length > 0) {
    const decision = stableDecisionFor(READINESS_LEVELS.MEDIUM);
    const actualReason = unknownEvidence[0] ?? 'Host prerequisites are unconfirmed';
    return {
      level: READINESS_LEVELS.MEDIUM,
      decision,
      reason: actualReason,
      retryable: true,
      nextAction: 'recheck_or_retry',
      runtimeAdoption: input.runtimeAdoption ?? null,
      catalogAdoption: input.catalogAdoption ?? null,
      reasons: unknownEvidence,
      blockers: [],
      verifiedPrerequisites,
      unknownEvidence,
      disclaimer: HOST_READINESS_DISCLAIMER,
      providerAcceptance: 'unconfirmed',
      restorationGuaranteed: false,
    };
  }

  // 3. All required prerequisites verified with no unknowns and no blockers -> HIGH.
  {
    const decision = stableDecisionFor(READINESS_LEVELS.HIGH);
    const actualReason = 'All host prerequisites verified for exact resume on the same session';
    return {
      level: READINESS_LEVELS.HIGH,
      decision,
      reason: actualReason,
      retryable: true,
      nextAction: 'resume_same_session',
      runtimeAdoption: input.runtimeAdoption ?? null,
      catalogAdoption: input.catalogAdoption ?? null,
      reasons: [...verifiedPrerequisites, HOST_READINESS_DISCLAIMER],
      blockers: [],
      verifiedPrerequisites,
      unknownEvidence: [],
      disclaimer: HOST_READINESS_DISCLAIMER,
      providerAcceptance: 'unconfirmed',
      restorationGuaranteed: false,
    };
  }
}

/**
 * Convenience evaluator for ACP start workflow.
 */
export function evaluateStartReadiness(input = {}) {
  return evaluateHostWorkflowReadiness({ ...input, workflow: WORKFLOW_ACTIONS.START });
}

/**
 * Convenience evaluator for ACP send workflow.
 */
export function evaluateSendReadiness(input = {}) {
  return evaluateHostWorkflowReadiness({ ...input, workflow: WORKFLOW_ACTIONS.SEND });
}

/**
 * Convenience evaluator for ACP resume workflow.
 */
export function evaluateResumeReadiness(input = {}) {
  return evaluateHostWorkflowReadiness({ ...input, workflow: WORKFLOW_ACTIONS.RESUME });
}

/**
 * Performs a read-only host readiness inspection for ACP start, send, or resume
 * using verified existing host state and the readiness evaluator.
 *
 * This function is read-only: it does not create worktrees, take writer locks,
 * mutate grants, dispatch processes, or add new dispatch gates. Its one lock use
 * is the transfer ledger's short read-consistency lock around the checkout
 * ownership read, which claims and releases nothing.
 *
 * @param {Object} hostOrContext - Live ACP host service instance or host state context
 * @param {Object} [params] - Query parameters (conversationId, turnId, agentKind, childId, resumeChildId, etc.)
 * @returns {Promise<Object>} Inspection outcome { level, workflow, reasons, blockers, verifiedPrerequisites, unknownEvidence, gaps, disclaimer, ... }
 */
export async function inspectHostWorkflowReadiness(hostOrContext = {}, params = {}) {
  let host = hostOrContext ?? {};
  let query = { ...params };
  let hostless = false;
  if (hostOrContext && typeof hostOrContext === 'object' &&
      !hostOrContext.hasAgentAdapter && !hostOrContext.isAgentGranted &&
      !hostOrContext.read && !hostOrContext.store && !hostOrContext.isDraining &&
      !hostOrContext.trustedHostRoutes && !hostOrContext.validateProjectRoot &&
      !hostOrContext.isConfinementVerified) {
    query = { ...hostOrContext, ...params };
    host = {};
    hostless = true;
  }

  // Determine workflow action. An explicitly supplied but unrecognized
  // workflow/action must never be coerced to start: it is an evaluator input
  // error and produces LOW with an invalid-workflow blocker. Only an absent
  // workflow may be inferred from the query shape.
  const rawWorkflow = query.workflow;
  const rawAction = query.action;
  const presentWorkflow = rawWorkflow !== undefined && rawWorkflow !== null &&
    !(typeof rawWorkflow === 'string' && rawWorkflow.trim() === '');
  const presentAction = rawAction !== undefined && rawAction !== null &&
    !(typeof rawAction === 'string' && rawAction.trim() === '');
  const normalizedWorkflow = normalizeWorkflow(rawWorkflow, rawAction);
  const explicitInvalidWorkflow = normalizedWorkflow === null && (presentWorkflow || presentAction);
  const workflowRaw = presentWorkflow ? rawWorkflow : (presentAction ? rawAction : undefined);
  const workflow = normalizedWorkflow ?? (explicitInvalidWorkflow ? null :
    (query.resumeChildId != null ? WORKFLOW_ACTIONS.RESUME :
     (query.childId != null || query.session != null ? WORKFLOW_ACTIONS.SEND : WORKFLOW_ACTIONS.START)));

  const threadId = normalizeString(query.conversationId ?? query.threadId ?? query.parentTaskId);
  const turnId = normalizeString(query.turnId);
  const agentKind = normalizeString(query.agentKind ?? query.agent?.kind ?? query.agentConfig?.kind);
  const modelId = normalizeString(query.modelId ?? query.agent?.modelId ?? query.agentConfig?.modelId);
  const effortId = normalizeString(query.effortId ?? query.agent?.effortId ?? query.agentConfig?.effortId);
  const requestedTargetMode = normalizeString(query.targetMode ?? query.session?.targetMode);
  let targetMode = requestedTargetMode ?? 'read-only';
  const accessMode = resolveAccessMode(query);
  const requestedAccessMode = (query.accessMode != null || query.trustedHost != null) ? accessMode : null;
  const projectRoot = query.projectRoot ?? null;
  const childId = normalizeString(query.childId ?? query.session?.childId);
  const resumeChildId = normalizeString(query.resumeChildId ?? query.session?.childId);
  let evaluatedSavedSelection = null;

  // An explicitly supplied but unrecognized workflow is an evaluator input
  // error: it is never inferred into start/send/resume and never probes the
  // host (WP2-17).
  if (explicitInvalidWorkflow) {
    const reason = `Invalid ACP workflow action: "${String(workflowRaw)}"; expected start, send, or resume`;
    return {
      level: READINESS_LEVELS.LOW,
      reasons: [reason],
      blockers: [reason],
      verifiedPrerequisites: [],
      unknownEvidence: [],
      disclaimer: HOST_READINESS_DISCLAIMER,
      providerAcceptance: 'unconfirmed',
      restorationGuaranteed: false,
      workflow: null,
      gaps: [reason],
      evaluatedSelection: {
        agentKind: agentKind ?? null,
        modelId: modelId ?? null,
        effortId: effortId ?? null,
        targetMode: requestedTargetMode ?? targetMode,
        accessMode: requestedAccessMode ?? accessMode,
      },
    };
  }

  // Build inputs for evaluateHostWorkflowReadiness. Evidence is carried for a
  // host-backed call, but a hostless caller's asserted evidence is never
  // trusted: without a host it is discarded (WP2-19).
  const evidence = hostless ? {} : { ...query.evidence };
  // Route-pause verification requires the exact tuple decision supplied as
  // `routePaused`. A caller evidence flag must not stand in for it.
  delete evidence.routeNotPaused;

  const evaluatorInput = {
    workflow: workflow ?? workflowRaw ?? null,
    targetMode,
    accessMode,
    projectRoot,
    agent: agentKind ? { kind: agentKind, modelId, effortId } : null,
    evidence,
  };

  // 1. Host Draining State
  if (typeof host.isDraining === 'function') {
    evaluatorInput.draining = host.isDraining() === true;
  } else if (typeof query.draining === 'boolean') {
    evaluatorInput.draining = query.draining;
  } else {
    evaluatorInput.draining = undefined;
  }

  // 2. Adapter Registration & Route Pause
  if (agentKind) {
    if (typeof host.hasAgentAdapter === 'function') {
      const registered = host.hasAgentAdapter(agentKind);
      if (!registered) {
        evaluatorInput.adapter = { status: 'failed', reason: `Agent "${agentKind}" is not registered on this host` };
      }
    }
    // The exact tuple decision supplied by the host service is the only
    // route-pause evidence that may verify "not paused". A kind-level retry
    // status only blocks when it reports a pause; an unpaused kind-level
    // answer leaves route-pause unknown (WP2-12).
    if (typeof query.routePaused === 'boolean') {
      evaluatorInput.routePaused = query.routePaused;
    } else if (typeof host.agentRetryStatus === 'function') {
      const retryStatus = host.agentRetryStatus(agentKind);
      if (retryStatus && retryStatus.state === 'paused') {
        evaluatorInput.routePaused = true;
      }
    }
  }

  // 3. Turn Grant Inspection
  if (query.grant !== undefined) {
    evaluatorInput.grant = query.grant;
    evaluatorInput.grantStatus = query.grantStatus ?? (query.grant ? 'active' : 'missing');
    evaluatorInput.grantVerified = query.grantVerified ?? (query.grant != null && query.grant.revoked !== true);
  } else if (threadId && agentKind && typeof host.isAgentGranted === 'function') {
    const isGranted = host.isAgentGranted({ threadId, turnId, agentKind });
    if (isGranted) {
      evaluatorInput.grant = { revoked: false, agentKinds: new Set([agentKind]) };
      evaluatorInput.grantStatus = 'active';
      evaluatorInput.grantVerified = true;
    } else {
      let grantFound = false;
      if (typeof host.readTaskCouncil === 'function') {
        try {
          const council = await host.readTaskCouncil({ conversationId: threadId });
          if (council && council.ok && council.grant) {
            evaluatorInput.grant = council.grant;
            evaluatorInput.grantStatus = council.grant.revoked ? 'revoked' : 'active';
            evaluatorInput.grantVerified = !council.grant.revoked;
            grantFound = true;
          }
        } catch { /* ignore */ }
      }
      if (!grantFound) {
        evaluatorInput.grant = null;
        evaluatorInput.grantStatus = 'missing';
      }
    }
  } else {
    evaluatorInput.grant = query.grant ?? null;
    evaluatorInput.grantStatus = query.grantStatus ?? (query.grant ? 'active' : 'missing');
    evaluatorInput.grantVerified = query.grantVerified ?? false;
  }

  // 4. Project Root & Target Mode
  if (projectRoot != null) {
    if (typeof host.validateProjectRoot === 'function') {
      try {
        await host.validateProjectRoot(projectRoot);
        evaluatorInput.projectRootValid = true;
        evaluatorInput.projectRootExists = true;
        evaluatorInput.projectRootVerified = true;
      } catch {
        evaluatorInput.projectRootValid = false;
        evaluatorInput.projectRootExists = false;
        evaluatorInput.projectRootVerified = false;
      }
    } else if (typeof query.projectRootValid === 'boolean') {
      evaluatorInput.projectRootValid = query.projectRootValid;
      evaluatorInput.projectRootExists = query.projectRootExists ?? query.projectRootValid;
      evaluatorInput.projectRootVerified = query.projectRootVerified ?? query.projectRootValid;
    } else {
      evaluatorInput.projectRootVerified = query.projectRootVerified ?? false;
    }
  }
  if (targetMode === 'current-branch') {
    evaluatorInput.directBranchProof = query.directBranchProof ?? null;
    evaluatorInput.directBranchProofMismatch = query.directBranchProofMismatch ?? false;
    evaluatorInput.currentCheckoutValid = query.currentCheckoutValid ?? (query.directBranchProof != null);
    evaluatorInput.directBranchConfirmation = query.directBranchConfirmation === 'grant' || query.directBranchConfirmation === 'explicit'
      ? query.directBranchConfirmation : null;
  }

  // 5. Access Mode: Sandbox vs. Trusted-Host
  if (accessMode === 'trusted-full-host') {
    if (query.trustedHost !== undefined) {
      evaluatorInput.trustedHost = query.trustedHost;
      evaluatorInput.trustedHostVerified = query.trustedHostVerified ?? false;
    } else if (typeof host.trustedHostRoutes === 'function') {
      const routes = host.trustedHostRoutes() ?? [];
      const route = Array.isArray(routes) ? routes.find(r => r.agentKind === agentKind || r.kind === agentKind) : null;
      if (!route) {
        evaluatorInput.trustedHost = null;
        evaluatorInput.trustedHostVerified = false;
      } else {
        const isReady = route.launchState === 'ready' || route.launchReady === true;
        const isDigestHash = typeof route.runtimeDigest === 'string' && /^[0-9a-f]{64}$/.test(route.runtimeDigest);
        const digestVerified = isDigestHash && (typeof host.verifyRuntimeDigest === 'function' ? host.verifyRuntimeDigest(route.routeId, route.runtimeDigest) === true : false);
        const osUidValid = typeof host.isOsUidValid === 'function' ? host.isOsUidValid() === true : false;
        const bootIdValid = typeof host.isBootIdValid === 'function' ? host.isBootIdValid() === true : false;
        const workspaceIdentityValid = typeof host.isWorkspaceIdentityValid === 'function' ? host.isWorkspaceIdentityValid(projectRoot) === true : false;
        const allVerified = isReady && digestVerified && osUidValid && bootIdValid && workspaceIdentityValid;
        evaluatorInput.trustedHost = {
          routeId: route.routeId,
          launchReady: isReady,
          launchReason: route.launchReason,
          runtimeDigestVerified: digestVerified,
          osUidValid,
          bootIdValid,
          workspaceIdentityValid,
        };
        evaluatorInput.trustedHostVerified = allVerified;
      }
    } else {
      evaluatorInput.trustedHost = null;
      evaluatorInput.trustedHostVerified = false;
    }
  } else {
    let confinementVerified = false;
    if (typeof host.isConfinementVerified === 'function') {
      confinementVerified = host.isConfinementVerified(agentKind) === true;
    } else if (typeof query.sandboxVerified === 'boolean') {
      confinementVerified = query.sandboxVerified;
    } else if (query.evidence && typeof query.evidence.sandbox === 'boolean') {
      confinementVerified = query.evidence.sandbox;
    }
    evaluatorInput.sandbox = { confinementAvailable: true, confinementVerified };
    evaluatorInput.sandboxVerified = confinementVerified;
  }

  // 6. Adapter Readiness Check
  if (evaluatorInput.adapter === undefined) {
    if (typeof query.adapter === 'object' && query.adapter !== null) {
      evaluatorInput.adapter = query.adapter;
      evaluatorInput.adapterVerified = (query.adapter.status === 'ready') && (query.adapterVerified !== false);
    } else {
      evaluatorInput.adapterVerified = query.adapterVerified ?? query.evidence?.adapter ?? false;
    }
  }

  // 6b. Runtime/catalog revision agreement (WP2-11). The expected revisions
  // come from the grant tuple (start) or the saved child (send/resume); the
  // observations come from the verified current host readiness. A mismatch
  // means the recorded session cannot run on the observed runtime/catalog,
  // so the adapter state fails for start/send. An expected revision without
  // any observation cannot verify the adapter.
  // For an exact saved resume the saved tuple is first verified present in the
  // verified current catalog at admission; if it remains listed, the durable
  // revisions may be adopted at dispatch despite unrelated catalog additions/
  // removals. The transient catalog/runtime refresh that the check itself
  // observes must not invalidate the verdict into a recheck loop, so adoption
  // is surfaced without fencing.
  const expectedRuntimeRevision = normalizeString(query.runtimeRevision);
  const observedRuntimeRevision = normalizeString(query.observedRuntimeRevision);
  const expectedCatalogRevision = normalizeString(query.catalogRevision);
  const observedCatalogRevision = normalizeString(query.observedCatalogRevision);
  const isResumeAdoptableWorkflow = workflow === WORKFLOW_ACTIONS.RESUME;
  if (expectedRuntimeRevision !== null) {
    if (observedRuntimeRevision !== null && observedRuntimeRevision !== expectedRuntimeRevision) {
      if (isResumeAdoptableWorkflow) {
        // Saved resume adopts the current runtime at dispatch. Keep the
        // adapter verified when it was otherwise ready and surface adoption
        // as the stable decision instead of a LOW blocker.
        if (normalizeString(evaluatorInput.adapter?.status) === 'ready' ||
            evaluatorInput.adapterVerified === true) {
          evaluatorInput.adapterVerified = true;
        }
        // Record adoption for the renderer surface without fencing.
        evaluatorInput.runtimeAdoption = {
          expectedRuntimeRevision,
          observedRuntimeRevision,
          adoptable: true,
        };
      } else {
        const adapterAlreadyFailed = normalizeString(evaluatorInput.adapter?.status) === 'failed';
        if (!adapterAlreadyFailed) {
          evaluatorInput.adapter = {
            status: 'failed',
            reason: `Observed runtime revision "${observedRuntimeRevision}" does not match expected runtime revision "${expectedRuntimeRevision}"`,
          };
        }
        evaluatorInput.adapterVerified = false;
      }
    } else if (observedRuntimeRevision === null) {
      evaluatorInput.adapterVerified = false;
    }
  }
  if (expectedCatalogRevision !== null) {
    if (observedCatalogRevision !== null && observedCatalogRevision !== expectedCatalogRevision) {
      if (isResumeAdoptableWorkflow) {
        // Saved resume adopts the verified current catalog at dispatch when
        // the saved model/effort remain listed in that catalog. Unrelated
        // additions/removals elsewhere in the catalog do not block the exact
        // resume; only a truly missing tuple (host-child-task-service
        // configIsOffered) is a refusal. Keep the adapter verified.
        if (normalizeString(evaluatorInput.adapter?.status) === 'ready' ||
            evaluatorInput.adapterVerified === true) {
          evaluatorInput.adapterVerified = true;
        }
        evaluatorInput.catalogAdoption = {
          expectedCatalogRevision,
          observedCatalogRevision,
          adoptable: true,
        };
        // Preserve the stable runtimeAdoption surface for renderers that key
        // on it; catalog adoption is reported alongside it.
        if (evaluatorInput.runtimeAdoption == null) {
          evaluatorInput.runtimeAdoption = {
            expectedRuntimeRevision,
            observedRuntimeRevision,
            catalogAdoption: evaluatorInput.catalogAdoption,
            adoptable: true,
          };
        } else {
          evaluatorInput.runtimeAdoption.catalogAdoption = evaluatorInput.catalogAdoption;
        }
      } else {
        const adapterAlreadyFailed = normalizeString(evaluatorInput.adapter?.status) === 'failed';
        if (!adapterAlreadyFailed) {
          evaluatorInput.adapter = {
            status: 'failed',
            reason: `Observed catalog revision "${observedCatalogRevision}" does not match expected catalog revision "${expectedCatalogRevision}"`,
          };
        }
        evaluatorInput.adapterVerified = false;
      }
    } else if (observedCatalogRevision === null) {
      evaluatorInput.adapterVerified = false;
    }
  }

  // 7. Retained Failures, Cleanup & Delivery evidence
  // A defaulted false is not evidence: absence of a retained failure is only
  // verified from an explicit host observation (WP2-27).
  evaluatorInput.retainedFailure = query.retainedFailure;
  evaluatorInput.priorWriterUnreconciled = query.priorWriterUnreconciled;
  evaluatorInput.retainedFailureObserved = query.retainedFailureObserved === true;
  evaluatorInput.cleanupStatus = query.cleanupStatus ?? (query.cleanupVerified || query.evidence?.cleanup ? 'confirmed-empty' : 'unknown');
  evaluatorInput.cleanupVerified = query.cleanupVerified ?? query.evidence?.cleanup ?? false;

  // 8. Delivery State
  evaluatorInput.deliveryStatus = query.deliveryStatus ?? (query.deliveryVerified || query.evidence?.delivery ? 'complete' : 'unknown');
  evaluatorInput.deliveryVerified = query.deliveryVerified ?? query.evidence?.delivery ?? false;
  evaluatorInput.uncertain = query.uncertain;

  // 9. Workflow Specific Inspection (Send vs Resume vs Start)
  if (workflow === WORKFLOW_ACTIONS.START) {
    evaluatorInput.startPrerequisitesVerified = query.startPrerequisitesVerified ?? query.evidence?.start ?? false;
  } else if (workflow === WORKFLOW_ACTIONS.SEND) {
    evaluatorInput.childId = childId;
    if (query.sessionNotFound === true) {
      evaluatorInput.session = { childId, notFound: true };
      evaluatorInput.sessionNotFound = true;
      evaluatorInput.sessionVerified = false;
    } else if (childId && typeof host.read === 'function') {
      try {
        const readRes = await host.read({ childId, conversationId: threadId });
        const child = readRes?.child ?? readRes?.json?.child ?? null;
        if (!child) {
          evaluatorInput.session = { childId, notFound: true };
          evaluatorInput.sessionNotFound = true;
          evaluatorInput.sessionVerified = false;
        } else {
          evaluatedSavedSelection = {
            agentKind: normalizeString(child.agentKind),
            modelId: normalizeString(child.modelId),
            effortId: normalizeString(child.effortId),
            targetMode: normalizeString(child.targetMode),
            accessMode: normalizeAccessModeValue(child.accessMode),
          };
          evaluatorInput.session = {
            childId: child.childId,
            status: child.status,
            binding: child.binding,
            targetMode: child.targetMode,
            sessionClosed: child.sessionClosed === true,
          };
          evaluatorInput.sessionClosed = query.sessionClosed === true || child.sessionClosed === true;
          if (requestedTargetMode === null && evaluatedSavedSelection.targetMode !== null) {
            evaluatorInput.targetMode = evaluatedSavedSelection.targetMode;
            targetMode = evaluatedSavedSelection.targetMode;
          }
          evaluatorInput.sessionVerified = Boolean(
            child.binding?.sessionId != null &&
            child.status !== 'reconciliation-required' &&
            child.status !== 'failed' &&
            child.status !== 'cancelled'
          );
          // The saved child record is the follow-up authority. A request that
          // disagrees with its saved selection must be a blocker (WP2-10).
          const mismatches = collectSelectionMismatches(
            { agentKind, modelId, effortId, targetMode: requestedTargetMode, accessMode: requestedAccessMode },
            evaluatedSavedSelection, 'send');
          if (mismatches.length > 0) evaluatorInput.selectionMismatchReasons = mismatches;
        }
      } catch {
        evaluatorInput.session = { childId, notFound: true };
        evaluatorInput.sessionNotFound = true;
        evaluatorInput.sessionVerified = false;
      }
    } else {
      evaluatorInput.session = query.session ?? (childId ? { childId, status: query.status ?? 'running' } : null);
      evaluatorInput.sessionVerified = query.sessionVerified ?? query.evidence?.session ?? false;
      evaluatorInput.sessionClosed = query.sessionClosed === true;
    }
    // Checkout lock evidence must be positively observed. `false` alone (a
    // defaulted value) leaves the lock state unknown (WP2-27).
    evaluatorInput.checkoutLockedByOther = query.checkoutLockedByOther;
    evaluatorInput.checkoutLockObserved = query.checkoutLockObserved === true;
  } else if (workflow === WORKFLOW_ACTIONS.RESUME) {
    evaluatorInput.resumeChildId = resumeChildId;
    // A host that knows resume is unavailable (or a hint explaining why) must
    // turn readiness into a LOW blocker instead of a hopeful MEDIUM (WP2-16).
    evaluatorInput.resumeUnavailable = query.resumeUnavailable;
    evaluatorInput.sessionClosed = query.sessionClosed === true;
    if (query.priorChildNotFound === true) {
      evaluatorInput.priorChild = null;
      evaluatorInput.session = { childId: resumeChildId, notFound: true };
      evaluatorInput.priorChildNotFound = true;
      evaluatorInput.resumeVerified = false;
    } else if (resumeChildId && typeof host.read === 'function') {
      try {
        const readRes = await host.read({ childId: resumeChildId, conversationId: threadId });
        const child = readRes?.child ?? readRes?.json?.child ?? null;
        if (!child) {
          evaluatorInput.priorChild = null;
          evaluatorInput.session = { childId: resumeChildId, notFound: true };
          evaluatorInput.priorChildNotFound = true;
          evaluatorInput.resumeVerified = false;
        } else {
          evaluatedSavedSelection = {
            agentKind: normalizeString(child.agentKind),
            modelId: normalizeString(child.modelId),
            effortId: normalizeString(child.effortId),
            targetMode: normalizeString(child.targetMode),
            accessMode: normalizeAccessModeValue(child.accessMode),
          };
          evaluatorInput.priorChild = child;
          evaluatorInput.session = {
            childId: child.childId,
            status: child.status,
            binding: child.binding,
          };
          evaluatorInput.sessionClosed = query.sessionClosed === true ||
            ['succeeded', 'failed', 'cancelled'].includes(normalizeString(child.status));
          if (requestedTargetMode === null && evaluatedSavedSelection.targetMode !== null) {
            evaluatorInput.targetMode = evaluatedSavedSelection.targetMode;
            targetMode = evaluatedSavedSelection.targetMode;
          }
          evaluatorInput.bindingMismatch = query.bindingMismatch ?? false;
          evaluatorInput.sessionHomeIdentityChanged = query.sessionHomeIdentityChanged ?? false;
          evaluatorInput.sessionHomeIdentityValid = query.sessionHomeIdentityValid;
          // Reading a saved ID is not proof that its home, binding and retained
          // scope are usable. Only an explicit host observation can verify them.
          evaluatorInput.resumeVerified = query.resumeVerified === true &&
            query.sessionHomeIdentityValid === true && query.bindingMismatch === false &&
            child.status !== 'running' && child.binding?.sessionId != null &&
            !evaluatorInput.sessionHomeIdentityChanged;
          // The saved child record is the resume authority: a request that
          // disagrees with its saved selection is a blocker (WP2-10).
          const mismatches = collectSelectionMismatches(
            { agentKind, modelId, effortId, targetMode: requestedTargetMode, accessMode: requestedAccessMode },
            evaluatedSavedSelection, 'resume');
          if (mismatches.length > 0) evaluatorInput.selectionMismatchReasons = mismatches;
        }
      } catch {
        evaluatorInput.priorChild = null;
        evaluatorInput.session = { childId: resumeChildId, notFound: true };
        evaluatorInput.priorChildNotFound = true;
        evaluatorInput.resumeVerified = false;
      }
    } else {
      evaluatorInput.session = query.session ?? (resumeChildId ? { childId: resumeChildId, status: query.status ?? 'succeeded' } : null);
      evaluatorInput.resumeVerified = query.resumeVerified ?? query.evidence?.resume ?? false;
      evaluatorInput.bindingMismatch = query.bindingMismatch ?? false;
      evaluatorInput.sessionHomeIdentityChanged = query.sessionHomeIdentityChanged ?? false;
    }
  }

  // Run the core readiness evaluation
  let evaluation = evaluateHostWorkflowReadiness(evaluatorInput);

  // A hostless caller supplies only asserted evidence; none of it is a host
  // observation, so the inspection must never confirm HIGH (WP2-19).
  if (hostless) {
    evaluation = { ...evaluation, verifiedPrerequisites: [] };
    if (evaluation.level === READINESS_LEVELS.HIGH) {
      const reason = 'Host prerequisites are unverified without a host context; caller-asserted evidence cannot establish them';
      evaluation = {
        ...evaluation,
        level: READINESS_LEVELS.MEDIUM,
        reasons: [reason],
        blockers: [],
        unknownEvidence: [reason],
      };
    }
  }

  // Return inspection result with explicit gaps list and the evaluated
  // selection fingerprint used for panel cache validation (WP2-10).
  const gaps = evaluation.level === READINESS_LEVELS.HIGH ? [] :
    (evaluation.level === READINESS_LEVELS.LOW ? evaluation.blockers : evaluation.unknownEvidence);
  const evaluatedSelection = {
    agentKind: agentKind ?? evaluatedSavedSelection?.agentKind ?? null,
    modelId: modelId ?? evaluatedSavedSelection?.modelId ?? null,
    effortId: effortId ?? evaluatedSavedSelection?.effortId ?? null,
    targetMode: requestedTargetMode ?? evaluatedSavedSelection?.targetMode ?? targetMode,
    accessMode: requestedAccessMode ?? evaluatedSavedSelection?.accessMode ?? accessMode,
  };

  return {
    ...evaluation,
    workflow: workflow ?? null,
    gaps,
    evaluatedSelection,
  };
}

/**
 * Convenience read-only inspection for start workflow.
 */
export function inspectStartReadiness(hostOrContext, params = {}) {
  return inspectHostWorkflowReadiness(hostOrContext, { ...params, workflow: WORKFLOW_ACTIONS.START });
}

/**
 * Convenience read-only inspection for send workflow.
 */
export function inspectSendReadiness(hostOrContext, params = {}) {
  return inspectHostWorkflowReadiness(hostOrContext, { ...params, workflow: WORKFLOW_ACTIONS.SEND });
}

/**
 * Convenience read-only inspection for resume workflow.
 */
export function inspectResumeReadiness(hostOrContext, params = {}) {
  return inspectHostWorkflowReadiness(hostOrContext, { ...params, workflow: WORKFLOW_ACTIONS.RESUME });
}

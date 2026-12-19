// Phase 4 Host Admission coordinator joining the durable single-owner store,
// resource custody, Sonnet's resource identity & scheduler modules, and Phase 3
// host consumers (attempts, decisions, routes, integration).
//
// Plain ESM (Node 18+ compatible). Ships `off`: when mode === "off" no store is
// opened, no directory is created, and no files are written.
import { digest } from "./host-council-policy.mjs";
import { selectAdmissions, checkLedgers } from "./host-council-scheduler.mjs";
import {
  STORE_CODES,
  createCouncilStore,
  normalizeAccessMode,
} from "./host-council-store.mjs";
import {
  CUSTODY_CODES,
  classifyDirtyEntries,
  createResourceCustody,
} from "./host-resource-custody.mjs";
import {
  RESOURCE_CLASSES,
  canonicalize as identityCanonicalize,
  identityChanged,
  isCanonicalResource,
  overlaps as identityOverlaps,
  providerKey,
} from "./host-resource-identity.mjs";

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = value => typeof value === "string" && value.length > 0;
const clone = value => value === undefined ? undefined : structuredClone(value);

const SETTLED_ATTEMPT_STATES = new Set(["settled", "cancelled", "failed_no_contact", "closed", "withdrawn"]);
const TERMINAL_CLAIM_STATES = new Set(["released", "transferred"]);

function resourceKeyOf(resource) {
  if (!isObject(resource)) return null;
  if (isNonEmptyString(resource.fingerprint)) return resource.fingerprint;
  if (isNonEmptyString(resource.canonicalKey)) return resource.canonicalKey;
  if (isCanonicalResource(resource) && resource.class === "provider") return providerKey(resource);
  return null;
}

function projectLedgerForScheduler(ledger) {
  if (!isObject(ledger)) return { calls: null, spend: null, rounds: null };
  const callsUsed = (ledger.usedCalls || 0) + (ledger.reservedCalls || 0) + (ledger.uncertainCalls || 0);
  const spendUsed = (ledger.usedSpend || 0) + (ledger.reservedSpend || 0) + (ledger.uncertainSpend || 0);
  const roundsUsed = (ledger.usedRounds || 0) + (ledger.reservedRounds || 0) + (ledger.uncertainRounds || 0);
  return {
    calls: typeof ledger.maxCalls === "number" ? Math.max(0, ledger.maxCalls - callsUsed) : null,
    spend: typeof ledger.maxSpend === "number" ? Math.max(0, ledger.maxSpend - spendUsed) : null,
    rounds: typeof ledger.maxRounds === "number" ? Math.max(0, ledger.maxRounds - roundsUsed) : null,
  };
}

function projectCapacityForScheduler(state, ceilings = {}) {
  const allocations = [];
  for (const cap of Object.values(state.capacities || {})) {
    if (!isObject(cap) || cap.state === "released") continue;
    const activeDeps = (cap.capacityDependents || []).filter(d => d.state === "active" || d.state === "uncertain");
    if (activeDeps.length === 0) continue;
    const resolvedProviderKey = cap.providerKey ?? cap.group ?? cap.provider ?? null;
    allocations.push({
      allocationId: cap.allocationId,
      claimId: cap.claimId,
      role: cap.role || null,
      provider: cap.group || cap.provider || null,
      providerKey: resolvedProviderKey,
      providerSlot: Number.isInteger(cap.providerSlot) ? cap.providerSlot : (resolvedProviderKey ? 0 : null),
      state: cap.state === "uncertain" ? "uncertain" : "active",
      slots: cap.slots || 1,
      capacityDependents: activeDeps.map(d => d.attemptId),
      sessionId: cap.sessionId || null,
      intentKey: cap.intentKey || null,
    });
  }
  return {
    global: ceilings.global ?? null,
    roles: isObject(ceilings.roles) ? { ...ceilings.roles } : {},
    providers: isObject(ceilings.providers) ? { ...ceilings.providers } : {},
    allocations,
  };
}

function projectClaimsForScheduler(state) {
  const out = [];
  for (const claim of Object.values(state.claims || {})) {
    if (!isObject(claim) || TERMINAL_CLAIM_STATES.has(claim.state)) continue;
    const resources = Array.isArray(claim.resources) ? claim.resources : [];
    const mode = normalizeAccessMode(claim.mode || "write");
    out.push({
      claimId: claim.claimId,
      state: claim.state,
      holder: claim.holder || null,
      sessionId: claim.sessionId || null,
      intentKey: claim.intentKey || claim.intentId || null,
      role: claim.role || null,
      provider: claim.providerKey || null,
      resources: resources.map(resource => ({ resource, mode })),
    });
  }
  return out;
}

function projectUnsettledIntents(state) {
  const out = new Set();
  for (const att of Object.values(state.attempts || {})) {
    if (isObject(att) && !SETTLED_ATTEMPT_STATES.has(att.state) && isNonEmptyString(att.intentId)) {
      out.add(att.intentId);
    }
  }
  for (const intent of Object.values(state.intents || {})) {
    if (isObject(intent) && ["reserved", "contact_possible", "uncertain", "retraction_pending"].includes(intent.state)) {
      out.add(intent.intentKey || intent.intentId);
    }
  }
  return [...out];
}

function createInertPhase4() {
  const noop = async () => null;
  return Object.freeze({
    active: false,
    mode: "off",
    store: null,
    custody: null,
    open: async () => ({ ok: true, mode: "off", opened: false }),
    recover: async () => ({ ok: true, mode: "off", recovered: false }),
    planAdmissions: () => ({ revision: null, admissions: [], waiting: [], notConfigured: ["mode-off"] }),
    dispatchRolling: async () => ({ ok: true, admitted: [], waiting: [], skipped: [] }),
    admitCommit1Only: noop,
    reserveCommit2Only: noop,
    admitAndReserve: noop,
    prepareWorkspace: noop,
    assertWorkspaceSync: () => null,
    prepareContact: noop,
    assertContactSync: () => null,
    recordSessionOpened: noop,
    preparePrompt: noop,
    assertPromptSync: () => null,
    executeMediatedMutation: async () => ({ ok: false, code: CUSTODY_CODES.UNSUPPORTED, reason: "phase4-off" }),
    handleSteerFinish: noop,
    handleResumeFallback: noop,
    releaseCapacity: noop,
    releaseResourceClaim: noop,
    releaseIdleChild: noop,
    settleNoContact: noop,
    bindSendIntentRetractor: () => false,
    admitReturningJudge: noop,
    transferDirtyCustody: noop,
    alignTransfer: noop,
    verifyTransferDestination: () => null,
    recoverTransfer: noop,
    revokeGrant: noop,
    stopTask: noop,
    markRoundClosing: noop,
    recordLateReply: noop,
    recordCombinedCostReport: noop,
    syncAttemptStoreSnapshot: noop,
    loadAttemptStoreSnapshot: () => null,
    persistDecision: noop,
    getDecision: () => null,
    getRecoveryView: () => null,
    flush: async () => {},
  });
}

/**
 * Create the Phase 4 Host Admission coordinator.
 *
 * Without an explicit `mode` of `"observe"` or `"enforce"` (the production default
 * is `"off"`), returns an inert object that opens no store and writes nothing.
 */
export function createCouncilPhase4({
  root = null,
  mode = "off",
  declaredTopology = null,
  probe = {},
  identityDeps = {},
  ceilings = {},
  clock = Date.now,
  faultHooks = {},
  sendIntentRetractor = null,
  attemptStore = null,
  allowedFsTypes,
  lockTimeoutMs,
  lockRetryMs,
} = {}) {
  if (mode === "off") return createInertPhase4();
  if (!["observe", "enforce"].includes(mode)) {
    throw new TypeError("Phase 4 mode must be off, observe or enforce");
  }
  if (!isNonEmptyString(root)) {
    throw new TypeError("Phase 4 active mode requires an absolute store root");
  }

  const store = createCouncilStore({
    root,
    mode,
    declaredTopology,
    probe,
    overlaps: identityOverlaps,
    clock,
    faultHooks,
    ...(allowedFsTypes ? { allowedFsTypes } : {}),
    ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
    ...(lockRetryMs !== undefined ? { lockRetryMs } : {}),
  });

  const canonicalize = async (resource, deps = identityDeps) => {
    if (!isObject(resource)) throw new Error("resource declaration is required");
    if (isCanonicalResource(resource)) return resource;
    if (RESOURCE_CLASSES.includes(resource.class)) {
      return await identityCanonicalize(resource, deps || identityDeps);
    }
    throw new Error(`unsupported resource class: ${String(resource.class)}`);
  };

  const custody = createResourceCustody({
    store,
    canonicalize,
    overlaps: identityOverlaps,
    identityDeps,
    clock,
    sendIntentRetractor,
  });

  const pendingWrites = new Set();
  const track = promise => {
    const p = Promise.resolve(promise).catch(() => null);
    pendingWrites.add(p);
    p.finally(() => pendingWrites.delete(p));
    return p;
  };

  async function flush() {
    while (pendingWrites.size > 0) {
      await Promise.all([...pendingWrites]);
    }
  }

  function loadAttemptStoreSnapshot() {
    const rec = store.getRecord("phase3State", "attempts");
    return rec?.snapshot ? clone(rec.snapshot) : null;
  }

  async function syncAttemptStoreSnapshot(snapshot, { reason = "sync" } = {}) {
    if (!isObject(snapshot)) return { ok: false, reason: "invalid-snapshot" };
    const snapDigest = digest(snapshot);
    return await store.commitReconciliation({
      kind: "phase3_attempts_snapshot",
      observationKey: `phase3-attempts:${snapDigest}`,
      observationDigest: snapDigest,
      allowUnrecovered: true,
      build(stateSnapshot) {
        const existing = stateSnapshot.phase3State?.attempts;
        return {
          expectedRevisions: existing ? [{ collection: "phase3State", id: "attempts", revision: existing.revision }] : [],
          apply(draft, ctx) {
            draft.phase3State.attempts = {
              id: "attempts",
              snapshot: clone(snapshot),
              snapshotDigest: snapDigest,
              reason,
              updatedAt: ctx.now,
            };
            return { ok: true, value: { snapshotDigest: snapDigest } };
          },
        };
      },
    });
  }

  async function persistDecision(decision) {
    if (!isObject(decision) || !isNonEmptyString(decision.decisionId)) {
      throw new TypeError("persistDecision requires decision.decisionId");
    }
    const decDigest = digest(decision);
    return await store.commitReconciliation({
      kind: "phase3_decision_persist",
      observationKey: `decision:${decision.decisionId}:${decDigest}`,
      observationDigest: decDigest,
      build(stateSnapshot) {
        const existing = stateSnapshot.decisions?.[decision.decisionId];
        return {
          expectedRevisions: existing ? [{ collection: "decisions", id: decision.decisionId, revision: existing.revision }] : [],
          apply(draft) {
            draft.decisions[decision.decisionId] = {
              ...(draft.decisions[decision.decisionId] || {}),
              ...clone(decision),
            };
            return { ok: true, value: { decisionId: decision.decisionId, status: draft.decisions[decision.decisionId].status } };
          },
        };
      },
    });
  }

  function getDecision(decisionId) {
    return store.getRecord("decisions", decisionId);
  }

  async function open() {
    const status = await store.open();
    const persisted = loadAttemptStoreSnapshot();
    if (persisted && attemptStore && typeof attemptStore.hydrate === "function") {
      attemptStore.hydrate(persisted);
    }
    return status;
  }

  async function recover(options = {}) {
    const res = await custody.recoverStore(options);
    if (res.ok && attemptStore) {
      const persisted = loadAttemptStoreSnapshot();
      if (persisted && typeof attemptStore.hydrate === "function") {
        attemptStore.hydrate(persisted);
      }
      if (typeof attemptStore.recover === "function") {
        const attRecovery = attemptStore.recover();
        await syncAttemptStoreSnapshot(attemptStore.snapshot(), { reason: "restart-recovery" });
        return { ...res, attemptRecovery: attRecovery };
      }
    }
    return res;
  }

  /**
   * Build scheduler inputs directly from durable store state and invoke
   * Sonnet's real `selectAdmissions(...)`.
   */
  function planAdmissions({ demand = [], taskService = {}, now = clock() } = {}) {
    const snap = store.getStateSnapshot();
    const state = snap.state;
    const ledgers = {};
    for (const [id, ledger] of Object.entries(state.ledgers || {})) {
      ledgers[id] = projectLedgerForScheduler(ledger);
    }
    const result = selectAdmissions({
      demand,
      capacity: projectCapacityForScheduler(state, ceilings),
      claims: projectClaimsForScheduler(state),
      ledgers,
      taskService,
      unsettledIntents: projectUnsettledIntents(state),
      revision: snap.headSeq,
      now,
    });
    return result;
  }

  /**
   * Persist scheduler demand decisions (order, protected status, bypass count, waiting reason)
   * and perform rolling admission for every selected item without waiting for the whole wave.
   */
  async function dispatchRolling({ demand = [], taskService = {}, now = clock(), resolveAdmissionParams } = {}) {
    const plan = planAdmissions({ demand, taskService, now });
    // Persist waiting/protected state durably so bypass count and order survive restart.
    await store.commitReconciliation({
      kind: "scheduler_demand_persist",
      observationKey: `sched:${plan.revision}:${digest({ w: plan.waiting, a: plan.admissions })}`,
      observationDigest: digest({ w: plan.waiting, a: plan.admissions }),
      build(stateSnapshot) {
        const expectedRevisions = [];
        for (const item of demand) {
          if (stateSnapshot.demands?.[item.id]) {
            expectedRevisions.push({ collection: "demands", id: item.id, revision: stateSnapshot.demands[item.id].revision });
          }
        }
        return {
          expectedRevisions,
          apply(draft) {
            const waitById = new Map(plan.waiting.map(w => [w.demandId, w]));
            for (const item of demand) {
              const prev = draft.demands[item.id] || {};
              const w = waitById.get(item.id);
              const isProtected = Boolean(w?.protected || prev.status === "protected");
              draft.demands[item.id] = {
                ...prev,
                demandId: item.id,
                taskId: item.taskId,
                role: item.role,
                intentId: item.intentKey,
                mandatory: Boolean(item.mandatory),
                ready: item.ready === true,
                order: item.order,
                resources: clone(item.resources || []),
                minCalls: item.calls ?? 1,
                boundedSpend: item.spend ?? 0,
                bypassCount: w?.protected ? Math.max(prev.bypassCount || 0, 1) : (prev.bypassCount || 0),
                waitingOn: w ? w.reason : prev.waitingOn ?? null,
                status: w
                  ? (w.suspended === true || w.reason === "owner-decision" || w.reason === "uncertain"
                    ? "suspended"
                    : (isProtected ? "protected" : "waiting"))
                  : (prev.status || "waiting"),
              };
            }
            return { ok: true, value: { demandCount: demand.length } };
          },
        };
      },
    });

    const admitted = [];
    const skipped = [];
    if (typeof resolveAdmissionParams === "function") {
      for (const selection of plan.admissions) {
        const item = demand.find(d => d.id === selection.demandId);
        if (!item) continue;
        const params = await resolveAdmissionParams(item, selection);
        if (!params) {
          skipped.push({ demandId: item.id, reason: "no-admission-params" });
          continue;
        }
        const res = await admitAndReserve({
          ...params,
          demandId: item.id,
          isMandatory: Boolean(item.mandatory),
          provider: params.provider || selection.providerKey || (item.provider ? providerKey(item.provider) : null),
          providerKey: params.providerKey || selection.providerKey || (item.provider ? providerKey(item.provider) : null),
          providerSlot: params.providerSlot ?? selection.providerSlot ?? null,
          group: params.group || (item.provider?.group ?? null),
        });
        if (res.ok) admitted.push({ demandId: item.id, ...res });
        else skipped.push({ demandId: item.id, code: res.code, reason: res.reason });
      }
    }
    return { ok: true, plan, admitted, waiting: plan.waiting, skipped };
  }

  /**
   * Commit 1 ONLY (pre-T2w): canonicalizes resources via Sonnet's identity module
   * and atomically reserves intent, claims, capacity slots (or borrowed parent),
   * fairness bypass/protection, and dirty baseline BEFORE workspace creation (§6.3).
   */
  async function admitCommit1Only({
    intentId,
    purpose = "primary",
    taskId,
    role,
    target = null,
    requestDigest = null,
    grantId,
    claimId,
    attemptId,
    assignmentId = null,
    holder,
    accessMode = "write",
    resources = [],
    workspaceId = null,
    baseline = null,
    demandId = null,
    isMandatory = false,
    provider = null,
    providerKey: callerProviderKey = null,
    providerSlot: callerProviderSlot = null,
    group = null,
    allocationId = null,
    slots = 1,
    decisionId = null,
    borrowFromClaimId = null,
    borrowKind = null,
    broadAction = false,
  } = {}) {
    const canonicalResources = [];
    for (const raw of resources) {
      try {
        canonicalResources.push(await canonicalize(raw, identityDeps));
      } catch (err) {
        return {
          ok: false,
          stage: "canonicalize",
          code: CUSTODY_CODES.CONFLICT,
          reason: err?.message || "resource-canonicalize-failed",
        };
      }
    }

    const canonProviderRes = canonicalResources.find(r => isCanonicalResource(r) && r.class === "provider") ?? null;
    const resolvedProviderKey = callerProviderKey || (canonProviderRes ? providerKey(canonProviderRes) : null) || group || provider || null;
    const providerCeiling = resolvedProviderKey && ceilings.providers?.[resolvedProviderKey] !== undefined
      ? ceilings.providers[resolvedProviderKey]
      : (group && ceilings.providers?.[group] !== undefined ? ceilings.providers[group] : undefined);
    const c1Ceilings = {
      ...(ceilings.global !== undefined ? { global: ceilings.global } : {}),
      ...(role && ceilings.roles?.[role] !== undefined ? { role: ceilings.roles[role] } : {}),
      ...(providerCeiling !== undefined ? { provider: providerCeiling } : {}),
    };

    const c1 = await custody.admitCommit1({
      intentId,
      purpose,
      taskId,
      role,
      target,
      requestDigest,
      grantId,
      claimId,
      attemptId,
      assignmentId,
      holder,
      mode: normalizeAccessMode(accessMode),
      resources: canonicalResources,
      workspaceId,
      baseline,
      demandId,
      isMandatory,
      provider,
      providerKey: resolvedProviderKey,
      providerSlot: callerProviderSlot,
      group,
      allocationId,
      slots,
      ceilings: c1Ceilings,
      decisionId,
      borrowFromClaimId,
      borrowKind,
      broadAction,
    });
    if (!c1.ok) return { ...c1, stage: "commit1" };

    return {
      ok: true,
      intentId,
      claimId: c1.value.claimId,
      token: c1.value.token,
      ownerEpoch: c1.value.ownerEpoch ?? store.getStatus().ownerEpoch,
      attemptId: c1.value.attemptId,
      capacityAllocationId: c1.value.capacityAllocationId ?? null,
      borrowedFromClaimId: c1.value.borrowedFromClaimId ?? null,
      canonicalResources,
      rawResources: resources,
      c2Committed: false,
      workspaceStarted: false,
    };
  }

  /**
   * Commit 2 ONLY (post-T2w / T3): attaches attempt, ledgers, mandatory budget
   * headroom recheck, round/ordinal/direction, and `sessionStep` to an existing
   * C1 claim + token (§6.3). If C2 fails, settles C1 per §6.7 using `workspaceResult`.
   */
  async function reserveCommit2Only({
    intentId,
    claimId,
    token,
    attemptId,
    purpose = "primary",
    parentAttemptId = null,
    sessionStep = "applicable",
    reservations = [],
    isOptional = true,
    roundId = null,
    expectedRoundRevision,
    isRoundFirstAttempt = false,
    ordinal = null,
    requiredDirection = null,
    directionDecisionId = null,
    grantId = null,
    taskId = null,
    workspaceResult = "none",
    capacityAllocationId = null,
    borrowedFromClaimId = null,
    canonicalResources = [],
    ownerEpoch,
  } = {}) {
    const c2 = await custody.reserveCommit2({
      intentId,
      claimId,
      token,
      attemptId,
      purpose,
      parentAttemptId,
      sessionStep,
      reservations,
      isOptional,
      roundId,
      expectedRoundRevision,
      isRoundFirstAttempt,
      ordinal,
      requiredDirection,
      directionDecisionId,
      grantId,
      taskId,
    });
    if (!c2.ok) {
      // C2 failed after C1 (and optional T2w): settle C1 per §6.7 without releasing dirty custody.
      const settled = await custody.settleNoContact({
        intentId,
        attemptId,
        claimId,
        proof: { kind: "live_stop_before_call" },
        workspaceResult,
      });
      return { ...c2, stage: "commit2", c1Settled: settled.ok };
    }

    if (attemptStore && typeof attemptStore.snapshot === "function") {
      await syncAttemptStoreSnapshot(attemptStore.snapshot(), { reason: "commit2" });
    }

    return {
      ok: true,
      intentId,
      claimId,
      token,
      ownerEpoch: ownerEpoch ?? store.getStatus().ownerEpoch,
      attemptId,
      capacityAllocationId,
      borrowedFromClaimId,
      canonicalResources,
      c2Committed: true,
      sessionStep,
      sessionContact: c2.value.sessionContact,
    };
  }

  /**
   * Atomic two-commit admission (C1 then C2) using Sonnet's canonicalize + overlaps
   * and settling C1 cleanly if C2 fails or is held.
   */
  async function admitAndReserve(params = {}) {
    const c1 = await admitCommit1Only(params);
    if (!c1.ok) return c1;
    return await reserveCommit2Only({
      ...params,
      intentId: c1.intentId,
      claimId: c1.claimId,
      token: c1.token,
      attemptId: c1.attemptId,
      ownerEpoch: c1.ownerEpoch,
      capacityAllocationId: c1.capacityAllocationId,
      borrowedFromClaimId: c1.borrowedFromClaimId,
      canonicalResources: c1.canonicalResources,
      isOptional: params.isOptional !== undefined ? params.isOptional : !params.isMandatory,
      workspaceResult: params.workspaceResult ?? "none",
    });
  }

  /**
   * Release a settled clean idle child so it does not monopolize clean targets (§8).
   * Releases provider capacity first; releases the resource claim only with valid
   * five-dimension `commitWriterRelease` evidence (never fabricates release proof).
   */
  async function releaseIdleChild({
    claimId,
    token,
    attemptId = null,
    allocationId = null,
    inspection = null,
    expected = null,
    current = null,
    externalEvidence = null,
    dirtyUpdate = null,
  } = {}) {
    let capacityResult = null;
    if (allocationId && attemptId) {
      capacityResult = await custody.releaseCapacity({
        allocationId,
        attemptId,
        attemptOutcome: "settled",
      });
    }
    let claimResult = null;
    if (claimId && token !== undefined && ((inspection && expected && current) || externalEvidence?.reconciled === true)) {
      claimResult = await custody.releaseResourceClaim({
        claimId,
        token,
        attemptId,
        inspection,
        expected,
        current,
        externalEvidence,
        dirtyUpdate,
      });
    }
    return {
      ok: Boolean((!capacityResult || capacityResult.ok) && (!claimResult || claimResult.ok)),
      capacity: capacityResult,
      claim: claimResult,
      claimReleased: Boolean(claimResult?.ok && claimResult?.value?.released === true),
    };
  }

  /**
   * Check whether a request's previously canonicalized resources changed on disk (S02.c:stale).
   */
  async function recheckResources(previousCanonical = [], rawResources = []) {
    if (previousCanonical.length !== rawResources.length) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "resource-set-changed" };
    }
    const fresh = [];
    for (let i = 0; i < rawResources.length; i++) {
      let current;
      try {
        current = await canonicalize(rawResources[i], identityDeps);
      } catch {
        return { ok: false, code: CUSTODY_CODES.STALE, reason: "resource-recheck-failed" };
      }
      if (identityChanged(previousCanonical[i], current)) {
        return { ok: false, code: CUSTODY_CODES.STALE, reason: "resource-identity-changed" };
      }
      fresh.push(current);
    }
    return { ok: true, resources: fresh };
  }

  async function prepareWorkspace(ctx) {
    if (!ctx) return null;
    if (ctx.canonicalResources && ctx.rawResources) {
      const recheck = await recheckResources(ctx.canonicalResources, ctx.rawResources);
      if (!recheck.ok) return recheck;
    }
    const marker = await custody.commitWorkspaceMarker({
      intentId: ctx.intentId,
      claimId: ctx.claimId,
      token: ctx.token,
      attemptId: ctx.attemptId,
    });
    if (!marker.ok) return marker;
    return await custody.checkBeforeWorkspace({
      claimId: ctx.claimId,
      token: ctx.token,
      holder: ctx.holder,
      expectedOwnerEpoch: ctx.ownerEpoch,
      grantId: ctx.grantId,
      taskId: ctx.taskId,
    });
  }

  /** Synchronous T2w final check (NO await). */
  function assertWorkspaceSync(ctx) {
    if (!ctx) return null;
    const res = store.checkSyncFinalBoundary({
      claimId: ctx.claimId,
      token: ctx.token,
      holder: ctx.holder,
      expectedOwnerEpoch: ctx.ownerEpoch,
      grantId: ctx.grantId,
      taskId: ctx.taskId,
      requireDrainClear: true,
      allowedClaimStates: ["reserved", "active"],
    });
    return res.ok ? null : res;
  }

  async function prepareContact(ctx, { kind = "prompt", existingMarkerRecorded = false } = {}) {
    if (!ctx) return null;
    await store.waitForGateClear();
    if (ctx.canonicalResources && ctx.rawResources) {
      const recheck = await recheckResources(ctx.canonicalResources, ctx.rawResources);
      if (!recheck.ok) return recheck;
    }
    const marker = await custody.commitContactMarker({
      intentId: ctx.intentId,
      claimId: ctx.claimId,
      token: ctx.token,
      attemptId: ctx.attemptId,
      kind,
      existingMarkerRecorded,
    });
    return marker.ok ? null : marker;
  }

  /** Synchronous T3 final check (NO await before adapter call). */
  function assertContactSync(ctx) {
    if (!ctx) return null;
    const res = store.checkSyncFinalBoundary({
      claimId: ctx.claimId,
      token: ctx.token,
      holder: ctx.holder,
      expectedOwnerEpoch: ctx.ownerEpoch,
      grantId: ctx.grantId,
      taskId: ctx.taskId,
      roundId: ctx.roundId,
      expectedRoundRevision: ctx.expectedRoundRevision,
      requireDrainClear: true,
      allowedClaimStates: ["reserved", "active"],
      requireTransferClear: true,
    });
    return res.ok ? null : res;
  }

  async function recordSessionOpened(ctx, { evidence = null } = {}) {
    if (!ctx || ctx.sessionStep === "inapplicable") return null;
    return await custody.recordSessionContactConfirmed({
      attemptId: ctx.attemptId,
      claimId: ctx.claimId,
      token: ctx.token,
      evidence,
    });
  }

  async function preparePrompt(ctx) {
    if (!ctx) return null;
    await store.waitForGateClear();
    if (ctx.canonicalResources && ctx.rawResources) {
      const recheck = await recheckResources(ctx.canonicalResources, ctx.rawResources);
      if (!recheck.ok) return recheck;
    }
    const res = await custody.checkBeforePrompt({
      claimId: ctx.claimId,
      token: ctx.token,
      holder: ctx.holder,
      expectedOwnerEpoch: ctx.ownerEpoch,
      attemptId: ctx.attemptId,
      grantId: ctx.grantId,
      taskId: ctx.taskId,
      roundId: ctx.roundId,
      expectedRoundRevision: ctx.expectedRoundRevision,
    });
    return res.ok ? null : res;
  }

  /** Synchronous T4 final check (NO await before prompt send). */
  function assertPromptSync(ctx) {
    if (!ctx) return null;
    const res = store.checkSyncFinalBoundary({
      claimId: ctx.claimId,
      token: ctx.token,
      holder: ctx.holder,
      expectedOwnerEpoch: ctx.ownerEpoch,
      attemptId: ctx.attemptId,
      grantId: ctx.grantId,
      taskId: ctx.taskId,
      roundId: ctx.roundId,
      expectedRoundRevision: ctx.expectedRoundRevision,
      requireDrainClear: true,
      allowedClaimStates: ["active"],
      requireTransferClear: true,
      requireSessionStageReady: true,
    });
    if (!res.ok) return res;
    const allAttempts = store.getCollection("attempts");
    for (const att of Object.values(allAttempts)) {
      if (isObject(att) && att.parentAttemptId === ctx.attemptId && att.state === "uncertain") {
        return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "nested-compaction-uncertain" };
      }
    }
    return null;
  }

  /**
   * §6.5 full 5-step mediated mutation execution with Sonnet identity recheck,
   * synchronous permit opening, conditional mutation, and idempotent outcome commit
   * before closing the permit.
   */
  async function executeMediatedMutation({
    effectId,
    claimId,
    token,
    holder,
    attemptId,
    grantId,
    taskId,
    resource,
    previousCanonical = null,
    expectedVersion,
    readVersion = null,
    supportsConditionalMutation = true,
    mutate,
    readback = null,
    decisionId = null,
  } = {}) {
    if (typeof mutate !== "function") throw new TypeError("executeMediatedMutation requires mutate()");
    if (supportsConditionalMutation === false) {
      return { ok: false, code: CUSTODY_CODES.UNSUPPORTED, reason: "conditional-mutation-unsupported", mutationCalls: 0 };
    }

    // Step 1: Refresh identity & external version before preparing effect.
    let canon;
    try {
      canon = await canonicalize(resource, identityDeps);
    } catch (err) {
      return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: err?.message || "identity-invalid", mutationCalls: 0 };
    }
    if (previousCanonical && identityChanged(previousCanonical, canon)) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "resource-identity-changed", mutationCalls: 0 };
    }
    const preVersion = typeof readVersion === "function" ? await readVersion() : expectedVersion;
    if (expectedVersion !== undefined && preVersion !== expectedVersion) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "external-version-changed-before-dispatch", mutationCalls: 0 };
    }

    const rKey = resourceKeyOf(canon);
    // Step 2: Commit effect record marked "may_have_happened".
    const prep = await custody.prepareEffect({
      effectId,
      claimId,
      token,
      attemptId,
      target: rKey,
      resourceKey: rKey,
      expectedState: expectedVersion !== undefined ? { version: expectedVersion } : null,
      supportsConditionalMutation,
      observedExternalVersion: preVersion,
    });
    if (!prep.ok) return { ...prep, mutationCalls: 0 };

    // Step 3: Wait for gate clear, synchronously verify & open mutation permit.
    const latestVersion = typeof readVersion === "function" ? await readVersion() : preVersion;
    const permitRes = await custody.openMutationPermit({
      effectId,
      claimId,
      token,
      holder,
      grantId,
      taskId,
      resource: canon,
      expectedVersion,
      currentVersion: latestVersion,
      decisionId,
    });
    if (!permitRes.ok) {
      await custody.reconcileEffectNotPerformed({
        effectId,
        claimId,
        reason: permitRes.reason || permitRes.code,
      });
      return { ...permitRes, mutationCalls: 0 };
    }

    // Step 4: Execute conditional mutation outside store lock.
    let mutResult = null;
    let mutError = null;
    try {
      mutResult = await mutate({ expectedVersion, resource: canon, permit: permitRes.permit });
    } catch (err) {
      mutError = err;
    }

    // Step 5: Read back and commit outcome idempotently BEFORE closing permit!
    const rb = typeof readback === "function" ? await readback().catch(() => null) : null;
    let outcome;
    if (mutError) {
      outcome = mutError.code === "PRECONDITION_FAILED" || mutError.code === CUSTODY_CODES.STALE
        ? "rejected_stale"
        : "uncertain";
    } else if (mutResult?.rejectedStale === true || mutResult?.code === "PRECONDITION_FAILED") {
      outcome = "rejected_stale";
    } else if (mutResult?.applied === true) {
      outcome = "performed";
    } else if (mutResult?.applied === false && mutResult?.provenNoEffect === true) {
      outcome = "not_performed";
    } else {
      outcome = "uncertain";
    }

    const committed = await custody.commitEffectOutcome({
      effectId,
      claimId,
      permit: permitRes.permit,
      outcome,
      observationDigest: digest({ effectId, outcome, rb, version: expectedVersion }),
      readback: rb,
      evidence: {
        provenNoEffect: outcome === "not_performed" || outcome === "rejected_stale",
        evidenceRef: mutResult?.evidenceRef || null,
        errorCode: mutError?.code || null,
      },
    });

    return {
      ok: outcome === "performed" && committed.ok,
      outcome,
      code: outcome === "rejected_stale" ? CUSTODY_CODES.STALE
        : outcome === "uncertain" ? CUSTODY_CODES.OP_UNCERTAIN
          : (committed.ok ? null : committed.code),
      mutationCalls: 1,
      committed,
      readback: rb,
      result: mutResult,
    };
  }

  /**
   * Handle steer completion: settles ONLY the steer attempt in `capacityDependents`;
   * never releases the parent turn's slots while parent remains active (R4-24).
   */
  async function handleSteerFinish(ctx, { uncontacted = false } = {}) {
    if (!ctx) return null;
    if (uncontacted) {
      return await custody.settleNoContact({
        intentId: ctx.intentId,
        attemptId: ctx.attemptId,
        claimId: ctx.claimId,
        proof: { kind: "live_stop_before_call" },
      });
    }
    if (ctx.capacityAllocationId) {
      return await custody.releaseCapacity({
        allocationId: ctx.capacityAllocationId,
        attemptId: ctx.attemptId,
        attemptOutcome: "settled",
      });
    }
    return null;
  }

  /**
   * Handle resume fallback (e.g. CAPABILITY_DENIED on session.resume before loadSession):
   * settles the first attempt before a replacement attempt takes a new claim/token (§6.3).
   */
  async function handleResumeFallback(ctx, { unsent = false } = {}) {
    if (!ctx) return null;
    if (unsent) {
      return await custody.settleNoContact({
        intentId: ctx.intentId,
        attemptId: ctx.attemptId,
        claimId: ctx.claimId,
        proof: { kind: "live_stop_before_call" },
        workspaceResult: "none",
      });
    }
    return await custody.settleNoContact({
      intentId: ctx.intentId,
      attemptId: ctx.attemptId,
      claimId: ctx.claimId,
      proof: { kind: "crash_or_unknown_fallback" },
    });
  }

  /**
   * A34: Returning judge & independent second judge check.
   * - Rejects double-counting the same judge in one round.
   * - Rejects a judge who contributed a repair to this artifact (`S01.b`).
   * - Queues if preferred judge is currently busy (no speculative replacement).
   * - Otherwise admits compatible idle judge with new C1 claim, new token, refreshed digest.
   */
  async function admitReturningJudge({
    judgeId,
    lineageId,
    roundId,
    artifactDigest,
    contributedByJudgeIds = [],
    priorRoundJudgeIds = [],
    busyJudgeIds = [],
    ...admissionParams
  } = {}) {
    if (contributedByJudgeIds.includes(judgeId)) {
      return { ok: false, code: "S01.b:not_independent", reason: "judge-contributed-repair" };
    }
    if (priorRoundJudgeIds.includes(judgeId)) {
      return { ok: false, code: "G05.b:duplicate_judge", reason: "judge-already-counted-in-round" };
    }
    if (busyJudgeIds.includes(judgeId)) {
      return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: "preferred-judge-busy-queue" };
    }
    const res = await admitAndReserve({
      ...admissionParams,
      role: admissionParams.role || "critic",
      roundId,
      requestDigest: artifactDigest,
      purpose: `judge:${roundId}:${lineageId || judgeId}`,
    });
    if (!res.ok) return res;
    return { ...res, judgeId, lineageId: lineageId || judgeId, artifactDigest, roundId };
  }

  return Object.freeze({
    active: true,
    mode,
    store,
    custody,
    open,
    recover,
    planAdmissions,
    dispatchRolling,
    admitCommit1Only,
    reserveCommit2Only,
    admitAndReserve,
    recheckResources,
    prepareWorkspace,
    assertWorkspaceSync,
    prepareContact,
    assertContactSync,
    recordSessionOpened,
    preparePrompt,
    assertPromptSync,
    executeMediatedMutation,
    handleSteerFinish,
    handleResumeFallback,
    releaseCapacity: params => custody.releaseCapacity(params),
    releaseResourceClaim: params => custody.releaseResourceClaim(params),
    releaseIdleChild,
    settleNoContact: params => custody.settleNoContact(params),
    bindSendIntentRetractor: retractor => custody.bindSendIntentRetractor(retractor),
    admitReturningJudge,
    transferDirtyCustody: params => custody.transferDirtyCustody(params),
    alignTransfer: params => custody.alignTransfer(params),
    verifyTransferDestination: params => custody.verifyTransferDestination(params),
    recoverTransfer: params => custody.recoverTransfer(params),
    revokeGrant: params => custody.revokeGrant(params),
    stopTask: params => custody.stopTask(params),
    markRoundClosing: params => custody.markRoundClosing(params),
    recordLateReply: params => custody.recordLateReply(params),
    recordCombinedCostReport: params => custody.recordCombinedCostReport(params),
    syncAttemptStoreSnapshot,
    loadAttemptStoreSnapshot,
    persistDecision,
    getDecision,
    checkLedgers,
    classifyDirtyEntries,
    getRecoveryView: () => store.getRecoveryView(),
    trackBackground: track,
    flush,
  });
}

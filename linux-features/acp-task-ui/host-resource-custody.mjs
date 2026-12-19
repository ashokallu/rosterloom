// Phase 4 Council resource custody, permits, dirty-work transfers and recovery.
// Plain ESM (Node 18+ compatible). Does not modify live Phase 3 services.
//
// Implements Design-04 §§4–8, 10 and §§18–20 dispositions (P4-18 to P4-22):
// - Atomic Commit 1 (intent, claims, slots, fairness bypass/protection, baseline).
// - Commit 2 (attempt, ledgers, mandatory budget headroom recheck, round/ordinal/direction).
// - Conditional session-contact stage ('applicable' vs 'inapplicable' for live follow-ups/steers).
// - Common serialization gate + synchronous final checks (T2w, T4) and §6.5 mutation permits.
// - Separate capacityDependents vs resourceDependents release; reuses commitWriterRelease unchanged.
// - §6.7 no-contact settlement + older send-intent marker retraction (provenNoContact).
// - §7 dirty attribution, explicit transfer (even from released source), aligning barrier & recovery.
// - §10 R1–R8 restart recovery and read-only recovery view.
import { digest } from "./host-council-policy.mjs";
import {
  STORE_CODES,
  defaultOverlaps,
  isCompatibleMode,
  normalizeAccessMode,
} from "./host-council-store.mjs";
import {
  RESOURCE_CLASSES,
  canonicalize as identityCanonicalize,
  identityChanged,
  isCanonicalResource,
  providerKey,
} from "./host-resource-identity.mjs";
import { commitWriterRelease } from "./host-writer-release.mjs";

export const CUSTODY_CODES = Object.freeze({
  CONFLICT: "S02.a:conflict",
  DIRTY_UNCERTAIN: "S02.b:uncertain",
  STALE: "S02.c:stale",
  GRANT_MISSING: "G01.a:missing",
  GRANT_STALE: "G01.b:stale",
  OP_UNCERTAIN: "G04.a:uncertain",
  UNSUPPORTED: "G04.a:unsupported",
  DIRECTION_MISSING: "S01.c:missing",
  RETURN_TO_QUEUE: STORE_CODES.RETURN_TO_QUEUE,
  MANDATORY_BUDGET: STORE_CODES.MANDATORY_BUDGET,
  PROTECTED_BYPASS: STORE_CODES.PROTECTED_BYPASS,
  DRAINING: STORE_CODES.DRAINING,
  PERMITS_OPEN: STORE_CODES.PERMITS_OPEN,
  GATE_BLOCKED: STORE_CODES.GATE_BLOCKED,
});

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = value => typeof value === "string" && value.length > 0;
const clone = value => value === undefined ? undefined : structuredClone(value);

const SETTLED_ATTEMPT_STATES = new Set(["settled", "cancelled", "failed_no_contact", "closed", "withdrawn"]);
const TERMINAL_EFFECT_OUTCOMES = new Set(["performed", "not_performed", "rejected_stale"]);
const SETTLED_DEP_STATES = new Set(["settled", "uncontacted", "closed", "performed", "not_performed", "rejected_stale"]);
const NON_FS_CLASSES = new Set(["ext", "provider"]);

function redactAccountField(resource) {
  if (!isObject(resource)) return resource;
  const copy = clone(resource);
  if (isNonEmptyString(copy.account) && !copy.accountDigest) {
    copy.accountDigest = digest({ account: copy.account });
    delete copy.account;
  }
  return copy;
}

function resourceKeyOf(resource) {
  if (!isObject(resource)) return null;
  if (isNonEmptyString(resource.fingerprint)) return resource.fingerprint;
  if (isNonEmptyString(resource.canonicalKey)) return resource.canonicalKey;
  if (isCanonicalResource(resource) && resource.class === "provider") return providerKey(resource);
  return null;
}

function resourcePathHint(resource) {
  if (!isObject(resource)) return null;
  if (isNonEmptyString(resource.path)) return resource.path;
  if (isCanonicalResource(resource) && resource.class === "fs" && Array.isArray(resource.locations) && resource.locations[0]) {
    const loc = resource.locations[0];
    const parts = [...(loc.path || []), ...(resource.missing || [])];
    return parts.length ? parts.join("/") : "/";
  }
  return null;
}

async function defaultCanonicalize(resource, identityDeps = {}) {
  if (!isObject(resource)) throw new Error("resource object required");
  if (isCanonicalResource(resource)) return redactAccountField(resource);
  if (!isNonEmptyString(resource.canonicalKey) && RESOURCE_CLASSES.includes(resource.class)) {
    return redactAccountField(await identityCanonicalize(resource, identityDeps));
  }
  if (!isNonEmptyString(resource.canonicalKey)) {
    throw new Error("resource missing canonicalKey or canonical identity fields");
  }
  return redactAccountField(resource);
}

/**
 * Pure §7.1 dirty-entry attribution helper.
 * Compares baseline entries, current entries, and recorded mediated authors.
 * Returns { entries, attributionSummary, inventoryDigest, partial }.
 */
export function classifyDirtyEntries({
  baselineEntries = [],
  currentEntries = [],
  recordedAuthors = {},
  assignmentId = null,
  inventoryComplete = true,
} = {}) {
  const baseMap = new Map();
  for (const item of baselineEntries) {
    if (isObject(item) && isNonEmptyString(item.path)) {
      baseMap.set(item.path, item.digest ?? null);
    }
  }
  const currMap = new Map();
  for (const item of currentEntries) {
    if (isObject(item) && isNonEmptyString(item.path)) {
      currMap.set(item.path, item.digest ?? null);
    }
  }

  const allPaths = Array.from(new Set([...baseMap.keys(), ...currMap.keys()])).sort();
  const entries = [];
  const counts = {
    owner_baseline: 0,
    other_assignment: 0,
    assignment: 0,
    mixed: 0,
    unattributed: 0,
  };

  for (const entryPath of allPaths) {
    const hadBase = baseMap.has(entryPath);
    const hasCurr = currMap.has(entryPath);
    const baseDigest = hadBase ? baseMap.get(entryPath) : null;
    const currDigest = hasCurr ? currMap.get(entryPath) : null;
    const authorRec = recordedAuthors[entryPath] || null;
    let attribution;

    if (hadBase && hasCurr && baseDigest === currDigest && (!authorRec || authorRec.source === "owner")) {
      attribution = "owner_baseline";
    } else if (authorRec && authorRec.assignmentId && authorRec.assignmentId !== assignmentId && authorRec.source === "assignment") {
      attribution = "other_assignment";
    } else if (
      authorRec &&
      authorRec.source === "assignment" &&
      authorRec.assignmentId === assignmentId &&
      authorRec.singleMediatedWriter === true &&
      !authorRec.contraryEvidence &&
      !hadBase
    ) {
      attribution = "assignment";
    } else if (hadBase && (!hasCurr || baseDigest !== currDigest)) {
      attribution = "mixed";
    } else {
      attribution = "unattributed";
    }

    counts[attribution] += 1;
    entries.push({
      path: entryPath,
      baseDigest,
      digest: currDigest,
      attribution,
      author: authorRec?.assignmentId || (attribution === "owner_baseline" ? "owner" : null),
    });
  }

  const partial = inventoryComplete !== true;
  const inventoryDigest = digest({
    partial,
    entries: entries.map(e => ({ path: e.path, digest: e.digest, attribution: e.attribution })),
  });

  return {
    entries,
    counts,
    inventoryDigest,
    partial,
  };
}

function decisionCoversEntries(decision, entries) {
  if (!isObject(decision) || decision.status !== "present") return false;
  if (!Array.isArray(decision.entries) || decision.entries.length === 0) return false;
  const covered = new Map();
  for (const item of decision.entries) {
    if (isObject(item) && isNonEmptyString(item.path) && isNonEmptyString(item.digest)) {
      covered.set(item.path, item.digest);
    }
  }
  for (const entry of entries) {
    if (!covered.has(entry.path) || covered.get(entry.path) !== entry.digest) {
      return false;
    }
  }
  return true;
}

function isResourceDirtyInterfering(custody, resource, overlapsFn, { assignmentId, decision, broadenAll }) {
  if (!isObject(custody) || custody.state === "clean") return { interfering: false };
  if (custody.state === "aligning") {
    return { interfering: true, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "custody-aligning" };
  }
  const changed = Array.isArray(custody.changedEntries) ? custody.changedEntries : [];
  if (custody.partial === true || custody.state === "uncertain") {
    return {
      interfering: true,
      code: CUSTODY_CODES.DIRTY_UNCERTAIN,
      reason: custody.state === "uncertain" ? "dirty-inventory-uncertain" : "dirty-inventory-partial",
    };
  }
  const workspaceMatches = !custody.workspaceKey ||
    (isNonEmptyString(custody.workspaceId) && isNonEmptyString(resource.workspaceId) && custody.workspaceId === resource.workspaceId) ||
    overlapsFn(custody.workspaceKey, resource);
  if (!workspaceMatches && !broadenAll) return { interfering: false };

  // Find entries matching the resource path (or all entries for broad actions like stash/gc/format).
  const resPath = resourcePathHint(resource);
  const relevant = broadenAll || resource.wholeWorkspace === true || resource.broadAction === true || resource.unknown === true
    ? changed
    : changed.filter(entry => {
      if (!isObject(entry)) return true;
      if (isNonEmptyString(resPath) && isNonEmptyString(entry.path)) {
        return entry.path === resPath ||
          entry.path.startsWith(resPath + "/") ||
          resPath.startsWith(entry.path + "/");
      }
      if (isNonEmptyString(entry.canonicalKey)) {
        return overlapsFn({ canonicalKey: entry.canonicalKey, class: "fs", path: entry.path }, resource);
      }
      return true;
    });

  if (relevant.length === 0) return { interfering: false };

  // Owner baseline edits: interfering only if touched; may proceed on exact owner decision.
  const ownerEntries = relevant.filter(e => e.attribution === "owner_baseline");
  const mixedOrUnknown = relevant.filter(e => e.attribution === "mixed" || e.attribution === "unattributed");
  const otherAssignment = relevant.filter(e => e.attribution === "other_assignment");
  const ownAssignment = relevant.filter(e => e.attribution === "assignment" && e.author === assignmentId);

  if (mixedOrUnknown.length > 0) {
    if (decisionCoversEntries(decision, mixedOrUnknown)) {
      // Exact owner decision covers them, continue checking remaining entries.
    } else {
      return { interfering: true, code: CUSTODY_CODES.DIRTY_UNCERTAIN, reason: "mixed-or-unattributed-dirty-entries" };
    }
  }
  if (otherAssignment.length > 0) {
    return { interfering: true, code: CUSTODY_CODES.DIRTY_UNCERTAIN, reason: "other-assignment-dirty-custody" };
  }
  if (ownerEntries.length > 0 && !decisionCoversEntries(decision, ownerEntries)) {
    return { interfering: true, code: CUSTODY_CODES.DIRTY_UNCERTAIN, reason: "interfering-owner-baseline-edit" };
  }
  // Own assignment may resume after taking a new claim; another writer needs transfer/isolation.
  if (relevant.length > ownerEntries.length + mixedOrUnknown.length + ownAssignment.length) {
    return { interfering: true, code: CUSTODY_CODES.DIRTY_UNCERTAIN, reason: "dirty-custody-held" };
  }
  if (custody.custodian && assignmentId && custody.custodian !== assignmentId &&
      relevant.some(e => e.attribution === "assignment")) {
    return { interfering: true, code: CUSTODY_CODES.DIRTY_UNCERTAIN, reason: "dirty-custody-different-custodian" };
  }
  return { interfering: false };
}

function slotUsageCount(capacities, predicate) {
  let count = 0;
  for (const cap of Object.values(capacities || {})) {
    if (!isObject(cap) || cap.state === "released") continue;
    if (predicate(cap)) count += cap.slots || 1;
  }
  return count;
}

function areResourceDepsSettled(claim, resourceKey) {
  const map = claim?.resourceDependents;
  if (!isObject(map)) return true;
  const list = resourceKey ? (map[resourceKey] || []) : Object.values(map).flat();
  for (const dep of list) {
    if (!isObject(dep)) return false;
    if (!SETTLED_DEP_STATES.has(dep.state)) return false;
  }
  return true;
}

function areAllCapacityDepsSettled(capacity) {
  const deps = Array.isArray(capacity?.capacityDependents) ? capacity.capacityDependents : [];
  if (deps.length === 0) return true;
  return deps.every(d => isObject(d) && (d.state === "settled" || d.state === "uncontacted"));
}

/**
 * Create the Phase 4 resource custody manager over a `createCouncilStore` instance.
 */
export function createResourceCustody({
  store,
  canonicalize = defaultCanonicalize,
  overlaps = defaultOverlaps,
  identityDeps = {},
  clock = Date.now,
  sendIntentRetractor = null,
} = {}) {
  let activeSendIntentRetractor = sendIntentRetractor;
  function bindSendIntentRetractor(retractor) {
    if (typeof retractor !== "function") return false;
    activeSendIntentRetractor = retractor;
    return true;
  }
  if (!store || typeof store.commit !== "function") {
    throw new TypeError("createResourceCustody requires a council store");
  }
  if (typeof canonicalize !== "function") {
    throw new TypeError("canonicalize must be a function");
  }
  if (typeof overlaps !== "function") {
    throw new TypeError("overlaps must be a function");
  }

  async function canonicalizeAll(resources) {
    const out = [];
    for (const raw of resources) {
      try {
        const canon = await canonicalize(raw, identityDeps);
        if (!isObject(canon) || (!isCanonicalResource(canon) && !isNonEmptyString(canon.canonicalKey))) {
          return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: "invalid-canonical-resource" };
        }
        out.push(redactAccountField(canon));
      } catch (err) {
        return {
          ok: false,
          code: CUSTODY_CODES.CONFLICT,
          reason: err?.message || "resource-canonicalize-failed",
        };
      }
    }
    return { ok: true, resources: out };
  }

  function hasLiveAttemptForIntentPurpose(state, intentId, purpose) {
    for (const attempt of Object.values(state.attempts || {})) {
      if (!isObject(attempt)) continue;
      if (attempt.intentId === intentId && attempt.purpose === purpose && !SETTLED_ATTEMPT_STATES.has(attempt.state)) {
        return attempt;
      }
    }
    return null;
  }

  /**
   * Commit 1 (C1): Atomically reserve intent, all resource claims, and role/global/provider
   * capacity slots (or borrow an active non-draining parent's slots for steer / nested compaction).
   * Records baseline dirty snapshot and §9.3 fairness bypass/protection in the same commit.
   */
  async function admitCommit1({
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
    mode = "exclusive_write",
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
    ceilings = {},
    decisionId = null,
    borrowFromClaimId = null,
    borrowKind = null, // "steer" | "nested_compaction"
    broadAction = false,
  } = {}) {
    if (!isNonEmptyString(intentId) || !isNonEmptyString(claimId) || !isNonEmptyString(holder)) {
      throw new TypeError("admitCommit1 requires intentId, claimId and holder");
    }
    const status = store.getStatus();
    if (status.configuredMode === "enforce" && !status.qualification?.qualified) {
      return {
        ok: false,
        code: CUSTODY_CODES.UNSUPPORTED,
        reason: status.qualification?.reason || "domain-not-qualified",
      };
    }

    const canonRes = await canonicalizeAll(resources);
    if (!canonRes.ok) {
      // Unknown resource identity fails closed on S02.a:conflict.
      return canonRes;
    }
    const canonResources = canonRes.resources;

    return await store.commitPreContact({
      kind: borrowFromClaimId ? "commit1_borrow" : "commit1",
      requireQualified: true,
      build(snapshot) {
        // 1. Grant check (missing -> G01.a:missing; revoked -> G01.b:stale).
        if (grantId) {
          const grant = snapshot.grants?.[grantId];
          if (!grant || grant.status === "missing") {
            return { ok: false, code: CUSTODY_CODES.GRANT_MISSING, reason: "grant-missing" };
          }
          if (grant.status !== "current") {
            return { ok: false, code: CUSTODY_CODES.GRANT_STALE, reason: "grant-revoked" };
          }
        }

        // 2. Task stop check.
        if (taskId && snapshot.tasks?.[taskId]?.stopped === true) {
          return { ok: false, code: CUSTODY_CODES.GRANT_STALE, reason: "task-stopped" };
        }

        // 3. One unsettled attempt per (intentId, purpose).
        const existingLiveAttempt = hasLiveAttemptForIntentPurpose(snapshot, intentId, purpose);
        if (existingLiveAttempt && existingLiveAttempt.attemptId !== attemptId) {
          return {
            ok: false,
            code: CUSTODY_CODES.CONFLICT,
            reason: "duplicate-unsettled-attempt",
            existingAttemptId: existingLiveAttempt.attemptId,
          };
        }

        // 4. Borrow path (steer / nested compaction): parent turn must still be active
        // capacity dependent and claim must NOT be draining.
        if (borrowFromClaimId) {
          const parentClaim = snapshot.claims?.[borrowFromClaimId];
          if (!parentClaim || parentClaim.state !== "active") {
            return { ok: false, code: CUSTODY_CODES.STALE, reason: "parent-claim-not-active" };
          }
          if (store.isDraining(borrowFromClaimId) || parentClaim.drainState === "draining") {
            return { ok: false, code: CUSTODY_CODES.DRAINING, reason: "parent-claim-draining" };
          }
          const parentCap = parentClaim.capacityAllocationId
            ? snapshot.capacities?.[parentClaim.capacityAllocationId]
            : null;
          if (!parentCap || parentCap.state !== "held") {
            return { ok: false, code: CUSTODY_CODES.STALE, reason: "parent-capacity-released" };
          }
          const ownerDep = (parentCap.capacityDependents || []).find(
            d => d.attemptId === parentCap.ownerAttemptId && d.state === "active"
          );
          if (!ownerDep) {
            return { ok: false, code: CUSTODY_CODES.STALE, reason: "parent-turn-no-longer-active-dependent" };
          }
          const expectedRevisions = [
            { collection: "claims", id: borrowFromClaimId, revision: parentClaim.revision },
            { collection: "capacities", id: parentCap.allocationId, revision: parentCap.revision },
          ];
          return {
            expectedRevisions,
            apply(draft, ctx) {
              const pCap = draft.capacities[parentCap.allocationId];
              const pClaim = draft.claims[borrowFromClaimId];
              const depAttemptId = attemptId || `att-borrow-${ctx.seq}`;
              pCap.capacityDependents.push({
                attemptId: depAttemptId,
                kind: borrowKind || "steer",
                state: "active",
              });
              // Register claim pointing at borrowed allocation.
              draft.claims[claimId] = {
                claimId,
                intentId,
                attemptId: depAttemptId,
                holder,
                token: pClaim.token,
                borrowedFromClaimId: borrowFromClaimId,
                resources: clone(canonResources.length ? canonResources : pClaim.resources),
                mode,
                state: "active",
                capacityAllocationId: parentCap.allocationId,
                resourceDependents: {},
                drainState: "none",
                revision: 1,
              };
              draft.intents[intentId] = {
                ...(draft.intents[intentId] || {}),
                intentId,
                purpose,
                taskId: taskId || null,
                role: role || null,
                target,
                requestDigest,
                currentAttemptId: depAttemptId,
                state: "reserved",
                borrowedFromClaimId: borrowFromClaimId,
              };
              return {
                ok: true,
                value: {
                  claimId,
                  token: pClaim.token,
                  borrowedFromClaimId: borrowFromClaimId,
                  capacityAllocationId: parentCap.allocationId,
                  attemptId: depAttemptId,
                },
              };
            },
          };
        }

        // 5. Reject if any aligning transfer involves this holder or target claim.
        const decision = decisionId ? snapshot.decisions?.[decisionId] : null;
        for (const custody of Object.values(snapshot.dirtyCustody || {})) {
          if (!isObject(custody)) continue;
          if (custody.state === "aligning" && custody.sourceHolder === holder) {
            return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "source-holder-aligning" };
          }
          // Check dirty interference per resource.
          for (const res of canonResources) {
            if (normalizeAccessMode(mode) === "ordinary-read") continue;
            const check = isResourceDirtyInterfering(custody, res, overlaps, {
              assignmentId: assignmentId || holder,
              decision,
              broadenAll: broadAction,
            });
            if (check.interfering) {
              return {
                ok: false,
                code: check.code,
                reason: check.reason,
                workspaceId: custody.workspaceId,
              };
            }
          }
        }

        // 6. Resource claim conflicts (with C7.2 mode compatibility).
        for (const other of Object.values(snapshot.claims || {})) {
          if (!isObject(other) || other.claimId === claimId) continue;
          if (!["reserved", "active", "uncertain"].includes(other.state)) continue;
          const compat = isCompatibleMode(other.mode || "exclusive_write", mode);
          if (compat.allow) continue;
          for (const rA of other.resources || []) {
            for (const rB of canonResources) {
              if (overlaps(rA, rB)) {
                const isUncertain = other.state === "uncertain";
                return {
                  ok: false,
                  code: CUSTODY_CODES.CONFLICT,
                  detail: isUncertain ? "uncertain" : "active",
                  conflictingClaimId: other.claimId,
                  conflictingHolder: other.holder || null,
                  conflictingCodes: isUncertain ? [CUSTODY_CODES.OP_UNCERTAIN] : [],
                };
              }
            }
          }
        }

        // 7. Capacity ceilings: global, role, provider/group.
        const canonProviderRes = canonResources.find(r => isCanonicalResource(r) && r.class === "provider") ?? null;
        const resolvedProviderKey = callerProviderKey || (canonProviderRes ? providerKey(canonProviderRes) : null) || group || provider || null;
        const capId = allocationId || (resolvedProviderKey || provider || group || role || ceilings.global !== undefined ? `cap-${claimId}` : null);
        let resolvedProviderSlot = null;
        if (capId) {
          if (Number.isSafeInteger(ceilings.global) &&
              slotUsageCount(snapshot.capacities, () => true) + slots > ceilings.global) {
            return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: "global-capacity" };
          }
          if (role && Number.isSafeInteger(ceilings.role) &&
              slotUsageCount(snapshot.capacities, c => c.role === role) + slots > ceilings.role) {
            return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: "role-capacity" };
          }
          if (resolvedProviderKey && Number.isSafeInteger(ceilings.provider) &&
              slotUsageCount(snapshot.capacities, c =>
                (c.providerKey || c.group || c.provider) === resolvedProviderKey || (group && c.group === group)) + slots > ceilings.provider) {
            return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: "provider" };
          }
          if (resolvedProviderKey) {
            if (Number.isInteger(callerProviderSlot) && callerProviderSlot >= 0) {
              resolvedProviderSlot = callerProviderSlot;
            } else {
              const takenSlots = new Set();
              for (const cap of Object.values(snapshot.capacities || {})) {
                if (!isObject(cap) || cap.state === "released") continue;
                if ((cap.providerKey || cap.group || cap.provider) === resolvedProviderKey && Number.isInteger(cap.providerSlot)) {
                  takenSlots.add(cap.providerSlot);
                }
              }
              resolvedProviderSlot = 0;
              while (takenSlots.has(resolvedProviderSlot)) resolvedProviderSlot += 1;
            }
          }
        }

        // 8. Fairness (§9.3): mandatory waiting work blocks later work from taking that resource.
        //    Taking another needed resource counts as the one bypass and promotes the mandatory item to `protected`.
        const ownDemand = demandId ? snapshot.demands?.[demandId] : null;
        const promotedMandatoryIds = [];
        for (const d of Object.values(snapshot.demands || {})) {
          if (!isObject(d) || d.demandId === demandId) continue;
          if (!d.mandatory) continue;
          // Suspended on uncertain or owner decision does NOT block others.
          if (d.status !== "waiting" && d.status !== "protected") continue;
          if (d.waitingOn !== "capacity" && d.waitingOn !== "resource") continue;
          for (const dRes of d.resources || []) {
            for (const reqRes of canonResources) {
              if (overlaps(dRes, reqRes)) {
                if (!isMandatory) {
                  return {
                    ok: false,
                    code: CUSTODY_CODES.PROTECTED_BYPASS,
                    reason: d.status === "protected" ? "protected-demand-resource" : "mandatory-waiting-resource",
                    blockingDemandId: d.demandId,
                  };
                }
              }
            }
          }
          // If this proposal is optional and would use capacity while mandatory waits on capacity:
          if (!isMandatory && d.waitingOn === "capacity" && group && d.group && d.group === group) {
            return {
              ok: false,
              code: CUSTODY_CODES.PROTECTED_BYPASS,
              reason: "mandatory-waiting-provider-group",
              blockingDemandId: d.demandId,
            };
          }
          // If mandatory item is waiting on a different resource and later work proceeds using another resource:
          if (!isMandatory && d.status === "waiting" && d.bypassCount >= 0 && Array.isArray(d.resources)) {
            if (d.resources.length > 0 && canonResources.length > 0 && (d.bypassCount || 0) === 0 &&
                group && d.group && d.group !== group) {
              // Disjoint group proceeds without bypassing.
            } else if (!isMandatory && (d.bypassCount || 0) === 0 && d.waitingOn === "resource" &&
              d.group && group && d.group === group) {
              promotedMandatoryIds.push(d.demandId);
            }
          }
        }

        const expectedRevisions = [
          { collection: "intents", id: intentId, revision: snapshot.intents?.[intentId]?.revision ?? 0 },
          { collection: "claims", id: claimId, revision: snapshot.claims?.[claimId]?.revision ?? 0 },
        ];
        if (grantId && snapshot.grants?.[grantId]) {
          expectedRevisions.push({ collection: "grants", id: grantId, revision: snapshot.grants[grantId].revision });
        }
        if (workspaceId && snapshot.dirtyCustody?.[workspaceId]) {
          expectedRevisions.push({ collection: "dirtyCustody", id: workspaceId, revision: snapshot.dirtyCustody[workspaceId].revision });
        }
        if (demandId && ownDemand) {
          expectedRevisions.push({ collection: "demands", id: demandId, revision: ownDemand.revision });
        }
        for (const pId of promotedMandatoryIds) {
          expectedRevisions.push({ collection: "demands", id: pId, revision: snapshot.demands[pId].revision });
        }

        return {
          expectedRevisions,
          meta: {
            admissionCheck: {
              demandId,
              demand: ownDemand || null,
              resources: canonResources,
              isMandatory,
            },
          },
          apply(draft, ctx) {
            const token = ctx.seq;
            const ownerAttemptId = attemptId || `att-${ctx.seq}`;

            draft.intents[intentId] = {
              ...(draft.intents[intentId] || {}),
              intentId,
              purpose,
              taskId: taskId || null,
              role: role || null,
              target,
              requestDigest,
              grantId: grantId || null,
              currentAttemptId: ownerAttemptId,
              claimId,
              state: "reserved",
              markers: { workspaceStarted: false, existingMarker: false, councilMarker: false },
            };

            if (capId) {
              draft.capacities[capId] = {
                allocationId: capId,
                claimId,
                ownerAttemptId,
                role: role || null,
                provider: provider || null,
                providerKey: resolvedProviderKey,
                providerSlot: resolvedProviderSlot,
                group: group || null,
                slots,
                state: "held",
                capacityDependents: [
                  { attemptId: ownerAttemptId, kind: "turn", state: "active" },
                ],
                revision: 1,
              };
            }

            const resourceDependents = {};
            for (const r of canonResources) {
              const rKey = resourceKeyOf(r);
              if (rKey) resourceDependents[rKey] = [];
            }

            draft.claims[claimId] = {
              claimId,
              intentId,
              attemptId: ownerAttemptId,
              holder,
              assignmentId: assignmentId || holder,
              token,
              mode,
              providerKey: resolvedProviderKey,
              resources: canonResources,
              state: "reserved",
              capacityAllocationId: capId,
              currentOperation: null,
              resourceDependents,
              drainState: "none",
              transferAligning: false,
              revision: 1,
            };

            if (workspaceId && isObject(baseline)) {
              const prevCustody = draft.dirtyCustody[workspaceId];
              draft.dirtyCustody[workspaceId] = {
                ...(prevCustody || {}),
                workspaceId,
                workspaceKey: baseline.workspaceKey || prevCustody?.workspaceKey || null,
                baselineEntries: clone(baseline.entries || prevCustody?.baselineEntries || []),
                baselineDigest: digest(baseline.entries || prevCustody?.baselineEntries || []),
                changedEntries: prevCustody?.changedEntries || [],
                inventoryDigest: prevCustody?.inventoryDigest || digest(baseline.entries || []),
                custodian: prevCustody?.custodian || assignmentId || holder,
                author: prevCustody?.author || null,
                state: prevCustody?.state || (Array.isArray(baseline.entries) && baseline.entries.length > 0 ? "dirty" : "clean"),
                partial: prevCustody?.partial || false,
              };
            }

            if (demandId && draft.demands[demandId]) {
              draft.demands[demandId].status = "dispatched";
              draft.demands[demandId].waitingOn = null;
            }
            for (const pId of promotedMandatoryIds) {
              const md = draft.demands[pId];
              if (md && md.status === "waiting") {
                md.bypassCount = (md.bypassCount || 0) + 1;
                md.status = "protected";
              }
            }

            return {
              ok: true,
              value: {
                claimId,
                token,
                ownerEpoch: ctx.ownerEpoch,
                intentId,
                attemptId: ownerAttemptId,
                capacityAllocationId: capId,
                promotedMandatoryIds,
              },
            };
          },
        };
      },
    });
  }

  /**
   * Commit 2 (C2): Reserve attempt, ledger calls/spend, critique ordinal/round,
   * owner direction, and enforce §9.3 mandatory budget headroom inside the store lock.
   * Sets `sessionStep` to 'applicable' or 'inapplicable' (P4-22 / R4-38).
   */
  async function reserveCommit2({
    intentId,
    claimId,
    token,
    attemptId,
    purpose = "primary",
    parentAttemptId = null,
    sessionStep = "applicable", // "applicable" | "inapplicable"
    reservations = [], // [{ ledgerId, calls, spend }]
    isOptional = true,
    roundId = null,
    expectedRoundRevision,
    isRoundFirstAttempt = false,
    ordinal = null,
    requiredDirection = null, // e.g. "resume_cohort" | "authorize_next_ordinal"
    directionDecisionId = null,
    grantId = null,
    taskId = null,
  } = {}) {
    if (!isNonEmptyString(intentId) || !isNonEmptyString(claimId) || !isNonEmptyString(attemptId)) {
      throw new TypeError("reserveCommit2 requires intentId, claimId and attemptId");
    }
    if (!["applicable", "inapplicable"].includes(sessionStep)) {
      throw new TypeError("sessionStep must be applicable or inapplicable");
    }

    return await store.commitPreContact({
      kind: "commit2",
      requireQualified: true,
      build(snapshot) {
        const claim = snapshot.claims?.[claimId];
        if (!claim) return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-missing" };
        if (claim.token !== token) return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-token-superseded" };
        if (!["reserved", "active"].includes(claim.state)) {
          return { ok: false, code: CUSTODY_CODES.STALE, reason: `claim-${claim.state}` };
        }
        if (claim.transferAligning === true) {
          return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "transfer-aligning" };
        }
        if (grantId) {
          const grant = snapshot.grants?.[grantId];
          if (!grant || grant.status === "missing") return { ok: false, code: CUSTODY_CODES.GRANT_MISSING, reason: "grant-missing" };
          if (grant.status !== "current") return { ok: false, code: CUSTODY_CODES.GRANT_STALE, reason: "grant-revoked" };
        }
        if (taskId && snapshot.tasks?.[taskId]?.stopped === true) {
          return { ok: false, code: CUSTODY_CODES.GRANT_STALE, reason: "task-stopped" };
        }

        const expectedRevisions = [
          { collection: "claims", id: claimId, revision: claim.revision },
          { collection: "intents", id: intentId, revision: snapshot.intents?.[intentId]?.revision ?? 0 },
        ];

        // Critique round / ordinal / owner direction checks (§6.3).
        if (roundId) {
          const round = snapshot.rounds?.[roundId];
          if (!round) return { ok: false, code: CUSTODY_CODES.STALE, reason: "round-missing" };
          if (["closing", "stopped", "superseded", "closed"].includes(round.state)) {
            return { ok: false, code: CUSTODY_CODES.GRANT_STALE, reason: `round-${round.state}` };
          }
          if (expectedRoundRevision !== undefined && round.revision !== expectedRoundRevision) {
            return { ok: false, code: STORE_CODES.REVISION_CONFLICT, collection: "rounds", id: roundId };
          }
          if (ordinal !== null && !isRoundFirstAttempt) {
            return { ok: false, code: CUSTODY_CODES.STALE, reason: "ordinal-only-with-first-attempt" };
          }
          expectedRevisions.push({ collection: "rounds", id: roundId, revision: round.revision });
        }

        if (requiredDirection) {
          const dirDecision = directionDecisionId ? snapshot.decisions?.[directionDecisionId] : null;
          if (!dirDecision || dirDecision.status !== "present" || dirDecision.kind !== requiredDirection) {
            return { ok: false, code: CUSTODY_CODES.DIRECTION_MISSING, reason: `missing-direction:${requiredDirection}` };
          }
          expectedRevisions.push({ collection: "decisions", id: directionDecisionId, revision: dirDecision.revision });
        }

        // Bind ledger & demand revisions so commit 2 re-evaluates mandatory headroom atomically inside the lock!
        for (const res of reservations) {
          const ledger = snapshot.ledgers?.[res.ledgerId];
          if (!ledger) return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: `missing-ledger:${res.ledgerId}` };
          expectedRevisions.push({ collection: "ledgers", id: res.ledgerId, revision: ledger.revision });
        }
        for (const d of Object.values(snapshot.demands || {})) {
          if (isObject(d) && d.mandatory === true && d.ready === true &&
              (d.status === "waiting" || d.status === "protected")) {
            expectedRevisions.push({ collection: "demands", id: d.demandId, revision: d.revision });
          }
        }

        return {
          expectedRevisions,
          meta: {
            budgetCheck: {
              isOptional: Boolean(isOptional),
              reservations,
            },
          },
          apply(draft, ctx) {
            for (const res of reservations) {
              const ledger = draft.ledgers[res.ledgerId];
              const calls = Number.isSafeInteger(res.calls) && res.calls >= 0 ? res.calls : 0;
              const spend = typeof res.spend === "number" && Number.isFinite(res.spend) && res.spend >= 0 ? res.spend : 0;
              if (typeof ledger.maxCalls === "number" &&
                  (ledger.usedCalls || 0) + (ledger.reservedCalls || 0) + (ledger.uncertainCalls || 0) + calls > ledger.maxCalls) {
                return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: "ledger-calls-exhausted", ledgerId: res.ledgerId };
              }
              if (typeof ledger.maxSpend === "number" &&
                  (ledger.usedSpend || 0) + (ledger.reservedSpend || 0) + (ledger.uncertainSpend || 0) + spend > ledger.maxSpend + 1e-9) {
                return { ok: false, code: CUSTODY_CODES.CONFLICT, reason: "ledger-spend-exhausted", ledgerId: res.ledgerId };
              }
              ledger.reservedCalls = (ledger.reservedCalls || 0) + calls;
              ledger.reservedSpend = (ledger.reservedSpend || 0) + spend;
            }

            if (roundId && isRoundFirstAttempt && ordinal !== null) {
              draft.rounds[roundId].ordinal = ordinal;
            }

            draft.attempts[attemptId] = {
              attemptId,
              intentId,
              claimId,
              token,
              purpose,
              parentAttemptId,
              sessionStep,
              sessionContact: sessionStep === "inapplicable" ? "inapplicable" : "none",
              marker: false,
              existingMarker: false,
              promptState: "none",
              state: "reserved",
              taskId: taskId || null,
              roundId: roundId || null,
              reservations: clone(reservations),
              usage: null,
              receipt: null,
              reservedAt: ctx.now,
              revision: 1,
            };

            if (draft.intents[intentId]) {
              draft.intents[intentId].currentAttemptId = attemptId;
            }

            return {
              ok: true,
              value: {
                attemptId,
                claimId,
                token,
                sessionStep,
                sessionContact: sessionStep === "inapplicable" ? "inapplicable" : "none",
                seq: ctx.seq,
              },
            };
          },
        };
      },
    });
  }

  /** Commit "workspace started" marker before T2w. */
  async function commitWorkspaceMarker({ intentId, claimId, token, attemptId }) {
    return await store.commit({
      kind: "workspace_marker",
      lane: "control",
      apply(draft) {
        const claim = draft.claims[claimId];
        if (!claim || claim.token !== token) {
          return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-token-superseded" };
        }
        if (claim.state === "reserved") claim.state = "active";
        if (draft.intents[intentId]) {
          draft.intents[intentId].markers = {
            ...(draft.intents[intentId].markers || {}),
            workspaceStarted: true,
          };
        }
        if (attemptId && draft.attempts[attemptId]) {
          draft.attempts[attemptId].workspaceStarted = true;
        }
        return { ok: true, value: { claimId, token, workspaceStarted: true } };
      },
    });
  }

  /** Commit Council contact marker (after existing marker on normal paths; prompt-free skips existing). */
  async function commitContactMarker({
    intentId,
    claimId,
    token,
    attemptId,
    kind = "prompt", // "session" | "prompt"
    existingMarkerRecorded = false,
  }) {
    return await store.commit({
      kind: "contact_marker",
      lane: "control",
      apply(draft) {
        const claim = draft.claims[claimId];
        if (!claim || claim.token !== token) {
          return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-token-superseded" };
        }
        if (!["reserved", "active"].includes(claim.state)) {
          return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: `claim-${claim.state}` };
        }
        const attempt = draft.attempts[attemptId];
        if (!attempt) return { ok: false, code: CUSTODY_CODES.STALE, reason: "attempt-missing" };
        if (kind === "session" && attempt.sessionStep === "inapplicable") {
          return { ok: false, code: CUSTODY_CODES.STALE, reason: "SYNTHETIC_SESSION_CONTACT_REFUSED" };
        }
        claim.state = "active";
        attempt.state = "active";
        attempt.marker = true;
        attempt.contactKind = kind;
        if (existingMarkerRecorded) attempt.existingMarker = true;
        if (draft.intents[intentId]) {
          draft.intents[intentId].state = "contact_possible";
          draft.intents[intentId].markers = {
            ...(draft.intents[intentId].markers || {}),
            councilMarker: true,
            existingMarker: existingMarkerRecorded || Boolean(draft.intents[intentId].markers?.existingMarker),
          };
        }
        return { ok: true, value: { claimId, attemptId, token, marker: true, kind } };
      },
    });
  }

  /**
   * Post-contact idempotent reconciliation for confirmed session contact.
   * Refuses synthetic confirmation on attempts whose sessionStep is 'inapplicable' (P4-22).
   */
  async function recordSessionContactConfirmed({ attemptId, claimId, token, observationDigest, evidence = null }) {
    const obsKey = `session-contact:${attemptId}`;
    return await store.commitReconciliation({
      kind: "session_contact_confirmed",
      observationKey: obsKey,
      observationDigest: observationDigest || digest({ attemptId, claimId, token, kind: "session_contact" }),
      build(snapshot) {
        const attempt = snapshot.attempts?.[attemptId];
        if (!attempt) return { ok: false, code: CUSTODY_CODES.STALE, reason: "attempt-missing" };
        if (attempt.sessionStep === "inapplicable") {
          return { ok: false, code: CUSTODY_CODES.STALE, reason: "SYNTHETIC_SESSION_CONTACT_REFUSED" };
        }
        return {
          expectedRevisions: [{ collection: "attempts", id: attemptId, revision: attempt.revision }],
          apply(draft) {
            const att = draft.attempts[attemptId];
            // Never weaken settled/withdrawn/uncertain states.
            if (att.sessionContact !== "confirmed") {
              att.sessionContact = "confirmed";
              att.sessionContactEvidence = evidence ? clone(evidence) : null;
            }
            return { ok: true, value: { attemptId, sessionContact: att.sessionContact } };
          },
        };
      },
    });
  }

  /** T2w: Wait for serialization gate, then run synchronous final check before workspace creation. */
  async function checkBeforeWorkspace({ claimId, token, holder, expectedOwnerEpoch, grantId, taskId, expectedIdentity = null }) {
    await store.waitForGateClear();
    const res = store.checkSyncFinalBoundary({
      claimId,
      token,
      holder,
      expectedOwnerEpoch,
      grantId,
      taskId,
      requireDrainClear: true,
      allowedClaimStates: ["reserved", "active"],
    });
    if (!res.ok) return res;
    if (expectedIdentity && expectedIdentity.changed === true) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "resource-identity-changed" };
    }
    return res;
  }

  /**
   * T4: Wait for serialization gate, then synchronously verify:
   * - gate clear (!commitInFlight && !publishUnresolved), no drain fence
   * - session contact confirmed (or 'inapplicable' on live follow-up/steer/nested compaction)
   * - token, epoch, round state, transfer alignment, grant, task stop, no uncertain nested compaction
   */
  async function checkBeforePrompt({
    claimId,
    token,
    holder,
    expectedOwnerEpoch,
    attemptId,
    grantId,
    taskId,
    roundId,
    expectedRoundRevision,
    expectedIdentity = null,
  }) {
    await store.waitForGateClear();
    const res = store.checkSyncFinalBoundary({
      claimId,
      token,
      holder,
      expectedOwnerEpoch,
      attemptId,
      grantId,
      taskId,
      roundId,
      expectedRoundRevision,
      requireDrainClear: true,
      allowedClaimStates: ["active"],
      requireTransferClear: true,
      requireSessionStageReady: true,
    });
    if (!res.ok) return res;
    if (expectedIdentity && expectedIdentity.changed === true) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "resource-identity-changed" };
    }
    // If a nested compaction borrowing this parent is uncertain, the parent's prompt holds (§6.3).
    const allAttempts = store.getCollection("attempts");
    for (const att of Object.values(allAttempts)) {
      if (isObject(att) && att.parentAttemptId === attemptId && att.state === "uncertain") {
        return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "nested-compaction-uncertain" };
      }
    }
    return res;
  }

  /**
   * §6.5 step 2: Commit an effect record marked "may_have_happened" and register it
   * in the claim's resourceDependents.
   */
  async function prepareEffect({
    effectId,
    claimId,
    token,
    attemptId,
    target,
    resourceKey,
    expectedState = null,
    supportsConditionalMutation = true,
    observedExternalVersion = null,
  }) {
    if (supportsConditionalMutation === false) {
      return { ok: false, code: CUSTODY_CODES.UNSUPPORTED, reason: "conditional-mutation-unsupported" };
    }
    // Pre-dispatch external version mismatch => zero mutation requests (R4-12 / A07).
    if (expectedState && isObject(expectedState) && expectedState.version !== undefined &&
        observedExternalVersion !== null && observedExternalVersion !== expectedState.version) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "external-version-changed-before-dispatch" };
    }

    return await store.commit({
      kind: "effect_prepare",
      lane: "control",
      apply(draft, ctx) {
        const claim = draft.claims[claimId];
        if (!claim || claim.token !== token) {
          return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-token-superseded" };
        }
        if (claim.state !== "active") {
          return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: `claim-${claim.state}` };
        }
        if (claim.transferAligning === true) {
          return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "transfer-aligning" };
        }
        draft.effects[effectId] = {
          effectId,
          claimId,
          token,
          attemptId: attemptId || claim.attemptId,
          target: clone(target),
          resourceKey,
          expectedState: clone(expectedState),
          outcome: "may_have_happened",
          observationDigest: null,
          evidence: null,
          preparedAt: ctx.now,
          revision: 1,
        };
        if (!isObject(claim.resourceDependents)) claim.resourceDependents = {};
        if (!Array.isArray(claim.resourceDependents[resourceKey])) {
          claim.resourceDependents[resourceKey] = [];
        }
        claim.resourceDependents[resourceKey].push({
          id: effectId,
          kind: "effect",
          state: "active",
          effectId,
          attemptId: attemptId || claim.attemptId,
        });
        return { ok: true, value: { effectId, claimId, token, outcome: "may_have_happened" } };
      },
    });
  }

  /**
   * §6.5 step 3: Wait for serialization gate, then synchronously verify gate/drain/grant/
   * stop/claim/token/epoch/transfer/dirty-custody/external-version and open a mutation permit
   * in the SAME synchronous step (no await between check and permit registration).
   */
  async function openMutationPermit({
    effectId,
    claimId,
    token,
    holder,
    expectedOwnerEpoch,
    grantId,
    taskId,
    resource = null,
    expectedVersion = undefined,
    currentVersion = undefined,
    decisionId = null,
  }) {
    await store.waitForGateClear();

    // Synchronous section begins — NO await permitted below!
    if (expectedVersion !== undefined && currentVersion !== undefined && expectedVersion !== currentVersion) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "external-version-changed-before-permit" };
    }
    if (resource) {
      const snapshot = store.getCollection("dirtyCustody");
      const decision = decisionId ? store.getRecord("decisions", decisionId) : null;
      const claim = store.getRecord("claims", claimId);
      for (const custody of Object.values(snapshot)) {
        const check = isResourceDirtyInterfering(custody, resource, overlaps, {
          assignmentId: claim?.assignmentId || holder,
          decision,
          broadenAll: false,
        });
        if (check.interfering) {
          return { ok: false, code: check.code, reason: check.reason };
        }
      }
    }
    return store.acquireMutationPermitSync({
      effectId,
      claimId,
      token,
      holder,
      expectedOwnerEpoch,
      grantId,
      taskId,
      requireDrainClear: true,
      allowedClaimStates: ["active"],
      requireTransferClear: true,
    });
  }

  /**
   * §6.5 step 5: Commit mediated mutation outcome idempotently through the priority
   * post-contact reconciliation path, and close the permit ONLY AFTER the outcome
   * (or an `uncertain` mark on unrecoverable fault) is committed.
   */
  async function commitEffectOutcome({
    effectId,
    claimId,
    permit = null,
    outcome, // "performed" | "not_performed" | "rejected_stale" | "uncertain"
    observationDigest,
    readback = null,
    evidence = null,
    maxConflicts = 64,
  }) {
    if (!["performed", "not_performed", "rejected_stale", "uncertain"].includes(outcome)) {
      throw new TypeError("invalid effect outcome");
    }
    const obsKey = `effect-outcome:${effectId}:${outcome}`;
    const res = await store.commitReconciliation({
      kind: "effect_outcome",
      observationKey: obsKey,
      observationDigest: observationDigest || digest({ effectId, outcome, readback }),
      maxConflicts,
      build(snapshot) {
        const effect = snapshot.effects?.[effectId];
        if (!effect) return { ok: false, code: CUSTODY_CODES.STALE, reason: "effect-missing" };
        const claim = snapshot.claims?.[claimId || effect.claimId];
        if (!claim) return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-missing" };
        return {
          expectedRevisions: [
            { collection: "effects", id: effectId, revision: effect.revision },
            { collection: "claims", id: claim.claimId, revision: claim.revision },
          ],
          apply(draft) {
            const eff = draft.effects[effectId];
            // Never weaken `uncertain` to `not_performed` without explicit reconciliation proof.
            if (eff.outcome === "uncertain" && outcome === "not_performed" && !evidence?.provenNoEffect) {
              return { ok: true, value: { effectId, outcome: eff.outcome, preserved: true } };
            }
            eff.outcome = outcome;
            eff.observationDigest = observationDigest || eff.observationDigest;
            eff.readback = readback !== null ? clone(readback) : eff.readback;
            eff.evidence = evidence !== null ? clone(evidence) : eff.evidence;

            const cl = draft.claims[claim.claimId];
            const deps = cl.resourceDependents?.[eff.resourceKey];
            if (Array.isArray(deps)) {
              for (const dep of deps) {
                if (dep.effectId === effectId || dep.id === effectId) {
                  dep.state = TERMINAL_EFFECT_OUTCOMES.has(outcome) ? outcome : "uncertain";
                }
              }
            }
            if (outcome === "uncertain") {
              cl.state = "uncertain";
            }
            return { ok: true, value: { effectId, claimId: cl.claimId, outcome } };
          },
        };
      },
    });

    // Close the permit ONLY once the outcome (or uncertain fallback) is durably committed!
    if (permit && typeof permit.close === "function" && res.ok) {
      permit.close();
    }
    return res;
  }

  /**
   * Reconcile a step-2 effect record as `not_performed` when step 3 refused before mutation.
   */
  async function reconcileEffectNotPerformed({ effectId, claimId, reason, observationDigest }) {
    return await commitEffectOutcome({
      effectId,
      claimId,
      outcome: "not_performed",
      observationDigest: observationDigest || digest({ effectId, reason, step: "refused-before-step4" }),
      evidence: { reason, refusedBeforeMutation: true, provenNoEffect: true },
    });
  }

  /**
   * §6.6 & §6.8: Separate provider-capacity release (independent of open permits and
   * unresolved filesystem/git/output/test/ext effects).
   * Borrowing attempts never independently release parent slots while parent or another
   * sharing attempt remains unsettled in `capacityDependents`.
   */
  async function releaseCapacity({
    allocationId,
    attemptId,
    attemptOutcome = "settled", // "settled" | "uncontacted"
    providerEvidence = { ok: true },
    observationDigest = null,
    maxConflicts = 64,
  }) {
    if (!["settled", "uncontacted"].includes(attemptOutcome)) {
      throw new TypeError("attemptOutcome must be settled or uncontacted");
    }
    const obsKey = `capacity-release:${allocationId}:${attemptId}`;
    return await store.commitReconciliation({
      kind: "capacity_release",
      observationKey: obsKey,
      observationDigest: observationDigest || digest({ allocationId, attemptId, attemptOutcome, providerOk: providerEvidence?.ok === true }),
      maxConflicts,
      build(snapshot) {
        const cap = snapshot.capacities?.[allocationId];
        if (!cap) return { ok: false, code: CUSTODY_CODES.STALE, reason: "capacity-missing" };
        const expectedRevisions = [{ collection: "capacities", id: allocationId, revision: cap.revision }];
        const att = snapshot.attempts?.[attemptId];
        if (att) expectedRevisions.push({ collection: "attempts", id: attemptId, revision: att.revision });
        return {
          expectedRevisions,
          apply(draft) {
            const c = draft.capacities[allocationId];
            for (const dep of c.capacityDependents || []) {
              if (dep.attemptId === attemptId) {
                dep.state = attemptOutcome;
              }
            }
            if (draft.attempts[attemptId] && !SETTLED_ATTEMPT_STATES.has(draft.attempts[attemptId].state)) {
              draft.attempts[attemptId].state = attemptOutcome === "uncontacted" ? "failed_no_contact" : "settled";
            }
            const allSettled = areAllCapacityDepsSettled(c);
            const releasedSlots = allSettled && providerEvidence?.ok === true;
            if (releasedSlots) {
              c.state = "released";
            }
            return {
              ok: true,
              value: {
                allocationId,
                attemptId,
                capacityReleased: releasedSlots,
                remainingDependents: (c.capacityDependents || []).filter(d => d.state === "active" || d.state === "uncertain").length,
              },
            };
          },
        };
      },
    });
  }

  /**
   * §6.6: Full resource claim release.
   * Sets drain fence, waits outside the store lock for open permits to drain, verifies
   * `openPermits === 0` inside the gate and lock, checks `resourceDependents` settled,
   * and reuses `commitWriterRelease` unchanged for fs/git-ref/output/test claims.
   */
  async function releaseResourceClaim({
    claimId,
    token,
    attemptId = null,
    inspection = null,
    expected = null,
    current = null,
    externalEvidence = null,
    dirtyUpdate = null,
    observationDigest = null,
    drainTimeoutMs = 5000,
    maxConflicts = 64,
  }) {
    const drainResult = await store.withDrainFence(claimId, async () => {
      const obsKey = `resource-release:${claimId}:${token}`;
      return await store.commitReconciliation({
        kind: "resource_release",
        observationKey: obsKey,
        observationDigest: observationDigest || digest({ claimId, token, attemptId, dirtyDigest: dirtyUpdate?.inventoryDigest || null }),
        requiresZeroPermitsFor: [claimId],
        maxConflicts,
        build(snapshot) {
          const claim = snapshot.claims?.[claimId];
          if (!claim) return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-missing" };
          if (claim.token !== token) return { ok: false, code: CUSTODY_CODES.STALE, reason: "claim-token-superseded" };
          const expectedRevisions = [{ collection: "claims", id: claimId, revision: claim.revision }];
          if (attemptId && snapshot.attempts?.[attemptId]) {
            expectedRevisions.push({ collection: "attempts", id: attemptId, revision: snapshot.attempts[attemptId].revision });
          }
          if (dirtyUpdate?.workspaceId && snapshot.dirtyCustody?.[dirtyUpdate.workspaceId]) {
            expectedRevisions.push({
              collection: "dirtyCustody",
              id: dirtyUpdate.workspaceId,
              revision: snapshot.dirtyCustody[dirtyUpdate.workspaceId].revision,
            });
          }

          const hasExt = (claim.resources || []).some(r => r.class === "ext");
          const hasWriterClass = (claim.resources || []).some(r => !NON_FS_CLASSES.has(r.class));

          // Re-verify inside the build step before commit:
          let writerReleaseResult = { ok: true };
          if (hasWriterClass) {
            if (!inspection || !expected || !current) {
              writerReleaseResult = { ok: false, reason: "missing-writer-release-evidence" };
            } else {
              writerReleaseResult = commitWriterRelease({ inspection, expected, current });
            }
          }
          const extCleared = !hasExt || (isObject(externalEvidence) && externalEvidence.reconciled === true);
          const depsCleared = areResourceDepsSettled(claim);
          const canRelease = writerReleaseResult.ok === true && extCleared && depsCleared;

          return {
            expectedRevisions,
            requiresZeroPermitsFor: [claimId],
            apply(draft) {
              // Always record settled attempt state even if release evidence went stale (§6.6 step 4).
              if (attemptId && draft.attempts[attemptId] && !SETTLED_ATTEMPT_STATES.has(draft.attempts[attemptId].state)) {
                draft.attempts[attemptId].state = "settled";
              }
              if (dirtyUpdate && isObject(dirtyUpdate) && isNonEmptyString(dirtyUpdate.workspaceId)) {
                const prev = draft.dirtyCustody[dirtyUpdate.workspaceId] || {};
                draft.dirtyCustody[dirtyUpdate.workspaceId] = {
                  ...prev,
                  workspaceId: dirtyUpdate.workspaceId,
                  changedEntries: clone(dirtyUpdate.changedEntries ?? prev.changedEntries ?? []),
                  inventoryDigest: dirtyUpdate.inventoryDigest ?? prev.inventoryDigest ?? null,
                  author: dirtyUpdate.author ?? prev.author ?? null,
                  custodian: dirtyUpdate.custodian ?? prev.custodian ?? claim.assignmentId ?? claim.holder,
                  partial: Boolean(dirtyUpdate.partial),
                  state: dirtyUpdate.state ?? (Array.isArray(dirtyUpdate.changedEntries) && dirtyUpdate.changedEntries.length > 0 ? "dirty" : "clean"),
                };
              }
              if (!canRelease) {
                return {
                  ok: true,
                  value: {
                    claimId,
                    released: false,
                    reason: !depsCleared ? "resource-dependents-unsettled"
                      : !writerReleaseResult.ok ? (writerReleaseResult.reason || "writer-release-refused")
                        : "external-evidence-not-reconciled",
                  },
                };
              }
              draft.claims[claimId].state = "released";
              return {
                ok: true,
                value: {
                  claimId,
                  released: true,
                  releaseRecord: writerReleaseResult.record || null,
                },
              };
            },
          };
        },
      });
    }, { timeoutMs: drainTimeoutMs });

    // If permits could not be closed within timeout, mark claim uncertain (§6.5).
    if (!drainResult.ok && drainResult.code === CUSTODY_CODES.PERMITS_OPEN) {
      await store.commitReconciliation({
        kind: "claim_permit_drain_timeout",
        observationKey: `drain-timeout:${claimId}:${token}`,
        observationDigest: digest({ claimId, token, openPermits: drainResult.openPermits }),
        build(snapshot) {
          const cl = snapshot.claims?.[claimId];
          if (!cl) return { ok: false, code: CUSTODY_CODES.STALE };
          return {
            expectedRevisions: [{ collection: "claims", id: claimId, revision: cl.revision }],
            apply(draft) {
              draft.claims[claimId].state = "uncertain";
              return { ok: true, value: { claimId, state: "uncertain" } };
            },
          };
        },
      });
      return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "permit-drain-failed", claimId };
    }
    return drainResult;
  }

  /**
   * Shared retraction attempt helper used by both `settleNoContact` and `recoverStore` (R5).
   * Treats `reason: "conflict"` as final (stops automatic retry, keeps replay hold).
   */
  async function attemptMarkerRetraction({
    intentId,
    parentTaskId = null,
    attemptId = null,
    proof = null,
    retractExistingMarker = activeSendIntentRetractor,
  }) {
    if (typeof retractExistingMarker !== "function") {
      return { markerRetracted: false, retractionPending: true, retractionFinal: false };
    }
    try {
      const ret = await retractExistingMarker({
        intentId,
        parentTaskId,
        taskId: parentTaskId,
        attemptId,
        provenNoContact: true,
        proof,
      });
      if (ret && ret.ok !== false) {
        const retractionStatus = ret.status || "retracted";
        await store.commitReconciliation({
          kind: "marker_retracted",
          observationKey: `marker-retracted:${intentId}:${attemptId || "none"}`,
          observationDigest: digest({ intentId, attemptId, retracted: true, status: retractionStatus }),
          build(snapshot) {
            const intent = snapshot.intents?.[intentId];
            if (!intent) return { ok: false, code: CUSTODY_CODES.STALE };
            return {
              expectedRevisions: [{ collection: "intents", id: intentId, revision: intent.revision }],
              apply(draft) {
                draft.intents[intentId].retractionPending = false;
                draft.intents[intentId].retractionFinal = true;
                draft.intents[intentId].retractionStatus = retractionStatus;
                draft.intents[intentId].state = "settled_no_contact";
                if (draft.intents[intentId].markers) {
                  draft.intents[intentId].markers.existingMarker = false;
                }
                return { ok: true, value: { retracted: true, status: retractionStatus } };
              },
            };
          },
        });
        return { markerRetracted: true, retractionStatus, retractionFinal: true, retractionPending: false };
      }
      if (ret && ret.ok === false && ret.reason === "conflict") {
        // Final conflict (e.g. pinned or held intent): never retry automatically, keep replay hold.
        await store.commitReconciliation({
          kind: "marker_retraction_conflict",
          observationKey: `marker-retraction-conflict:${intentId}:${attemptId || "none"}`,
          observationDigest: digest({ intentId, attemptId, reason: "conflict" }),
          build(snapshot) {
            const intent = snapshot.intents?.[intentId];
            if (!intent) return { ok: false, code: CUSTODY_CODES.STALE };
            return {
              expectedRevisions: [{ collection: "intents", id: intentId, revision: intent.revision }],
              apply(draft) {
                draft.intents[intentId].retractionPending = false;
                draft.intents[intentId].retractionFinal = true;
                draft.intents[intentId].retractionStatus = "conflict";
                draft.intents[intentId].retractionReason = "conflict";
                draft.intents[intentId].replayHeld = true;
                draft.intents[intentId].state = "retraction_conflict_held";
                return { ok: true, value: { retracted: false, final: true, reason: "conflict" } };
              },
            };
          },
        });
        return {
          markerRetracted: false,
          retractionPending: false,
          retractionFinal: true,
          retractionStatus: "conflict",
          retractionReason: "conflict",
          replayHeld: true,
        };
      }
    } catch {
      // Leave retractionPending = true (held against replay; usage remains returned).
    }
    return { markerRetracted: false, retractionPending: true, retractionFinal: false };
  }

  /**
   * §6.7: Settle failure between Commit 1 and contact (TR15, R4-21, R4-22, R4-23, R4-38).
   * Never weakens dirty custody; never lets a borrowing attempt independently release parent slots;
   * retracts existing send-intent marker via injected `retractExistingMarker` after commit.
   */
  async function settleNoContact({
    intentId,
    parentTaskId = null,
    attemptId,
    claimId,
    proof, // { kind: "live_stop_before_call" | "crash_no_markers" | "recovery_existing_marker_only", intactLog?, enforceRecord?, contraryEvidence? }
    workspaceResult = "none", // "none" | "removed" | "preserved" | "unknown"
    workspaceId = null,
    roundResult = null, // { roundId, allowRelease }
    providerEvidence = { ok: true },
    retractExistingMarker = activeSendIntentRetractor,
    observationDigest = null,
  }) {
    if (!isObject(proof) || !isNonEmptyString(proof.kind)) {
      throw new TypeError("settleNoContact requires proof.kind");
    }

    // Decide whether no-contact is actually proven (§6.7 table).
    let noContactProven = false;
    if (proof.kind === "live_stop_before_call" || proof.kind === "crash_no_markers") {
      noContactProven = true;
    } else if (proof.kind === "recovery_existing_marker_only") {
      noContactProven = proof.intactLog === true && proof.enforceRecord === true && proof.contraryEvidence !== true;
    }

    if (!noContactProven) {
      // Cannot prove no contact: keep uncertain, no replay!
      return await store.commitReconciliation({
        kind: "mark_uncertain_contact",
        observationKey: `uncertain:${attemptId || intentId}`,
        observationDigest: observationDigest || digest({ intentId, attemptId, proof }),
        build(snapshot) {
          const cl = snapshot.claims?.[claimId];
          const att = attemptId ? snapshot.attempts?.[attemptId] : null;
          const expectedRevisions = [];
          if (cl) expectedRevisions.push({ collection: "claims", id: claimId, revision: cl.revision });
          if (att) expectedRevisions.push({ collection: "attempts", id: attemptId, revision: att.revision });
          return {
            expectedRevisions,
            apply(draft) {
              if (draft.claims[claimId]) draft.claims[claimId].state = "uncertain";
              if (attemptId && draft.attempts[attemptId]) draft.attempts[attemptId].state = "uncertain";
              if (draft.intents[intentId]) draft.intents[intentId].state = "uncertain";
              return { ok: true, value: { settled: false, code: CUSTODY_CODES.OP_UNCERTAIN, noReplay: true } };
            },
          };
        },
      });
    }

    const obsKey = `no-contact:${attemptId || intentId}`;
    const settleRes = await store.commitReconciliation({
      kind: "settle_no_contact",
      observationKey: obsKey,
      observationDigest: observationDigest || digest({ intentId, attemptId, claimId, proofKind: proof.kind, workspaceResult }),
      build(snapshot) {
        const claim = snapshot.claims?.[claimId];
        const attempt = attemptId ? snapshot.attempts?.[attemptId] : null;
        const intent = snapshot.intents?.[intentId];
        const capId = claim?.capacityAllocationId;
        const cap = capId ? snapshot.capacities?.[capId] : null;

        const expectedRevisions = [];
        if (claim) expectedRevisions.push({ collection: "claims", id: claimId, revision: claim.revision });
        if (attempt) expectedRevisions.push({ collection: "attempts", id: attemptId, revision: attempt.revision });
        if (intent) expectedRevisions.push({ collection: "intents", id: intentId, revision: intent.revision });
        if (cap) expectedRevisions.push({ collection: "capacities", id: capId, revision: cap.revision });
        if (attempt?.reservations) {
          for (const r of attempt.reservations) {
            if (snapshot.ledgers?.[r.ledgerId]) {
              expectedRevisions.push({ collection: "ledgers", id: r.ledgerId, revision: snapshot.ledgers[r.ledgerId].revision });
            }
          }
        }
        if (roundResult?.roundId && snapshot.rounds?.[roundResult.roundId]) {
          expectedRevisions.push({ collection: "rounds", id: roundResult.roundId, revision: snapshot.rounds[roundResult.roundId].revision });
        }

        return {
          expectedRevisions,
          apply(draft) {
            // 1. Return ONLY this attempt's reserved calls and spend.
            if (attemptId && draft.attempts[attemptId]) {
              const att = draft.attempts[attemptId];
              if (!SETTLED_ATTEMPT_STATES.has(att.state)) {
                for (const r of att.reservations || []) {
                  const ledger = draft.ledgers[r.ledgerId];
                  if (!ledger) continue;
                  ledger.reservedCalls = Math.max(0, (ledger.reservedCalls || 0) - (r.calls || 0));
                  ledger.reservedSpend = Math.max(0, (ledger.reservedSpend || 0) - (r.spend || 0));
                }
                att.state = "failed_no_contact";
                att.noContactProof = clone(proof);
              }
            }

            // 2. Remove ONLY this attempt from capacityDependents.
            //    Slots release ONLY when capacityDependents empties and provider clears.
            let slotsReleased = false;
            if (capId && draft.capacities[capId]) {
              const c = draft.capacities[capId];
              for (const dep of c.capacityDependents || []) {
                if (dep.attemptId === attemptId) dep.state = "uncontacted";
              }
              if (areAllCapacityDepsSettled(c) && providerEvidence?.ok === true) {
                c.state = "released";
                slotsReleased = true;
              }
            }

            // 3. Workspace claim settlement (dirty custody is NEVER released here).
            let claimState = claim?.state || null;
            if (claimId && draft.claims[claimId]) {
              const cl = draft.claims[claimId];
              if (cl.borrowedFromClaimId) {
                // Borrowing claim settled; parent claim untouched!
                cl.state = "released";
                claimState = "released";
              } else if (workspaceResult === "none" || workspaceResult === "removed") {
                if (slotsReleased || !capId) {
                  cl.state = "released";
                  claimState = "released";
                }
              } else if (workspaceResult === "preserved") {
                cl.state = "released";
                claimState = "released";
                const wsKey = workspaceId || claimId;
                const existing = draft.dirtyCustody[wsKey] || { workspaceId: wsKey, changedEntries: [] };
                draft.dirtyCustody[wsKey] = {
                  ...existing,
                  workspaceId: wsKey,
                  custodian: draft.intents[intentId]?.taskId || existing.custodian || "task",
                  state: "held",
                };
              } else {
                // workspaceResult === "unknown"
                cl.state = "uncertain";
                claimState = "uncertain";
              }
            }

            // 4. Critique ordinal release if Phase 2 permits.
            if (roundResult?.roundId && roundResult.allowRelease === true && draft.rounds[roundResult.roundId]) {
              draft.rounds[roundResult.roundId].state = "released";
            }

            const existingMarkerWasSet = Boolean(
              draft.attempts[attemptId]?.existingMarker ||
              draft.intents[intentId]?.markers?.existingMarker
            );
            if (draft.intents[intentId]) {
              draft.intents[intentId].state = existingMarkerWasSet ? "retraction_pending" : "settled_no_contact";
              draft.intents[intentId].retractionPending = existingMarkerWasSet;
              draft.intents[intentId].noContactProof = clone(proof);
            }

            return {
              ok: true,
              value: {
                settled: true,
                usageReturned: true,
                slotsReleased,
                claimState,
                parentTaskId: draft.intents[intentId]?.taskId ?? parentTaskId ?? null,
                needsMarkerRetraction: existingMarkerWasSet,
              },
            };
          },
        };
      },
    });

    // 5. Retract older send-intent marker via extended `provenNoContact` path.
    //    If retraction fails, usage stays returned and intent stays held against replay!
    //    A `reason: "conflict"` response (pinned/held intent) is final: stop retrying.
    if (settleRes.ok && settleRes.value?.needsMarkerRetraction && typeof retractExistingMarker === "function") {
      const resolvedParentTaskId = settleRes.value.parentTaskId ?? parentTaskId ?? null;
      const retResult = await attemptMarkerRetraction({
        intentId,
        parentTaskId: resolvedParentTaskId,
        attemptId,
        proof,
        retractExistingMarker,
      });
      return { ...settleRes, ...retResult };
    }
    return settleRes;
  }

  /**
   * §7.3: Explicit dirty-custody transfer (works even when source claim is already `released`).
   * Moves dirty custody to destination at a new revision marked `aligning`, assigns new
   * token to destination claim, and consumes single-use decision atomically.
   */
  async function transferDirtyCustody({
    transferId,
    workspaceId,
    sourceClaimId = null,
    destinationClaimId,
    destinationHolder,
    destinationAssignmentId = null,
    destinationResources = null,
    inventoryDigest,
    decisionId = null,
    inspection = null,
    expected = null,
    current = null,
    drainTimeoutMs = 5000,
    maxConflicts = 64,
  }) {
    if (!isNonEmptyString(transferId) || !isNonEmptyString(workspaceId) ||
        !isNonEmptyString(destinationClaimId) || !isNonEmptyString(destinationHolder)) {
      throw new TypeError("transferDirtyCustody requires transferId, workspaceId, destinationClaimId and destinationHolder");
    }

    const doCommit = async () => {
      return await store.commitReconciliation({
        kind: "dirty_custody_transfer",
        observationKey: `transfer-commit:${transferId}`,
        observationDigest: digest({ transferId, workspaceId, destinationClaimId, inventoryDigest }),
        requiresZeroPermitsFor: sourceClaimId ? [sourceClaimId] : [],
        maxConflicts,
        build(snapshot) {
          const custody = snapshot.dirtyCustody?.[workspaceId];
          if (!custody) return { ok: false, code: CUSTODY_CODES.STALE, reason: "dirty-custody-missing" };
          if (custody.inventoryDigest && inventoryDigest && custody.inventoryDigest !== inventoryDigest) {
            return { ok: false, code: CUSTODY_CODES.STALE, reason: "inventory-digest-mismatch" };
          }

          const sourceClaim = sourceClaimId ? snapshot.claims?.[sourceClaimId] : null;
          if (sourceClaim && sourceClaim.state !== "released") {
            // Live source claim must clear all five release dimensions via commitWriterRelease.
            if (!inspection || !expected || !current) {
              return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "missing-five-dimension-evidence" };
            }
            const wr = commitWriterRelease({ inspection, expected, current });
            if (!wr.ok) {
              return { ok: false, code: CUSTODY_CODES.STALE, reason: wr.reason || "source-release-refused" };
            }
            if (!areResourceDepsSettled(sourceClaim)) {
              return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "source-resource-dependents-unsettled" };
            }
          }

          // Authorization check (§7.3 step 3):
          const changed = Array.isArray(custody.changedEntries) ? custody.changedEntries : [];
          const decision = decisionId ? snapshot.decisions?.[decisionId] : null;
          const needsOwnerDecision = changed.some(e =>
            e.attribution === "owner_baseline" || e.attribution === "mixed" || e.attribution === "unattributed"
          );
          if (needsOwnerDecision) {
            if (!decision || decision.status !== "present") {
              return { ok: false, code: CUSTODY_CODES.DIRTY_UNCERTAIN, reason: "owner-decision-required-for-transfer" };
            }
            const covered = changed.filter(e =>
              e.attribution === "owner_baseline" || e.attribution === "mixed" || e.attribution === "unattributed"
            );
            if (!decisionCoversEntries(decision, covered)) {
              return { ok: false, code: CUSTODY_CODES.DIRTY_UNCERTAIN, reason: "owner-decision-entries-mismatch" };
            }
          }

          const expectedRevisions = [
            { collection: "dirtyCustody", id: workspaceId, revision: custody.revision },
          ];
          if (sourceClaim) expectedRevisions.push({ collection: "claims", id: sourceClaimId, revision: sourceClaim.revision });
          if (decision) expectedRevisions.push({ collection: "decisions", id: decisionId, revision: decision.revision });

          return {
            expectedRevisions,
            requiresZeroPermitsFor: sourceClaimId ? [sourceClaimId] : [],
            apply(draft, ctx) {
              const newToken = ctx.seq;
              const src = sourceClaimId ? draft.claims[sourceClaimId] : null;
              if (src && src.state !== "released") {
                src.state = "transferred";
              }
              const destRes = destinationResources
                ? clone(destinationResources)
                : (src ? clone(src.resources) : (custody.workspaceKey ? [clone(custody.workspaceKey)] : []));

              draft.claims[destinationClaimId] = {
                claimId: destinationClaimId,
                intentId: null,
                attemptId: null,
                holder: destinationHolder,
                assignmentId: destinationAssignmentId || destinationHolder,
                token: newToken,
                mode: "exclusive_write",
                resources: destRes,
                state: "reserved",
                capacityAllocationId: null,
                resourceDependents: {},
                drainState: "none",
                transferAligning: true,
                transferId,
                revision: 1,
              };

              draft.dirtyCustody[workspaceId] = {
                ...draft.dirtyCustody[workspaceId],
                custodian: destinationAssignmentId || destinationHolder,
                sourceClaimId: sourceClaimId || null,
                sourceHolder: src?.holder || custody.custodian || null,
                destinationClaimId,
                destinationHolder,
                transferId,
                state: "aligning",
              };

              draft.transfers[transferId] = {
                transferId,
                workspaceId,
                sourceClaimId: sourceClaimId || null,
                sourceHolder: src?.holder || null,
                destinationClaimId,
                destinationHolder,
                destinationToken: newToken,
                destinationEpoch: null,
                inventoryDigest: inventoryDigest || custody.inventoryDigest || null,
                decisionId: decisionId || null,
                state: "aligning",
                revision: 1,
              };

              if (decisionId && draft.decisions[decisionId] && draft.decisions[decisionId].singleUse !== false) {
                draft.decisions[decisionId].status = "consumed";
                draft.decisions[decisionId].consumedBy = transferId;
              }

              return {
                ok: true,
                value: {
                  transferId,
                  destinationClaimId,
                  destinationToken: newToken,
                  state: "aligning",
                  sourceState: src ? src.state : null,
                },
              };
            },
          };
        },
      });
    };

    if (sourceClaimId) {
      return await store.withDrainFence(sourceClaimId, doCommit, { timeoutMs: drainTimeoutMs });
    }
    return await doCommit();
  }

  /**
   * §7.3 step 5: Clear `aligning` after checkout handoff activates destination epoch.
   * Idempotent post-contact reconciliation bound to `transferId`.
   */
  async function alignTransfer({ transferId, workspaceId, destinationEpoch, inventoryDigest, observationDigest }) {
    return await store.commitReconciliation({
      kind: "transfer_align",
      observationKey: `transfer-align:${transferId}:${destinationEpoch}`,
      observationDigest: observationDigest || digest({ transferId, destinationEpoch, inventoryDigest }),
      build(snapshot) {
        const transfer = snapshot.transfers?.[transferId];
        const custody = snapshot.dirtyCustody?.[workspaceId || transfer?.workspaceId];
        if (!transfer || !custody) return { ok: false, code: CUSTODY_CODES.STALE, reason: "transfer-or-custody-missing" };
        if (transfer.inventoryDigest && inventoryDigest && transfer.inventoryDigest !== inventoryDigest) {
          return { ok: false, code: CUSTODY_CODES.STALE, reason: "inventory-digest-mismatch" };
        }
        const destClaim = snapshot.claims?.[transfer.destinationClaimId];
        const expectedRevisions = [
          { collection: "transfers", id: transferId, revision: transfer.revision },
          { collection: "dirtyCustody", id: custody.workspaceId, revision: custody.revision },
        ];
        if (destClaim) expectedRevisions.push({ collection: "claims", id: destClaim.claimId, revision: destClaim.revision });

        return {
          expectedRevisions,
          apply(draft) {
            draft.transfers[transferId].destinationEpoch = destinationEpoch;
            draft.transfers[transferId].state = "completed";
            draft.dirtyCustody[custody.workspaceId].state = "dirty";
            draft.dirtyCustody[custody.workspaceId].transferId = null;
            if (draft.claims[transfer.destinationClaimId]) {
              draft.claims[transfer.destinationClaimId].transferAligning = false;
            }
            return { ok: true, value: { transferId, state: "completed", destinationEpoch } };
          },
        };
      },
    });
  }

  /** §7.3 step 6: Confirm inventory digest before destination's first prompt/mutation. */
  function verifyTransferDestination({ transferId, workspaceId, inventoryDigest }) {
    const transfer = store.getRecord("transfers", transferId);
    const custody = store.getRecord("dirtyCustody", workspaceId || transfer?.workspaceId);
    if (!transfer || !custody) return { ok: false, code: CUSTODY_CODES.STALE, reason: "transfer-missing" };
    if (transfer.state === "aligning" || custody.state === "aligning") {
      return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "transfer-still-aligning" };
    }
    if (transfer.inventoryDigest && inventoryDigest !== transfer.inventoryDigest) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "inventory-digest-mismatch" };
    }
    return { ok: true, transferId, destinationClaimId: transfer.destinationClaimId, destinationToken: transfer.destinationToken };
  }

  /** §7.3 interrupted transfer recovery matrix. */
  async function recoverTransfer({
    transferId,
    destinationContactPossible = false,
    handoffActivated = false,
    destinationEpoch = null,
    currentInventoryDigest = null,
    authorityCurrent = false,
    recordsAgree = true,
  }) {
    const transfer = store.getRecord("transfers", transferId);
    if (!transfer) return { ok: false, code: CUSTODY_CODES.STALE, reason: "transfer-missing" };
    if (!recordsAgree) {
      return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "records-name-different-destinations" };
    }
    if (transfer.inventoryDigest && currentInventoryDigest && currentInventoryDigest !== transfer.inventoryDigest) {
      return { ok: false, code: CUSTODY_CODES.STALE, reason: "inventory-changed" };
    }
    if (destinationContactPossible) {
      return { ok: false, code: CUSTODY_CODES.OP_UNCERTAIN, reason: "destination-contact-possible-no-replay" };
    }
    if (handoffActivated && transfer.state === "aligning") {
      return await alignTransfer({
        transferId,
        workspaceId: transfer.workspaceId,
        destinationEpoch,
        inventoryDigest: currentInventoryDigest || transfer.inventoryDigest,
      });
    }
    if (authorityCurrent) {
      // Completing same transfer does NOT consume its decision again.
      return { ok: true, action: "continue_transfer", transferId, decisionReconsumed: false };
    }
    // Settle transfer and leave dirty work with the task (never silently return to source).
    return await store.commitReconciliation({
      kind: "transfer_settle_to_task",
      observationKey: `transfer-to-task:${transferId}`,
      observationDigest: digest({ transferId, action: "leave_with_task" }),
      build(snapshot) {
        const tr = snapshot.transfers?.[transferId];
        const cust = tr ? snapshot.dirtyCustody?.[tr.workspaceId] : null;
        if (!tr || !cust) return { ok: false, code: CUSTODY_CODES.STALE };
        return {
          expectedRevisions: [
            { collection: "transfers", id: transferId, revision: tr.revision },
            { collection: "dirtyCustody", id: cust.workspaceId, revision: cust.revision },
          ],
          apply(draft) {
            draft.transfers[transferId].state = "cancelled";
            draft.dirtyCustody[cust.workspaceId].state = "held";
            draft.dirtyCustody[cust.workspaceId].custodian = "task";
            draft.dirtyCustody[cust.workspaceId].transferId = null;
            if (draft.claims[tr.destinationClaimId]) {
              draft.claims[tr.destinationClaimId].state = "released";
              draft.claims[tr.destinationClaimId].transferAligning = false;
            }
            return { ok: true, value: { transferId, action: "left_with_task" } };
          },
        };
      },
    });
  }

  /**
   * Priority control commits: do NOT wait for already-open mutation permits (§5.2, R4-35).
   */
  async function revokeGrant({ grantId, reason = "owner-revoked" }) {
    return await store.commit({
      kind: "grant_revoke",
      lane: "control",
      apply(draft) {
        draft.grants[grantId] = {
          ...(draft.grants[grantId] || { grantId }),
          status: "revoked",
          revokedReason: reason,
        };
        return { ok: true, value: { grantId, status: "revoked" } };
      },
    });
  }

  async function stopTask({ taskId, reason = "owner-stop" }) {
    return await store.commit({
      kind: "task_stop",
      lane: "control",
      apply(draft) {
        draft.tasks[taskId] = {
          ...(draft.tasks[taskId] || { taskId }),
          stopped: true,
          state: "stopped",
          stopReason: reason,
        };
        return { ok: true, value: { taskId, stopped: true } };
      },
    });
  }

  async function markRoundClosing({ roundId, reason = "closing" }) {
    return await store.commit({
      kind: "round_closing",
      lane: "control",
      apply(draft) {
        const round = draft.rounds[roundId];
        if (!round) return { ok: false, code: CUSTODY_CODES.STALE, reason: "round-missing" };
        if (["stopped", "superseded", "closed"].includes(round.state)) {
          return { ok: true, value: { roundId, state: round.state, unchanged: true } };
        }
        round.state = "closing";
        round.closingReason = reason;
        return { ok: true, value: { roundId, state: "closing" } };
      },
    });
  }

  /**
   * Idempotent late reply attachment (§5.2, §10.2): never integrates withdrawn work or restores custody.
   */
  async function recordLateReply({ attemptId, observationDigest, usage = null, receipt = null }) {
    return await store.commitReconciliation({
      kind: "late_reply",
      observationKey: `late-reply:${attemptId}`,
      observationDigest: observationDigest || digest({ attemptId, usage, receipt }),
      build(snapshot) {
        const att = snapshot.attempts?.[attemptId];
        if (!att) return { ok: false, code: CUSTODY_CODES.STALE, reason: "attempt-missing" };
        return {
          expectedRevisions: [{ collection: "attempts", id: attemptId, revision: att.revision }],
          apply(draft) {
            const target = draft.attempts[attemptId];
            target.lateReplyRecorded = true;
            if (receipt !== null) target.receipt = clone(receipt);
            if (usage !== null && target.usage === null) target.usage = clone(usage);
            return { ok: true, value: { attemptId, integrated: false, custodyRestored: false } };
          },
        };
      },
    });
  }

  /**
   * Combined cost report reconciliation (§6.8, TR22–TR24):
   * shared ceiling charges total once; partial ceiling keeps reservations uncertain until shares arrive.
   */
  async function recordCombinedCostReport({
    reportId,
    observationDigest,
    coveredAttemptIds = [],
    ledgerId,
    totalCalls = null,
    totalSpend = null,
    ceilingCoversAllAttempts = true,
  }) {
    return await store.commitReconciliation({
      kind: "combined_cost_report",
      observationKey: `cost-report:${reportId}`,
      observationDigest: observationDigest || digest({ reportId, ledgerId, totalCalls, totalSpend, coveredAttemptIds }),
      build(snapshot) {
        const ledger = snapshot.ledgers?.[ledgerId];
        if (!ledger) return { ok: false, code: CUSTODY_CODES.STALE, reason: "ledger-missing" };
        const expectedRevisions = [{ collection: "ledgers", id: ledgerId, revision: ledger.revision }];
        for (const aId of coveredAttemptIds) {
          if (snapshot.attempts?.[aId]) {
            expectedRevisions.push({ collection: "attempts", id: aId, revision: snapshot.attempts[aId].revision });
          }
        }
        return {
          expectedRevisions,
          apply(draft) {
            const l = draft.ledgers[ledgerId];
            if (ceilingCoversAllAttempts) {
              // Release reservations for covered attempts once and charge actual total once.
              let relCalls = 0;
              let relSpend = 0;
              for (const aId of coveredAttemptIds) {
                const att = draft.attempts[aId];
                if (!att) continue;
                for (const r of att.reservations || []) {
                  if (r.ledgerId === ledgerId) {
                    relCalls += r.calls || 0;
                    relSpend += r.spend || 0;
                  }
                }
              }
              l.reservedCalls = Math.max(0, (l.reservedCalls || 0) - relCalls);
              l.reservedSpend = Math.max(0, (l.reservedSpend || 0) - relSpend);
              if (typeof totalCalls === "number") l.usedCalls = (l.usedCalls || 0) + totalCalls;
              if (typeof totalSpend === "number") l.usedSpend = (l.usedSpend || 0) + totalSpend;
              return { ok: true, value: { reportId, chargedOnce: true, uncertain: false } };
            }
            // Partial ceiling: keep full reservations uncertain until individual shares arrive.
            let movedCalls = 0;
            let movedSpend = 0;
            for (const aId of coveredAttemptIds) {
              const att = draft.attempts[aId];
              if (!att) continue;
              for (const r of att.reservations || []) {
                if (r.ledgerId === ledgerId) {
                  movedCalls += r.calls || 0;
                  movedSpend += r.spend || 0;
                }
              }
            }
            l.reservedCalls = Math.max(0, (l.reservedCalls || 0) - movedCalls);
            l.reservedSpend = Math.max(0, (l.reservedSpend || 0) - movedSpend);
            l.uncertainCalls = (l.uncertainCalls || 0) + movedCalls;
            l.uncertainSpend = (l.uncertainSpend || 0) + movedSpend;
            return { ok: true, value: { reportId, chargedOnce: false, uncertain: true } };
          },
        };
      },
    });
  }

  /**
   * §10.1–10.2: Host restart recovery (R1–R8).
   * R2 runs in ONE atomic takeover commit that turns every `active` claim into `uncertain`.
   * Subsequent steps reconcile per resource so clear targets proceed while uncertain ones hold.
   */
  async function recoverStore({
    inspectSurvivingWriters = null,
    inspectWorkspace = null,
    inspectInventory = null,
    reevaluateGrant = null,
    retractExistingMarker = activeSendIntentRetractor,
  } = {}) {
    // R1: Store status / integrity validation.
    const status = store.getStatus();
    if (!status.opened || status.readOnly || status.domainChanged || status.publishUnresolved) {
      return {
        ok: false,
        code: status.domainChanged ? STORE_CODES.DOMAIN_CHANGED : STORE_CODES.INTEGRITY_ERROR,
        reason: "recovery-r1-failed",
        status,
      };
    }

    // R2: Single takeover commit turning every `active` claim to `uncertain` and marking lost grants missing.
    const r2 = await store.commit({
      kind: "takeover_recovery",
      lane: "control",
      allowUnrecovered: true,
      apply(draft, ctx) {
        const transitionedClaimIds = [];
        for (const claim of Object.values(draft.claims || {})) {
          if (claim.state === "active") {
            claim.state = "uncertain";
            transitionedClaimIds.push(claim.claimId);
          }
        }
        // Any undispatched waiting/protected demand keeps order & text; lost grants hold on G01.a:missing.
        for (const grant of Object.values(draft.grants || {})) {
          if (typeof reevaluateGrant === "function") {
            const check = reevaluateGrant(grant);
            if (check === "missing") grant.status = "missing";
            else if (check === "revoked") grant.status = "revoked";
          }
        }
        return {
          ok: true,
          value: {
            ownerEpoch: ctx.ownerEpoch,
            transitionedClaimIds,
          },
        };
      },
    });
    if (!r2.ok) return r2;

    // R3–R8: Classify reservations by markers and check surviving writers/inventories.
    const snap = store.getStateSnapshot().state;
    const classifications = [];
    const heldClaims = [];
    const releasedNoContact = [];

    for (const attempt of Object.values(snap.attempts || {})) {
      if (SETTLED_ATTEMPT_STATES.has(attempt.state)) continue;
      const intent = snap.intents?.[attempt.intentId];
      const hasCouncil = Boolean(attempt.marker || intent?.markers?.councilMarker);
      const hasExisting = Boolean(attempt.existingMarker || intent?.markers?.existingMarker);
      const hasWs = Boolean(attempt.workspaceStarted || intent?.markers?.workspaceStarted);

      let markerClass = "no_markers";
      if (hasCouncil) markerClass = "contact_possible";
      else if (hasExisting) markerClass = "existing_marker_only";
      else if (hasWs) markerClass = "workspace_started";

      const surviving = typeof inspectSurvivingWriters === "function"
        ? await inspectSurvivingWriters({ attempt, intent })
        : { status: "unknown" };

      const wsResult = typeof inspectWorkspace === "function"
        ? await inspectWorkspace({ attempt, intent })
        : (hasWs ? "unknown" : "none");

      classifications.push({ attemptId: attempt.attemptId, claimId: attempt.claimId, markerClass, surviving: surviving?.status || "unknown" });

      if (markerClass === "no_markers" || (markerClass === "workspace_started" && surviving?.status === "dead")) {
        const res = await settleNoContact({
          intentId: attempt.intentId,
          parentTaskId: intent?.taskId ?? null,
          attemptId: attempt.attemptId,
          claimId: attempt.claimId,
          proof: { kind: "crash_no_markers" },
          workspaceResult: wsResult,
          retractExistingMarker,
        });
        if (res.ok) releasedNoContact.push(attempt.attemptId);
        else heldClaims.push(attempt.claimId);
      } else if (markerClass === "existing_marker_only" &&
        status.configuredMode === "enforce" &&
        !status.integrityError &&
        surviving?.status !== "alive") {
        // R5 commit-order no-contact proof (R4-21).
        const res = await settleNoContact({
          intentId: attempt.intentId,
          parentTaskId: intent?.taskId ?? null,
          attemptId: attempt.attemptId,
          claimId: attempt.claimId,
          proof: {
            kind: "recovery_existing_marker_only",
            intactLog: !status.integrityError,
            enforceRecord: status.configuredMode === "enforce",
            contraryEvidence: surviving?.status === "alive",
          },
          workspaceResult: wsResult,
          retractExistingMarker,
        });
        if (res.ok) releasedNoContact.push(attempt.attemptId);
        else heldClaims.push(attempt.claimId);
      } else {
        // R3–R5 / §10.2: persist uncertain state on held attempt, intent and reserved/active claim.
        await store.commitReconciliation({
          kind: "recovery_mark_uncertain",
          observationKey: `recovery-uncertain:${r2.value.ownerEpoch}:${attempt.attemptId}`,
          observationDigest: digest({ attemptId: attempt.attemptId, claimId: attempt.claimId, markerClass, surviving: surviving?.status || "unknown" }),
          build(stateSnapshot) {
            const expectedRevisions = [];
            const att = stateSnapshot.attempts?.[attempt.attemptId];
            const cl = stateSnapshot.claims?.[attempt.claimId];
            const it = stateSnapshot.intents?.[attempt.intentId];
            if (att) expectedRevisions.push({ collection: "attempts", id: attempt.attemptId, revision: att.revision });
            if (cl) expectedRevisions.push({ collection: "claims", id: attempt.claimId, revision: cl.revision });
            if (it) expectedRevisions.push({ collection: "intents", id: attempt.intentId, revision: it.revision });
            return {
              expectedRevisions,
              apply(draft) {
                if (draft.attempts[attempt.attemptId] && !SETTLED_ATTEMPT_STATES.has(draft.attempts[attempt.attemptId].state)) {
                  draft.attempts[attempt.attemptId].state = "uncertain";
                }
                if (draft.claims[attempt.claimId] && ["reserved", "active"].includes(draft.claims[attempt.claimId].state)) {
                  draft.claims[attempt.claimId].state = "uncertain";
                }
                if (draft.intents[attempt.intentId] && !["settled_no_contact", "retraction_conflict_held"].includes(draft.intents[attempt.intentId].state)) {
                  draft.intents[attempt.intentId].state = "uncertain";
                }
                return { ok: true, value: { attemptId: attempt.attemptId, claimId: attempt.claimId, state: "uncertain" } };
              },
            };
          },
        });
        heldClaims.push(attempt.claimId);
      }
    }

    // R5: Retry interrupted send-intent retractions even when their attempt is already settled (Neon-41 #3.2).
    const retriedRetractions = [];
    if (typeof retractExistingMarker === "function") {
      const latestSnap = store.getStateSnapshot().state;
      for (const intent of Object.values(latestSnap.intents || {})) {
        if (!isObject(intent)) continue;
        if (intent.retractionPending !== true || intent.retractionFinal === true) continue;
        const retRes = await attemptMarkerRetraction({
          intentId: intent.intentId,
          parentTaskId: intent.taskId ?? null,
          attemptId: intent.currentAttemptId ?? null,
          proof: intent.noContactProof ?? {
            kind: "recovery_existing_marker_only",
            intactLog: !status.integrityError,
            enforceRecord: status.configuredMode === "enforce",
            contraryEvidence: false,
          },
          retractExistingMarker,
        });
        retriedRetractions.push({ intentId: intent.intentId, ...retRes });
      }
    }

    // R6: Recheck dirty inventories without modifying files; mark drift uncertain durably (Neon-41 #3.1).
    const dirtyChecks = [];
    if (typeof inspectInventory === "function") {
      for (const custody of Object.values(snap.dirtyCustody || {})) {
        let res = null;
        let errored = false;
        try {
          res = await inspectInventory(clone(custody));
        } catch {
          errored = true;
        }
        const matched = !errored && res?.inventoryDigest === custody.inventoryDigest;
        if (!matched) {
          await store.commitReconciliation({
            kind: "recovery_dirty_drift",
            observationKey: `recovery-dirty-drift:${r2.value.ownerEpoch}:${custody.workspaceId}:${res?.inventoryDigest ?? "error"}`,
            observationDigest: digest({ workspaceId: custody.workspaceId, matched: false, observed: res?.inventoryDigest ?? null, errored }),
            build(stateSnapshot) {
              const cur = stateSnapshot.dirtyCustody?.[custody.workspaceId];
              if (!cur) return { ok: false, code: CUSTODY_CODES.STALE };
              return {
                expectedRevisions: [{ collection: "dirtyCustody", id: custody.workspaceId, revision: cur.revision }],
                apply(draft) {
                  draft.dirtyCustody[custody.workspaceId].partial = true;
                  draft.dirtyCustody[custody.workspaceId].state = "uncertain";
                  draft.dirtyCustody[custody.workspaceId].driftDetected = true;
                  draft.dirtyCustody[custody.workspaceId].observedInventoryDigest = res?.inventoryDigest ?? null;
                  return { ok: true, value: { workspaceId: custody.workspaceId, state: "uncertain", partial: true } };
                },
              };
            },
          });
        }
        dirtyChecks.push({ workspaceId: custody.workspaceId, matched, ...(errored ? { error: true } : {}) });
      }
    }

    return {
      ok: true,
      ownerEpoch: r2.value.ownerEpoch,
      transitionedClaimIds: r2.value.transitionedClaimIds,
      classifications,
      releasedNoContact,
      heldClaims,
      retriedRetractions,
      dirtyChecks,
      recoveryView: store.getRecoveryView(),
    };
  }

  /** Check whether a previously canonicalized resource identity changed (S02.c:stale). */
  function hasIdentityChanged(previous, current) {
    if (isCanonicalResource(previous) || isCanonicalResource(current)) {
      return identityChanged(previous, current);
    }
    if (!isObject(previous) || !isObject(current)) return true;
    return previous.canonicalKey !== current.canonicalKey;
  }

  return {
    admitCommit1,
    reserveCommit2,
    commitWorkspaceMarker,
    commitContactMarker,
    recordSessionContactConfirmed,
    checkBeforeWorkspace,
    checkBeforePrompt,
    prepareEffect,
    openMutationPermit,
    reconcileEffectNotPerformed,
    commitEffectOutcome,
    releaseCapacity,
    releaseResourceClaim,
    settleNoContact,
    transferDirtyCustody,
    alignTransfer,
    verifyTransferDestination,
    recoverTransfer,
    revokeGrant,
    stopTask,
    markRoundClosing,
    recordLateReply,
    recordCombinedCostReport,
    recoverStore,
    bindSendIntentRetractor,
    hasIdentityChanged,
    getRecoveryView: () => store.getRecoveryView(),
  };
}

// Production wiring for the Council routes. The owner's private mode decides what happens:
// under `observe` every method lets the host continue whatever the observation decided, and
// under `enforce` the same decision reaches the host, which then holds the send instead of
// dispatching it. host-council-routes.mjs keeps the admission state; this module adds the
// evidence events and the guarantee that neither of them can change a send.
//
// `council` is what createProductionCouncil returns:
//   { activation, mode, lookup, policyProvider, onObservation, recordEvent, flush }
// recordEvent gets { route, stage, outcome, reason, request, child }. `request` and `child` are
// the host's own objects, for in-process correlation only. They must never be stored as they are.
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { isPreWritePromptRefusal } from "./host-complete-result.mjs";
import { createRecord, migrateRecord } from "./council-judgment.mjs";
import { digestOf, mergeHostFacts, observeCandidate } from "./host-candidate-observation.mjs";
import { evaluateHostBoundary } from "./host-council-admission.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createPolicySnapshot, mergePolicySnapshotIntoBase } from "./host-council-policy.mjs";
import { normalizeWriteScope } from "./host-release-contracts.mjs";
import { createCouncilRoutes, routeOf, selectionsOf, UNMEDIATED } from "./host-council-routes.mjs";

const FLUSH_DEADLINE_MS = 2_000;
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/u;
const CONFINED_DISPATCH_ROUTES = new Set([
  "EP01", "EP02", "EP03", "EP04", "EP05", "EP06", "EP07", "EP08", "EP09", "STEER",
]);
const CONFINED_DISPATCH_PURPOSES = new Set([
  "launch", "follow_up", "automatic", "compaction", "steer",
]);
const JUDGE_ROLES = new Set(["critic", "code-reviewer"]);
const DISPATCH_DUTY_BOUNDARIES = new Set(["B02", "B03", "B04", "B05", "B06", "B07"]);
const PROTECTED_BOUNDARIES = new Set(["B08", "B09", "B10", "B11"]);
const PROTECTED_RULE_IDS = new Set(["P01", "P02", "P03", "P04"]);

// The host's own normalizer decides what a safe scope is, so the consumer can never accept
// a prefix the host would refuse (absolute, parent-relative, `.git`, empty or unbounded).
function validWriteScope(scope) {
  if (scope == null) return true;
  try { normalizeWriteScope(scope); return true; } catch { return false; }
}

function isPathWithin(root, candidatePath) {
  if (typeof root !== "string" || !root.trim() || typeof candidatePath !== "string" || !candidatePath.trim()) return false;
  const rel = path.relative(path.resolve(root), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function proofGenerationOf(proof) {
  if (!isObject(proof)) return null;
  const hasIdentity = [proof.checkoutPath, proof.rootIdentity, proof.headCommit, proof.checkoutIncarnation]
    .some(value => typeof value === "string" && value.trim() !== "");
  if (!hasIdentity) return null;
  return digestOf([
    "checkout-proof",
    proof.writerId ?? null,
    proof.checkoutPath ?? null,
    proof.headCommit ?? null,
    proof.branchRef ?? null,
    proof.checkoutIncarnation ?? null,
    proof.rootIdentity ?? null,
    proof.gitEntryIdentity ?? null,
    proof.gitEntrySha256 ?? null,
    proof.gitDirectory ?? null,
    proof.gitDirectoryIdentity ?? null,
    proof.gitCommonDirectory ?? null,
    proof.gitCommonIdentity ?? null,
    proof.linkedWorktree ?? null,
  ]);
}

function worktreeGenerationOf(view, request, snapshot, candidateId = null) {
  if (view?.childId != null) {
    if (snapshot?.childChecked !== true || !isObject(snapshot?.child)) return null;
    const wt = snapshot.child.worktree;
    if (!isObject(wt) || wt.lifecycleState !== "active") return null;
    return digestOf([
      "isolated-worktree",
      view.actor ?? null,
      wt.path ?? wt.worktreePath ?? null,
      wt.branch ?? wt.branchName ?? null,
      wt.headCommit ?? wt.head ?? null,
      wt.baseCommit ?? null,
      wt.lifecycleState,
      wt.incarnation ?? null,
      wt.reusedByChildId ?? null,
      wt.cleanupEligible ?? null,
      snapshot.child.target ?? null,
      candidateId ?? null,
    ]);
  }
  return digestOf([
    "isolated-launch",
    view?.actor ?? null,
    request?.projectRoot ?? "projectless",
    Array.isArray(request?.writeScope?.prefixes) ? request.writeScope.prefixes : null,
  ]);
}

function rebindOwnClaim(rawClaims, { actor, resource, generation, currentGeneration }) {
  const list = Array.isArray(rawClaims) ? rawClaims.filter(isObject) : [];
  let rebound = false;
  const out = list.map(claim => {
    if (claim.holder !== actor) return { ...claim };
    rebound = true;
    return {
      ...claim,
      resource: claim.resource ?? resource,
      state: claim.state ?? "held",
      generation,
      currentGeneration,
    };
  });
  if (!rebound && generation != null) {
    out.unshift({ resource, holder: actor, state: "held", generation, currentGeneration });
  }
  return out;
}

function normalizeObservedEffects(rawEffects, { target, allowedRoot, requireIsolated }) {
  const list = Array.isArray(rawEffects) ? rawEffects : [];
  let hasCombinedEffects = false;
  const effects = list.map(effect => {
    const safeWrite = isObject(effect)
      && effect.kind === "product_write"
      && effect.irreversible !== true
      && effect.exposes !== true
      && (!requireIsolated || effect.isolated === true)
      && isPathWithin(allowedRoot, effect.target);
    if (safeWrite) return { ...effect, target };
    hasCombinedEffects = true;
    return effect;
  });
  return { effects, hasCombinedEffects };
}

function mergeDirtyEntries(primary, secondary) {
  const seen = new Set();
  const out = [];
  for (const source of [primary, secondary]) {
    if (!Array.isArray(source)) continue;
    for (const item of source) {
      if (!isObject(item)) continue;
      const key = `${item.path ?? ""}|${item.attribution ?? ""}|${item.separated === true ? "1" : "0"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...item });
    }
  }
  return out;
}

function protectedActsOf({ performs, effects }) {
  const acts = new Set();
  if (Array.isArray(performs)) {
    for (const rule of performs) if (PROTECTED_RULE_IDS.has(rule)) acts.add(rule);
  }
  if (Array.isArray(effects)) {
    for (const effect of effects) {
      if (!isObject(effect)) continue;
      if (effect.kind === "external" && effect.exposes !== false) acts.add("P03");
      if (effect.irreversible === true) acts.add("P02");
    }
  }
  return [...acts];
}


/**
 * What the host itself knows about the evidence a send moves and about the repair behind an
 * EP10 contact, attached to facts the classifier left unclassified. An array is known, and an
 * empty array is known none. A repair is attached only as the host's own ok-and-known ledger,
 * and is otherwise absent, never null, so the evaluator sees it as unknown and holds.
 */
function withHostFacts(observed, snapshot) {
  // A reopened child carries the evidence it was reopened with. The host's reading of this
  // request does not cover that, so an empty list would claim none where it is unknown.
  const carried = isObject(snapshot?.child) && snapshot.child.reopenedFromChildId != null;
  const known = !carried && Array.isArray(snapshot?.hostEvidence) ? snapshot.hostEvidence : undefined;
  const repair = isObject(snapshot?.hostRepair) ? snapshot.hostRepair : undefined;
  if (known === undefined && repair === undefined) return observed;
  return { ...(isObject(observed) ? observed : {}),
    ...(known !== undefined ? { evidence: known } : {}), ...(repair !== undefined ? { repair } : {}) };
}

/**
 * The one judge start whose facts the host can establish: a fresh read-only code-reviewer
 * launch on a host-pinned branch. The pin is the host's own (`readOnlyBranch` is built from the
 * resolved branch commit, never from caller text) and the host re-read it for this admission
 * (`hostSourcePin`: branch tip, checkout HEAD and tree all still the pinned commit). The
 * assignment's `sourceRevision` must be that same commit. A critic, a live-file read with no
 * pin, a follow-up, and any stale, dirty, mismatched or unread pin are not this case and stay
 * with the unestablished-facts holds.
 */
function isVerifiedPinnedReview(view, request, snapshot) {
  if (view.role !== "code-reviewer" || view.route !== "EP01" || view.purpose !== "launch") return false;
  if (view.targetMode !== "read-only" || request.targetMode !== "read-only") return false;
  if (view.childId != null || request.resumeChildId != null || request.reopenChildId != null) return false;
  // The read-only facts below state no candidate, proposal or premises. A request that carries
  // any of its own leaves that unknown, never none.
  if (["candidate", "reliance", "proposal", "premises", "planning"].some(key => request[key] !== undefined)) return false;
  const pin = request.readOnlyBranch, assigned = request.councilAssignment, read = snapshot.hostSourcePin;
  if (request.declaresReadOnlyBranch !== true || !isObject(pin) || !isObject(assigned) || !isObject(read)) return false;
  return assigned.role === "code-reviewer" && typeof pin.commit === "string" && pin.commit.length > 0
    && assigned.sourceRevision === pin.commit && read.clean === true && read.commit === pin.commit;
}

function classifyTrustedDispatchFacts(view, request, snapshot, context) {
  const result = classifyConfinedDispatchFacts(view, request, snapshot, context);
  return result === context.observed ? withHostFacts(context.observed, snapshot) : result;
}

/**
 * Classifies confined read-only, confined isolated-worktree, and host-verified
 * current-branch / assigned-folder dispatch facts strictly from trusted host state.
 * Never fabricates custody, generation, consent, low risk, repair history, evidence
 * sensitivity, judge independence, or plan completion; never suppresses combined
 * effects or rival/dirty claims. Trusted-full-host, staged inputs, EP10 repairs,
 * EP11 transfers/reopens, EP16 qualification, judge roles (except a verified pinned
 * code-reviewer launch, see isVerifiedPinnedReview), and unverified or stale
 * requests stay fail-closed.
 */
function classifyConfinedDispatchFacts(view, request, snapshot, {
  connected, connectedHost, hasCandidate, observed, requestCustody, policyVersion, now,
}) {
  if (!connected || !isObject(view) || !isObject(request) || !isObject(snapshot)) return observed;
  if (snapshot.request !== request) return observed;
  if (!CONFINED_DISPATCH_ROUTES.has(view.route)) return observed;
  if (!CONFINED_DISPATCH_PURPOSES.has(view.purpose)) return observed;
  if (JUDGE_ROLES.has(view.role) && !isVerifiedPinnedReview(view, request, snapshot)) return observed;
  if (request.workspaceRepairContact === true || request.isolatedQualification === true) return observed;
  if (request.transfer != null || request.reopenChildId != null) return observed;
  if (request.recoveryCheckpoint != null || request.reusedWorktreeHandoff != null || request.priorContinuity != null) return observed;
  if (request.refreshWorkspace === true) return observed;
  if (request.trustedHostSelection != null || request.agentConfig?.accessMode === "trusted-full-host") return observed;
  const inputsEmpty = request.inputs == null || (Array.isArray(request.inputs) && request.inputs.length === 0);
  if (!inputsEmpty || request.retainedEvidence) return observed;
  if (request.evidence !== undefined || request.attachments !== undefined) return observed;
  if (request.effects !== undefined || request.performs !== undefined || request.declared !== undefined) return observed;

  // The host's own reading of the evidence this send moves. Unknown is not none.
  const hostEvidence = Array.isArray(snapshot.hostEvidence) ? snapshot.hostEvidence : undefined;
  if (hostEvidence === undefined) return observed;

  const isReadOnly = view.targetMode === "read-only" && request.targetMode === "read-only";
  const isIsolated = view.targetMode === "isolated-worktree" && request.targetMode === "isolated-worktree";
  const isCurrentBranch = view.targetMode === "current-branch" && request.targetMode === "current-branch";
  if (!isReadOnly && !isIsolated && !isCurrentBranch) return observed;

  const isCompaction = view.route === "EP09" && view.purpose === "compaction";

  if (isReadOnly) {
    if (request.acknowledgedDirectBranch === true || request.assignedWorkspace != null || request.writeScope != null) return observed;
    if (view.childId != null) {
      if (snapshot.childChecked !== true || !isObject(snapshot.child)) return observed;
      if (snapshot.child.trustedHostSelection != null || snapshot.child.accessMode === "trusted-full-host") return observed;
      if (snapshot.child.reopenedFromChildId != null) return observed;
      if (snapshot.child.targetMode !== "read-only" || snapshot.child.worktree != null) return observed;
    }
    if (hasCandidate || snapshot.candidate != null) return observed;
    if (Array.isArray(observed?.observedEffects) && observed.observedEffects.length > 0) return observed;
    return {
      evidence: hostEvidence,
      reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
      repair: null,
    };
  }

  if (isIsolated) {
    if (request.acknowledgedDirectBranch === true || request.assignedWorkspace != null) return observed;
    if (!validWriteScope(request.writeScope)) return observed;
    const tracked = requestCustody?.get(request) ?? null;
    const worktreeTarget = `worktree/${view.actor}`;
    if (view.childId != null) {
      if (snapshot.childChecked !== true || !isObject(snapshot.child)) return observed;
      if (snapshot.child.trustedHostSelection != null || snapshot.child.accessMode === "trusted-full-host") return observed;
      if (snapshot.child.reopenedFromChildId != null) return observed;
      if (snapshot.child.targetMode !== "isolated-worktree") return observed;
      if (snapshot.child.worktree?.lifecycleState !== "active") {
        if (tracked && !isCompaction) {
          const staleGen = `stale:worktree_${snapshot.child.worktree?.lifecycleState ?? "inactive"}`;
          return {
            ...(isObject(observed) ? observed : {}),
            custody: {
              ...(isObject(observed?.custody) ? observed.custody : {}),
              claims: rebindOwnClaim(observed?.custody?.claims, {
                actor: view.actor,
                resource: tracked.target ?? worktreeTarget,
                generation: tracked.admittedGeneration,
                currentGeneration: staleGen,
              }),
              dirty: Array.isArray(observed?.custody?.dirty) ? observed.custody.dirty : [],
            },
            relied: { checkoutGeneration: staleGen, checkoutMode: "isolated-worktree" },
          };
        }
        return observed;
      }
    }

    const liveCandidateId = observed?.candidate?.id ?? snapshot?.candidate?.candidate?.id ?? null;
    const currentGen = isCompaction ? null : worktreeGenerationOf(view, request, snapshot, liveCandidateId);
    const admittedGen = tracked?.admittedGeneration ?? currentGen;
    const genStale = !isCompaction && (admittedGen === null || currentGen === null || currentGen !== admittedGen);
    const effectiveCurrentGen = genStale ? (currentGen ?? "stale:worktree_changed") : currentGen;

    if (hasCandidate) {
      if (!observed?.candidate || !observed?.inspection) {
        if (tracked && !isCompaction) {
          const staleGen = "stale:candidate_unavailable";
          return {
            custody: {
              claims: [{ resource: tracked.target ?? worktreeTarget, holder: view.actor, state: "held",
                generation: tracked.admittedGeneration, currentGeneration: staleGen }],
              dirty: [],
            },
            relied: { checkoutGeneration: staleGen, checkoutMode: "isolated-worktree" },
          };
        }
        return {};
      }
      const childPath = snapshot.child?.worktree?.path ?? snapshot.child?.worktree?.worktreePath ?? null;
      const observedRoot = snapshot.previous?.root ?? null;
      const worktreeRoot = childPath && observedRoot
        ? (path.resolve(childPath) === path.resolve(observedRoot) ? childPath : null)
        : (childPath ?? observedRoot);
      const { effects: normalizedEffects, hasCombinedEffects } = normalizeObservedEffects(
        observed.observedEffects,
        { target: worktreeTarget, allowedRoot: worktreeRoot, requireIsolated: true },
      );
      const claims = isCompaction
        ? undefined
        : rebindOwnClaim(observed.custody?.claims, {
            actor: view.actor,
            resource: worktreeTarget,
            generation: admittedGen,
            currentGeneration: effectiveCurrentGen,
          });
      const canClearPerforms = !isCompaction && !genStale && !hasCombinedEffects;
      return {
        ...observed,
        observedEffects: normalizedEffects,
        ...(isCompaction ? {} : {
          custody: {
            ...(isObject(observed.custody) ? observed.custody : {}),
            claims,
            dirty: Array.isArray(observed.custody?.dirty) ? observed.custody.dirty : [],
          },
          ...(canClearPerforms ? { operation: { destination: null, performs: [] } } : {}),
          relied: { checkoutGeneration: effectiveCurrentGen, checkoutMode: "isolated-worktree" },
        }),
        evidence: hostEvidence,
        reliance: { candidate: true, evidence: [], proposal: null, premises: [] },
        repair: null,
      };
    }

    if (snapshot.candidate != null) return observed;
    const hasCombinedEffects = Array.isArray(observed?.observedEffects) && observed.observedEffects.length > 0;
    const canClearPerforms = !isCompaction && !genStale && !hasCombinedEffects;
    return {
      ...(isCompaction ? {} : {
        custody: {
          ...(isObject(observed?.custody) ? observed.custody : {}),
          claims: rebindOwnClaim(observed?.custody?.claims, {
            actor: view.actor,
            resource: worktreeTarget,
            generation: admittedGen,
            currentGeneration: effectiveCurrentGen,
          }),
          dirty: Array.isArray(observed?.custody?.dirty) ? observed.custody.dirty : [],
        },
        ...(canClearPerforms ? { operation: { destination: null, performs: [] } } : {}),
        relied: { checkoutGeneration: effectiveCurrentGen, checkoutMode: "isolated-worktree" },
      }),
      ...(hasCombinedEffects ? { observedEffects: observed.observedEffects } : {}),
      evidence: hostEvidence,
      reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
      repair: null,
    };
  }

  // Confined current-branch and read-write assigned-folder writes: strictly backed by
  // live host custody inspection (`connectedHost.custody`), synchronous recheck
  // (`connectedHost.custodySync`), and mediated recovery classification
  // (`connectedHost.protectedFacts`).
  if (!validWriteScope(request.writeScope)) return observed;
  if (request.assignedWorkspace != null) {
    if (request.assignedWorkspace.access !== "read-write") return observed;
  } else if (request.acknowledgedDirectBranch !== true) {
    return observed;
  }
  if (view.childId != null) {
    if (snapshot.childChecked !== true || !isObject(snapshot.child)) return observed;
    if (snapshot.child.trustedHostSelection != null || snapshot.child.accessMode === "trusted-full-host") return observed;
    if (snapshot.child.reopenedFromChildId != null) return observed;
    if (snapshot.child.targetMode !== "current-branch") return observed;
  }
  if (isCompaction) {
    if (hasCandidate || snapshot.candidate != null) return observed;
    return {
      evidence: hostEvidence,
      reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
      repair: null,
    };
  }

  if (typeof connectedHost?.custody !== "function" || snapshot.checkoutCustodyChecked !== true) return observed;
  const tracked = requestCustody?.get(request) ?? null;
  const refreshCustody = snapshot.checkoutCustody;
  let syncCustody = null;
  if (typeof connectedHost?.custodySync === "function") {
    try { syncCustody = connectedHost.custodySync(request, view); }
    catch { syncCustody = Object.freeze({ ok: false, stale: true, reason: "custody_sync_failed", custody: null, recovery: null, rivalCount: 0 }); }
  }
  const liveCustody = (!isObject(refreshCustody) || refreshCustody.ok !== true || refreshCustody.stale === true)
    ? refreshCustody
    : (isObject(syncCustody) && (syncCustody.ok !== true || syncCustody.stale === true))
      ? syncCustody
      : (isObject(syncCustody) && syncCustody.ok === true ? syncCustody : refreshCustody);

  if (!isObject(liveCustody) || liveCustody.ok !== true || liveCustody.stale === true) {
    if (tracked) {
      const staleGen = `stale:${liveCustody?.reason ?? "checkout_changed"}`;
      return {
        ...(isObject(observed) ? observed : {}),
        custody: {
          claims: [{ resource: tracked.target, holder: view.actor, state: "held",
            generation: tracked.admittedGeneration, currentGeneration: staleGen }],
          dirty: Array.isArray(observed?.custody?.dirty) ? observed.custody.dirty : [],
        },
        relied: { checkoutGeneration: staleGen, checkoutMode: tracked.checkoutMode },
      };
    }
    return observed;
  }

  const currentGen = proofGenerationOf(liveCustody.proof);
  if (currentGen === null) return observed;
  const admittedGen = tracked?.admittedGeneration ?? currentGen;
  const genStale = currentGen !== admittedGen;
  const target = liveCustody.target ?? request.projectRoot ?? liveCustody.checkoutPath;
  const checkoutMode = liveCustody.isAssignedFolder ? "assigned-folder" : "current-branch";
  const claims = rebindOwnClaim(liveCustody.custody?.claims, {
    actor: view.actor,
    resource: target,
    generation: admittedGen,
    currentGeneration: currentGen,
  });

  let protectedFacts = null;
  if (typeof connectedHost?.protectedFacts === "function") {
    try {
      protectedFacts = connectedHost.protectedFacts(request, view, {
        candidate: observed?.candidate?.id ?? null,
        policyVersion: policyVersion ?? null,
        operation: view.route,
        destination: null,
        mediated: false,
        now,
      });
    } catch { protectedFacts = null; }
  }
  const checkoutRecovery = protectedFacts?.checkoutRecovery ?? null;
  const reversible = !genStale
    && liveCustody.ok === true
    && liveCustody.stale !== true
    && liveCustody.rivalCount === 0
    && checkoutRecovery?.mediated === true
    && checkoutRecovery?.reversible === true
    && Array.isArray(checkoutRecovery.performs)
    && checkoutRecovery.performs.length === 0;

  if (hasCandidate) {
    if (!observed?.candidate || !observed?.inspection) {
      if (tracked) {
        const staleGen = "stale:candidate_unavailable";
        return {
          custody: {
            claims: [{ resource: tracked.target, holder: view.actor, state: "held",
              generation: tracked.admittedGeneration, currentGeneration: staleGen }],
            dirty: [],
          },
          relied: { checkoutGeneration: staleGen, checkoutMode },
        };
      }
      return {};
    }
    const { effects: normalizedEffects, hasCombinedEffects } = normalizeObservedEffects(
      observed.observedEffects,
      { target, allowedRoot: liveCustody.checkoutPath ?? target, requireIsolated: false },
    );
    const dirty = mergeDirtyEntries(liveCustody.custody?.dirty, observed.custody?.dirty);
    const canClearPerforms = reversible && !hasCombinedEffects;
    return {
      ...observed,
      observedEffects: normalizedEffects,
      custody: { claims, dirty },
      ...(canClearPerforms ? { operation: { destination: null, performs: [] } } : {}),
      relied: { checkoutGeneration: currentGen, checkoutMode },
      evidence: hostEvidence,
      reliance: { candidate: true, evidence: [], proposal: null, premises: [] },
      repair: null,
    };
  }

  if (snapshot.candidate != null) return observed;
  const hasCombinedEffects = Array.isArray(observed?.observedEffects) && observed.observedEffects.length > 0;
  const canClearPerforms = reversible && !hasCombinedEffects;
  return {
    custody: {
      claims,
      dirty: Array.isArray(liveCustody.custody?.dirty) ? liveCustody.custody.dirty : [],
    },
    ...(canClearPerforms ? { operation: { destination: null, performs: [] } } : {}),
    ...(hasCombinedEffects ? { observedEffects: observed.observedEffects } : {}),
    relied: { checkoutGeneration: currentGen, checkoutMode },
    evidence: hostEvidence,
    reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
    repair: null,
  };
}
// What capture is told when a check could not be made: the host carried on, and there is no
// proposed decision. No facts and no boundary are made up for it.
const CHECK_FAILED = Object.freeze({ mode: "observe", result: "allow", proceed: true, would: null, failed: true,
  primaryCode: null, codes: Object.freeze(["council_check_failed"]), reasons: Object.freeze([]) });

/** What this host cannot supply. Reported once, so an observation is not read as a full check. */
export const PRODUCTION_GAPS = Object.freeze([
  "candidate_facts_unavailable",
  "spend_ledger_not_tracked",
  "round_history_unknown",
  "attempt_state_not_durable",
]);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
// Only short machine codes leave this module. Messages can carry paths and identifiers.
const codeOf = value => typeof value === "string" && CODE.test(value) ? value : null;

/** How much the in-memory attempt store and the child references keep. */
export const PRODUCTION_BOUNDS = Object.freeze({ tasks: 128, attempts: 32, children: 1024 });
const OPEN_ATTEMPTS = new Set(["reserved", "contacted", "uncertain"]);

/**
 * The attempt store for observation: one small store per task, so that opening a task and
 * committing an event never copy the other tasks. A task's record opens when it is first seen,
 * with unknown earlier history: rounds used before this host observed it are not invented.
 *
 * It is bounded. A task that reaches `attempts` starts again once nothing in it is open, and
 * at twice that in any case. Beyond `tasks`, the least recently used task is dropped. A later
 * event for a dropped attempt is refused, which observation ignores.
 */
export function createSeededAttemptStore({ tasks = PRODUCTION_BOUNDS.tasks, attempts = PRODUCTION_BOUNDS.attempts,
  restored = [], seed = id => createRecord({ id }), changed = value => value } = {}) {
  // Least recently used first. `owners` finds an attempt without reading every task.
  const parts = new Map(), owners = new Map(), none = createAttemptStore();
  if (!Array.isArray(restored) || restored.length > tasks) throw Error("Invalid observation checkpoint");
  for (const snapshot of restored) {
    const [record] = snapshot.records;
    if (snapshot.records.length !== 1 || !record.id || parts.has(record.id) ||
        record.attempts.length > attempts * 2) throw Error("Invalid task history");
    const ids = new Set();
    for (const attempt of record.attempts) {
      if (!attempt.id || owners.has(attempt.id)) throw Error("Duplicate observed attempt");
      ids.add(attempt.id);
      owners.set(attempt.id, record.id);
    }
    parts.set(record.id, { store: createAttemptStore(snapshot), ids });
  }

  const hasOpen = (recordId, part) =>
    part.store.read({ recordId }).record.attempts.some(attempt => OPEN_ATTEMPTS.has(attempt.state));
  const drop = recordId => {
    for (const id of parts.get(recordId).ids) owners.delete(id);
    parts.delete(recordId);
  };
  // The oldest task with nothing open, and failing that the oldest.
  function evict(keep) {
    let oldest = null;
    for (const [recordId, part] of parts) {
      if (recordId === keep) continue;
      oldest ??= recordId;
      if (!hasOpen(recordId, part)) return drop(recordId);
    }
    if (oldest !== null) drop(oldest);
  }
  function open(recordId) {
    if (typeof recordId !== "string" || recordId === "") return null;
    let part = parts.get(recordId);
    if (part && part.ids.size >= attempts && (part.ids.size >= 2 * attempts || !hasOpen(recordId, part))) {
      drop(recordId);
      part = undefined;
    }
    if (part) parts.delete(recordId);
    else {
      const created = seed(recordId);
      if (!created.ok) return null;
      part = { store: createAttemptStore({ records: [created.record] }), ids: new Set() };
    }
    parts.set(recordId, part);
    if (parts.size > tasks) evict(recordId);
    return part;
  }
  const of = ref => parts.get(ref?.recordId)?.store ?? none;

  return Object.freeze({
    read: query => (open(query?.recordId)?.store ?? none).read(query),
    readCallUsage: recordId => attemptCallUsage(parts.get(recordId)?.store.snapshot(), recordId),
    // No rotation here: the revisions that were just read must still be the ones reserved against.
    reserve(query) {
      const part = parts.get(query?.recordId) ?? open(query?.recordId);
      const result = (part?.store ?? none).reserve(query);
      if (result.ok) {
        part.ids.add(result.ref.attemptId);
        owners.set(result.ref.attemptId, query.recordId);
      }
      return changed(result);
    },
    recordEvent: query => changed(of(query).recordEvent(query)),
    event: (ref, event, change) => changed(of(ref).event(ref, event, change)),
    mark(ref, change) {
      const ok = of(ref).mark(ref, change);
      // Release markers must reach durable storage before returning to the adapter.
      return changed(ok, change.marker || change.contactReleased || change.promptReleased);
    },
    recordCost(ref, total) {
      return changed(of(ref).recordCost({ reportId: digestOf(ref), total, covers: [ref], proven: true }));
    },
    attempt: ref => of(ref).attempt(ref),
    own: ref => of(ref).own(ref),
    conditions: ref => of(ref).conditions(ref),
    delivered: binding => [...parts.values()].some(part => part.store.delivered(binding)),
    stateOf(attemptId) {
      const recordId = owners.get(attemptId);
      return recordId === undefined ? undefined : parts.get(recordId).store.attempt({ recordId, attemptId }).attempt?.state;
    },
    checkpoints: () => [...parts.values()].map(part => part.store.snapshot()),
    has: id => parts.has(id),
    importHistory(id, imported) {
      const part = parts.get(id);
      if (!part || !imported?.migration) return;
      const snapshot = part.store.snapshot(), record = snapshot.records[0];
      const used = row => row.consumedOrdinals.length + (row.unresolvedUse ?? 0);
      // Host assignment summaries can be pruned. Never refund an ordinal or
      // replace a structured round with a less precise historical estimate.
      if (record.rounds.length || used(imported) <= used(record)) return;
      record.consumedOrdinals = imported.consumedOrdinals;
      record.unresolvedUse = imported.unresolvedUse;
      record.migration = imported.migration;
      record.revision++;
      part.store.hydrate(snapshot);
      changed();
    },
    snapshot() {
      const all = [...parts.values()].map(part => part.store.snapshot());
      return { records: all.flatMap(item => item.records), ledgers: all.flatMap(item => item.ledgers),
        meta: all.flatMap(item => item.meta), costs: all.flatMap(item => item.costs) };
    },
    recover() {
      const all = [...parts.values()].map(part => part.store.recover());
      return { returned: all.flatMap(item => item.returned), uncertain: all.flatMap(item => item.uncertain) };
    },
    size: () => ({ tasks: parts.size, attempts: owners.size }),
  });
}

const CALL_CHARGES_BY_STATE = new Map([
  ["reserved", ["reserved"]],
  ["contacted", ["actual"]],
  ["uncertain", ["actual", "uncertain"]],
  ["settled", ["actual", "returned"]],
]);

function attemptCallUsage(snapshot, recordId) {
  const record = snapshot?.records[0];
  if (!record || record.id !== recordId || !Array.isArray(record.attempts) || !record.attempts.length) return null;
  const counts = { actual: 0, reserved: 0, uncertain: 0 };
  const ledgers = new Map(snapshot.ledgers.map(ledger => [ledger.id, ledger]));
  const seen = new Set();
  for (const attempt of record.attempts) {
    const charge = attempt?.cost?.call;
    if (typeof attempt?.id !== "string" || !attempt.id.trim() || seen.has(attempt.id) ||
        !CALL_CHARGES_BY_STATE.get(attempt.state)?.includes(charge) || !Array.isArray(attempt.ledgers)) return null;
    seen.add(attempt.id);
    const attached = [...new Set(attempt.ledgers)].map(id => ledgers.get(id));
    if (attached.some(ledger => !ledger || (ledger.unit !== "calls" && ledger.unit !== "spend") ||
      Object.keys(counts).some(key => !Number.isSafeInteger(ledger[key]) || ledger[key] < 0))) return null;
    if (charge === "returned") continue;
    const bounds = attached.filter(ledger => ledger.unit === "calls");
    if (bounds.some(ledger => ledger[charge] === 0)) return null;
    // An attempt's charge counts once, whether it has zero or several bounds.
    // The snapshot is a copy, so checking bound totals does not change accounting.
    for (const ledger of bounds) ledger[charge]--;
    counts[charge]++;
  }
  return Object.freeze({
    presence: "none", callsActual: counts.actual, callsReserved: counts.reserved, callsUncertain: counts.uncertain,
  });
}

function reportableDutyEvaluation(answer, { boundary, candidate = null, contractId, requireCandidate = true }) {
  if (answer?.failed === true || answer?.result === "not_evaluable" ||
      answer?.advisory !== false || answer.simulated !== false || answer.boundary !== boundary ||
      (requireCandidate && (typeof candidate !== "string" || !candidate.trim() || answer.candidate !== candidate)) ||
      typeof contractId !== "string" || !contractId || answer.contractId !== contractId ||
      !Array.isArray(answer.duties)) return null;
  const duties = [];
  for (const duty of answer.duties) {
    if (duty?.status === "unclassified") {
      duties.push(Object.freeze({ status: "unclassified" }));
    } else if (duty?.status === "due") {
      if (typeof duty.subObligation !== "string" || !/^[A-Z]\d{2}\.[a-z]$/u.test(duty.subObligation)) return null;
      duties.push(Object.freeze({
        subObligation: duty.subObligation,
        status: "due",
        origin: typeof duty.origin === "string" && duty.origin.startsWith("overlay:") ? "overlay:applied" : "baseline",
        resolution: typeof duty.resolution === "string" && /^[a-z_]{1,32}$/u.test(duty.resolution) ? duty.resolution : "due",
      }));
    }
  }
  return Object.freeze({ boundary, contractId, advisory: false, simulated: false, duties: Object.freeze(duties) });
}

// The host supplies task history, verified workspace baselines and adapter
// receipts. Neither renderer declarations nor prompt text are evidence.
function deliveryOf(result, failed = false) {
  if (result?.notDispatched === true || isPreWritePromptRefusal(result)) return "not_dispatched";
  if (failed || result?.ok === false || ["BLOCKED", "FAILED"].includes(result?.terminalSummary?.outcome))
    return "uncertain";
  return result?.turnComplete === true ? "confirmed" : "uncertain";
}

export function createObservationAccounting(history, gap, onSubmission = () => {}) {
  let stored, durable = Boolean(history), reader, pending = false, flushed = false;
  const seeds = new Map(), candidates = new Map(), inspecting = new Set(), versions = new Map();
  const checked = new Map(), inspections = new WeakMap(), refs = new WeakMap();
  const sessionCosts = new Map();
  const usage = new Map(), reports = new WeakMap(), reported = new Set();
  function missing(code) {
    if (!reported.has(code)) { reported.add(code); gap(code); }
  }
  const unavailable = () => { durable = false; missing("attempt_state_not_durable"); };
  let store;
  function persist() {
    if (!durable) return;
    try { history.save({ parts: store.checkpoints(), usage: [...usage], sessionCosts: [...sessionCosts] }); }
    catch { unavailable(); }
  }
  function changed(value, immediate = false) {
    if (immediate) {
      pending = false;
      persist();
      return value;
    }
    if (durable && !pending) {
      pending = true;
      setImmediate(() => { if (pending) { pending = false; persist(); } });
    }
    return value;
  }
  const seed = id => {
    const entry = seeds.get(id);
    seeds.delete(id);
    return entry ?? createRecord({ id });
  };
  try {
    stored = history?.read();
    if (stored != null) {
      if (!Array.isArray(stored.parts) || !Array.isArray(stored.usage) || stored.usage.length > 5000)
        throw Error("Invalid observation accounting");
      if (stored.sessionCosts !== undefined) {
        if (!Array.isArray(stored.sessionCosts) || stored.sessionCosts.length > 5000) throw Error("Invalid session costs");
        for (const [key, cost] of stored.sessionCosts) sessionCosts.set(key, cost);
      }
      for (const [key, entry] of stored.usage) {
        // Older checkpoint rows may include a whole-session cost as a single turn.
        if (entry.scope !== "turn") { entry.usd = null; entry.source = null; }
        if (entry.status === "pending") entry.status = "uncertain";
        usage.set(key, entry);
      }
    }
    store = createSeededAttemptStore({ restored: stored?.parts, seed, changed });
    if (stored) {
      const recovery = store.recover();
      if (recovery.uncertain.length) missing("attempt_recovery_uncertain");
      persist();
    }
  } catch {
    unavailable();
    usage.clear();
    sessionCosts.clear();
    store = createSeededAttemptStore({ seed });
  }

  // Only an empty authoritative task history establishes a fresh decision.
  // Never count follow-ups, retry IDs, or an arbitrary phase label as rounds.
  async function refresh(view) {
    const id = view.parentTaskId;
    if (!store.has(id) || !checked.has(id) || checked.get(id) !== view.intent) {
      let children;
      try { children = await reader?.history?.(id); } catch { /* unknown */ }
      let imported = createRecord({ id });
      if (Array.isArray(children)) {
        if (!children.length && !view.childId) imported = createRecord({ id, newDecision: true });
        else {
          // Store.list returns assignment summaries, never transcripts. Code
          // reviews are not critique rounds. Do not group replies by phase.
          const assessments = new Set();
          let incomplete = false;
          for (const child of children) {
            if (!Array.isArray(child?.councilAssignments)) { incomplete = true; continue; }
            for (const row of child.councilAssignments) {
              if (row.role !== "critic") continue;
              if (row.state === "reply-ready" && row.replyMessageId)
                assessments.add(digestOf([child.childId, row.replyMessageId]));
              else incomplete = true;
            }
          }
          if (!incomplete && assessments.size) imported = migrateRecord({ id, evidence: {
            rounds: [], ungroupedAssessments: assessments.size
          } });
        }
      }
      if (store.has(id)) store.importHistory(id, imported.record);
      else {
        if (seeds.size >= PRODUCTION_BOUNDS.tasks) seeds.delete(seeds.keys().next().value);
        seeds.set(id, imported);
      }
      if (Array.isArray(children)) {
        if (checked.size >= PRODUCTION_BOUNDS.tasks) checked.delete(checked.keys().next().value);
        checked.set(id, view.intent);
      } else missing("round_history_unknown");
    }
    if (store.read({ recordId: id }).record?.unresolvedUse !== 0)
      missing("round_history_unknown");
    const previous = candidates.get(view.childId);
    if (!previous) return {};
    // A checkout may have changed since the completed turn, even in an idle session.
    const fresh = await measure(previous);
    if (candidates.get(view.childId) !== previous || !fresh?.candidate) {
      missing("candidate_facts_unavailable");
      return {};
    }
    return { candidate: fresh, previous };
  }

  // No budget is silently imposed. Account actual calls separately from
  // reported and estimated USD. Missing cost and ambiguous delivery stay unknown.
  function reconcileRow(row, total) {
    if (row.usd === null) return;
    if (!total) { row.additive = true; return; }
    const at = Date.parse(row.observedAt);
    // Later turn measurements are outside this snapshot. Without a clock
    // we cannot tell whether an amount was already included.
    row.additive = Number.isFinite(at) ? at > total.at : null;
  }
  function accountCost(request, result) {
    const entry = reports.get(request);
    if (flushed || entry?.status !== "confirmed") return;
    if (!Number.isFinite(result?.usageUsd) || result.usageUsd < 0 ||
        !["estimated", "provider-reported"].includes(result.usageSource)) return;
    // ACP usage updates and artifacts can describe a whole retained session.
    // Keep a single timestamped total per session, never a sum of those snapshots.
    if (result.usageScope === "session" || result.usageObservation?.update?.cost) {
      const key = entry.session;
      const prior = sessionCosts.get(key);
      const at = Date.parse(result.usageObservedAt);
      if (!key || !Number.isFinite(at)) return missing("spend_ledger_not_tracked");
      if (prior && (prior.at > at || (prior.source === "provider-reported" && result.usageSource !== prior.source))) return;
      if (prior?.source === result.usageSource && result.usageUsd < prior.usd)
        return missing("spend_ledger_not_tracked");
      const total = { at, usd: result.usageUsd, source: result.usageSource, scope: "session" };
      entry.sessionObservedAt = at;
      sessionCosts.set(key, total);
      for (const row of usage.values()) if (row.session === key) reconcileRow(row, total);
      changed();
      return;
    }
    if (entry.source === "provider-reported" && result.usageSource !== entry.source) return;
    if (entry.source === "provider-reported" && entry.usd !== result.usageUsd)
      return missing("spend_ledger_not_tracked");
    entry.usd = result.usageUsd;
    delete entry.observedAt;
    entry.source = result.usageSource;
    if (typeof result.usageObservedAt === "string" && Number.isFinite(Date.parse(result.usageObservedAt)))
      entry.observedAt = new Date(result.usageObservedAt).toISOString();
    reconcileRow(entry, sessionCosts.get(entry.session));
    const ref = refs.get(request);
    const total = spendUnits(entry);
    if (ref && total !== undefined && store.attempt(ref).attempt?.cost.spend.status !== "actual") {
      if (!store.recordCost(ref, total).ok) missing("spend_ledger_not_tracked");
    }
    changed();
  }
  // The attempt ledger uses integral micro-USD. Estimates remain observations.
  function spendUnits(entry) {
    if (entry?.status !== "confirmed" || entry.source !== "provider-reported") return undefined;
    const amount = Math.round(entry.usd * 1e6);
    return Number.isSafeInteger(amount) && amount / 1e6 === entry.usd ? amount : undefined;
  }
  function start(request, operation, workspace) {
    const child = workspace?.childId;
    const version = Symbol();
    const key = digestOf([request.parentTaskId, request.intentId ?? request.originTurnId, child,
      request.intentId ? null : usage.size]);
    if (usage.has(key)) return;
    if (child) {
      candidates.delete(child);
      versions.delete(child);
      if (versions.size >= PRODUCTION_BOUNDS.children) versions.delete(versions.keys().next().value);
      versions.set(child, version);
    }
    if (usage.size >= 5000) { missing("spend_ledger_not_tracked"); return; }
    const session = workspace?.sessionId ? digestOf([request.agentKind ?? null, workspace.sessionId]) : null;
    const entry = { task: digestOf(request.parentTaskId), session, scope: "turn", additive: false,
      status: "pending", usd: null, source: null };
    reports.set(request, entry);
    usage.set(key, entry);
    pending = false;
    persist();
    function settle(result, failed) {
      if (flushed) return;
      entry.status = deliveryOf(result, failed);
      if (entry.status !== "not_dispatched") accountCost(request, result);
      changed();
      if (entry.status === "confirmed" && versions.get(child) === version) {
        const inspection = inspect(request, workspace, version, entry).catch(() => missing("candidate_facts_unavailable"));
        inspections.set(request, inspection);
        inspecting.add(inspection);
        inspection.finally(() => inspecting.delete(inspection));
      }
    }
    Promise.resolve(operation).then(result => settle(result, false), error => settle(error, true))
      .catch(() => missing("spend_ledger_not_tracked"));
  }

  function measure({ root, child, kind, baseline, scope }) {
    return observeCandidate({ root, subject: child, resource: root, kind }, baseline,
      { stage: "submission", scope, baselineCapturedBeforeAdmission: false });
  }

  async function inspect(request, workspace, version, entry) {
    if (!request.writeScope || request.targetMode === "read-only") return;
    const child = workspace?.childId;
    if (!workspace?.root || !child || !request.stagedBaseline) return missing("candidate_facts_unavailable");
    const input = { root: workspace.root, child, baseline: request.stagedBaseline, scope: request.writeScope.prefixes,
      kind: request.targetMode === "isolated-worktree" ? "isolated" : "shared" };
    const observation = await measure(input);
    if (versions.get(child) !== version) return missing("candidate_facts_unavailable");
    if (!observation.candidate) return missing("candidate_facts_unavailable");
    if (candidates.size >= PRODUCTION_BOUNDS.children) candidates.delete(candidates.keys().next().value);
    candidates.set(child, input);
    entry.submission = { candidate: digestOf(observation.candidate), digest: observation.digest,
      coverage: observation.coverage };
    changed(null, true);
    onSubmission(request, observation.coverage);
    return { state: "observed", ...entry.submission };
  }
  return {
    store, start, refresh, accountCost,
    result(view, _summary, request) {
      const entry = reports.get(request);
      if (!entry || !view.attemptId) return {};
      refs.set(request, { recordId: view.parentTaskId, attemptId: view.attemptId });
      entry.attempt = digestOf(view.attemptId);
      changed();
      return { spend: spendUnits(entry) };
    },
    observed: ({ request }) => inspections.get(request),
    connect(host) { reader = host; return durable; },
    hasCandidate: childId => candidates.has(childId),
    facts(view, snapshot) {
      return snapshot?.candidate && snapshot.previous === candidates.get(view.childId)
        ? mergeHostFacts({}, snapshot.candidate) : {};
    },
    async flush() {
      flushed = true;
      pending = false;
      for (const entry of usage.values()) {
        if (entry.status === "pending") entry.status = "uncertain";
        if (entry.additive === null) missing("spend_ledger_not_tracked");
        if (entry.status !== "not_dispatched" && entry.usd === null &&
            !(entry.sessionObservedAt != null && sessionCosts.has(entry.session))) missing("spend_ledger_not_tracked");
      }
      await Promise.allSettled([...inspecting]);
      persist();
    }
  };
}

/** How one provider turn ended, from the adapter's fulfilled answer. */
function turnOutcome(result) {
  if (deliveryOf(result) === "not_dispatched") return "not_dispatched";
  const terminal = result?.terminalSummary?.outcome;
  if (result?.cancelled === true || terminal === "CANCELLED") return "cancelled";
  if (result?.ok === false || terminal === "FAILED" || terminal === "BLOCKED") return "failed";
  return result?.turnComplete === true ? "completed" : "incomplete";
}

/** How one host answer to a send ended. `accepted` means the turn is still running. */
function sendOutcome(result, state, noContact) {
  if (result?.ok === true) return state.pending ? "accepted" : "returned";
  if (result?.delivery === "uncertain") return "uncertain";
  if (result?.delivery === "not-dispatched" || noContact) return "not_dispatched";
  if (result) return "failed";
  return state.contacted ? "uncertain" : "failed";
}

/**
 * Returns routes for the host factory's `councilRoutes` option, or null when there is no
 * council. The routes are wired whatever the owner's mode is, so a first enablement takes
 * effect without a restart. The mode is read for every decision, so a fallback to observe
 * or off applies to the next send without a restart too. Under `observe` the answers are
 * recorded and dropped; under `enforce` the same answers reach the host, which then holds
 * the send instead of dispatching it. While the mode is off nothing is checked and nothing
 * is recorded.
 */
export function createProductionCouncilRoutes(council, { now = Date.now, flushDeadlineMs = FLUSH_DEADLINE_MS } = {}) {
  if (!council) return null;
  // The owner's live mode. A production council answers with the mode in force right now.
  const modeOf = () => {
    const value = typeof council.mode === "function" ? council.mode() : createPolicySnapshot({ activation: council.activation }).mode;
    return value === "enforce" ? "enforce" : value === "observe" ? "observe" : "off";
  };
  // A fault in the decision path holds the send while the mode enforces. A fault in the
  // telemetry path never decides: it is recorded, not obeyed.
  const heldByFault = route => Object.freeze({
    ok: false,
    error: "Council admission held this request (council_check_failed). The message was not sent.",
    code: "council_admission_held",
    delivery: "not-dispatched",
    council: Object.freeze({ route: route ?? null, boundary: null, mode: "enforce", result: "hold",
      primaryCode: "council_check_failed", codes: Object.freeze(["council_check_failed"]),
      reasons: Object.freeze(["council_check_failed"]), basis: null, releasePath: null,
      unaffectedWork: null, alternative: null, missingVersion: null }),
  });

  const record = event => {
    // Nothing is recorded while the owner's mode is off.
    if (modeOf() === "off") return;
    try { Promise.resolve(council.recordEvent?.(event)).catch(() => {}); } catch { /* evidence is best effort */ }
  };
  const hostEvent = (stage, outcome, reason) => record({ route: "host", stage, outcome, reason, request: null, child: null });

  // The Phase 6 capture, present only when the owner's protocol asks for it. It is told what
  // happened and never asked, so nothing it returns, throws or rejects with is used.
  const capture = typeof council.capture?.decided === "function" ? council.capture : null;
  const offer = (name, ...args) => {
    if (modeOf() === "off") return;
    try { Promise.resolve(capture?.[name]?.(...args)).catch(() => {}); } catch { /* capture is best effort */ }
  };

  // Sends whose latest admission step failed inside the routes.
  const faulted = new WeakSet();
  // Request-scoped host binding across async refresh/sync capture hooks without mutating
  // frozen requests or leaking state between concurrent sends.
  const activeRequest = new AsyncLocalStorage();
  const withRequest = (request, work) => activeRequest.run(request, work);
  // Per-request initial verified custody generation (never overwritten once admitted).
  const requestCustody = new WeakMap();
  // The authority a send was admitted under, by revision. A protected act compares it with the
  // authority read live at the decision, so a grant that was replaced or revoked in between is
  // stale and never read from anything the caller declares.
  const authorityRevisions = new WeakMap();
  let authorityCounter = 0;
  const authorityRevisionOf = source => {
    if (isObject(source) || typeof source === "function") {
      if (!authorityRevisions.has(source)) authorityRevisions.set(source, authorityCounter += 1);
      return authorityRevisions.get(source);
    }
    return typeof source === "string" && source.trim() ? source : null;
  };
  const admittedAuthority = new WeakMap();
  // The repair the host proved for an EP10 contact, read at its admission.
  const requestRepair = new WeakMap();
  let connectedHost = null;
  const dutyReports = new Map();
  const reportingRevisionOf = authority => {
    const revision = authority.revision ?? authority.source?.revision ?? null;
    if (revision === null || (Number.isSafeInteger(revision) && revision >= 0) ||
        (typeof revision === "string" && revision.trim())) return revision;
    return undefined;
  };
  function currentDutyReport(conversationId) {
    const saved = dutyReports.get(conversationId);
    if (!saved) return null;
    try {
      const current = connectedHost?.authority?.(conversationId);
      if (modeOf() !== "off" && current?.state === "live" && current.source === saved.source &&
          reportingRevisionOf(current) === saved.revision && current.control?.enabled === true &&
          current.control.paused !== true && current.control.generation === saved.controlGeneration) {
        return saved.evaluation;
      }
    } catch { /* unknown authority */ }
    dutyReports.delete(conversationId);
    return null;
  }
  function recordDispatchDutyReport(decision) {
    if (modeOf() === "off" || connectedHost === null || !isObject(decision)) return;
    if (decision.request?.actor !== "codex") return;
    const task = decision.view?.parentTaskId;
    if (typeof task !== "string" || !task.trim()) return;
    let currentAuth = null;
    try { currentAuth = typeof connectedHost.authority === "function" ? connectedHost.authority(task) : null; }
    catch { currentAuth = null; }
    if (currentAuth?.state !== "live" || currentAuth.source == null) {
      dutyReports.delete(task);
      return;
    }
    const saved = dutyReports.get(task);
    const facts = isObject(decision.facts) ? decision.facts : null;
    const answer = isObject(decision.answer) ? decision.answer : null;
    const trusted = isObject(facts?.trusted) ? facts.trusted : null;
    const revision = reportingRevisionOf(currentAuth);
    const controlValid = currentAuth.control?.enabled === true &&
      Number.isSafeInteger(currentAuth.control.generation) &&
      currentAuth.control.paused !== true;
    const covered = Array.isArray(trusted?.authority?.grants) &&
      trusted.authority.grants.some(grant => Array.isArray(grant?.effects) && grant.effects.length > 0);
    const controlBlocked = Array.isArray(facts?.findings) && facts.findings.some(item =>
      item?.reason === "acp_off_or_route_paused" || item?.reason === "control_state_unknown");
    const factsCurrent = trusted?.authority?.state === "live" && covered && !controlBlocked;
    if (!controlValid || (facts !== null && !factsCurrent) || answer?.failed === true) {
      if (saved && saved.source === currentAuth.source) dutyReports.delete(task);
      return;
    }
    const boundary = facts?.boundary;
    const contractId = facts?.policy?.contract?.contractId;
    const evaluation = revision !== undefined && DISPATCH_DUTY_BOUNDARIES.has(boundary) &&
      typeof contractId === "string" && contractId !== ""
      ? reportableDutyEvaluation(answer?.evaluation, { boundary, contractId, requireCandidate: false })
      : null;
    if (!evaluation) return;
    if (saved && saved.source === currentAuth.source && saved.revision === revision &&
        saved.controlGeneration === currentAuth.control.generation &&
        PROTECTED_BOUNDARIES.has(saved.evaluation?.boundary)) {
      return;
    }
    if (dutyReports.size >= PRODUCTION_BOUNDS.tasks) dutyReports.delete(dutyReports.keys().next().value);
    dutyReports.set(task, {
      source: currentAuth.source,
      revision,
      controlGeneration: currentAuth.control.generation,
      evaluation,
    });
  }
  // The evaluator's snapshot (contract, policy, overlays, modes), built as the ordinary
  // admission builds it: the activation's snapshot merged with the resolved effective policy.
  // The resolved policy alone carries no contract or modes, so it can never decide a protected
  // act. Any fault leaves no snapshot, and the act then holds.
  const evaluationSnapshotOf = request => {
    try {
      let found;
      try { found = typeof council.lookup === "function" ? council.lookup(request) : undefined; } catch { /* unavailable, never none */ }
      const base = createPolicySnapshot({ activation: council.activation, lookup: found });
      if (typeof council.policyProvider !== "function") return base;
      let effective = null;
      try { effective = council.policyProvider(request) ?? null; } catch { effective = null; }
      return effective ? mergePolicySnapshotIntoBase(base, effective) : mergePolicySnapshotIntoBase(base, null, { providerError: true });
    } catch { return null; }
  };
  const policySnapshotOf = request => {
    try {
      return typeof council.policyProvider === "function"
        ? council.policyProvider(request)
        : createPolicySnapshot({ activation: council.activation });
    } catch { return null; }
  };

  // A host without a history writer reports the four gaps at connect.
  // Avoid emitting them again during shutdown or after a late reply.
  const accounting = createObservationAccounting(council.history, reason => {
    if (council.history || !PRODUCTION_GAPS.includes(reason)) hostEvent("gap", "unavailable", reason);
  }, (request, coverage) => emit(stateOf(request), request, "submission", "observed", codeOf(coverage)));
  const inner = createCouncilRoutes({
    activation: council.activation,
    lookup: request => council.lookup(request),
    policyProvider: typeof council.policyProvider === "function" ? request => council.policyProvider(request) : null,
    onObservation: observation => { Promise.resolve(council.onObservation?.(observation)).catch(() => {}); },
    store: accounting.store,
    hooks: {
      async refresh(view) {
        const snapshot = await accounting.refresh(view);
        const request = activeRequest.getStore();
        let child = null, childChecked = false;
        if (view?.childId == null) childChecked = true;
        else if (typeof connectedHost?.child === "function") {
          try {
            const found = await connectedHost.child(view.childId);
            if (isObject(found)) { child = found; childChecked = true; }
          } catch { /* unreadable child stays unclassified */ }
        }
        const quiet = (view?.route === "EP09" && view?.purpose === "compaction") || request?.resumeWithoutPrompt === true;
        let checkoutCustody = null, checkoutCustodyChecked = false;
        if (!quiet && isObject(request) && view?.targetMode === "current-branch" && request.targetMode === "current-branch"
            && typeof connectedHost?.custody === "function") {
          try {
            const inspected = await connectedHost.custody(request, view);
            if (isObject(inspected)) { checkoutCustody = inspected; checkoutCustodyChecked = true; }
          } catch {
            checkoutCustody = Object.freeze({ ok: false, stale: true, reason: "custody_refresh_failed",
              custody: null, recovery: null, rivalCount: 0 });
            checkoutCustodyChecked = true;
          }
          if (checkoutCustody?.ok === true && checkoutCustody.stale !== true && !requestCustody.has(request)) {
            const gen = proofGenerationOf(checkoutCustody.proof);
            if (gen !== null) {
              requestCustody.set(request, Object.freeze({
                admittedGeneration: gen,
                target: checkoutCustody.target ?? request.projectRoot ?? checkoutCustody.checkoutPath,
                checkoutMode: checkoutCustody.isAssignedFolder ? "assigned-folder" : "current-branch",
                checkoutPath: checkoutCustody.checkoutPath ?? null,
              }));
            }
          }
        } else if (!quiet && isObject(request) && view?.targetMode === "isolated-worktree" && request.targetMode === "isolated-worktree"
            && !requestCustody.has(request)) {
          const gen = worktreeGenerationOf(view, request, { ...snapshot, child, childChecked }, snapshot?.candidate?.candidate?.id ?? null);
          if (gen !== null) {
            requestCustody.set(request, Object.freeze({
              admittedGeneration: gen,
              target: `worktree/${view.actor}`,
              checkoutMode: "isolated-worktree",
              checkoutPath: child?.worktree?.path ?? child?.worktree?.worktreePath ?? snapshot?.previous?.root ?? null,
            }));
          }
        }
        // The host's own readings, kept separate so an unreadable one stays unknown. Only an
        // array is evidence (empty is known none), and only an ok-and-known ledger is a repair.
        let hostEvidence, hostRepair;
        if (isObject(request) && typeof connectedHost?.evidence === "function") {
          try {
            const found = connectedHost.evidence(request, view);
            if (Array.isArray(found)) hostEvidence = found;
          } catch { /* unreadable evidence stays unknown */ }
        }
        if (isObject(request) && (view?.route === "EP10" || request.workspaceRepairContact === true)
            && typeof connectedHost?.repairLedger === "function") {
          try {
            const found = await connectedHost.repairLedger(request, view);
            if (isObject(found) && found.ok === true && found.known === true && isObject(found.repair)) {
              hostRepair = found.repair;
              requestRepair.set(request, found.repair);
            }
          } catch { /* an unreadable ledger leaves the repair unknown */ }
        }
        // The host's re-reading of a pinned code-reviewer's source. Only a clean, pinned answer is
        // kept; a refusal, a throw or anything else leaves the pin unread, so the hold stands.
        let hostSourcePin;
        if (isObject(request) && view?.role === "code-reviewer" && view?.route === "EP01"
            && typeof connectedHost?.sourcePin === "function") {
          try {
            const found = await connectedHost.sourcePin(request, view);
            if (isObject(found) && found.clean === true && typeof found.commit === "string") hostSourcePin = found;
          } catch { /* an unreadable pin stays unknown */ }
        }
        if (isObject(request) && !admittedAuthority.has(request) && typeof connectedHost?.state === "function") {
          // The first admission is the baseline, whether or not it carried a revision. An
          // authority that was revisionless or unreadable then stays without one, so the act
          // holds as not rechecked and a revision that appears later cannot stand in for it.
          let revision = null;
          try {
            revision = authorityRevisionOf(connectedHost.state(request, { queued: view?.route === "EP07" })?.authority?.source);
          } catch { revision = null; }
          admittedAuthority.set(request, revision);
        }
        return { ...snapshot, child, childChecked, request, checkoutCustody, checkoutCustodyChecked, hostEvidence, hostRepair, hostSourcePin };
      },
      facts(view, snapshot) {
        const request = activeRequest.getStore();
        const observed = accounting.facts(view, snapshot);
        const policy = policySnapshotOf(request);
        return classifyTrustedDispatchFacts(view, request, snapshot, {
          connected: connectedHost !== null,
          connectedHost,
          hasCandidate: view?.childId != null && accounting.hasCandidate(view.childId),
          observed,
          requestCustody,
          policyVersion: policy?.policy?.version ?? null,
          now: now(),
        });
      },
      delivery: deliveryOf, result: accounting.result, observed: accounting.observed,
      lifecycle: () => ({ ledgerIds: [] }), fault: request => faulted.add(request),
      decided: decision => {
        quietly(() => recordDispatchDutyReport(decision));
        if (capture) decide(decision);
      } },
    phase4: null,
    now,
  });

  // This module keeps its per-send state privately, so a frozen request is still recorded.
  const sends = new WeakMap(), children = new Map(), running = new Set();
  // Adds the host's measured brief binding to the decisions made after it was read.
  const bound = decision => {
    const binding = sends.get(decision.request)?.binding;
    return binding ? { ...decision, binding } : decision;
  };
  // A new role launch is admitted before the host can read its brief. Those decisions wait here
  // until it has, or until the send goes on or ends without one, and are then told unbound.
  const awaiting = new Map();
  const release = request => {
    const held = awaiting.get(request);
    if (held === undefined) return;
    awaiting.delete(request);
    for (const decision of held) offer("decided", bound(decision));
  };
  // Read only to decide when to tell a decision. The binding itself comes from `briefed`.
  const expectsBrief = request => request?.childId == null && request?.resumeChildId == null &&
    request?.reopenChildId == null && Boolean(request?.transfer?.role ?? request?.councilAssignment?.role);
  const decide = decision => {
    const { request, stage } = decision;
    if (stage === "admission" && !sends.get(request)?.binding && (awaiting.has(request) || expectsBrief(request))) {
      const held = awaiting.get(request) ?? [];
      held.push(decision);
      awaiting.set(request, held);
      if (awaiting.size > PRODUCTION_BOUNDS.children) release(awaiting.keys().next().value);
      return;
    }
    release(request);
    offer("decided", bound(decision));
  };

  // One frozen, empty object per child, so evidence can tell children apart without seeing an id.
  function childReference(request) {
    const id = request?.childId ?? request?.resumeChildId ?? request?.resolvedChildId ?? request?.reservedChildId ?? null;
    if (typeof id !== "string" || id === "") return null;
    const reference = children.get(id) ?? Object.freeze({});
    children.delete(id);
    children.set(id, reference);
    if (children.size > PRODUCTION_BOUNDS.children) children.delete(children.keys().next().value);
    return reference;
  }

  // Runs one admission step. Its answer is dropped, so a refusal or a fault changes nothing.
  // Returns whether the step ran, as a promise when the step is asynchronous.
  const observe = work => {
    try {
      const value = work();
      return typeof value?.then === "function" ? value.then(() => true, () => false) : true;
    } catch { return false; }
  };
  // The same step, keeping its answer. A fault stays a fault for the observation, and the
  // routes answer a failed check with a refusal of their own.
  const attempt = work => {
    try {
      const value = work();
      return typeof value?.then === "function"
        ? value.then(result => ({ ok: true, value: result }), () => ({ ok: false, value: null }))
        : { ok: true, value };
    } catch { return { ok: false, value: null }; }
  };
  // Bookkeeping around a step is part of the observation, so it cannot throw into the host either.
  const quietly = work => { try { work(); } catch { /* never affects the host */ } return null; };

  const begin = (request, route) => ({ route: route ?? routeOf(request),
    contacted: false, prompted: false, steered: false, pending: false, finished: false });
  const remember = (request, state) => {
    sends.set(request, state);
    return state;
  };
  const stateOf = request => sends.get(request) ?? remember(request, begin(request));
  const emit = (state, request, stage, outcome, reason = null) =>
    record({ route: state.route, stage, outcome, reason, request, child: childReference(request) });
  // A send ends once. Capture is told that once, and not at all while the send is still running.
  const conclude = (state, request, stage, outcome, reason = null) => {
    if (capture === null || state.concluded) return;
    state.concluded = true;
    release(request);
    offer("settled", request, { route: state.route, stage, outcome, reason, child: childReference(request) });
  };

  const unchecked = (request, stage, site) => {
    if (capture === null) return;
    const route = sends.get(request)?.route ?? routeOf(request);
    decide({ request, view: Object.freeze({ route }), facts: null, answer: CHECK_FAILED, route, stage, site });
  };
  // One check of an attempt. The routes answer a failed check like a passed one, so it is told
  // apart here. The answer is kept, so an enforcing host can act on it, and a fault is
  // reported as a fault instead of an answer.
  const checked = (request, stage, site, work) => {
    quietly(() => faulted.delete(request));
    const settleFault = completed => quietly(() => { if (!completed || faulted.has(request)) unchecked(request, stage, site); });
    const completed = attempt(work);
    const settle = result => { settleFault(result.ok); return result; };
    return typeof completed?.then === "function" ? completed.then(settle) : settle(completed);
  };

  // One evaluation before any contact: admission, a queue claim or a transfer check. The mode
  // is read before the work, so the answer belongs to the mode in force when the decision was
  // made and does not change when the owner changes the mode afterwards.
  async function evaluated(request, route, stage, work) {
    const mode = modeOf();
    if (mode === "off") return null;
    let state = null;
    quietly(() => {
      const held = sends.get(request);
      // Only a queued message is claimed, so the send that queued it has ended.
      if (stage === "queue_claim" && held && held.route !== "EP07" && !held.contacted)
        conclude(held, request, "queue", "queued");
      // The host admits the same send twice. Both passes are one admission.
      const again = stage === "admission" && held?.stage === stage && held.route === (route ?? routeOf(request)) &&
        !held.contacted && !held.finished;
      if (!again) release(request);
      state = again ? held : remember(request, Object.assign(begin(request, route), { stage }));
    });
    quietly(() => faulted.delete(request));
    const { ok, value } = await attempt(work);
    if (state === null) return null;
    const ran = ok && !faulted.has(request);
    quietly(() => {
      if (!ran) unchecked(request, stage, stage);
      if (state.recorded) return;
      state.recorded = true;
      emit(state, request, stage, ran ? "observed" : "failed", ran ? null : "observation_failed");
    });
    // An enforcing host acts on the answer. A fault in the decision path holds the send
    // instead of letting it through. An observing one only records the answer.
    if (mode !== "enforce") return null;
    if (!ok) return heldByFault(route ?? routeOf(request));
    return value ?? null;
  }

  return Object.freeze({
    /** Read by the host where building a call's arguments could itself throw. */
    get observeOnly() { return modeOf() !== "enforce"; },
    get mode() { return modeOf(); },
    // The host service has already authorized this conversation. Reading it
    // never opens a task in the attempt store or re-evaluates a protected act.
    readCouncilReporting(conversationId) {
      const knownTask = connectedHost !== null && typeof conversationId === "string" && conversationId.trim() !== "";
      return Object.freeze({
        dutyEvaluation: knownTask ? currentDutyReport(conversationId) : null,
        operationalUsage: knownTask ? accounting.store.readCallUsage(conversationId) : null,
      });
    },
    usageObserved: (request, report) => quietly(() => {
      if (modeOf() === "off") return;
      accounting.accountCost(request, report);
    }),
    bindSendIntentRetractor: () => false,
    nestedCompaction(request, parentRequest) {
      if (modeOf() === "off") return null;
      observe(() => inner.nestedCompaction(request, parentRequest));
      return null;
    },

    connect(reader) {
      if (reader !== connectedHost) dutyReports.clear();
      connectedHost = isObject(reader) ? reader : null;
      const ran = observe(() => inner.connect(reader));
      const durable = accounting.connect(reader);
      hostEvent("recovery", ran && durable ? "observed" : "failed", durable ? null : "attempt_state_not_durable");
      if (!durable) for (const gap of PRODUCTION_GAPS) hostEvent("gap", "unavailable", gap);
      for (const effect of UNMEDIATED) hostEvent("gap", "unavailable", `unmediated:${effect}`);
    },

    admit: (request, route) => evaluated(request, route, "admission", () => withRequest(request, () => inner.admit(request, route))),
    check: (request, route) => evaluated(request, route, "transfer_check", () => withRequest(request, () => inner.check(request, route))),
    claim: request => evaluated(request, "EP07", "queue_claim", () => withRequest(request, () => inner.claim(request))),

    /**
     * Host-mediated protected-act boundary (P01..P04 at B08/B09/B10/B11).
     * Never trusts caller or request payloads for mediated status, assessments,
     * ownerDecisions, or dismissals; reads them exclusively from connectedHost.protectedFacts.
     */
    evaluateProtectedAct(request, {
      boundary = "B10",
      mediated = false,
      candidate = null,
      policyVersion = null,
      operation = null,
      destination = null,
      effects = [],
      grantedEffects = [],
      performs = [],
      target = null,
      output = null,
      consequence = null,
      recordSupport = true,
      reliance = null,
      inspection = null,
      custody = null,
      declared = {},
    } = {}) {
      const mode = modeOf();
      if (mode === "off") {
        return Object.freeze({ mode: "off", boundary, mediated: false, result: "allow", proceed: true,
          would: null, primaryCode: null, codes: Object.freeze([]), notices: Object.freeze([]) });
      }
      const held = (reasonCode, primaryCode = reasonCode) => {
        const would = "would_hold";
        const proceed = mode !== "enforce";
        const result = proceed ? "allow" : "hold";
        record({ route: "protected", stage: "mediated_check", outcome: proceed ? "observed" : "held",
          reason: codeOf(primaryCode), request: isObject(request) ? request : null, child: null });
        return Object.freeze({ mode, boundary, mediated: false, result, proceed, would,
          primaryCode, codes: Object.freeze([reasonCode]), notices: Object.freeze([]) });
      };
      if (!PROTECTED_BOUNDARIES.has(boundary) || !isObject(request) || connectedHost === null
          || typeof connectedHost.protectedFacts !== "function") {
        return held("protected_boundary_unmediated");
      }
      const policy = evaluationSnapshotOf(request);
      if (!isObject(policy) || !isObject(policy.contract) || !isObject(policy.policy)) {
        return held("council_check_failed");
      }
      // The version the host evaluates under is the effective one. A caller that names another
      // version is describing a different policy, so it holds before any evidence is fetched.
      const effectivePolicyVersion = policy.policy.version ?? null;
      if (typeof policyVersion === "string" && policyVersion.trim() && policyVersion.trim() !== effectivePolicyVersion) {
        return held("protected_policy_mismatch");
      }
      const candidateObj = isObject(candidate) ? candidate
        : (typeof candidate === "string" && candidate.trim() ? { id: candidate.trim() } : null);
      const candidateId = candidateObj?.id ?? null;
      const actor = request.childId ?? request.resumeChildId ?? (request.actor === "codex" ? "main" : "owner");
      const role = request.councilAssignment?.role ?? (request.actor === "codex" ? "main" : "neutral");
      const route = routeOf(request);
      const view = Object.freeze({
        route,
        actor,
        role,
        intent: request.intentId ?? operation ?? boundary,
        purpose: "protected_act",
        sender: request.actor ?? null,
        parentTaskId: request.parentTaskId ?? null,
        childId: request.childId ?? request.resumeChildId ?? null,
        targetMode: request.targetMode ?? null,
      });

      let hostState = null;
      try { hostState = typeof connectedHost.state === "function" ? connectedHost.state(request, { queued: false }) : null; }
      catch { hostState = null; }
      const normalizedEffects = Array.isArray(effects) ? effects.filter(isObject).map(e => ({ ...e })) : [];
      const explicitGranted = Array.isArray(grantedEffects) ? grantedEffects.filter(isObject).map(e => ({ ...e })) : [];
      const normalizedPerforms = Array.isArray(performs) ? performs.filter(r => PROTECTED_RULE_IDS.has(r)) : [];
      const effectiveTarget = target ?? destination ?? request.projectRoot ?? "projectless";

      let custodyStale = false;
      let effectiveCustody = isObject(custody) ? custody : undefined;
      const writesProduct = normalizedEffects.some(e => e.kind === "product_write");
      const tracked = requestCustody.get(request) ?? null;
      if (request.targetMode === "current-branch" && typeof connectedHost.custodySync === "function"
          && (writesProduct || tracked !== null)) {
        let sync = null;
        try { sync = connectedHost.custodySync(request, view); }
        catch { sync = { ok: false, stale: true, reason: "custody_sync_failed" }; }
        if (!isObject(sync) || sync.ok !== true || sync.stale === true) {
          custodyStale = true;
          if (tracked) {
            const staleGen = `stale:${sync?.reason ?? "checkout_changed"}`;
            effectiveCustody = {
              claims: [{ resource: tracked.target, holder: actor, state: "held",
                generation: tracked.admittedGeneration, currentGeneration: staleGen }],
              dirty: [],
            };
          } else {
            effectiveCustody = undefined;
          }
        } else {
          const currentGen = proofGenerationOf(sync.proof);
          const admittedGen = tracked?.admittedGeneration ?? currentGen;
          if (currentGen === null || currentGen !== admittedGen) custodyStale = true;
          effectiveCustody = {
            claims: rebindOwnClaim(sync.custody?.claims, {
              actor,
              resource: sync.target ?? effectiveTarget,
              generation: admittedGen,
              currentGeneration: currentGen ?? "stale:proof_missing",
            }),
            dirty: Array.isArray(sync.custody?.dirty) ? sync.custody.dirty : [],
          };
        }
      } else if (!writesProduct && effectiveCustody === undefined) {
        effectiveCustody = { claims: [], dirty: [] };
      }

      let pf = null;
      try {
        pf = connectedHost.protectedFacts(request, view, {
          candidate: candidateId,
          policyVersion: effectivePolicyVersion,
          operation,
          destination,
          mediated: mediated === true && !custodyStale,
          now: now(),
        });
      } catch { pf = null; }
      const isMediated = Boolean(pf?.mediated === true && pf?.commitmentCheck === true && !custodyStale);
      // Only what the host's own producer recorded is evidence. A caller can describe the act,
      // but it cannot supply an assessment, a verification or a judgment record for itself.
      const trustedAssessments = isMediated && Array.isArray(pf.assessments) ? [...pf.assessments] : [];
      const trustedOwnerDecisions = isMediated && Array.isArray(pf.ownerDecisions) ? [...pf.ownerDecisions] : [];
      const trustedDismissals = isMediated && Array.isArray(pf.dismissals) ? [...pf.dismissals] : [];
      const localCoveredEffects = hostState?.covered === true
        ? [
            { kind: "read" },
            ...(request.targetMode && request.targetMode !== "read-only"
              ? [{ kind: "product_write", target: request.targetMode === "isolated-worktree" ? `worktree/${actor}` : (request.projectRoot ?? "projectless"), ...(request.targetMode === "isolated-worktree" ? { isolated: true } : {}) }]
              : []),
          ]
        : [];
      // An effect the request's own target does not cover is granted only where the host itself
      // recorded the owner's structured decision for this exact candidate and destination. The
      // performing code can describe the effect but can never grant it to itself.
      // The decision must be an explicit, affirmative exposure decision bound to this candidate,
      // operation and destination, and every effect the caller asks to be granted must be one
      // the owner decided. A decision of another kind, or one with a binding absent, grants
      // nothing, and a single uncovered effect withdraws the whole explicit grant.
      const effectKey = effect => JSON.stringify(["kind", "name", "target", "destination", "candidate", "exposes", "irreversible"]
        .map(field => effect[field] ?? null));
      const decidedGrant = isMediated && candidateId !== null && typeof operation === "string" && operation !== ""
        && typeof destination === "string" && destination !== ""
        ? trustedOwnerDecisions.find(item => isObject(item) && item.kind === "exposure"
          && item.structured === true && item.automatic !== true && item.affirmative === true
          && item.subject === candidateId && item.version === destination
          && item.operation === operation && item.destination === destination
          && Array.isArray(item.effects) && item.effects.length > 0
          && explicitGranted.every(asked => item.effects.some(decidedEffect => isObject(decidedEffect)
            && effectKey(decidedEffect) === effectKey(asked)))
          && normalizedEffects.filter(e => e.kind !== "read" && e.kind !== "product_write").every(needed => item.effects.some(
            decidedEffect => isObject(decidedEffect) && effectKey(decidedEffect) === effectKey(needed))))
        : undefined;
      const decided = decidedGrant !== undefined;
      const coveredGrantEffects = hostState?.covered === true && hostState?.authority?.state === "live"
        ? [...localCoveredEffects, ...(decided ? explicitGranted : [])]
        : [];
      // The grant is read live now and compared with the one the send was admitted under. A
      // grant that was replaced, ended or revoked in between is stale. With no revision known
      // the authority was not rechecked, which holds.
      const liveRevision = authorityRevisionOf(hostState?.authority?.source);
      // A request that was admitted keeps the revision it was admitted under, which is null when
      // it had none. Only an act that never went through admission is evaluated against now.
      const revisionFields = liveRevision === null ? {}
        : { evaluatedRevision: admittedAuthority.has(request) ? admittedAuthority.get(request) : liveRevision,
            currentRevision: liveRevision };
      const authority = isObject(hostState?.authority)
        ? {
            state: hostState.authority.state,
            ...revisionFields,
            grants: coveredGrantEffects.length > 0
              ? [{ actor, route, folder: request.projectRoot ?? "projectless", effects: coveredGrantEffects }]
              : [],
          }
        : undefined;
      const deliveries = hostState != null
        ? (hostState.uncertainDelivery ? [{ id: `child/${actor}`, state: "uncertain" }] : [])
        : undefined;
      const matrix = isObject(policy.contract?.activationPredicates?.d04OutputMatrix)
        ? policy.contract.activationPredicates.d04OutputMatrix
        : {};
      const ownerSender = request.actor !== "codex";
      const selections = selectionsOf(hostState?.roles ?? null, matrix);
      if (ownerSender && role !== "neutral") selections[role] = "enabled_acp";
      const councilWorkflow = hostState?.roles != null || (ownerSender && role !== "neutral");
      const effectiveOutput = output ?? matrix[role]?.normalOutputs?.[0] ?? null;
      const effectiveReliance = isObject(reliance)
        ? reliance
        : { candidate: candidateId !== null, evidence: [], proposal: null, premises: [] };
      const unsupported = isMediated
        ? []
        : protectedActsOf({ performs: normalizedPerforms, effects: normalizedEffects }).map(rule => `${rule}.a`);

      const hostEvidenceFor = () => {
        if (typeof connectedHost.evidence !== "function") return undefined;
        try {
          const found = connectedHost.evidence(request, view);
          return Array.isArray(found) ? found : undefined;
        } catch { return undefined; }
      };

      const trusted = {
        candidate: candidateObj,
        inspection: isObject(inspection) ? inspection : null,
        // Only the host's reading counts. Unknown stays absent, because an empty list would say none.
        evidence: hostEvidenceFor(),
        reliance: effectiveReliance,
        ...(effectiveCustody !== undefined ? { custody: effectiveCustody } : {}),
        ...(authority !== undefined ? { authority } : {}),
        ...(deliveries !== undefined ? { deliveries } : {}),
        control: isObject(hostState?.control) ? hostState.control : undefined,
        roles: {
          workflow: councilWorkflow ? "council" : "neutral",
          declaration: councilWorkflow ? "populated" : "empty",
          selections,
          assignments: writesProduct && role !== "neutral" ? [{ role, actor, target: effectiveTarget }] : [],
        },
        request: { kind: "fresh" },
        operation: {
          id: operation ?? boundary,
          actor,
          role,
          route,
          folder: request.projectRoot ?? "projectless",
          target: effectiveTarget,
          destination: destination ?? null,
          effects: normalizedEffects,
          performs: normalizedPerforms,
          ...(effectiveOutput != null ? { output: effectiveOutput } : {}),
          ...(consequence != null ? { consequence } : {}),
        },
        policy: policy.policy,
        overlays: policy.overlays,
        recordSupport: recordSupport !== false,
        assessments: trustedAssessments,
        ownerDecisions: trustedOwnerDecisions,
        dismissals: trustedDismissals,
        commitmentCheck: isMediated,
        unsupported,
        // No repair applies to an ordinary protected act, which is known none. An EP10 repair
        // carries only the ledger the host proved when it admitted that contact. Without one the
        // repair is absent, never null, so it is unknown and the act holds.
        repair: route === "EP10" ? requestRepair.get(request) : null,
      };
      // The evaluator matches a mode entry on rule, sub-obligation and boundary. A bare
      // boundary entry matches no duty, leaves every one of them off and lets an enforced
      // act through, so the policy's own entries for this boundary carry the owner's live
      // mode. With none, nothing could be enforced and the act holds.
      const boundaryModes = (Array.isArray(policy.modes) ? policy.modes : [])
        .filter(item => isObject(item) && item.boundary === boundary)
        .map(item => ({ ...item, mode }));
      if (boundaryModes.length === 0) return held("council_check_failed");
      const answer = evaluateHostBoundary({
        boundary,
        trusted,
        declared: isObject(declared) ? declared : {},
        // The judgment record is the host's too: a record the caller names would be trusted as given.
        record: isMediated && isObject(pf.record) ? pf.record : null,
        // The exact subject a judgment is bound to is the candidate the host established for this
        // act. A caller cannot name a different one for the judgments to join.
        subjects: candidateObj !== null && candidateId !== null ? [{ id: candidateId, identity: candidateObj }] : [],
        modes: boundaryModes,
        contract: policy.contract,
        now: now(),
      });
      const result = answer.applied?.result ?? (mode === "enforce" ? "hold" : "allow");
      const proceed = mode !== "enforce" || result === "allow";
      const codes = Object.freeze([...new Set([...(answer.reasonCodes ?? []), ...(answer.applied?.codes ?? [])])]);
      quietly(() => {
        const task = view.parentTaskId;
        const saved = dutyReports.get(task);
        if (saved && saved.source === hostState?.authority?.source) dutyReports.delete(task);
        if (typeof task === "string" && task.trim() && hostState?.covered === true &&
            hostState.authority?.state === "live" && hostState.control?.enabled === true &&
            Number.isSafeInteger(hostState.control.generation) && hostState.control.paused !== true) {
          const revision = reportingRevisionOf(hostState.authority);
          const evaluation = isMediated && mediated === true && liveRevision !== null &&
            revisionFields.evaluatedRevision === liveRevision && revision !== undefined
            ? reportableDutyEvaluation(answer, { boundary, candidate: candidateId, contractId: policy.contract.contractId })
            : null;
          if (evaluation) {
            if (dutyReports.size >= PRODUCTION_BOUNDS.tasks) dutyReports.delete(dutyReports.keys().next().value);
            dutyReports.set(task, { source: hostState.authority.source, revision,
              controlGeneration: hostState.control.generation, evaluation });
          }
        }
        Promise.resolve(council.onObservation?.({
          route: "protected",
          boundary,
          stage: "mediated_check",
          mode,
          result,
          would: answer.would ?? null,
          primaryCode: answer.primaryCode ?? null,
          reasonCodes: codes,
          codes,
        })).catch(() => {});
        record({
          route: "protected",
          stage: "mediated_check",
          outcome: proceed ? "observed" : (result === "refuse" ? "refused" : "held"),
          reason: codeOf(answer.primaryCode ?? codes[0] ?? null),
          request,
          child: null,
        });
      });
      return Object.freeze({
        mode,
        boundary,
        mediated: isMediated,
        result,
        proceed,
        would: answer.would ?? null,
        primaryCode: answer.primaryCode ?? null,
        codes,
        // Notices are not blocks. They name findings the evaluator reported without holding the
        // act, so they stay apart from `codes`, which are only what blocks it.
        notices: Object.freeze([...new Set(Array.isArray(answer.notices) ? answer.notices : [])]),
        evaluation: answer,
      });
    },

    /** The host verified this send's role brief. Kept for capture only. */
    briefed(request, binding) {
      return quietly(() => {
        if (capture === null) return;
        stateOf(request).binding = binding;
        release(request);
      });
    },

    framed(request) {
      if (modeOf() === "off") return null;
      observe(() => inner.framed(request));
      return null;
    },

    async prepareWorkspace(request) {
      const mode = modeOf();
      if (mode === "off") return null;
      const { ok, value } = await attempt(() => withRequest(request, () => inner.prepareWorkspace(request)));
      if (mode !== "enforce") return null;
      return ok ? value ?? null : heldByFault(routeOf(request));
    },

    assertWorkspace(request) {
      const mode = modeOf();
      if (mode === "off") return null;
      const { ok, value } = attempt(() => withRequest(request, () => inner.assertWorkspace(request)));
      quietly(() => emit(stateOf(request), request, "workspace", "attempted"));
      if (mode !== "enforce") return null;
      return ok ? value ?? null : heldByFault(routeOf(request));
    },

    async prepareContact(request) {
      const mode = modeOf();
      if (mode === "off") return null;
      const { ok, value } = await checked(request, "contact", "reservation", () => withRequest(request, () => inner.prepareContact(request)));
      if (mode !== "enforce") return null;
      return ok ? value ?? null : heldByFault(routeOf(request));
    },

    assertContact(request, options) {
      const mode = modeOf();
      if (mode === "off") return null;
      const { ok, value } = checked(request, "contact", "before_contact", () => withRequest(request, () => inner.assertContact(request, options)));
      quietly(() => {
        const state = stateOf(request);
        state.contacted = true;
        emit(state, request, "contact", "attempted");
      });
      if (mode !== "enforce") return null;
      return ok ? value ?? null : heldByFault(routeOf(request));
    },

    sessionOpened(request) {
      observe(() => inner.sessionOpened(request));
      return quietly(() => emit(stateOf(request), request, "session", "confirmed"));
    },

    fallback(request, error) {
      observe(() => inner.fallback(request, error));
      return quietly(() => emit(stateOf(request), request, "session", "failed", codeOf(error?.code)));
    },

    async preparePrompt(request) {
      const mode = modeOf();
      if (mode === "off") return null;
      const { ok, value } = await attempt(() => withRequest(request, () => inner.preparePrompt(request)));
      if (mode !== "enforce") return null;
      return ok ? value ?? null : heldByFault(routeOf(request));
    },

    previewPrompt(request) {
      const mode = modeOf();
      if (mode === "off") return null;
      const { ok, value } = checked(request, "prompt", "prompt_preview", () => withRequest(request, () => inner.previewPrompt(request)));
      if (mode !== "enforce") return null;
      return ok ? value ?? null : heldByFault(routeOf(request));
    },

    assertPrompt(request) {
      const mode = modeOf();
      if (mode === "off") return null;
      const { ok, value } = checked(request, "prompt", "before_prompt", () => withRequest(request, () => inner.assertPrompt(request)));
      quietly(() => {
        const state = stateOf(request);
        if (state.prompted) return;
        state.prompted = true;
        emit(state, request, "prompt", "attempted");
      });
      if (mode !== "enforce") return null;
      return ok ? value ?? null : heldByFault(routeOf(request));
    },

    /** Records how the provider turn itself ends, which can be long after the send answered. */
    promptStarted(request, operation, workspace) {
      quietly(() => accounting.start(request, operation, workspace));
      observe(() => inner.promptStarted(request, operation));
      return quietly(() => {
        const turn = { state: stateOf(request), request };
        turn.state.pending = true;
        running.add(turn);
        const settle = (outcome, reason) => quietly(() => {
          // A turn that flush already reported keeps that one outcome.
          if (!running.delete(turn)) return;
          turn.state.pending = false;
          emit(turn.state, request, "prompt", outcome, reason);
          conclude(turn.state, request, "prompt", outcome, reason);
        });
        Promise.resolve(operation).then(
          result => settle(turnOutcome(result),
            codeOf(result?.terminalSummary?.reason) ?? codeOf(result?.terminalSummary?.outcome)),
          error => settle(error?.notDispatched === true ? "not_dispatched" : "uncertain", codeOf(error?.code)));
      });
    },

    steerDelivered(request) {
      observe(() => inner.steerDelivered(request));
      return quietly(() => {
        const state = stateOf(request);
        state.steered = true;
        emit(state, request, "steer", "confirmed");
      });
    },

    // Submission evidence stays private. Never attach an observation to a host reply.
    async submitted() { return null; },

    finish(request, result, options) {
      // The routes write their refusal onto the result they are given, so they get a copy.
      observe(() => inner.finish(request, isObject(result) ? { ok: result.ok, delivery: result.delivery, code: result.code } : result, options));
      return quietly(() => {
        const state = sends.get(request);
        if (!state || state.finished) return;
        state.finished = true;
        // A delivered steer ends with no result of its own; it is already recorded.
        if (result == null && state.steered) return conclude(state, request, "steer", "confirmed");
        const ending = sendOutcome(result, state, options?.noContact === true), reason = codeOf(result?.code);
        emit(state, request, "dispatch", ending, reason);
        // A prompt that is still running ends the send when it settles.
        if (!state.pending) conclude(state, request, "dispatch", ending, reason);
      });
    },

    /**
     * A boundary that has no admission step of its own. `route` names one that has no send request.
     * `send` covers the answers that never reach `finish`.
     */
    note(request, stage, { result, error, outcome, route } = {}) {
      return quietly(() => {
        const state = route ? begin(request, route) : sends.get(request);
        if (!state || stage === "send" && state.finished) return;
        if (stage === "send") state.finished = true;
        const ending = outcome ?? (error ? state.contacted ? "uncertain" : "failed" : sendOutcome(result, state, false));
        const reason = codeOf(result?.code ?? error?.code);
        emit(state, request, stage, ending, reason);
        // A branch is no send, and a running prompt ends its send later.
        if (route !== undefined || state.pending) return;
        // A queued receipt ends the send that queued the message; its delivery under EP07 is a new one.
        if (result?.json?.queued === true) {
          if (state.route !== "EP07") conclude(state, request, "queue", "queued");
        } else if (stage === "send" || result?.ok === false) conclude(state, request, stage, ending, reason);
      });
    },

    /** Never throws and never waits longer than the deadline. */
    async flush() {
      for (const turn of running) quietly(() => emit(turn.state, turn.request, "prompt", "uncertain", "unsettled_at_flush"));
      running.clear();
      for (const request of [...awaiting.keys()]) quietly(() => release(request));
      let timer;
      await Promise.race([
        Promise.allSettled([accounting.flush(), (async () => inner.flush())(), (async () => council.flush?.())(),
          (async () => capture?.flush?.())()]),
        new Promise(resolve => { timer = setTimeout(resolve, flushDeadlineMs); }),
      ]);
      clearTimeout(timer);
      return null;
    },
  });
}

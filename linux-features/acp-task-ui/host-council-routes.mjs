// Connects the ACP host service to Council admission. The service calls one method at each
// contact boundary; this module keeps the state of that send and asks host-council-admission.
//
// The service does not import this file. An isolated test builds the object and passes it to
// the host factory as `councilRoutes`. Production builds it through
// host-council-production-routes.mjs, which follows the owner's private mode: off skips every
// step, observe records the answers, and enforce lets them hold the send.
//
// Steps return null to continue, or a service failure: { ok: false, error, code, delivery, council }.
//
// HOOKS (host code only; a missing answer holds the send in `enforce`)
//   facts(view)      sync. Host facts the service cannot derive: { request, operation: { output,
//                    destination, purpose, performs, judge, consequence, stableRead }, effects,
//                    grantedEffects, deliveries, packetVersion, declared } and any of FACT_KEYS.
//                    Effects add to the derived ones and never replace them.
//   lifecycle(view)  sync. { recordId?, ledgerIds, lineage?, seat?, maxSpend?, roundId?, round?,
//                    decisionRef?, subjects?, selection?, demand? }. ledgerIds [] means no ceiling.
//   refresh(view)    async, when a send is opened, before its reservation and before the final
//                    prompt check. Its answer is the snapshot passed to facts(view, snapshot) and
//                    lifecycle(view, snapshot). A failed refresh leaves the facts missing.
//   result(view, summary)  sync. { spend?, judgment? } for a finished turn.
//   observed({ view, attemptId, summary, evaluate })  after settlement; for 3A's submission
//                    step. It also gets `snapshot`. Its answer labels the result as council.submission.
//   every name in ACTIONS
//                    (params, { evaluate, policy }). These are 3A/3B actions behind `controls`.
import { randomUUID } from "node:crypto";
import { captureFacts, createHostAdmission, evaluateHostBoundary } from "./host-council-admission.mjs";
import { createPolicySnapshot, digest, mergePolicySnapshotIntoBase } from "./host-council-policy.mjs";

// Symbol keys survive the service's request copies and cannot arrive in JSON.
const TURN = Symbol("council turn"), INTENT = Symbol("council intent");
const FACT_KEYS = ["candidate", "inspection", "observedEffects", "priorTriggers", "dismissals", "evidence", "planning", "reliance", "disputes",
  "delegations", "exceptions", "independenceClaims", "contributions", "requiredLineages", "recordSupport", "repair", "assessments", "ownerDecisions",
  "requiredDecisions", "request", "approval", "commitmentCheck", "relied", "unsupported"];
const OPERATION_KEYS = ["output", "destination", "purpose", "performs", "judge", "consequence", "stableRead"];
const ACTIONS = ["openTask", "readTask", "observeCandidate", "transition", "prepareDecision", "recordPosting", "redeemDecision", "withdrawDecision",
  "applyDecision", "reportCost", "expose"];
// Observation only: how many attempts of unknown delivery are still asked about.
const UNRESOLVED_LIMIT = 256;
const PURPOSE = { EP04: "follow_up", EP06: "follow_up", EP07: "follow_up", EP08: "automatic", EP09: "compaction", EP10: "repair", EP11: "replacement", EP16: "qualification", STEER: "steer" };

/** Effects this host does not mediate. They stay unqualified in every mode. */
export const UNMEDIATED = Object.freeze(["agent_file_writes", "agent_shell_and_network_effects", "main_agent_edits", "native_subagents",
  "manual_git_and_publication", "durable_council_records"]);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const array = value => Array.isArray(value) ? value : [];
const pick = (source, keys) => Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]));
const hold = reason => ({ result: "hold", codes: [], reasons: [reason] });
const compacts = request => Boolean(request.resumeCompactClaim || request.autoCompact || request.queueCompact);

export function routeOf(request) {
  // EP16 is the isolated integration/exposure consumer: controlled
  // qualification only. An ordinary live request never selects it, so it stays
  // outside the `6.2` sampling population.
  if (request.isolatedQualification === true && request.isolatedConsumer === "EP16") return "EP16";
  if (request.workspaceRepairContact) return "EP10";
  if (compacts(request)) return "EP09";
  if (request.transfer || request.reopenChildId) return "EP11";
  if (request.steerTurnMessageId) return "STEER";
  if (request.fromFollowUpQueue === true) return "EP07";
  if (request.automaticResumeGuard || request.automaticEmptyAttempt || request.automaticBoundResume) return "EP08";
  // Autopilot always continues an existing child, so it is named before ordinary follow-ups.
  if (request.autopilotCapability) return "EP04";
  if (request.childId || request.resumeChildId) return "EP06";
  if (request.actor !== "codex") return "EP03";
  if (request.nativeOrigin) return "EP05";
  return request.councilAssignment?.role ? "EP01" : "EP02";
}

/** The state of each optional role. `roles` is null when the turn has no Council selection. */
export function selectionsOf(roles, matrix) {
  const selections = Object.fromEntries(Object.keys(matrix).filter(name => !["main", "neutral"].includes(name)).map(name => [name, "unassigned"]));
  for (const name of array(roles?.known)) selections[name] = "disabled";
  for (const name of array(roles?.enabled)) selections[name] = "enabled_acp";
  for (const name of array(roles?.main)) selections[name] = "main_owned";
  return selections;
}

export function createCouncilRoutes({ activation, store, lookup, policyProvider = null, hooks = {}, evaluate, onObservation, now = Date.now, phase4 = null } = {}) {
  const snapshot = request => {
    let found;
    try { found = lookup?.(request); } catch { /* a failed lookup is unavailable, never none */ }
    const base = createPolicySnapshot({ activation, lookup: found });
    if (typeof policyProvider !== "function") return base;
    let effectivePolicy = null;
    try { effectivePolicy = policyProvider(request) ?? null; } catch {
      return mergePolicySnapshotIntoBase(base, null, { providerError: true });
    }
    if (!effectivePolicy) return mergePolicySnapshotIntoBase(base, null, { providerError: true });
    return mergePolicySnapshotIntoBase(base, effectivePolicy);
  };
  // The mode is the owner's live choice. A production activation answers with the mode
  // in force right now, so the owner can fall back to observe or off without a
  // restart, and every decision below is taken under the mode of its own turn.
  const modeOf = () => {
    const value = activation?.mode;
    return value === "enforce" ? "enforce" : value === "observe" ? "observe" : "off";
  };
  const activeOf = () => modeOf() !== "off";
  // The mode a turn was decided under. It never changes while that turn runs.
  const modeOfTurn = turn => (turn?.mode === "enforce" || turn?.mode === "observe" ? turn.mode : modeOf());
  const capabilityVersion = createPolicySnapshot({ activation }).capability.version;
  let p4 = activeOf() && phase4?.active === true ? phase4 : null;
  const syncMode = () => { p4 = activeOf() && phase4?.active === true ? phase4 : null; };
  const admission = createHostAdmission({ store, onObservation, ...(evaluate ? { evaluate } : {}) });
  const revisions = new WeakMap(), unresolved = new Map(), pendingPhase4 = new Set(), nestedCompactParents = new WeakMap();
  const trackPhase4 = promise => {
    const p = Promise.resolve(promise).catch(() => null);
    pendingPhase4.add(p);
    p.finally(() => pendingPhase4.delete(p));
    return p;
  };
  const flushPhase4 = async () => {
    while (pendingPhase4.size > 0) await Promise.all([...pendingPhase4]);
    if (p4 && typeof p4.flush === "function") await p4.flush();
  };
  const phase4Refuse = (turn, res) => {
    const code = res?.code ?? "G04.a:uncertain";
    const isRefuse = code === "G01.b:stale" || code === "S02.c:stale";
    return refuse(turn, {
      proceed: false,
      result: isRefuse ? "refuse" : "hold",
      primaryCode: code,
      codes: [code, ...(Array.isArray(res?.conflictingCodes) ? res.conflictingCodes : [])],
      reasons: [res?.reason ?? res?.detail ?? code],
      boundary: turn?.boundary ?? null,
    });
  };
  const phase4ResourcesOf = (turn, request) => {
    if (typeof hooks.resources === "function") {
      try {
        const list = hooks.resources(viewOf(turn, request), turn.snapshot);
        if (Array.isArray(list)) return list;
      } catch { /* fall through to empty/default */ }
    }
    if (Array.isArray(request.resources)) return request.resources;
    return [];
  };
  const persistPhase3Snapshot = reason => {
    if (!p4 || !store || typeof store.snapshot !== "function") return;
    trackPhase4(p4.syncAttemptStoreSnapshot(store.snapshot(), { reason }));
  };
  let host = null, counter = 0;

  /**
   * Attempts to this child whose delivery is still unknown. The store decides, so evidence
   * recorded there ends the hold. The turn's own attempt has its own checks.
   */
  function unresolvedFor(turn) {
    const ids = [...unresolved].filter(([id, actor]) => actor === turn.actor && id !== turn.reservation?.attemptId).map(([id]) => id);
    if (!ids.length) return [];
    // A store that answers for one attempt spares a copy of every record.
    const states = typeof store.stateOf === "function" ? new Map(ids.map(id => [id, store.stateOf(id)]))
      : new Map(store.snapshot().records.flatMap(record => array(record.attempts)).map(({ id, state }) => [id, state]));
    for (const id of ids) if (states.get(id) === "settled") unresolved.delete(id);
    return ids.filter(id => unresolved.has(id)).map(id => ({ id, state: "uncertain" }));
  }

  // A new grant object is a new revision. Recommitting the same selection keeps its object.
  function revisionOf(source) {
    if (!source || typeof source !== "object") return source ?? "none";
    if (!revisions.has(source)) revisions.set(source, counter += 1);
    return revisions.get(source);
  }

  const viewOf = (turn, request) => Object.freeze({ route: turn.route, actor: turn.actor, role: turn.role, intent: turn.intent, purpose: turn.purpose,
    sender: request.actor, parentTaskId: request.parentTaskId, childId: request.childId ?? request.resumeChildId ?? null, targetMode: request.targetMode,
    originTurnId: request.originTurnId ?? null, attemptId: turn.reservation?.attemptId ?? null });

  // Synchronous, so the last check before a contact can use it.
  function capture(turn, request) {
    const state = host.state(request, { queued: turn.route === "EP07" }), policy = snapshot(request), { actor, role } = turn;
    let told = {};
    try { if (!turn.refreshFailed) told = object(hooks.facts?.(viewOf(turn, request), turn.snapshot)); } catch { /* the missing facts hold the send */ }
    const matrix = object(policy.contract?.activationPredicates?.d04OutputMatrix), owner = request.actor !== "codex";
    const folder = request.projectRoot ?? "projectless", isolated = request.targetMode === "isolated-worktree";
    const route = JSON.stringify([request.agentKind, request.agentConfig?.modelId, request.agentConfig?.effortId]);
    // Compaction and a prompt-free resume ask for no work, so they add no write.
    const writes = request.targetMode !== "read-only" && !turn.quiet, target = isolated ? `worktree/${actor}` : folder;
    const effects = [{ kind: "read" }, ...(writes ? [{ kind: "product_write", target, ...(isolated ? { isolated: true } : {}) }] : [])];
    const covered = [...(state.covered ? effects : []), ...array(told.grantedEffects)];

    const selections = selectionsOf(state.roles, matrix);
    // The owner's own send chooses that session, and its role, for this send only.
    if (owner && role !== "neutral") selections[role] = "enabled_acp";
    const council = state.roles !== null || owner && role !== "neutral";

    // Only the child's own checkout is proven here. Current-branch claims need the hook.
    const ownCheckout = isolated && (turn.child === null || turn.child.worktree?.lifecycleState === "active");
    const ownGeneration = ownCheckout ? digest(JSON.stringify([target, turn.child?.worktree?.path ?? turn.child?.worktree?.worktreePath ?? null,
      turn.child?.worktree?.branch ?? turn.child?.worktree?.branchName ?? null,
      turn.child?.worktree?.headCommit ?? turn.child?.worktree?.head ?? null,
      turn.child?.worktree?.baseCommit ?? null, turn.child?.worktree?.lifecycleState ?? null,
      revisionOf(state.authority.source)])) : null;
    if (ownCheckout && turn.ownGeneration === undefined) turn.ownGeneration = ownGeneration;
    const custody = told.custody ?? (!writes ? { claims: [], dirty: [] } : ownCheckout
      ? { claims: [{ resource: target, holder: actor, state: "held", generation: turn.ownGeneration, currentGeneration: ownGeneration }], dirty: [] } : undefined);

    return captureFacts({ route: turn.route, policy, now: now(),
      request: { intent: turn.intent, message: digest(request.message === turn.sent ? turn.asked : request.message ?? ""), purpose: turn.purpose, existingChild: turn.child !== null, claimedRole: request.councilAssignment?.role,
        packetVersion: told.packetVersion, declared: told.declared },
      host: { ...pick(told, FACT_KEYS), custody, control: state.control,
        deliveries: [...(state.uncertainDelivery ? [{ id: `child/${actor}`, state: "uncertain" }] : []), ...unresolvedFor(turn), ...array(told.deliveries)],
        grant: { state: state.authority.state, revision: revisionOf(state.authority.source), grants: [{ actor, route, folder, effects: covered }] },
        operation: { output: matrix[role]?.normalOutputs?.[0], judge: false, ...pick(object(told.operation), OPERATION_KEYS),
          actor, role, route, folder, target, effects: [...effects, ...array(told.effects)], routeSupportsWriting: writes && state.covered,
          writeConsent: writes && state.covered ? [target] : [] },
        roles: { workflow: council ? "council" : "neutral", declaration: council ? "populated" : "empty", selections,
          assignments: writes && role !== "neutral" ? [{ role, actor, target }] : [] } } });
  }

  function lifecycleOf(turn, request) {
    let told = {};
    try { told = object(hooks.lifecycle?.(viewOf(turn, request), turn.snapshot)); } catch { /* unknown history holds */ }
    return { subjects: told.subjects, selection: told.selection, demand: told.demand,
      lifecycle: { recordId: told.recordId ?? request.parentTaskId, ledgerIds: Array.isArray(told.ledgerIds) ? told.ledgerIds : ["ceilings-not-established"],
        sessionStep: turn.sessionStep, roundId: told.roundId, round: told.round, decisionRef: told.decisionRef,
        attempt: { id: `${turn.intent}/${randomUUID()}`, lineage: told.lineage ?? turn.actor, seat: told.seat, maxSpend: told.maxSpend, parent: turn.parent } } };
  }

  // Reports one decision as it was made, before the route acts on it. The hook gets copies, so it
  // cannot change the answer, and nothing it throws or rejects with reaches the route.
  // `site` tells apart the checks that share a stage.
  function decided(turn, request, stage, facts, answer, site = stage) {
    if (typeof hooks.decided !== "function") return;
    try {
      const reported = hooks.decided({ request, view: viewOf(turn, request), facts: Object.freeze({ ...facts }),
        answer: Object.freeze({ ...answer }), route: turn.route, stage, site });
      if (typeof reported?.then === "function") reported.then(undefined, () => {});
    } catch { /* capturing never affects the route */ }
  }

  async function open(request, route) {
    const outer = request[TURN], childId = request.childId ?? request.resumeChildId ?? null;
    const child = childId === null ? null : await host.child(childId), rows = array(child?.councilAssignments);
    request[INTENT] ??= request.intentId ?? randomUUID();
    const intent = route === "EP10" ? `${request[INTENT]}/repair` : request[INTENT];
    const parent = route === "EP10" ? outer : route === "EP09" ? request.resumeCompactSource?.[TURN] : null;
    const turn = { route, intent, child, purpose: PURPOSE[route] ?? "launch", actor: childId ?? `new/${intent}`, mode: modeOf(),
      role: (rows.findLast(row => row.current === true) ?? rows.at(-1))?.role ?? request.transfer?.role ?? request.councilAssignment?.role ?? "neutral",
      parent: parent?.reservation?.attemptId ?? null, quiet: compacts(request) || request.resumeWithoutPrompt === true,
      asked: request.message ?? "", sent: null, sessionStep: request.childId === null && route !== "EP10", admission: null, reservation: null };
    await refresh(turn, request);
    return turn;
  }

  // Reads what needs an await, so that the checks after it can stay synchronous.
  async function refresh(turn, request) {
    try {
      turn.snapshot = await hooks.refresh?.(viewOf(turn, request));
      turn.refreshFailed = false;
    } catch { Object.assign(turn, { snapshot: undefined, refreshFailed: true }); }
  }

  function refuse(turn, answer) {
    if (answer.proceed) return null;
    const refused = answer.result === "refuse", reason = answer.primaryCode ?? answer.reasons?.[0] ?? "not_evaluable";
    turn.refusal = { ok: false, error: `Council admission ${refused ? "refused" : "held"} this request (${reason}). The message was not sent.`,
      code: refused ? "council_admission_refused" : "council_admission_held", delivery: "not-dispatched",
      council: { route: turn.route, boundary: answer.boundary ?? turn.boundary ?? null, mode: modeOfTurn(turn), result: refused ? "refuse" : "hold", primaryCode: answer.primaryCode ?? null,
        codes: answer.codes ?? [], reasons: answer.reasons ?? [], basis: answer.basis ?? null, releasePath: answer.releasePath ?? null,
        unaffectedWork: answer.unaffectedWork ?? null, alternative: answer.alternative ?? null, missingVersion: answer.missingVersion ?? null } };
    return turn.refusal;
  }

  // `observe` must never fail a send. `enforce` holds when a check cannot finish.
  function guarded(request, work) {
    syncMode();
    if (!activeOf()) return null;
    const failed = () => {
      // Observing routes answer null for a fault too, so the host is told separately.
      try { hooks.fault?.(request); } catch { /* reporting a fault changes nothing */ }
      const turn = request[TURN];
      return modeOfTurn(turn) === "enforce" ? refuse(turn ?? { route: routeOf(request) }, hold("council_check_failed")) : null;
    };
    try {
      const value = work(request[TURN]);
      return value instanceof Promise ? value.catch(failed) : value;
    } catch { return failed(); }
  }
  // A step after reservation. A path that skipped admission cannot contact anyone in `enforce`.
  const step = (request, work) => guarded(request, turn => {
    if (turn?.mode === "off") return null;
    if (!turn?.reservation) return modeOfTurn(turn) === "enforce" ? refuse(turn ?? { route: routeOf(request) }, hold("not_admitted")) : null;
    return work(turn);
  });

  const workspaceOf = (turn, request) => request.targetMode !== "isolated-worktree" ? "none" : turn.child ? "preserved" : turn.workspaceTouched ? "unknown" : "none";

  function close(turn, request, evidence) {
    if (!turn.reservation || turn.closed || turn.pending) return;
    // The final check refused, and nothing earlier in this attempt could reach the provider.
    const proof = evidence ?? (turn.promptRefused && !turn.promptPassed && !turn.sessionStep && !turn.configures ? "prompt_check_refused" : null);
    turn.closed = true;
    turn.outcome = admission.stop(turn.reservation, { ...(proof ? { contact: "none", evidenceRef: proof } : {}), workspace: workspaceOf(turn, request) });
    if ([turn.outcome.contact, turn.outcome.prompt].includes("unknown")) unresolved.set(turn.reservation.attemptId, turn.actor);
    // Enforcing routes keep every hold. Observing ones must stay bounded in a long-running host.
    if (modeOfTurn(turn) === "observe" && unresolved.size > UNRESOLVED_LIMIT) unresolved.delete(unresolved.keys().next().value);
  }

  function complete(turn, request, summary) {
    const view = viewOf(turn, request);
    let told = {};
    try { told = object(hooks.result?.(view, summary, request)); } catch { /* unknown spend stays uncertain */ }
    admission.recordAttemptEvent(turn.reservation, { type: "prompt_confirmed" });
    admission.recordAttemptEvent(turn.reservation, { type: "completed", spend: told.spend, judgment: told.judgment });
    turn.closed = true;
    if (typeof hooks.observed !== "function") return;
    // The result is preserved whatever the observer does. A failed observer leaves it labelled held.
    const failed = () => ({ state: "held", codes: ["council_submission_unavailable"], notices: [], candidate: null });
    try {
      turn.submission = Promise.resolve(hooks.observed({ view, request, attemptId: turn.reservation.attemptId, summary, snapshot: turn.snapshot,
        evaluate: evaluateHostBoundary })).catch(failed);
    } catch { turn.submission = Promise.resolve(failed()); }
  }

  const unsupported = action => ({ ok: false, code: "council_boundary_unsupported", boundary: action, error: `This host has no Council mechanism for ${action}.` });
  const controls = Object.freeze({
    status: () => ({ active: activeOf(), mode: modeOf(), capability: capabilityVersion, isolated: true, unmediated: UNMEDIATED,
      unsupported: ACTIONS.filter(action => typeof hooks[action] !== "function") }),
    /** Isolated B07 test consumer. Agent tool writes do not pass through it. */
    commitMutation: request => activeOf() ? admission.commitMutation(request) : unsupported("commitMutation"),
    /** Evaluates a queue again whose head Council held. The claim still decides. */
    retryQueue: async childId => {
      if (!activeOf() || typeof host?.retryQueue !== "function") return unsupported("retryQueue");
      host.retryQueue(childId);
      return { ok: true };
    },
    ...Object.fromEntries(ACTIONS.map(action => [action, async params => activeOf() && typeof hooks[action] === "function"
      ? hooks[action](params, { evaluate: evaluateHostBoundary, policy: snapshot(params) }) : unsupported(action)])),
  });

  const releasePhase4OnSettle = (turn, request, { ok, noContact = false } = {}) => {
    if (!p4 || !turn.phase4) return;
    const ctx = turn.phase4;
    turn.phase4 = null;
    if (noContact || !ctx.c2Committed) {
      trackPhase4(p4.settleNoContact({
        intentId: ctx.intentId,
        parentTaskId: request.parentTaskId,
        attemptId: ctx.attemptId,
        claimId: ctx.claimId,
        proof: { kind: "live_stop_before_call" },
        workspaceResult: workspaceOf(turn, request),
      }));
      return;
    }
    if (ok === true) {
      if (ctx.borrowedFromClaimId) {
        // Borrowed attempt (steer / nested compaction): release ONLY the borrower dependent; never parent claim.
        if (ctx.capacityAllocationId) {
          trackPhase4(p4.releaseCapacity({ allocationId: ctx.capacityAllocationId, attemptId: ctx.attemptId, attemptOutcome: "settled" }));
        }
        return;
      }
      const relEv = typeof hooks.releaseEvidence === "function" ? hooks.releaseEvidence(viewOf(turn, request), turn.snapshot) : null;
      if (relEv && ((relEv.inspection && relEv.expected && relEv.current) || relEv.externalEvidence?.reconciled === true)) {
        trackPhase4(p4.releaseIdleChild({ claimId: ctx.claimId, token: ctx.token, attemptId: ctx.attemptId, allocationId: ctx.capacityAllocationId, ...relEv }));
      } else if (ctx.capacityAllocationId) {
        trackPhase4(p4.releaseCapacity({ allocationId: ctx.capacityAllocationId, attemptId: ctx.attemptId, attemptOutcome: "settled" }));
      }
      return;
    }
    // Rejection / failure after possible contact: keep claim & capacity held as uncertain (never release).
    trackPhase4(p4.store.commitReconciliation({
      kind: "prompt_settlement_uncertain",
      observationKey: `prompt-uncertain:${ctx.attemptId}`,
      observationDigest: digest({ attemptId: ctx.attemptId, claimId: ctx.claimId, state: "uncertain" }),
      build(stateSnapshot) {
        const expectedRevisions = [];
        const cl = stateSnapshot.claims?.[ctx.claimId];
        const att = stateSnapshot.attempts?.[ctx.attemptId];
        const intent = stateSnapshot.intents?.[ctx.intentId];
        if (cl) expectedRevisions.push({ collection: "claims", id: ctx.claimId, revision: cl.revision });
        if (att) expectedRevisions.push({ collection: "attempts", id: ctx.attemptId, revision: att.revision });
        if (intent) expectedRevisions.push({ collection: "intents", id: ctx.intentId, revision: intent.revision });
        return {
          expectedRevisions,
          apply(draft) {
            if (draft.claims[ctx.claimId] && ["reserved", "active"].includes(draft.claims[ctx.claimId].state)) {
              draft.claims[ctx.claimId].state = "uncertain";
            }
            if (draft.attempts[ctx.attemptId] && !["settled", "cancelled", "failed_no_contact", "closed", "withdrawn"].includes(draft.attempts[ctx.attemptId].state)) {
              draft.attempts[ctx.attemptId].state = "uncertain";
            }
            if (draft.intents[ctx.intentId] && !["settled_no_contact", "retraction_conflict_held"].includes(draft.intents[ctx.intentId].state)) {
              draft.intents[ctx.intentId].state = "uncertain";
            }
            return { ok: true, value: { attemptId: ctx.attemptId, claimId: ctx.claimId, state: "uncertain" } };
          },
        };
      },
    }));
  };

  return Object.freeze({
    controls,

    /** Called before connect() so recovery can retract proven no-contact markers. Returns true only when Phase 4 is active. */
    bindSendIntentRetractor(retractor) {
      if (!p4 || typeof p4.bindSendIntentRetractor !== "function") return false;
      return p4.bindSendIntentRetractor(retractor) === true;
    },

    /** Records parent request for nested compaction (EP09) so prepareContact borrows its claim and capacity. */
    nestedCompaction(request, parentRequest) {
      if (activeOf() && isObject(request) && isObject(parentRequest)) {
        nestedCompactParents.set(request, parentRequest);
      }
      return null;
    },

    /** Called once by the host factory. Settles attempts a supplied store left open (T7). */
    connect(reader) {
      if (host !== null) throw new TypeError("Council routes serve one host");
      host = reader;
      syncMode();
      if (activeOf()) {
        admission.recover();
        if (p4) trackPhase4(p4.recover());
      }
    },

    /** Drain pending async Phase 4 settlements/persistence (no-op when Phase 4 is off). */
    flush: flushPhase4,

    /** T1, T2 and the repair's own evaluation. An unchanged earlier answer is reused. */
    admit: (request, route = routeOf(request)) => guarded(request, async held => {
      if (held?.route === route && held.admission && !held.reservation) {
        await refresh(held, request);
        if (modeOf() === "observe" || admission.recheck({ admission: held.admission, facts: capture(held, request) }).status === "current") return null;
      }
      const turn = await open(request, route), facts = capture(turn, request), answer = admission.admit({ facts, ...lifecycleOf(turn, request) });
      decided(turn, request, "admission", facts, answer);
      request[TURN] = Object.assign(turn, { mode: answer.mode, boundary: answer.boundary, admission: answer.admission });
      return refuse(turn, answer);
    }),

    /** T6: evaluates and reserves nothing. */
    check: (request, route) => guarded(request, async () => {
      const turn = await open(request, route);
      const facts = capture(turn, request), answer = admission.preview({ facts, ...lifecycleOf(turn, request) });
      decided(turn, request, "transfer_check", facts, answer);
      return refuse(turn, answer);
    }),

    /** T5: a fresh evaluation of a queued item. Stored answers are dropped. */
    claim: request => guarded(request, async () => {
      const turn = await open(request, "EP07");
      request[TURN] = undefined;
      const facts = capture(turn, request), answer = admission.preview({ facts, ...lifecycleOf(turn, request) });
      decided(turn, request, "queue_claim", facts, answer);
      return refuse(turn, answer);
    }),

    /**
     * The host put its own project and role context in front of the admitted message.
     * Only that exact text still counts as the admitted message; any later change is drift.
     */
    framed: request => guarded(request, turn => {
      if (turn?.admission && String(request.message).endsWith(turn.asked)) turn.sent = request.message;
      return null;
    }),

    /**
     * T2w preparation (Design-04 §6.3): runs Commit 1 (intent, claims, slots, baseline),
     * commits the workspace-started marker, and waits for the serialization gate to clear
     * BEFORE synchronous `assertWorkspace` and worktree creation/reuse.
     * Inert when Phase 4 is off or inactive (preserves Phase 3 EP05 beforeWorkspace hook order).
     */
    prepareWorkspace: request => guarded(request, async turn => {
      if (turn?.mode === "off" || !p4) return null;
      if (!turn?.admission && !turn?.reservation) {
        return modeOfTurn(turn) === "enforce" ? refuse(turn ?? { route: routeOf(request) }, hold("not_admitted")) : null;
      }
      if (turn.admission) {
        await refresh(turn, request);
        const recheck = refuse(turn, admission.recheck({ admission: turn.admission, facts: capture(turn, request) }));
        if (recheck !== null) return recheck;
      }
      if (!turn.phase4) {
        const resources = phase4ResourcesOf(turn, request);
        const p4Meta = object(hooks.phase4?.(viewOf(turn, request), turn.snapshot));
        const claimId = p4Meta.claimId ?? `claim-${turn.intent}`;
        const attemptId = p4Meta.attemptId ?? `${turn.intent}/${randomUUID()}`;
        const grantId = p4Meta.grantId ?? null;
        const c1 = await p4.admitCommit1Only({
          intentId: turn.intent,
          purpose: p4Meta.purpose ?? "primary",
          taskId: request.parentTaskId,
          role: turn.role,
          grantId,
          claimId,
          attemptId,
          holder: turn.actor,
          accessMode: p4Meta.accessMode ?? "write",
          resources,
          workspaceId: p4Meta.workspaceId ?? null,
          baseline: p4Meta.baseline ?? null,
          demandId: p4Meta.demandId ?? null,
          isMandatory: Boolean(p4Meta.isMandatory),
          provider: p4Meta.provider ?? null,
          group: p4Meta.group ?? null,
          decisionId: p4Meta.decisionId ?? null,
          borrowFromClaimId: p4Meta.borrowFromClaimId ?? null,
          borrowKind: p4Meta.borrowKind ?? null,
        });
        if (!c1.ok) return phase4Refuse(turn, c1);
        turn.phase4 = {
          ...c1,
          holder: turn.actor,
          grantId,
          taskId: request.parentTaskId,
          roundId: p4Meta.roundId ?? null,
          expectedRoundRevision: p4Meta.expectedRoundRevision,
          c2Committed: false,
          workspaceStarted: false,
        };
      }
      if (!turn.phase4.workspaceStarted) {
        const wsRes = await p4.prepareWorkspace(turn.phase4);
        if (wsRes && wsRes.ok === false) {
          const prev = turn.phase4;
          turn.phase4 = null;
          await p4.settleNoContact({
            intentId: prev.intentId,
            attemptId: prev.attemptId,
            claimId: prev.claimId,
            proof: { kind: "live_stop_before_call" },
            workspaceResult: "none",
          });
          return phase4Refuse(turn, wsRes);
        }
        turn.phase4.workspaceStarted = true;
      }
      return null;
    }),

    /** T2w, immediately before a checkout is created or reused (synchronous, no await). */
    assertWorkspace: request => guarded(request, turn => {
      if (turn?.mode === "off") return null;
      if (!turn?.admission) return modeOfTurn(turn) === "enforce" ? refuse(turn ?? { route: routeOf(request) }, hold("not_admitted")) : null;
      const refusal = refuse(turn, admission.recheck({ admission: turn.admission, facts: capture(turn, request) }));
      if (refusal !== null) {
        if (p4 && turn.phase4 && !turn.phase4.c2Committed) {
          const prev = turn.phase4;
          turn.phase4 = null;
          trackPhase4(p4.settleNoContact({
            intentId: prev.intentId,
            attemptId: prev.attemptId,
            claimId: prev.claimId,
            proof: { kind: "live_stop_before_call" },
            workspaceResult: "none",
          }));
        }
        return refusal;
      }
      if (p4) {
        if (!turn.phase4) {
          return modeOfTurn(turn) === "enforce" ? phase4Refuse(turn, { code: "G04.a:uncertain", reason: "workspace-c1-missing" }) : null;
        }
        const p4Fail = p4.assertWorkspaceSync(turn.phase4);
        if (p4Fail) {
          const prev = turn.phase4;
          turn.phase4 = null;
          trackPhase4(p4.settleNoContact({
            intentId: prev.intentId,
            attemptId: prev.attemptId,
            claimId: prev.claimId,
            proof: { kind: "live_stop_before_call" },
            workspaceResult: "none",
          }));
          return phase4Refuse(turn, p4Fail);
        }
      }
      turn.workspaceTouched = true;
      return null;
    }),

    /** T3, first half: reserve (C2 when C1 ran at T2w, or C1+C2 otherwise) and commit the marker. */
    prepareContact: request => guarded(request, async turn => {
      if (turn?.mode === "off" || turn?.reservation) return null;
      if (!turn) return modeOfTurn(null) === "enforce" ? refuse({ route: routeOf(request) }, hold("not_admitted")) : null;
      if (p4 && turn.phase4FallbackPromise) {
        await turn.phase4FallbackPromise;
        turn.phase4FallbackPromise = null;
      }
      await refresh(turn, request);
      let facts;
      const answer = admission.admitAndReserve({ capture: () => (facts = capture(turn, request)), admission: turn.admission, ...lifecycleOf(turn, request) });
      decided(turn, request, "contact", facts, answer, "reservation");
      turn.admission = null;
      turn.reservation = answer.reservation ?? null;
      if (!turn.reservation) {
        if (p4 && turn.phase4 && !turn.phase4.c2Committed) {
          const prev = turn.phase4;
          turn.phase4 = null;
          await p4.settleNoContact({
            intentId: prev.intentId,
            attemptId: prev.attemptId,
            claimId: prev.claimId,
            proof: { kind: "live_stop_before_call" },
            workspaceResult: workspaceOf(turn, request),
          });
        }
        return refuse(turn, answer);
      }
      if (p4) {
        const resources = phase4ResourcesOf(turn, request);
        const p4Meta = object(hooks.phase4?.(viewOf(turn, request), turn.snapshot));
        const grantId = p4Meta.grantId ?? turn.phase4?.grantId ?? null;
        let p4Res;
        if (turn.phase4 && turn.phase4.c2Committed === false) {
          // C1 already committed before T2w: attach C2 to the existing claim + token (§6.3).
          const prev = turn.phase4;
          p4Res = await p4.reserveCommit2Only({
            intentId: prev.intentId,
            claimId: prev.claimId,
            token: prev.token,
            ownerEpoch: prev.ownerEpoch,
            attemptId: prev.attemptId,
            capacityAllocationId: prev.capacityAllocationId,
            canonicalResources: prev.canonicalResources,
            purpose: p4Meta.purpose ?? "primary",
            sessionStep: turn.sessionStep ? "applicable" : "inapplicable",
            reservations: Array.isArray(p4Meta.reservations) ? p4Meta.reservations : [],
            isOptional: p4Meta.isOptional !== false,
            roundId: p4Meta.roundId ?? prev.roundId ?? null,
            expectedRoundRevision: p4Meta.expectedRoundRevision ?? prev.expectedRoundRevision,
            isRoundFirstAttempt: Boolean(p4Meta.isRoundFirstAttempt),
            ordinal: p4Meta.ordinal ?? null,
            requiredDirection: p4Meta.requiredDirection ?? null,
            directionDecisionId: p4Meta.directionDecisionId ?? null,
            grantId,
            taskId: request.parentTaskId,
            workspaceResult: workspaceOf(turn, request),
          });
        } else {
          // Non-workspace path (already-live follow-up, shared checkout, steer, nested compaction): C1 + C2 together.
          const claimId = p4Meta.claimId ?? `claim-${turn.reservation.attemptId}`;
          const parentCompactReq = turn.route === "EP09"
            ? (request.resumeCompactSource ?? nestedCompactParents.get(request) ?? null)
            : null;
          const parentPhase4 = parentCompactReq?.[TURN]?.phase4 ?? null;
          const borrowFromClaimId = p4Meta.borrowFromClaimId ?? (turn.route === "EP09" ? (parentPhase4?.claimId ?? null) : null);
          const borrowKind = p4Meta.borrowKind ?? (borrowFromClaimId && turn.route === "EP09" ? "nested_compaction" : null);
          const parentAttemptId = p4Meta.parentAttemptId ?? (turn.route === "EP09" ? (parentPhase4?.attemptId ?? null) : null);
          p4Res = await p4.admitAndReserve({
            intentId: turn.intent,
            purpose: p4Meta.purpose ?? "primary",
            taskId: request.parentTaskId,
            role: turn.role,
            grantId,
            claimId,
            attemptId: turn.reservation.attemptId,
            holder: turn.actor,
            accessMode: p4Meta.accessMode ?? "write",
            resources,
            workspaceId: p4Meta.workspaceId ?? null,
            baseline: p4Meta.baseline ?? null,
            demandId: p4Meta.demandId ?? null,
            isMandatory: Boolean(p4Meta.isMandatory),
            provider: p4Meta.provider ?? null,
            group: p4Meta.group ?? null,
            decisionId: p4Meta.decisionId ?? null,
            borrowFromClaimId,
            borrowKind,
            parentAttemptId,
            sessionStep: turn.sessionStep ? "applicable" : "inapplicable",
            reservations: Array.isArray(p4Meta.reservations) ? p4Meta.reservations : [],
            isOptional: p4Meta.isOptional !== false,
            roundId: p4Meta.roundId ?? null,
            expectedRoundRevision: p4Meta.expectedRoundRevision,
            isRoundFirstAttempt: Boolean(p4Meta.isRoundFirstAttempt),
            ordinal: p4Meta.ordinal ?? null,
            requiredDirection: p4Meta.requiredDirection ?? null,
            directionDecisionId: p4Meta.directionDecisionId ?? null,
          });
        }
        if (!p4Res.ok) {
          turn.phase4 = null;
          admission.stop(turn.reservation, { contact: "none", evidenceRef: p4Res.code ?? "phase4_refused", workspace: workspaceOf(turn, request) });
          turn.reservation = null;
          persistPhase3Snapshot("phase4_refused");
          return phase4Refuse(turn, p4Res);
        }
        turn.phase4 = { ...p4Res, intentId: turn.intent, holder: turn.actor, grantId, taskId: request.parentTaskId,
          roundId: p4Meta.roundId ?? null, expectedRoundRevision: p4Meta.expectedRoundRevision,
          rawResources: turn.phase4?.rawResources ?? resources, c2Committed: true };
        const markerErr = await p4.prepareContact(turn.phase4, {
          kind: turn.sessionStep ? "session" : "prompt",
          existingMarkerRecorded: Boolean(request.sendIntent?.contactPossible),
        });
        if (markerErr) {
          await p4.settleNoContact({ intentId: turn.intent, attemptId: turn.phase4.attemptId, claimId: turn.phase4.claimId,
            proof: { kind: "live_stop_before_call" }, workspaceResult: workspaceOf(turn, request) });
          admission.stop(turn.reservation, { contact: "none", evidenceRef: markerErr.code ?? "phase4_marker_failed", workspace: workspaceOf(turn, request) });
          turn.reservation = null;
          turn.phase4 = null;
          persistPhase3Snapshot("phase4_marker_failed");
          return phase4Refuse(turn, markerErr);
        }
      }
      admission.markContactPossible(turn.reservation);
      // Await snapshot persistence BEFORE returning so the serialization gate is clear
      // for the synchronous `assertContact` call immediately following (P4-18 / R4-35).
      if (p4 && store && typeof store.snapshot === "function") {
        await p4.syncAttemptStoreSnapshot(store.snapshot(), { reason: "contact_possible" });
      }
      return null;
    }),

    /** T3, second half. Call the adapter next, with no await between. */
    assertContact: (request, { configures = false } = {}) => step(request, turn => {
      turn.configures = configures;
      const facts = capture(turn, request), answer = admission.checkBeforeContact({ reservation: turn.reservation, facts });
      decided(turn, request, "contact", facts, answer, "before_contact");
      const refusal = refuse(turn, answer);
      if (refusal !== null) return refusal;
      if (p4 && turn.phase4) {
        const p4Fail = p4.assertContactSync(turn.phase4);
        if (p4Fail) return phase4Refuse(turn, p4Fail);
      }
      return null;
    }),

    sessionOpened: request => step(request, turn => {
      admission.recordAttemptEvent(turn.reservation, { type: "session_contacted" });
      const tasks = [];
      if (p4 && turn.phase4 && turn.phase4.sessionStep === "applicable") {
        tasks.push(trackPhase4(p4.recordSessionOpened(turn.phase4)));
      }
      if (p4 && store && typeof store.snapshot === "function") {
        tasks.push(trackPhase4(p4.syncAttemptStoreSnapshot(store.snapshot(), { reason: "session_opened" })));
      }
      if (tasks.length > 0) {
        const prior = turn.phase4SessionConfirmPromise;
        turn.phase4SessionConfirmPromise = prior
          ? Promise.all([prior, ...tasks])
          : Promise.all(tasks);
      }
      return null;
    }),

    /** A load after a refused resume is a second attempt, so the first must settle. */
    fallback: (request, error) => step(request, turn => {
      // The ACP core raises exactly this before it sends a resume request.
      const unsent = error?.code === "CAPABILITY_DENIED" && /capability is not effective: session\.resume\b/u.test(error?.message ?? "");
      if (p4 && turn.phase4) {
        const prev = turn.phase4;
        turn.phase4 = null;
        turn.phase4FallbackPromise = trackPhase4(p4.handleResumeFallback(prev, { unsent }));
      }
      close(turn, request, unsent ? "resume_capability_refused" : null);
      Object.assign(turn, { reservation: null, admission: null, closed: false, outcome: undefined });
      return null;
    }),

    preparePrompt: request => step(request, async turn => {
      if (p4 && turn.phase4SessionConfirmPromise) {
        await turn.phase4SessionConfirmPromise;
        turn.phase4SessionConfirmPromise = null;
      }
      await refresh(turn, request);
      if (p4 && turn.phase4) {
        const p4Err = await p4.preparePrompt(turn.phase4);
        if (p4Err) turn.phase4PromptError = p4Err;
      }
      return null;
    }),

    /** The same checks as T4 without releasing the prompt, while the host can still stop cleanly. */
    previewPrompt: request => step(request, turn => {
      const facts = capture(turn, request), answer = admission.checkCurrent({ reservation: turn.reservation, facts });
      decided(turn, request, "prompt", facts, answer, "prompt_preview");
      const refusal = refuse(turn, answer);
      if (refusal !== null) return refusal;
      if (p4 && turn.phase4) {
        const p4Fail = p4.assertPromptSync(turn.phase4);
        if (p4Fail) return phase4Refuse(turn, p4Fail);
      }
      return null;
    }),

    /** T4, synchronous. */
    assertPrompt: request => step(request, turn => {
      let refusal = turn.refreshFailed && modeOfTurn(turn) === "enforce" ? refuse(turn, hold("candidate_refresh_failed")) : null;
      if (refusal === null && p4 && turn.phase4PromptError) {
        refusal = phase4Refuse(turn, turn.phase4PromptError);
      }
      if (refusal === null) {
        admission.markPromptPossible(turn.reservation);
        const facts = capture(turn, request), answer = admission.checkBeforePrompt({ reservation: turn.reservation, facts });
        decided(turn, request, "prompt", facts, answer, "before_prompt");
        refusal = refuse(turn, answer);
      }
      if (refusal === null && p4 && turn.phase4) {
        const p4Fail = p4.assertPromptSync(turn.phase4);
        if (p4Fail) refusal = phase4Refuse(turn, p4Fail);
      }
      turn[refusal === null ? "promptPassed" : "promptRefused"] = true;
      return refusal;
    }),

    /** Follows the provider call itself, so an early acknowledgement still settles later. */
    promptStarted: (request, operation) => step(request, turn => {
      turn.pending = true;
      Promise.resolve(operation).then(result => {
        turn.pending = false;
        const delivery = hooks.delivery?.(result);
        if (delivery === "not_dispatched" || delivery === "uncertain") {
          // The session itself may already have contacted the provider.
          close(turn, request, delivery === "not_dispatched" && !turn.sessionStep && !turn.configures
            ? "prompt_not_dispatched" : null);
        } else {
          complete(turn, request, { turnComplete: result?.turnComplete === true, outcome: result?.terminalSummary?.outcome ?? null });
        }
        releasePhase4OnSettle(turn, request, { ok: result?.ok !== false, noContact: false });
        persistPhase3Snapshot("prompt_settled");
      }, error => {
        turn.pending = false;
        close(turn, request, hooks.delivery?.(error, true) === "not_dispatched" &&
          !turn.sessionStep && !turn.configures ? "prompt_not_dispatched" : null);
        releasePhase4OnSettle(turn, request, { ok: false, noContact: false });
        persistPhase3Snapshot("prompt_rejected");
      }).catch(() => {});
      return null;
    }),

    steerDelivered: request => step(request, turn => {
      complete(turn, request, { turnComplete: false, outcome: "STEERED" });
      if (p4 && turn.phase4) {
        const ctx = turn.phase4;
        turn.phase4 = null;
        trackPhase4(p4.handleSteerFinish(ctx, { uncontacted: false }));
      }
      persistPhase3Snapshot("steer_delivered");
      return null;
    }),

    /** Adds the submission label to a delivered result. The result itself does not change. */
    submitted: (request, result) => guarded(request, async turn => {
      const submission = result?.ok === true ? await turn?.submission : null;
      if (submission) result.council = { ...object(result.council), submission };
      return null;
    }),

    /** Settles what the send left open and explains a Council refusal on its result. */
    finish: (request, result, { noContact = false } = {}) => guarded(request, turn => {
      if (!turn) return null;
      if (result?.ok === true && turn.reservation && !turn.pending && !turn.closed) {
        // A prompt-free resume: the session opened and no prompt was due.
        admission.recordAttemptEvent(turn.reservation, { type: "completed" });
        turn.closed = true;
        releasePhase4OnSettle(turn, request, { ok: true, noContact: false });
      } else {
        close(turn, request, noContact ? "adapter_no_contact" : null);
        // Never release Phase 4 capacity/claims while an early-acknowledged operation is still pending.
        if (!turn.pending) {
          releasePhase4OnSettle(turn, request, { ok: result?.ok === true, noContact });
        }
      }
      persistPhase3Snapshot("finish");
      if (turn.refusal && result?.ok === false) {
        result.council = { ...turn.refusal.council, contact: turn.outcome?.contact ?? "none", prompt: turn.outcome?.prompt ?? "not-dispatched",
          workspace: workspaceOf(turn, request) };
        // The host's own uncertain delivery is kept.
        if (result.delivery !== "uncertain") Object.assign(result, { code: turn.refusal.code, error: turn.refusal.error });
      }
      return null;
    }),
  });
}

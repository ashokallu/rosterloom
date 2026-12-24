"use strict";

// Frozen revision 04 `CouncilActivityView.v1` read-only projector (Phase 5B).
//
// Pure host-side projection: it derives one immutable, caller-authorized,
// G02-filtered, revision-bound snapshot from stored Phases 1-4 state, or from
// honest degraded baseline facts when those phases are absent. It has zero
// side effects, never starts ACP, never contacts providers, and never
// dispatches work. Evidence and workspace-trust decisions arrive as injected
// callbacks; while Phase 5A is un-integrated those callbacks fail closed
// (unknown sensitivity holds detail, unknown trust never authorizes an
// overlay) instead of guessing.
//
// The field contract below is the accepted revision 04 schema (Phase-5
// Design-04 §4.1) and must not drift: ten structurally separated dimensions
// plus an explicit custody summary, bound to
// { taskId, viewerPrincipalDigest, snapshotRevision, authzGeneration,
//   authorizedTrustEpochs, generatedAt, sourceCapabilities }.

import { createHash } from "node:crypto";

export const COUNCIL_ACTIVITY_VIEW_SCHEMA = "CouncilActivityView.v1";
export const COUNCIL_ACTIVITY_VIEW_VERSION = 1;

// Presence states for dimensions whose derivation source may be absent
// (Phase-3 policy-provider stub vocabulary).
export const PRESENCE_STATES = Object.freeze(["none", "not_applicable", "unsupported", "unavailable"]);

export const AVAILABILITY_ELIGIBILITY_STATES = Object.freeze(["observational", "checked"]);
export const DUTY_ORIGINS = Object.freeze(["baseline", "overlay", "selected"]);
export const POLICY_PROVENANCE = Object.freeze(["baseline_only", "overlay_applied"]);
export const ASSIGNMENT_OWNER_TYPES = Object.freeze(["external", "main_explicit", "skipped", "unassigned"]);
export const PROGRESS_STAGES = Object.freeze(["queuedDemand", "reserved", "contacting", "active", "reconciling", "settled", "uncertain"]);
export const COVERAGE_STATES = Object.freeze(["covered", "pending", "stale", "selfReviewedNotIndependent"]);
export const DIVERSITY_STATES = Object.freeze(["diverse", "same_family_fallback", "unknown_family"]);
export const ACTIVE_ROUND_STATES = Object.freeze(["reserved", "active_consumed", "closing", "none"]);
export const HOLD_MODES = Object.freeze(["off", "observe", "enforce", "unsupported"]);
export const COMPLETION_STATES = Object.freeze(["open", "held", "partially_verified", "verified", "owner_accepted", "cancelled"]);
export const COMPLETION_QUALIFIERS = Object.freeze([
  "without independent review",
  "with open findings",
  "with recorded local exception",
]);

// Contract-04 C10.2: a reserved round before its first assessment is shown
// without implying consumption or an extra available round. The doctrine cap
// is shown separately whenever a stricter effective limit applies.
export const DOCTRINE_ROUND_MAX = 3;

// One opaque push invalidation channel. The payload never carries root
// identities, trust-change metadata or project names (Phase-5 Design-04 §4.1).
export const AUTHZ_INVALIDATION_MESSAGE_TYPE = "codex-linux-council-activity-authz-invalidated";
export const AUTHZ_INVALIDATION_EVENT = "codex-council-activity-authz-invalidated";

const VIEWER_DIGEST_PATTERN = /^[a-z0-9]{8,64}$/;
// Safe display labels: plain-language text (including the em/en dashes used
// by the frozen §4.3 copy) with no identifier-like or path characters.
const SAFE_LABEL_PATTERN = /^[\p{L}\p{N} _.,:;()\/'’"“”+–—-]{1,400}$/u;
const REDACTED = "redacted";

function freeze(value) {
  return Object.freeze(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeLabel(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return SAFE_LABEL_PATTERN.test(trimmed) ? trimmed.slice(0, 400) : fallback;
}

// Passes non-null unsafe strings and structured evidence objects through the
// injected evidence filter instead of silently collapsing them to `null`
// (which would falsely imply absence instead of redaction).
function filteredLabel(filter, field, value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    const safe = safeLabel(value, null);
    if (safe === null) {
      const verdict = filter(field, value);
      return verdict === null || verdict === undefined ? REDACTED : safeLabel(verdict, REDACTED);
    }
    return filter(field, safe);
  }
  return filter(field, value);
}

function safeCount(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function shortDigest(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[a-f0-9]{6,16}$/.test(trimmed) ? trimmed : null;
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function presenceOf(value, fallback = "unavailable") {
  return PRESENCE_STATES.includes(value) ? value : fallback;
}

// Fail-closed evidence filter used until host-evidence-policy.mjs (Phase 5A)
// is injected. Only neutral structural facts and safe labels cross the
// projection boundary; everything else is held behind the opaque marker.
function failClosedEvidenceFilter(viewer, field, value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : REDACTED;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return safeLabel(value, REDACTED);
  return REDACTED;
}

// Fail-closed workspace-trust provider used until host-workspace-trust.mjs
// (Phase 5A) is injected: trust is never inferred, overlays never activate.
function failClosedWorkspaceTrust() {
  return freeze({ trustState: "unavailable", authorizedTrustEpochs: [] });
}

function normalizeViewer(viewer) {
  if (!isPlainObject(viewer)) return null;
  const principalDigest = typeof viewer.principalDigest === "string" &&
    VIEWER_DIGEST_PATTERN.test(viewer.principalDigest) ? viewer.principalDigest : null;
  if (principalDigest === null) return null;
  const authorizedProjects = Array.isArray(viewer.authorizedProjects)
    ? viewer.authorizedProjects.map((entry) => safeLabel(entry, null)).filter((entry) => entry !== null)
    : [];
  return freeze({ principalDigest, authorizedProjects: freeze(authorizedProjects) });
}

function projectionFailure(error) {
  return freeze({ ok: false, error: "Council activity view is unavailable", code: "view_unavailable", detail: String(error) });
}

function availabilityDimension(facts, filter) {
  const source = isPlainObject(facts.availability) ? facts.availability : null;
  if (source === null) {
    return freeze({ presence: "unavailable", enabledCount: null, roles: freeze([]), acpEnabled: null, eligibilityState: "observational" });
  }
  const roles = Array.isArray(source.roles)
    ? source.roles.map((role) => filteredLabel(filter, "availability.roles", role, null)).filter((role) => role !== null && role !== REDACTED)
    : [];
  const presence = presenceOf(source.presence, "none");
  return freeze({
    presence,
    enabledCount: presence === "none" ? safeCount(source.enabledCount, null) : null,
    roles: freeze(roles),
    acpEnabled: typeof source.acpEnabled === "boolean" ? source.acpEnabled : null,
    eligibilityState: oneOf(source.eligibilityState, AVAILABILITY_ELIGIBILITY_STATES, "observational"),
  });
}

function dutiesDimension(facts, filter) {
  const source = isPlainObject(facts.duties) ? facts.duties : null;
  if (source === null || presenceOf(source.presence, "unavailable") === "unavailable") {
    // Never collapse an unavailable derivation into a genuine zero-duty
    // result (B09): the absence of a duty source is itself the answer.
    return freeze({ presence: source === null ? "unavailable" : presenceOf(source.presence, "unavailable"), obligations: freeze([]) });
  }
  const obligations = (Array.isArray(source.obligations) ? source.obligations : []).map((duty) => freeze({
    ruleId: filteredLabel(filter, "duties.ruleId", duty?.ruleId, null),
    origin: oneOf(duty?.origin, DUTY_ORIGINS, "baseline"),
    scope: filteredLabel(filter, "duties.scope", duty?.scope, null),
    status: filteredLabel(filter, "duties.status", duty?.status, null),
    policyProvenance: oneOf(duty?.policyProvenance, POLICY_PROVENANCE, "baseline_only"),
  }));
  return freeze({ presence: presenceOf(source.presence, "none"), obligations: freeze(obligations) });
}

// The stored session status that may cross the projection boundary. An open
// session (running, waiting, starting) and a closed one (completed, failed,
// cancelled) stay distinct, and a status outside this list is absent rather
// than passed through.
const ASSIGNMENT_STATUSES = Object.freeze([
  // The lifecycle values the child task store writes.
  "starting", "running", "cancelling", "reconciliation-required", "succeeded", "failed", "cancelled",
  // The aliases older records may still carry.
  "active", "working", "waiting", "queued", "pending", "idle",
  "completed", "settled", "done", "closed", "stopped", "uncertain",
]);

/** The allowlisted status of a stored session, or null. */
function assignmentStatus(filter, value) {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  if (!ASSIGNMENT_STATUSES.includes(raw)) return null;
  return filteredLabel(filter, "assignments.status", raw, null);
}

// The states a stored status alone cannot tell apart. Null is not listed: it
// leaves the stored status to speak for itself.
const DISPLAY_STATES = Object.freeze([
  "waiting-follow-up", "idle", "stale", "cancelling", "recovering", "saved", "failed",
]);

/**
 * The measurements of a stored session.
 *
 * Only whole token counts and a non-negative rate cross the boundary, and
 * the rate keeps its fraction. No child metadata, no source and no free text
 * is projected. A value the provider did not report stays null, and a
// session with no usage at all is unavailable.
 */
function telemetryDimension(filter, telemetry) {
  if (!isPlainObject(telemetry)) return null;
  const count = (field, value) => {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    const filtered = filter(field, value);
    return Number.isSafeInteger(filtered) && filtered >= 0 ? filtered : null;
  };
  const rate = (field, value) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
    const filtered = filter(field, value);
    return typeof filtered === "number" && Number.isFinite(filtered) && filtered >= 0 ? filtered : null;
  };
  const flag = (field, value) => {
    if (typeof value !== "boolean") return false;
    return filter(field, value) === true;
  };
  const inputTokens = count("assignments.telemetry.inputTokens", telemetry.inputTokens);
  const outputTokens = count("assignments.telemetry.outputTokens", telemetry.outputTokens);
  const cacheReadTokens = count("assignments.telemetry.cacheReadTokens", telemetry.cacheReadTokens);
  // Only a share denominator: it never makes an otherwise empty sample reported.
  const cacheWriteTokens = count("assignments.telemetry.cacheWriteTokens", telemetry.cacheWriteTokens);
  const meanTokensPerSecond = rate("assignments.telemetry.meanTokensPerSecond", telemetry.meanTokensPerSecond);
  const requestCount = count("assignments.telemetry.requestCount", telemetry.requestCount);
  const tokensLive = flag("assignments.telemetry.tokensLive", telemetry.tokensLive);
  const speedLive = flag("assignments.telemetry.speedLive", telemetry.speedLive);
  const reported = [inputTokens, outputTokens, cacheReadTokens].some((value) => value !== null);
  if (!reported && meanTokensPerSecond === null) {
    return freeze({
      presence: "unavailable", inputTokens: null, outputTokens: null, cacheReadTokens: null,
      cacheWriteTokens: null, meanTokensPerSecond: null, requestCount: null, tokensLive: false, speedLive: false,
    });
  }
  return freeze({
    presence: "none", inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    meanTokensPerSecond, requestCount, tokensLive, speedLive,
  });
}

const SESSION_KEY = /^[0-9a-f]{64}$/;

// An opaque per-conversation name for one stored session, so a surface that
// already holds the child identifiers can find that exact session while the
// view carries none of them. It grants nothing.
export function councilSessionKey(conversationId, childId) {
  if (![conversationId, childId].every(id => typeof id === "string" && id.length > 0 && id.length <= 256)) return null;
  return createHash("sha256").update(JSON.stringify([conversationId, childId]), "utf8").digest("hex");
}

function recencyRankFields(filter, entry) {
  const out = {};
  for (const field of ["activityRank", "messageRank"]) {
    const value = entry?.[field];
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RANK) continue;
    const filtered = filter("assignments." + field, value);
    if (filtered === value) out[field] = value;
  }
  return out;
}

function assignmentsDimension(facts, filter) {
  const source = isPlainObject(facts.assignments) ? facts.assignments : null;
  if (source === null) {
    return freeze({ presence: "unavailable", roles: freeze([]) });
  }
  const roles = (Array.isArray(source.roles) ? source.roles : []).map((entry) => {
    const model = entry?.recorded === true ? filteredLabel(filter, "assignments.model", entry.model, null) : null;
    // The key travels only with a model the policy shows, and only if allowed.
    const linkable = typeof model === "string" && model !== REDACTED
      && typeof entry.sessionKey === "string" && SESSION_KEY.test(entry.sessionKey)
      && filter("assignments.sessionKey", true) === true;
    return freeze({
    ...(entry?.recorded === true ? {
      recorded: true,
      model,
      ...(linkable ? { sessionKey: entry.sessionKey } : {}),
      // The live status and the measurements of a stored session. Both are
      // re-projected here, so the final view is what the renderer receives.
      status: assignmentStatus(filter, entry?.status),
      live: entry?.live === true && filter("assignments.live", true) === true,
      ...(DISPLAY_STATES.includes(entry?.displayState)
        ? { displayState: filteredLabel(filter, "assignments.displayState", entry.displayState, null) }
        : {}),
      telemetry: telemetryDimension(filter, entry?.telemetry),
      // Only a relative position crosses: never a time, an identifier or text.
      ...recencyRankFields(filter, entry),
    } : {}),
    role: filteredLabel(filter, "assignments.role", entry?.role, null),
    ownerType: oneOf(entry?.ownerType, ASSIGNMENT_OWNER_TYPES, "unassigned"),
    selfReviewFlag: entry?.selfReviewFlag === true,
    reason: filteredLabel(filter, "assignments.reason", entry?.reason, null),
    });
  });
  return freeze({ presence: presenceOf(source.presence, "none"), roles: freeze(roles) });
}

function progressDimension(facts, filter) {
  const source = isPlainObject(facts.progress) ? facts.progress : null;
  if (source === null) {
    return freeze({ presence: "unavailable" });
  }
  const stages = {};
  for (const stage of PROGRESS_STAGES) stages[stage] = safeCount(source[stage], 0);
  return freeze({ presence: presenceOf(source.presence, "none"), ...stages });
}

function coverageDimension(facts, filter) {
  const source = isPlainObject(facts.coverage) ? facts.coverage : null;
  if (source === null) {
    return freeze({ presence: "unavailable", subjects: freeze([]) });
  }
  const subjects = (Array.isArray(source.subjects) ? source.subjects : []).map((entry) => freeze({
    subject: filteredLabel(filter, "coverage.subject", entry?.subject, null),
    state: oneOf(entry?.state, COVERAGE_STATES, "pending"),
    candidateDigestPrefix: shortDigest(entry?.candidateDigestPrefix),
  }));
  return freeze({ presence: presenceOf(source.presence, "none"), subjects: freeze(subjects) });
}

function diversityDimension(facts, filter) {
  const source = isPlainObject(facts.diversity) ? facts.diversity : null;
  if (source === null) {
    // Diversity is never synthesized (Phase-5 Design-04 §5.1): unknown stays
    // unknown and distinct from a shared-family fallback (B04).
    return freeze({ presence: "unavailable", state: "unknown_family", catalogBasis: null, correlatedBlindSpotNote: null });
  }
  const state = oneOf(source.state, DIVERSITY_STATES, "unknown_family");
  return freeze({
    presence: presenceOf(source.presence, "none"),
    state,
    catalogBasis: filteredLabel(filter, "diversity.catalogBasis", source.catalogBasis, null),
    correlatedBlindSpotNote: state === "same_family_fallback"
      ? filteredLabel(filter, "diversity.note", source.correlatedBlindSpotNote ?? "Shared model family: correlated blind spots possible", "Shared model family: correlated blind spots possible")
      : null,
  });
}

function critiqueAccountingDimension(facts, filter) {
  const source = isPlainObject(facts.critiqueAccounting) ? facts.critiqueAccounting : null;
  if (source === null) {
    return freeze({ presence: "unavailable", activeRoundState: "none" });
  }
  const activeRoundState = oneOf(source.activeRoundState, ACTIVE_ROUND_STATES, "none");
  const roundConsumed = safeCount(source.roundConsumed, 0);
  const roundLimitEffective = safeCount(source.roundLimitEffective, 0);
  const roundRemaining = Math.max(0, roundLimitEffective - roundConsumed);
  return freeze({
    presence: presenceOf(source.presence, "none"),
    activeRoundOrdinal: safeCount(source.activeRoundOrdinal, 0),
    activeRoundState,
    roundConsumed,
    roundLimitEffective,
    roundRemaining: safeCount(source.roundRemaining, roundRemaining),
    roundExhausted: source.roundExhausted === true || (roundLimitEffective > 0 && roundRemaining === 0),
    doctrineRoundMax: safeCount(source.doctrineRoundMax, DOCTRINE_ROUND_MAX),
    assessmentsArrived: safeCount(source.assessmentsArrived, 0),
    assessmentsRequired: safeCount(source.assessmentsRequired, 0),
    assessmentsPending: safeCount(source.assessmentsPending,
      Math.max(0, safeCount(source.assessmentsRequired, 0) - safeCount(source.assessmentsArrived, 0))),
    assessmentsDelayedOrIncomplete: safeCount(source.assessmentsDelayedOrIncomplete, 0),
  });
}

function operationalUsageDimension(facts, filter) {
  const source = isPlainObject(facts.operationalUsage) ? facts.operationalUsage : null;
  if (source === null) {
    return freeze({ presence: "unavailable" });
  }
  return freeze({
    presence: presenceOf(source.presence, "none"),
    callsActual: safeCount(source.callsActual, null),
    callsReserved: safeCount(source.callsReserved, null),
    callsUncertain: safeCount(source.callsUncertain, null),
    spendActual: typeof source.spendActual === "number" && Number.isFinite(source.spendActual) ? source.spendActual : null,
    spendBounded: typeof source.spendBounded === "number" && Number.isFinite(source.spendBounded) ? source.spendBounded : null,
    spendUncertain: typeof source.spendUncertain === "number" && Number.isFinite(source.spendUncertain) ? source.spendUncertain : null,
    tokenSummary: filteredLabel(filter, "operationalUsage.tokenSummary", source.tokenSummary, null),
    speedSummary: filteredLabel(filter, "operationalUsage.speedSummary", source.speedSummary, null),
  });
}

function holdsDimension(facts, filter) {
  const source = isPlainObject(facts.holds) ? facts.holds : null;
  if (source === null) {
    return freeze({ presence: "unavailable", list: freeze([]) });
  }
  const list = (Array.isArray(source.list) ? source.list : []).map((hold) => freeze({
    boundaryId: filteredLabel(filter, "holds.boundaryId", hold?.boundaryId, null),
    code: filteredLabel(filter, "holds.code", hold?.code, null),
    mode: oneOf(hold?.mode, HOLD_MODES, "unsupported"),
    evidenceBasis: filteredLabel(filter, "holds.evidenceBasis", hold?.evidenceBasis, null),
    summary: filteredLabel(filter, "holds.summary", hold?.summary, null),
    releasePath: filteredLabel(filter, "holds.releasePath", hold?.releasePath, null),
    unaffectedWork: filteredLabel(filter, "holds.unaffectedWork", hold?.unaffectedWork, null),
  }));
  return freeze({ presence: presenceOf(source.presence, "none"), list: freeze(list) });
}

function completionDimension(facts, filter) {
  const source = isPlainObject(facts.completion) ? facts.completion : null;
  if (source === null) {
    return freeze({ state: "open", qualifiers: freeze([]) });
  }
  const state = oneOf(source.state, COMPLETION_STATES, "open");
  // Qualified owner acceptance is never rendered as verified, and every
  // applicable qualifier is shown together (B10).
  const qualifiers = (Array.isArray(source.qualifiers) ? source.qualifiers : [])
    .map((qualifier) => oneOf(qualifier, COMPLETION_QUALIFIERS, null))
    .filter((qualifier) => qualifier !== null);
  return freeze({ state, qualifiers: freeze([...new Set(qualifiers)]) });
}

function custodyDimension(facts, filter) {
  const source = isPlainObject(facts.custody) ? facts.custody : null;
  if (source === null) {
    return freeze({ presence: "unavailable", claimState: null, dirtyCustodyHolder: null, attributionClass: null, releasePath: null });
  }
  return freeze({
    presence: presenceOf(source.presence, "none"),
    claimState: filteredLabel(filter, "custody.claimState", source.claimState, null),
    dirtyCustodyHolder: filteredLabel(filter, "custody.dirtyCustodyHolder", source.dirtyCustodyHolder, null),
    attributionClass: filteredLabel(filter, "custody.attributionClass", source.attributionClass, null),
    releasePath: filteredLabel(filter, "custody.releasePath", source.releasePath, null),
  });
}

// B01/B02 quiet rule: with duty derivation available and no duties, no
// Council assignments, no active or uncertain Council work and no holds, the
// ordinary inline thread surface renders nothing. Availability alone never
// re-enables inline chrome; it is panel-only content. An unavailable or
// unsupported duty source is never quiet by misadventure: it reports its own
// status so the user can tell "nothing is required" from "nothing is known".
function computeQuiet(view) {
  const dutiesEmpty = view.duties.presence !== "unavailable" && view.duties.presence !== "unsupported" &&
    view.duties.obligations.length === 0;
  const assignmentsEmpty = !view.assignments.roles.some(entry => !entry.recorded);
  const progressQuiet = view.progress.presence === "unavailable" ||
    (view.progress.queuedDemand === 0 && view.progress.reserved === 0 && view.progress.contacting === 0 &&
      view.progress.active === 0 && view.progress.reconciling === 0 && view.progress.uncertain === 0);
  const holdsEmpty = view.holds.list.length === 0;
  const quiet = dutiesEmpty && assignmentsEmpty && progressQuiet && holdsEmpty;
  return freeze({
    inlineQuiet: quiet,
    reason: quiet
      ? "No Council duties, assignments, active work or holds for this task"
      : (dutiesEmpty && assignmentsEmpty && progressQuiet && !holdsEmpty ? "holds" : "council-state"),
  });
}

function projectDimensions(facts, filter) {
  return freeze({
    availability: availabilityDimension(facts, filter),
    duties: dutiesDimension(facts, filter),
    assignments: assignmentsDimension(facts, filter),
    progress: progressDimension(facts, filter),
    coverage: coverageDimension(facts, filter),
    diversity: diversityDimension(facts, filter),
    critiqueAccounting: critiqueAccountingDimension(facts, filter),
    operationalUsage: operationalUsageDimension(facts, filter),
    holds: holdsDimension(facts, filter),
    completion: completionDimension(facts, filter),
    custody: custodyDimension(facts, filter),
  });
}

function sourceCapabilitiesOf(facts) {
  const source = isPlainObject(facts.sourceCapabilities) ? facts.sourceCapabilities : {};
  return freeze({
    dutyDerivation: oneOf(source.dutyDerivation, PRESENCE_STATES, "unavailable"),
    diversityCatalog: oneOf(source.diversityCatalog, PRESENCE_STATES, "unavailable"),
    roundAccounting: oneOf(source.roundAccounting, PRESENCE_STATES, "unavailable"),
    completionAuthority: oneOf(source.completionAuthority, PRESENCE_STATES, "unavailable"),
  });
}

/**
 * Build the projector. All state sources are injected so this module keeps
 * zero side effects and the un-integrated Phase 5A providers fail closed.
 *
 * options:
 *  - readStoredFacts(params) -> facts | Promise<facts>: stored Phases 1-4
 *    state (or null for the honest degraded baseline).
 *  - evidencePolicy: { filter(viewer, field, value) } — G02 pre-assembly
 *    filtering of data AND metadata. Absent => fail-closed default.
 *  - workspaceTrust: { readTrust(viewer) } -> { trustState,
 *    authorizedTrustEpochs[] }. Absent => fail-closed default.
 *  - now() -> ms timestamp, injectable for tests.
 */
export function createStoredCouncilActivityView(options = {}) {
  const readStoredFacts = typeof options.readStoredFacts === "function" ? options.readStoredFacts : null;
  const evidencePolicy = isPlainObject(options.evidencePolicy) && typeof options.evidencePolicy.filter === "function"
    ? options.evidencePolicy
    : { filter: failClosedEvidenceFilter };
  const workspaceTrust = isPlainObject(options.workspaceTrust) && typeof options.workspaceTrust.readTrust === "function"
    ? options.workspaceTrust
    : { readTrust: failClosedWorkspaceTrust };
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  let authzGeneration = 0;
  let snapshotRevision = 0;
  const invalidationListeners = new Set();

  function currentAuthzGeneration() {
    return authzGeneration;
  }

  function subscribeInvalidation(listener) {
    if (typeof listener !== "function") return () => {};
    invalidationListeners.add(listener);
    return () => invalidationListeners.delete(listener);
  }

  // Monotonic: advances on viewer-access revocation, caller-to-task change,
  // G02 disclosure-permission change or workspace-trust revocation — including
  // with ACP off and without any task-state change.
  function advanceAuthzGeneration() {
    authzGeneration += 1;
    const signal = freeze({ type: AUTHZ_INVALIDATION_MESSAGE_TYPE, authzGeneration });
    for (const listener of [...invalidationListeners]) {
      try { listener(signal); } catch { /* a detached listener never blocks the projection */ }
    }
    return authzGeneration;
  }

  async function readStoredView(params) {
    try {
      const conversationId = typeof params?.conversationId === "string" &&
        /^[A-Za-z0-9:._-]{1,256}$/.test(params.conversationId) ? params.conversationId : null;
      if (conversationId === null) return freeze({ ok: false, error: "An exact task is required", code: "bad_request" });
      const taskId = params.taskId == null ? conversationId
        : (typeof params.taskId === "string" && /^[A-Za-z0-9:._-]{1,256}$/.test(params.taskId) ? params.taskId : null);
      if (taskId === null) return freeze({ ok: false, error: "An exact task is required", code: "bad_request" });

      const viewer = normalizeViewer(params.viewerContext);
      if (viewer === null) {
        // Caller-to-task ownership could not be established host-side: fail
        // closed as denied, never trust a renderer-supplied identity.
        return freeze({ ok: false, error: "The task view is not available for this caller", code: "denied" });
      }

      const trust = await workspaceTrust.readTrust({ viewer, conversationId, taskId });
      // Trust is never inferred (§5.2): an unreadable or absent provider is
      // `unavailable`, and only a provider-reported state survives.
      const trustState = isPlainObject(trust) && typeof trust.trustState === "string" &&
        safeLabel(trust.trustState, null) !== null ? safeLabel(trust.trustState, null) : "unavailable";
      const authorizedTrustEpochs = isPlainObject(trust) && Array.isArray(trust.authorizedTrustEpochs)
        ? trust.authorizedTrustEpochs.map((epoch) => safeLabel(epoch, null)).filter((epoch) => epoch !== null)
        : [];

      let facts = null;
      if (readStoredFacts !== null) {
        facts = await readStoredFacts({ conversationId, taskId, viewer });
      }
      if (!isPlainObject(facts)) facts = {};

      const filter = (field, value) => evidencePolicy.filter(viewer, field, value);
      const dimensions = projectDimensions(facts, filter);
      const view = freeze({
        ...dimensions,
        sourceCapabilities: sourceCapabilitiesOf(facts),
      });
      const quiet = computeQuiet(view);
      snapshotRevision += 1;

      return freeze({
        ok: true,
        json: freeze({
          schema: COUNCIL_ACTIVITY_VIEW_SCHEMA,
          version: COUNCIL_ACTIVITY_VIEW_VERSION,
          conversationId,
          taskId,
          binding: freeze({
            taskId,
            viewerPrincipalDigest: viewer.principalDigest,
            snapshotRevision,
            authzGeneration,
            // Only opaque handles/epochs for roots currently authorized for
            // this viewer; zero root identities or trust-change metadata.
            authorizedTrustEpochs: freeze(authorizedTrustEpochs),
            trustState,
            generatedAt: now(),
            sourceCapabilities: view.sourceCapabilities,
          }),
          availability: view.availability,
          duties: view.duties,
          assignments: view.assignments,
          progress: view.progress,
          coverage: view.coverage,
          diversity: view.diversity,
          critiqueAccounting: view.critiqueAccounting,
          operationalUsage: view.operationalUsage,
          holds: view.holds,
          completion: view.completion,
          custody: view.custody,
          quiet,
        }),
      });
    } catch (error) {
      return projectionFailure(error);
    }
  }

  return freeze({
    readStoredView,
    advanceAuthzGeneration,
    currentAuthzGeneration,
    subscribeInvalidation,
  });
}

// ===========================================================================
// Phase 5A <-> 5B integrated adapters (MiMo-51 gaps 2–3, Design-04 §§3.7, 4.1)
// Pure factories accepting injected Phase 5A modules and stored-activity
// readers so host-council-view.mjs stays import-free and never calls load().
// ===========================================================================

const STORED_ROLES = new Set(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]);
const LIVE_ACTIVITY_STATES = new Set(["starting", "working", "cancelling", "idle"]);
const OPEN_CHILD_STATUSES = new Set(["starting", "running", "cancelling", "active", "working", "waiting", "queued", "pending", "idle"]);
const SAFE_CHILD_QUEUED = new Set(["queued", "pending", "waiting"]);
const SAFE_CHILD_CONTACTING = new Set(["contacting", "connecting", "dispatching"]);
const SAFE_CHILD_ACTIVE = new Set(["running", "active", "starting", "streaming", "working", "cancelling"]);
const SAFE_CHILD_RECONCILING = new Set(["reconciling", "cleanup_pending", "recovering"]);
const SAFE_CHILD_SETTLED = new Set(["succeeded", "completed", "settled", "stopped", "cancelled", "closed", "done"]);
const SAFE_CHILD_UNCERTAIN = new Set(["uncertain", "unknown", "failed_uncertain", "orphaned"]);
const HISTORICAL_RECONCILIATION_TITLES = new Set([
  "Session unavailable: the app restarted without resuming this ACP connection",
  "App restart interrupted the session; its last turn was confirmed complete",
  "Startup transport drained; reopen the saved session before sending a message",
  "Session unavailable: the bound ACP connection is not live in this app run",
]);

/**
 * Adapts host-evidence-policy.mjs to the { filter(viewer, field, value) }
 * contract consumed by createStoredCouncilActivityView. Fails closed to
 * REDACTED on missing module, errors, G02.a:unclassified, G02.b:prohibited,
 * or strings altered by sensitive-text redaction.
 */
export function createEvidencePolicyAdapter(evidencePolicyMod = null) {
  const hasRedact = typeof evidencePolicyMod?.redactSensitiveText === "function";
  const hasEval = typeof evidencePolicyMod?.evaluateEvidenceAccess === "function";
  if (!hasRedact || !hasEval) {
    return freeze({ filter: failClosedEvidenceFilter });
  }
  return freeze({
    filter(viewer, _field, value) {
      try {
        if (value === null || value === undefined) return null;
        if (typeof value === "number") return Number.isFinite(value) ? value : REDACTED;
        if (typeof value === "boolean") return value;
        if (typeof value === "string") {
          const cleaned = evidencePolicyMod.redactSensitiveText(value, { maxChars: 400 });
          if (cleaned !== value.replace(/\s+/gu, " ").trim()) return REDACTED;
          return safeLabel(cleaned, REDACTED);
        }
        if (isPlainObject(value) && (
          value.evidenceId !== undefined
          || value.sensitivity !== undefined
          || value.allowedAudiences !== undefined
          || value.sourceProjectCanonical !== undefined
        )) {
          const authorizedProjects = Array.isArray(viewer?.authorizedProjects) ? viewer.authorizedProjects : [];
          const sameAuthProject = typeof value.sourceProjectCanonical === "string"
            && authorizedProjects.includes(value.sourceProjectCanonical);
          const verdict = evidencePolicyMod.evaluateEvidenceAccess({
            item: value,
            movement: "display",
            recipient: typeof viewer?.principalDigest === "string" ? viewer.principalDigest : null,
            recipientProject: sameAuthProject ? value.sourceProjectCanonical : null,
            transport: "ui_projection",
          });
          if (!verdict || verdict.allowed !== true) return REDACTED;
          const summary = typeof verdict.redactedSummary === "string" ? verdict.redactedSummary : "";
          return summary ? safeLabel(summary, REDACTED) : null;
        }
        return REDACTED;
      } catch {
        return REDACTED;
      }
    },
  });
}

/**
 * Adapts host-workspace-trust.mjs to the { readTrust({ viewer }) } contract
 * consumed by createStoredCouncilActivityView, subscribing once to monotonic
 * trust invalidation so revocation wakes held subscriptions with opaque
 * { authzGeneration } only. Zero unauthorized root identities cross the seam.
 */
export function createWorkspaceTrustAdapter({
  trustStore = null,
  onInvalidated = null,
} = {}) {
  if (!trustStore || typeof trustStore.getAuthorizedTrustEpochs !== "function") {
    return freeze({
      readTrust: failClosedWorkspaceTrust,
      dispose() {},
    });
  }
  let unsubscribe = null;
  if (typeof trustStore.subscribeAuthzInvalidation === "function" && typeof onInvalidated === "function") {
    unsubscribe = trustStore.subscribeAuthzInvalidation(() => {
      try { onInvalidated(); } catch { /* notification error never rolls back revocation */ }
    });
  }
  return freeze({
    readTrust({ viewer } = {}) {
      try {
        const authorizedProjects = Array.isArray(viewer?.authorizedProjects)
          ? viewer.authorizedProjects.filter((item) => typeof item === "string" && item.trim().length > 0)
          : [];
        if (authorizedProjects.length === 0) {
          return freeze({ trustState: "unavailable", authorizedTrustEpochs: freeze([]) });
        }
        const filtered = trustStore.getAuthorizedTrustEpochs({ authorizedRootKeys: authorizedProjects });
        if (!filtered || filtered.available !== true || !isPlainObject(filtered.epochs)) {
          return freeze({ trustState: "unavailable", authorizedTrustEpochs: freeze([]) });
        }
        const epochs = [];
        let sawTrusted = false;
        let sawRevoked = false;
        let sawUnavailable = false;
        for (const key of authorizedProjects) {
          const entry = filtered.epochs[key];
          if (!isPlainObject(entry)) continue;
          if (entry.state === "trusted") sawTrusted = true;
          else if (entry.state === "revoked") sawRevoked = true;
          else if (entry.state === "unavailable") sawUnavailable = true;
          if (typeof entry.handle === "string" && Number.isSafeInteger(entry.trustEpoch)) {
            const label = safeLabel(`${entry.handle}:${entry.trustEpoch}`, null);
            if (label !== null) epochs.push(label);
          }
        }
        let trustState = "untrusted";
        if (sawUnavailable) trustState = "unavailable";
        else if (sawRevoked) trustState = "revoked";
        else if (sawTrusted) trustState = "trusted";
        return freeze({
          trustState,
          authorizedTrustEpochs: freeze(epochs),
        });
      } catch {
        return freeze({ trustState: "unavailable", authorizedTrustEpochs: freeze([]) });
      }
    },
    dispose() {
      if (typeof unsubscribe === "function") {
        const fn = unsubscribe;
        unsubscribe = null;
        fn();
      }
    },
  });
}

/**
 * Pure mapping from real stored child-session records (createStoredAcpActivityReader)
 * and optional observational councilWorkflow state (`S:29560-29640`) into
 * CouncilActivityView.v1 facts. Never fabricates duties, diversity, round
 * limits, or verified completion.
 */
/**
 * The telemetry a stored session really reported.
 *
 * Only counts the provider reported are projected. A value it did not report
 * stays null, so a surface can tell a missing value from a reported zero and
 * from a partly reported row. Nothing is summed here: the per-session rows
 * are the only numbers, so no total can count them twice. No prompt text and
 * no free text is projected.
 */
function projectChildTelemetry(child) {
  const settledTokens = isPlainObject(child.usageTokens) ? child.usageTokens : null;
  const settledSpeed = isPlainObject(child.usageSpeed) ? child.usageSpeed : null;
  const live = isPlainObject(child.usageLive) ? child.usageLive : null;
  // Mirror renderer/task-inline.js currentUsage: tokens and speed are chosen
  // separately, and a live measurement replaces its settled counterpart only
  // when its timestamp is parseable and strictly newer. A tie keeps settled.
  const newer = (partial, settled) => {
    if (!isPlainObject(partial)) return false;
    const partialAt = partial.observedAt || (live !== null ? live.observedAt : null);
    const partialTime = typeof partialAt === "string" ? Date.parse(partialAt) : NaN;
    const settledAt = settled !== null ? settled.observedAt : null;
    const settledTime = typeof settledAt === "string" ? Date.parse(settledAt) : NaN;
    return Number.isFinite(partialTime) && (!Number.isFinite(settledTime) || partialTime > settledTime);
  };
  const tokensLive = live !== null && newer(live.tokens, settledTokens);
  const speedLive = live !== null && newer(live.speed, settledSpeed);
  const tokens = tokensLive ? live.tokens : settledTokens;
  const speed = speedLive ? live.speed : settledSpeed;
  const count = value => (Number.isSafeInteger(value) && value >= 0) ? value : null;
  // The rate is a rate: it keeps its fraction.
  const rate = value => (typeof value === "number" && Number.isFinite(value) && value >= 0) ? value : null;
  const input = tokens ? count(tokens.inputTokens) : null;
  const output = tokens ? count(tokens.outputTokens) : null;
  const cached = tokens ? count(tokens.cacheReadTokens) : null;
  // From the same sample as the read count, never from the other one.
  const cacheWrite = tokens ? count(tokens.cacheWriteTokens) : null;
  const mean = speed ? rate(speed.meanTokensPerSecond) : null;
  const requests = speed ? count(speed.requestCount) : null;
  const reported = [input, output, cached].some(value => value !== null);
  if (!reported && mean === null) {
    return freeze({
      presence: "unavailable", inputTokens: null, outputTokens: null, cacheReadTokens: null,
      cacheWriteTokens: null, meanTokensPerSecond: null, requestCount: null, tokensLive: false, speedLive: false,
    });
  }
  // No child metadata and no source cross the projection boundary.
  return freeze({
    presence: "none", inputTokens: input, outputTokens: output, cacheReadTokens: cached,
    cacheWriteTokens: cacheWrite, meanTokensPerSecond: mean, requestCount: requests,
    tokensLive: tokensLive && reported,
    speedLive: speedLive && mean !== null,
  });
}
function childHasLiveActivityProof(child, status) {
  if (!OPEN_CHILD_STATUSES.has(status)) return false;
  const activityState = typeof child.activityState === "string" ? child.activityState.trim().toLowerCase() : "";
  if (!LIVE_ACTIVITY_STATES.has(activityState)) return false;
  const observedAt = child.activityObservedAt;
  if (typeof observedAt !== "string" || observedAt.trim() === "") return false;
  return Number.isFinite(Date.parse(observedAt));
}

const ACTIVITY_FRESH_MS = 45_000;
const BUSY_ACTIVITY_STATES = new Set(["starting", "working", "cancelling"]);

function isFreshActivity(observed, now) {
  return Number.isFinite(observed) && now >= observed && now - observed <= ACTIVITY_FRESH_MS;
}

function childRetainedFailedTurn(child) {
  if (child.turnStatus === "failed" || child.needsAttention === true) return true;
  if (child.phaseScope === "prompt" && typeof child.phase === "string") {
    return child.phase === "failed" && child.phaseTerminalCause !== "cancelled";
  }
  return isPlainObject(child.lastActivity) && child.lastActivity.prelaunchInterrupted !== true &&
    ["failed-unconfirmed", "failed-after-response", "write-denied"].includes(child.lastActivity.stage);
}

function childInTurn(child, currentTurnId) {
  if (typeof currentTurnId !== "string" || currentTurnId === "") return false;
  if (child.originTurnId === currentTurnId) return true;
  return Array.isArray(child.turnIds) && child.turnIds.includes(currentTurnId);
}

function cleanupReconciliationSettled(value) {
  if (value === "clean") return true;
  if (!isPlainObject(value)) return false;
  return value.disposition === "abandoned" || value.transport === "confirmed";
}

// Prior-run or already-settled reconciliation-required records are old
// failures, not current uncertainty. Live in-process fences, current-turn
// failures, and unexplained reconciliation rows stay unconfirmed.
function childIsOldReconciliationFailure(child, status, { storedOnly, currentTurnId }) {
  if (status !== "reconciliation-required") return false;
  if (child.inProcessReconciliation === true) return false;
  if (childInTurn(child, currentTurnId)) return false;
  if (cleanupReconciliationSettled(child.cleanupReconciliation)) return true;
  if (isPlainObject(child.progress) && HISTORICAL_RECONCILIATION_TITLES.has(child.progress.title)) return true;
  if (storedOnly || child.savedFallback === true) return true;
  return child.canReconcileSession === true && isPlainObject(child.progress) && child.progress.status === "failed";
}

// Mirrors the Sessions cards in renderer/task-inline.js (sessionCardStatusLabel,
// waitingForFollowUpSession and authoritativeStatusBucket), so history never
// calls a waiting, stale, saved or failed session "Running".
function childDisplayState(child, status, { storedOnly, now, currentTurnId = null }) {
  const open = status === "starting" || status === "running" || status === "cancelling";
  const saved = storedOnly || child.savedFallback === true || child.recoveryPending === true;
  if (!saved && ["preparing", "waiting", "attempting"].includes(child.automaticResume?.status)) return "recovering";
  if (saved && open) return "saved";
  if (status === "reconciliation-required") {
    if (child.inProcessReconciliation === true || childInTurn(child, currentTurnId)) return null;
    if (childIsOldReconciliationFailure(child, status, { storedOnly, currentTurnId }) || childRetainedFailedTurn(child)) {
      return "failed";
    }
    return null;
  }
  if (childRetainedFailedTurn(child)) return "failed";
  if (!open) return null;
  const activity = typeof child.activityState === "string" ? child.activityState : "";
  const observed = typeof child.activityObservedAt === "string" ? Date.parse(child.activityObservedAt) : NaN;
  const fresh = isFreshActivity(observed, now);
  const busy = BUSY_ACTIVITY_STATES.has(activity);
  if (fresh && busy) return activity === "cancelling" && status !== "cancelling" ? "cancelling" : null;
  const idle = !busy && (activity === "idle" || child.progress?.status === "idle");
  // The card badge does not age this out: an idle open session keeps waiting.
  if (status === "running" && idle) return "waiting-follow-up";
  if (!fresh && (Number.isFinite(observed) || idle)) return "stale";
  return fresh && activity === "idle" ? "idle" : null;
}

// The relative order of the stored sessions by recency, and nothing else.
//
// The renderer sorts the Assignment history by "Recent activity" and "Last
// message" without ever holding a time. Both orders come from fields the child
// task store writes and validates itself: the journal event time of the last
// activity, the last stored message time and the session creation time. A
// poll observation, a progress snapshot and any text the agent wrote are not
// inputs. A value that is not a parseable time, or that lies in the future, is
// absent rather than guessed, and an absent value never gets a rank.
const RANK_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_RANK = 1_000_000;

function storedTimeMs(value, now) {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return ms <= now + RANK_FUTURE_SKEW_MS ? ms : null;
}

// Most recent stored session event: the same inputs as the Sessions "Recent
// activity" sort in the host list route (journal activity, last message, creation).
function storedActivityMs(child, now) {
  const times = [
    storedTimeMs(isPlainObject(child.lastActivity) ? child.lastActivity.at : null, now),
    storedTimeMs(isPlainObject(child.messageTiming) ? child.messageTiming.lastMessageAt : null, now),
    storedTimeMs(child.createdAt, now),
  ].filter((value) => value !== null);
  return times.length === 0 ? null : Math.max(...times);
}

function storedMessageMs(child, now) {
  return storedTimeMs(isPlainObject(child.messageTiming) ? child.messageTiming.lastMessageAt : null, now);
}

// Dense ranks, 1 for the most recent. Equal times share a rank, so a tie is a
// tie for the reader too. A null time has no rank.
function recencyRanks(times) {
  const distinct = [...new Set(times.filter((value) => value !== null))].sort((a, b) => b - a);
  const rankOf = new Map(distinct.map((value, index) => [value, index + 1]));
  return times.map((value) => (value === null ? null : rankOf.get(value)));
}

function storedDutyFacts(evaluation) {
  if (evaluation?.advisory !== false || evaluation.simulated !== false ||
      typeof evaluation.contractId !== "string" || !/^B\d{2}$/.test(evaluation.boundary) ||
      !Array.isArray(evaluation.duties)) return null;
  const obligations = [];
  for (const duty of evaluation.duties) {
    if (duty?.status !== "due" || !/^[A-Z]\d{2}\.[a-z]$/.test(duty.subObligation)) continue;
    const overlay = typeof duty.origin === "string" && duty.origin.startsWith("overlay:");
    obligations.push(freeze({
      ruleId: duty.subObligation,
      scope: evaluation.boundary,
      origin: overlay ? "overlay" : "baseline",
      policyProvenance: overlay ? "overlay_applied" : "baseline_only",
      status: typeof duty.resolution === "string" && /^[a-z_]{1,32}$/.test(duty.resolution)
        ? duty.resolution : "due",
    }));
  }
  if (obligations.length === 0 && evaluation.duties.some(duty => duty?.status === "unclassified")) return null;
  return freeze({ presence: "none", obligations: freeze(obligations) });
}

export function buildStoredCouncilFacts({
  children = null,
  councilWorkflow = null,
  councilReporting = null,
  acpEnabled = null,
  storedOnly = false,
  now = Date.now(),
  conversationId = null,
} = {}) {
  const hasChildren = Array.isArray(children);
  const childList = hasChildren ? children.filter(isPlainObject) : [];
  const wf = isPlainObject(councilWorkflow) ? councilWorkflow : null;
  const currentTurnId = typeof wf?.turnId === "string" && wf.turnId.trim() !== "" ? wf.turnId : null;

  // Availability (observational only — never "checked" without a stored check).
  const enabledRoles = Array.isArray(wf?.enabledRoles) ? wf.enabledRoles.map(role => safeLabel(role, null)) : null;
  const wfRoles = enabledRoles !== null && !enabledRoles.includes(null) ? [...new Set(enabledRoles)] : null;
  const availability = freeze({
    presence: wfRoles === null ? "unavailable" : "none",
    enabledCount: wfRoles?.length ?? null,
    roles: freeze(wfRoles ?? []),
    acpEnabled: typeof acpEnabled === "boolean" ? acpEnabled : null,
    eligibilityState: "observational",
  });

  const mainAssignments = [];
  const recordedAssignments = [];
  const currentAssignments = [];
  if (wf && Array.isArray(wf.mainExecutionRoles)) {
    for (const role of wf.mainExecutionRoles) {
      if (!STORED_ROLES.has(role)) continue;
      mainAssignments.push(freeze({
        role,
        ownerType: "main_explicit",
        selfReviewFlag: wf.selfReview === true,
        reason: wf.selfReview === true ? "Main executes with self-review flag" : "Main-owned role",
      }));
    }
  }
  // A stored record is never proof of live execution. Never project prompt labels.
  // A repeated identifier names no exact session, so none of its rows is linked.
  const childIdCounts = new Map();
  for (const child of childList) childIdCounts.set(child.childId, (childIdCounts.get(child.childId) ?? 0) + 1);
  const activityRanks = recencyRanks(childList.map((child) => storedActivityMs(child, now)));
  const messageRanks = recencyRanks(childList.map((child) => storedMessageMs(child, now)));
  for (const [childIndex, child] of childList.entries()) {
    const sessionKey = childIdCounts.get(child.childId) === 1 ? councilSessionKey(conversationId, child.childId) : null;
    const rows = Array.isArray(child.council?.assignments) ? child.council.assignments : [];
    const currentRows = rows.filter(row => row?.current === true);
    const current = currentRows.length === 1 ? currentRows[0] : null;
    const role = (current ?? rows.at(-1))?.role;
    const status = typeof child.status === "string" ? child.status.trim().toLowerCase() : "";
    const displayState = childDisplayState(child, status, { storedOnly, now, currentTurnId });
    const live = !storedOnly && childHasLiveActivityProof(child, status);
    // The host list only overlays starting/working on the exact in-flight
    // assignment. A retained current marker can outlive that operation.
    if (sessionKey !== null && live && displayState === null && isFreshActivity(Date.parse(child.activityObservedAt), now) &&
        STORED_ROLES.has(current?.role) &&
        (child.activityState === "starting" || child.activityState === "working") &&
        current.state === child.activityState) {
      currentAssignments.push(freeze({
        role: current.role,
        ownerType: "external",
        selfReviewFlag: false,
        reason: "Host observed active Council assignment",
      }));
    }
    recordedAssignments.push(freeze({
      role: STORED_ROLES.has(role) ? role : "Unassigned",
      ownerType: "external",
      selfReviewFlag: false,
      recorded: true,
      model: typeof child.modelId === "string" ? child.modelId.slice(0, 96) : null,
      // The stored session status, so a live "running" or "waiting" session is
      // not flattened into "recorded".
      status: status === "" ? null : status.slice(0, 32),
      reason: SAFE_CHILD_SETTLED.has(status) || status === "failed"
        ? status
        : status === "reconciliation-required" && displayState === "failed"
          ? "failed"
          : "recorded",
      live,
      ...(displayState === null ? {} : { displayState }),
      ...(sessionKey === null ? {} : { sessionKey }),
      ...(activityRanks[childIndex] === null ? {} : { activityRank: activityRanks[childIndex] }),
      ...(messageRanks[childIndex] === null ? {} : { messageRank: messageRanks[childIndex] }),
      telemetry: projectChildTelemetry(child),
    }));
  }
  const assignments = (hasChildren || Array.isArray(wf?.mainExecutionRoles))
    ? freeze({ presence: "none", roles: freeze([...mainAssignments, ...recordedAssignments, ...currentAssignments]) })
    : null;

  // Progress includes observed session activity. Current Council assignments
  // require the separate role and operation binding above.
  const counts = {
    queuedDemand: 0,
    reserved: 0,
    contacting: 0,
    active: 0,
    reconciling: 0,
    settled: 0,
    uncertain: 0,
  };
  let custodyState = null;
  let dirtyHolder = null;
  let releasePath = null;
  const holdsList = [];

  if (wf && wf.held === true) {
    holdsList.push(freeze({
      boundaryId: "workflow",
      code: typeof wf.state === "string" ? safeLabel(wf.state, "held") : "held",
      mode: "unsupported",
      evidenceBasis: "stored council workflow",
      summary: "Council workflow is held in stored state",
      releasePath: null,
    }));
  }

  for (const child of childList) {
    const status = typeof child.status === "string" ? child.status.trim().toLowerCase() : "";
    if (SAFE_CHILD_QUEUED.has(status)) { counts.queuedDemand += 1; }
    else if (status === "reserved") { counts.reserved += 1; }
    else if (SAFE_CHILD_CONTACTING.has(status)) { counts.contacting += 1; }
    else if (SAFE_CHILD_ACTIVE.has(status)) {
      const shown = childDisplayState(child, status, { storedOnly, now, currentTurnId });
      const liveChild = !storedOnly && childHasLiveActivityProof(child, status);
      if (liveChild && (shown === null || shown === "cancelling")) counts.active += 1;
      else if (shown === "recovering") counts.reconciling += 1;
    }
    else if (status === "reconciliation-required") {
      const shown = childDisplayState(child, status, { storedOnly, now, currentTurnId });
      if (shown === "failed") counts.settled += 1;
      else counts.reconciling += 1;
    }
    else if (SAFE_CHILD_RECONCILING.has(status)) { counts.reconciling += 1; }
    else if (SAFE_CHILD_SETTLED.has(status) || status === "failed") { counts.settled += 1; }
    else if (SAFE_CHILD_UNCERTAIN.has(status)) {
      counts.uncertain += 1;
      holdsList.push(freeze({
        boundaryId: "delivery",
        code: "uncertain",
        mode: "unsupported",
        evidenceBasis: "stored session status",
        summary: "Stored session outcome is uncertain",
        releasePath: "Reconcile stored session before retry",
      }));
    }
    if (isPlainObject(child.worktree) && typeof child.worktree.lifecycleState === "string") {
      custodyState = safeLabel(child.worktree.lifecycleState, null);
      if (child.worktreeVerification === "unavailable") {
        dirtyHolder = "stored worktree unavailable";
        releasePath = "Inspect worktree state before reuse";
      }
    }
    if (child.cleanupReconciliation && !cleanupReconciliationSettled(child.cleanupReconciliation)) {
      const reconciliationLabel = isPlainObject(child.cleanupReconciliation)
        ? child.cleanupReconciliation.disposition ?? child.cleanupReconciliation.transport ?? "reconciliation-pending"
        : String(child.cleanupReconciliation);
      custodyState = safeLabel(reconciliationLabel, custodyState);
      dirtyHolder = dirtyHolder ?? "reconciliation pending";
    }
  }

  const progress = hasChildren ? freeze({ presence: "none", ...counts }) : null;
  const duties = storedDutyFacts(councilReporting?.dutyEvaluation);
  // Only the Council accounting source supplies calls and actual spend.
  const accounting = councilReporting?.operationalUsage;
  const operationalUsage = isPlainObject(accounting) ? freeze({
    presence: presenceOf(accounting.presence, "none"),
    callsActual: safeCount(accounting.callsActual, null),
    callsReserved: safeCount(accounting.callsReserved, null),
    callsUncertain: safeCount(accounting.callsUncertain, null),
    spendActual: accounting.spendSource === "provider-reported" &&
      Number.isFinite(accounting.spendActual) && accounting.spendActual >= 0 ? accounting.spendActual : null,
  }) : null;
  const custody = (hasChildren && custodyState !== null)
    ? freeze({
        presence: "none",
        claimState: custodyState,
        dirtyCustodyHolder: dirtyHolder,
        attributionClass: null,
        releasePath,
      })
    : null;
  const holds = (hasChildren || wf !== null)
    ? freeze({ presence: holdsList.length > 0 ? "none" : "none", list: freeze(holdsList) })
    : null;

  return freeze({
    sourceCapabilities: freeze({
      dutyDerivation: presenceOf(duties?.presence),
      diversityCatalog: "unavailable",
      roundAccounting: "unavailable",
      completionAuthority: "unavailable",
    }),
    availability,
    duties,
    assignments,
    progress,
    coverage: null,
    diversity: null,
    critiqueAccounting: null,
    operationalUsage,
    holds,
    completion: null,
    custody,
  });
}

/**
 * Host-owned stored-facts adapter wrapping a stored activity reader (never
 * calling load() or reopening the ACP runtime). Errors degrade cleanly to
 * honest `unavailable` dimensions.
 */
export function createStoredCouncilFactsAdapter({
  readActivity = null,
  readCouncilWorkflow = null,
  readCouncilReporting = null,
  getAcpEnabled = null,
} = {}) {
  return async function readStoredFacts({ conversationId, taskId, viewer } = {}) {
    let children = null;
    let storedOnly = false;
    if (typeof readActivity === "function") {
      try {
        const res = await readActivity({ conversationId, taskId, viewer });
        if (res?.ok === true && Array.isArray(res?.json?.children)) {
          children = res.json.children;
          storedOnly = res.json.storedOnly === true;
        }
      } catch {
        children = null;
      }
    }
    let councilWorkflow = null;
    if (typeof readCouncilWorkflow === "function") {
      try {
        const wf = await readCouncilWorkflow({ conversationId, taskId, viewer });
        if (isPlainObject(wf)) councilWorkflow = wf;
      } catch {
        councilWorkflow = null;
      }
    }
    let councilReporting = null;
    if (typeof readCouncilReporting === "function") {
      try {
        councilReporting = await readCouncilReporting({ conversationId, taskId });
      } catch { /* Unavailable when the reporting source cannot be read. */ }
    }
    let acpEnabled = null;
    if (typeof getAcpEnabled === "function") {
      try {
        const flag = getAcpEnabled(conversationId);
        if (typeof flag === "boolean") acpEnabled = flag;
      } catch {
        acpEnabled = null;
      }
    }
    return buildStoredCouncilFacts({ children, councilWorkflow, councilReporting, acpEnabled, storedOnly, conversationId });
  };
}

/**
 * Renderer-side snapshot acceptance rules (shared by tests and the bridge):
 * a delayed or out-of-order response must never restore revoked details or a
 * superseded completion badge.
 */
export function acceptSnapshot(snapshot, state) {
  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.binding) || !isPlainObject(state)) return false;
  const generation = snapshot.binding.authzGeneration;
  const revision = snapshot.binding.snapshotRevision;
  if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(revision)) return false;
  if (generation < state.minAcceptedAuthzGeneration) return false;
  if (generation === state.authzGeneration && Number.isSafeInteger(state.highestSnapshotRevision) &&
    revision < state.highestSnapshotRevision) return false;
  if (state.expectedTaskId != null && snapshot.binding.taskId !== state.expectedTaskId) return false;
  if (state.expectedViewerDigest != null && snapshot.binding.viewerPrincipalDigest !== state.expectedViewerDigest) return false;
  return true;
}

/**
 * The quiet-by-default rule as pure policy, so both the renderer surface and
 * focused tests share one definition (B01/B02).
 */
export function shouldRenderInlineBand(view) {
  if (!isPlainObject(view) || !isPlainObject(view.quiet)) return false;
  return view.quiet.inlineQuiet !== true;
}

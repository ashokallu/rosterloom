// Host-side Council rollout, readiness, stage/boundary policy mapping,
// pre-takeover compatibility guard, and recovery/containment decisions (M3).
//
// This module is optional offline tooling for the staged rollout. The staged
// path is locked off here: it plans and reports, and no request, file,
// environment variable, CLI flag, or caller option can enable live enforcement
// through it.
//
// Live enforcement is the owner's private mode in
// `council-production/config.json`, read by host-council-policy.mjs. Nothing
// in this module is a prerequisite for it: the stages, the sample windows and
// the adjudication below describe one way of earning confidence, not a gate.
//
// Keep this module free of imports from other host-council-* modules so
// offline tooling (scripts/council-qualification/rollout-store.mjs) can import
// `evaluateRolloutReadiness` directly without side effects or test-only deps.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const ROLLOUT_SCHEMA = "CouncilRollout.v1";
export const ROLLOUT_POLICY_DECISION_SCHEMA = "CouncilRolloutPolicyDecision.v1";
export const ROLLOUT_RECOVERY_SCHEMA = "CouncilRolloutRecoveryDecision.v1";
export const ROLLOUT_EVALUATOR_VERSION = 1;
export const PRODUCTION_DIR = "council-production";
export const ROLLOUT_DIR = "rollout";
export const ROLLOUT_STATE_FILE = "state.json";
export const MAX_ROLLOUT_STATE_BYTES = 1024 * 1024;
export const MAX_ROLLOUT_JSON_DEPTH = 32;

// The staged rollout cannot enable live enforcement. The owner's private mode is
// the only runtime switch, and this lock says nothing about it.
export const PRODUCTION_ENFORCEMENT_LOCKED = true;

export const ROLLOUT_STAGES = Object.freeze(["S01", "S02", "S03", "S04", "S05", "S06"]);
export const ROLLOUT_STATUSES = Object.freeze(["held", "prepared", "contained", "rolled_back"]);
export const EVERY_BOUNDARY = Object.freeze(
  Array.from({ length: 13 }, (_item, index) => `B${String(index + 1).padStart(2, "0")}`),
);

const S02_BOUNDARIES = Object.freeze(["B02", "B03", "B04", "B05", "B06", "B08", "B12", "B13"]);
const S03_BOUNDARIES = Object.freeze(["B02", "B03", "B04", "B05", "B06", "B07", "B08", "B12", "B13"]);
const S04_BOUNDARIES = Object.freeze([
  "B02", "B03", "B04", "B05", "B06", "B07", "B08", "B09", "B10", "B11", "B12", "B13",
]);

// Cumulative stage-to-boundary mapping matching scripts/council-qualification/rollout.mjs.
// S01 covers all boundaries in observe-only mode and never enforces.
export const STAGE_BOUNDARIES = Object.freeze({
  S01: EVERY_BOUNDARY,
  S02: S02_BOUNDARIES,
  S03: S03_BOUNDARIES,
  S04: S04_BOUNDARIES,
  S05: EVERY_BOUNDARY,
  S06: EVERY_BOUNDARY,
});

export const RECOVERY_TRIGGERS = Object.freeze(["T01", "T02", "T03", "T04", "T05", "T06", "T07"]);

const PERMISSIVE_TRIGGERS = new Set(["T01", "T02", "T03", "T07"]);
const INTEGRITY_TRIGGERS = new Set(["T04", "T06"]);
const RESTRICTIVE_TRIGGER = "T05";
const STAGE_SET = new Set(ROLLOUT_STAGES);
const STATUS_SET = new Set(ROLLOUT_STATUSES);
const BOUNDARY_SET = new Set(EVERY_BOUNDARY);
const TRIGGER_SET = new Set(RECOVERY_TRIGGERS);
const HEX64 = /^[0-9a-f]{64}$/u;

const REQUIRED_SUMMARY_KEYS = Object.freeze([
  "candidateDigest",
  "enforcementEnabled",
  "generation",
  "minimumEvaluatorVersion",
  "schema",
  "stage",
  "status",
]);
const ALLOWED_SUMMARY_KEYS = new Set([...REQUIRED_SUMMARY_KEYS, "details"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isOwnerUid(stat) {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

function isOwnerPrivateDir(stat) {
  return isOwnerUid(stat) && (stat.mode & 0o777) === 0o700;
}

function isOwnerPrivateFile(stat) {
  return isOwnerUid(stat) && (stat.mode & 0o777) === 0o600;
}

function isSafeNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function rejectDuplicateJsonKeys(text, maxDepth = MAX_ROLLOUT_JSON_DEPTH) {
  let index = 0;
  const len = text.length;

  const skipWs = () => {
    while (index < len) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };

  const readString = () => {
    if (text[index] !== '"') throw new SyntaxError("expected string");
    const start = index;
    index += 1;
    while (index < len) {
      const ch = text[index];
      if (ch === "\\") {
        index += 2;
      } else if (ch === '"') {
        index += 1;
        return JSON.parse(text.slice(start, index));
      } else {
        index += 1;
      }
    }
    throw new SyntaxError("unterminated string");
  };

  const walk = depth => {
    if (depth > maxDepth) throw new SyntaxError("json depth exceeded");
    skipWs();
    if (index >= len) throw new SyntaxError("unexpected end of json");
    const ch = text[index];
    if (ch === "{") {
      index += 1;
      skipWs();
      const seen = new Set();
      if (text[index] === "}") {
        index += 1;
        return;
      }
      while (index < len) {
        skipWs();
        const key = readString();
        if (FORBIDDEN_KEYS.has(key)) throw new SyntaxError("forbidden json key");
        if (seen.has(key)) throw new SyntaxError("duplicate json key");
        seen.add(key);
        skipWs();
        if (text[index] !== ":") throw new SyntaxError("expected colon");
        index += 1;
        walk(depth + 1);
        skipWs();
        if (text[index] === ",") {
          index += 1;
        } else if (text[index] === "}") {
          index += 1;
          return;
        } else {
          throw new SyntaxError("expected comma or closing brace");
        }
      }
      throw new SyntaxError("unterminated object");
    }
    if (ch === "[") {
      index += 1;
      skipWs();
      if (text[index] === "]") {
        index += 1;
        return;
      }
      while (index < len) {
        walk(depth + 1);
        skipWs();
        if (text[index] === ",") {
          index += 1;
        } else if (text[index] === "]") {
          index += 1;
          return;
        } else {
          throw new SyntaxError("expected comma or closing bracket");
        }
      }
      throw new SyntaxError("unterminated array");
    }
    if (ch === '"') {
      readString();
      return;
    }
    while (index < len) {
      const code = text.charCodeAt(index);
      if (code === 0x2c || code === 0x7d || code === 0x5d || code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) break;
      index += 1;
    }
  };

  walk(0);
}

/**
 * Validates the closed top-level `CouncilRollout.v1` summary.
 * Returns `{ ok: true, summary }` or `{ ok: false, reason }`.
 */
export function validateRolloutSummary(record) {
  try {
    if (!isPlainObject(record)) return Object.freeze({ ok: false, reason: "invalid_summary" });

    const ownKeys = Object.getOwnPropertyNames(record);
    if (ownKeys.some(key => FORBIDDEN_KEYS.has(key))) {
      return Object.freeze({ ok: false, reason: "forbidden_key" });
    }
    for (const key of ownKeys) {
      if (!ALLOWED_SUMMARY_KEYS.has(key)) {
        return Object.freeze({ ok: false, reason: "unexpected_top_level_field" });
      }
    }
    for (const key of REQUIRED_SUMMARY_KEYS) {
      if (!Object.hasOwn(record, key)) {
        if (key === "enforcementEnabled") return Object.freeze({ ok: false, reason: "missing_enforcement_flag" });
        return Object.freeze({ ok: false, reason: "missing_required_field" });
      }
    }

    if (record.enforcementEnabled !== false) {
      return Object.freeze({ ok: false, reason: "enforcement_forbidden" });
    }
    if (record.schema !== ROLLOUT_SCHEMA) {
      return Object.freeze({ ok: false, reason: "unsupported_schema" });
    }
    if (!isSafePositiveInt(record.generation)) {
      return Object.freeze({ ok: false, reason: "invalid_generation" });
    }
    if (typeof record.stage !== "string" || !STAGE_SET.has(record.stage)) {
      return Object.freeze({ ok: false, reason: "invalid_stage" });
    }
    if (typeof record.status !== "string" || !STATUS_SET.has(record.status)) {
      return Object.freeze({ ok: false, reason: "invalid_status" });
    }
    if (typeof record.candidateDigest !== "string" || !HEX64.test(record.candidateDigest)) {
      return Object.freeze({ ok: false, reason: "invalid_candidate_digest" });
    }
    if (!isSafeNonNegativeInt(record.minimumEvaluatorVersion)) {
      return Object.freeze({ ok: false, reason: "invalid_minimum_evaluator_version" });
    }
    if (Object.hasOwn(record, "details") && !isPlainObject(record.details)) {
      return Object.freeze({ ok: false, reason: "invalid_details" });
    }

    return Object.freeze({
      ok: true,
      summary: Object.freeze({
        schema: ROLLOUT_SCHEMA,
        generation: record.generation,
        stage: record.stage,
        status: record.status,
        candidateDigest: record.candidateDigest,
        minimumEvaluatorVersion: record.minimumEvaluatorVersion,
        enforcementEnabled: false,
      }),
    });
  } catch {
    return Object.freeze({ ok: false, reason: "invalid_summary" });
  }
}

/**
 * Pure rollout readiness check usable by offline tooling via relative import.
 *
 * `ready: true` means only that the advisory summary is valid, `prepared`, and
 * compatible with `evaluatorVersion`. It grants zero enforcement authority.
 * Always returns `{ ready: boolean, reason: string, enforcementEnabled: false }`.
 */
export function evaluateRolloutReadiness({ record, evaluatorVersion = ROLLOUT_EVALUATOR_VERSION } = {}) {
  const answer = (ready, reason) => Object.freeze({
    ready: ready === true,
    reason: String(reason),
    enforcementEnabled: false,
  });
  try {
    if (!isSafeNonNegativeInt(evaluatorVersion)) return answer(false, "invalid_evaluator_version");
    if (record === null || record === undefined) return answer(false, "absent");

    const checked = validateRolloutSummary(record);
    if (!checked.ok) return answer(false, checked.reason);

    const { summary } = checked;
    if (evaluatorVersion < summary.minimumEvaluatorVersion) {
      return answer(false, "evaluator_version_incompatible");
    }
    if (summary.status !== "prepared") {
      return answer(false, `status_${summary.status}`);
    }
    return answer(true, "prepared_and_compatible");
  } catch {
    return answer(false, "invalid_summary");
  }
}

/** Returns the frozen list of boundaries mapped to a rollout stage, or null. */
export function resolveStageBoundaries(stage) {
  if (typeof stage !== "string" || !Object.hasOwn(STAGE_BOUNDARIES, stage)) return null;
  return STAGE_BOUNDARIES[stage];
}

function unsafeRolloutError(message) {
  const error = new Error(message);
  error.code = "EUNSAFE";
  return error;
}

function verifyPrivateDirectory(dirPath, label) {
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || !isOwnerPrivateDir(stat)) {
    throw unsafeRolloutError(`${label} directory is not trusted`);
  }
  return stat;
}

function readBoundedFd(fd, maxBytes) {
  const chunkSize = 64 * 1024;
  const chunks = [];
  let total = 0;
  while (true) {
    const remaining = maxBytes - total;
    const toRead = Math.min(chunkSize, remaining + 1);
    const buffer = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buffer, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw unsafeRolloutError("rollout state file exceeds maximum size");
    }
    chunks.push(bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function readRolloutFileOwnerPrivate(rootDir) {
  const prodDir = join(rootDir, PRODUCTION_DIR);
  const directory = join(prodDir, ROLLOUT_DIR);
  const file = join(directory, ROLLOUT_STATE_FILE);
  const prodBefore = verifyPrivateDirectory(prodDir, PRODUCTION_DIR);
  const parentBefore = verifyPrivateDirectory(directory, ROLLOUT_DIR);
  const named = lstatSync(file);
  if (
    !named.isFile()
    || named.nlink !== 1
    || !isOwnerPrivateFile(named)
    || named.size > MAX_ROLLOUT_STATE_BYTES
  ) {
    throw unsafeRolloutError("rollout state file is not trusted");
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile()
      || opened.nlink !== 1
      || !isOwnerPrivateFile(opened)
      || opened.dev !== named.dev
      || opened.ino !== named.ino
      || opened.size > MAX_ROLLOUT_STATE_BYTES
    ) {
      throw unsafeRolloutError("rollout state file changed during read");
    }
    const text = readBoundedFd(fd, MAX_ROLLOUT_STATE_BYTES);
    const prodAfter = verifyPrivateDirectory(prodDir, PRODUCTION_DIR);
    const parentAfter = verifyPrivateDirectory(directory, ROLLOUT_DIR);
    if (
      prodAfter.dev !== prodBefore.dev
      || prodAfter.ino !== prodBefore.ino
      || parentAfter.dev !== parentBefore.dev
      || parentAfter.ino !== parentBefore.ino
    ) {
      throw unsafeRolloutError("rollout directory changed during read");
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

/**
 * Safely reads `<rootDir>/council-production/rollout/state.json` as an
 * untrusted advisory summary. Never throws and never grants authority.
 */
export function readRolloutSummary({ rootDir } = {}) {
  const result = (status, summary = null, reason = null) => Object.freeze({
    status,
    summary,
    reason,
    advisory: true,
    enforcementEnabled: false,
  });
  if (typeof rootDir !== "string" || !isAbsolute(rootDir)) {
    return result("absent", null, "rollout_root_not_configured");
  }
  let text;
  try {
    text = readRolloutFileOwnerPrivate(rootDir);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return result("absent", null, "rollout_state_absent");
    }
    return result("unsafe", null, "rollout_state_untrusted");
  }
  let parsed;
  try {
    rejectDuplicateJsonKeys(text);
    parsed = JSON.parse(text);
  } catch {
    return result("invalid", null, "rollout_state_corrupt");
  }
  const checked = validateRolloutSummary(parsed);
  if (!checked.ok) return result("invalid", null, checked.reason);
  return result("ok", checked.summary, "rollout_state_loaded");
}

/**
 * Pre-takeover compatibility guard (deliberately outside `evaluateRolloutReadiness`).
 *
 * Identifies an unsafe older evaluator version before any durable state mutation.
 * Strictly advisory when Council is inactive/disabled: it never prevents launching
 * the app and never silently drops existing protections.
 */
export function checkPreTakeoverCompatibility({
  rootDir,
  evaluatorVersion = ROLLOUT_EVALUATOR_VERSION,
  record = undefined,
} = {}) {
  const make = (status, safeToMutate, reason, minimumEvaluatorVersion = null, warning = null) => Object.freeze({
    status,
    safeToMutate,
    advisory: true,
    blockLaunch: false,
    dropProtections: false,
    enforcementEnabled: false,
    reason,
    evaluatorVersion: isSafeNonNegativeInt(evaluatorVersion) ? evaluatorVersion : null,
    minimumEvaluatorVersion,
    warning,
  });

  if (!isSafeNonNegativeInt(evaluatorVersion)) {
    return make(
      "untrusted_or_invalid",
      false,
      "invalid_evaluator_version",
      null,
      "Council rollout compatibility guard received an invalid evaluator version; state mutation must stay held while the app continues without dropping protections.",
    );
  }

  let summary = null;
  if (record === undefined) {
    const loaded = readRolloutSummary({ rootDir });
    if (loaded.status === "absent") {
      return make("absent", true, loaded.reason, null, null);
    }
    if (loaded.status !== "ok") {
      return make(
        "untrusted_or_invalid",
        false,
        loaded.reason,
        null,
        `Council rollout advisory state is untrusted or invalid (${loaded.reason}); state mutation must stay held, launch continues, and existing protections remain unchanged.`,
      );
    }
    summary = loaded.summary;
  } else if (record === null) {
    return make("absent", true, "rollout_state_absent", null, null);
  } else {
    const checked = validateRolloutSummary(record);
    if (!checked.ok) {
      return make(
        "untrusted_or_invalid",
        false,
        checked.reason,
        null,
        `Council rollout advisory state is untrusted or invalid (${checked.reason}); state mutation must stay held, launch continues, and existing protections remain unchanged.`,
      );
    }
    summary = checked.summary;
  }

  if (evaluatorVersion < summary.minimumEvaluatorVersion) {
    return make(
      "incompatible_older_evaluator",
      false,
      "evaluator_version_below_minimum",
      summary.minimumEvaluatorVersion,
      `Council rollout requires minimum evaluator version ${summary.minimumEvaluatorVersion} (current ${evaluatorVersion}); refusing state takeover/mutation while allowing launch without dropping protections.`,
    );
  }

  return make("compatible", true, "evaluator_compatible", summary.minimumEvaluatorVersion, null);
}

/**
 * Evaluates existing identity/authority and Phase 4 custody preconditions
 * alongside rollout readiness and stage mapping.
 *
 * Designed for controlled tests and policy inspection. The staged rollout stays
 * locked off (`productionLocked: true`, `effectiveMode` is only `"off"` or
 * `"observe"`, and `enforcementEnabled` is always `false`). It plans the
 * staged path only; the owner's private mode is what the host reads.
 */
export function planRolloutActivation({
  record,
  evaluatorVersion = ROLLOUT_EVALUATOR_VERSION,
  baseMode = "off",
  hostPreconditions = null,
  // Ignored: production enforcement cannot be unlocked by any option or input.
  allowProductionRelease: _ignoredRelease = false,
} = {}) {
  const effectiveBase = baseMode === "observe" ? "observe" : "off";
  const readiness = evaluateRolloutReadiness({ record, evaluatorVersion });
  const stage = isPlainObject(record) && typeof record.stage === "string" && STAGE_SET.has(record.stage)
    ? record.stage
    : null;
  const stageBoundaries = stage ? STAGE_BOUNDARIES[stage] : null;
  const stageSet = new Set(stageBoundaries ?? []);

  const holds = [];
  if (!readiness.ready) holds.push(`readiness:${readiness.reason}`);
  if (PRODUCTION_ENFORCEMENT_LOCKED) holds.push("production_enforcement_locked");

  const pre = isPlainObject(hostPreconditions) ? hostPreconditions : null;
  const identityChecks = pre && isPlainObject(pre.identity) ? pre.identity : null;
  const custodyChecks = pre && isPlainObject(pre.custody) ? pre.custody : null;

  const identityHolds = [];
  if (!identityChecks || identityChecks.candidateDigestMatches !== true) identityHolds.push("identity:candidate_digest_unverified");
  if (!identityChecks || identityChecks.trustedOwnerDecision !== true) identityHolds.push("identity:owner_decision_missing");
  if (!identityChecks || identityChecks.hostIdentityBound !== true) identityHolds.push("identity:host_identity_unbound");
  if (!identityChecks || identityChecks.noAuthorityExpansion !== true) identityHolds.push("identity:authority_expansion_unproven");

  const custodyHolds = [];
  if (stage !== null && stage !== "S01") {
    if (!custodyChecks || custodyChecks.phase4Active !== true) custodyHolds.push("custody:phase4_inactive");
    if (!custodyChecks || custodyChecks.storeOpened !== true) custodyHolds.push("custody:store_not_opened");
    if (!custodyChecks || custodyChecks.recovered !== true) custodyHolds.push("custody:recovery_incomplete");
    if (!custodyChecks || custodyChecks.noUncertainIntents !== true) custodyHolds.push("custody:uncertain_intents_present");
    if (!custodyChecks || custodyChecks.dirtyTransferSafe !== true) custodyHolds.push("custody:dirty_transfer_unsafe");
    if (!custodyChecks || custodyChecks.rollbackSafe !== true) custodyHolds.push("custody:rollback_unsafe");
  }

  const identityAuthoritySatisfied = identityHolds.length === 0;
  const custodySatisfied = stage !== null && (stage === "S01" || custodyHolds.length === 0);

  if (stage !== null && stage !== "S01") {
    holds.push(...identityHolds, ...custodyHolds);
  }

  // Only S02..S06 with all readiness, identity/authority, and Phase 4 custody
  // preconditions satisfied could ever be planned candidates — still locked off.
  const canPlanEnforceCandidate = stage !== null
    && stage !== "S01"
    && readiness.ready
    && identityAuthoritySatisfied
    && custodySatisfied;

  const plannedMode = stage === null
    ? effectiveBase
    : stage === "S01"
      ? (readiness.ready ? "observe" : effectiveBase)
      : (canPlanEnforceCandidate ? "enforce_candidate" : "observe");

  const plannedEnforcedBoundaries = canPlanEnforceCandidate ? stageBoundaries : Object.freeze([]);
  const boundaryModes = {};
  const boundaryPolicies = {};

  for (const boundary of EVERY_BOUNDARY) {
    const stageIncluded = stageSet.has(boundary);
    // Live production mode never becomes `enforce`.
    boundaryModes[boundary] = effectiveBase;
    const boundaryPlanned = stageIncluded && canPlanEnforceCandidate
      ? "enforce_candidate"
      : stageIncluded && stage !== null && readiness.ready
        ? "observe"
        : effectiveBase;
    const boundaryReasons = [];
    if (PRODUCTION_ENFORCEMENT_LOCKED && stageIncluded && stage !== "S01") {
      boundaryReasons.push("production_enforcement_locked");
    }
    if (!readiness.ready) boundaryReasons.push(`readiness:${readiness.reason}`);
    if (stage !== null && stage !== "S01" && stageIncluded) {
      boundaryReasons.push(...identityHolds, ...custodyHolds);
    }
    boundaryPolicies[boundary] = Object.freeze({
      boundary,
      stageIncluded,
      effectiveMode: effectiveBase,
      plannedMode: boundaryPlanned,
      held: stageIncluded && stage !== "S01",
      reasons: Object.freeze(boundaryReasons),
    });
  }

  return Object.freeze({
    schema: ROLLOUT_POLICY_DECISION_SCHEMA,
    productionLocked: PRODUCTION_ENFORCEMENT_LOCKED,
    effectiveMode: effectiveBase,
    requestedStage: stage,
    readiness,
    stageBoundaries,
    boundaryModes: Object.freeze(boundaryModes),
    boundaryPolicies: Object.freeze(boundaryPolicies),
    plannedEnforcedBoundaries,
    plannedMode,
    identityAuthoritySatisfied,
    custodySatisfied,
    holds: Object.freeze(holds),
    enforcementEnabled: false,
  });
}

/**
 * Pure recovery and containment policy decision matching Plan.md §8.2–8.3 and
 * Phase 8 trigger classes (`T01`–`T07`).
 *
 * Never downgrades existing non-waivable safeguards, never grants fresh
 * critique budget, never erases unresolved findings, and never marks
 * unverified results complete.
 */
export function evaluateRecoveryContainment({
  triggers = [],
  boundary = null,
  affectedBoundaries = [],
  currentStage = null,
  signalsComplete = true,
  fallbackPreservesMandatoryProtection = false,
  rollbackEvaluatorVersion = ROLLOUT_EVALUATOR_VERSION,
  minimumSafeEvaluatorVersion = 0,
  unrepresentableTransitions = [],
} = {}) {
  const triggerList = Array.isArray(triggers)
    ? [...new Set(triggers.filter(item => typeof item === "string"))]
    : [];
  const unknownTriggers = triggerList.filter(item => !TRIGGER_SET.has(item));
  const knownTriggers = triggerList.filter(item => TRIGGER_SET.has(item));

  const targetBoundaries = new Set();
  if (typeof boundary === "string" && BOUNDARY_SET.has(boundary)) targetBoundaries.add(boundary);
  if (Array.isArray(affectedBoundaries)) {
    for (const item of affectedBoundaries) {
      if (typeof item === "string" && BOUNDARY_SET.has(item)) targetBoundaries.add(item);
    }
  }
  const containedBoundaries = Object.freeze([...targetBoundaries].sort());

  const hasPermissive = knownTriggers.some(item => PERMISSIVE_TRIGGERS.has(item));
  const hasIntegrity = knownTriggers.some(item => INTEGRITY_TRIGGERS.has(item));
  const hasRestrictive = knownTriggers.includes(RESTRICTIVE_TRIGGER);

  const rollbackVersionInvalid = !isSafeNonNegativeInt(rollbackEvaluatorVersion)
    || !isSafeNonNegativeInt(minimumSafeEvaluatorVersion);
  const rollbackIncompatible = rollbackVersionInvalid
    || rollbackEvaluatorVersion < minimumSafeEvaluatorVersion;
  const heldTransitions = Array.isArray(unrepresentableTransitions)
    ? Object.freeze(unrepresentableTransitions.filter(item => typeof item === "string" && item.length > 0))
    : Object.freeze([]);
  const hasUnrepresentable = heldTransitions.length > 0;

  let failureClass;
  if (signalsComplete !== true || unknownTriggers.length > 0 || knownTriggers.length === 0) {
    failureClass = "uncertain";
  } else if (hasRestrictive) {
    failureClass = (hasPermissive || hasIntegrity) ? "mixed" : "restrictive";
  } else if (hasPermissive) {
    failureClass = hasIntegrity ? "mixed" : "permissive";
  } else {
    failureClass = "incompatible_migration";
  }

  let recoveryAction;
  let downgradeAllowed = false;
  if (failureClass === "permissive") {
    recoveryAction = "contain_route_retain_enforcement";
  } else if (failureClass === "restrictive") {
    if (fallbackPreservesMandatoryProtection === true && !rollbackIncompatible && !hasUnrepresentable) {
      recoveryAction = "scoped_return_to_observe";
      downgradeAllowed = true;
    } else {
      recoveryAction = "isolate_condition_retain_protection";
    }
  } else if (failureClass === "incompatible_migration") {
    recoveryAction = "hold_unsupported_transitions";
  } else {
    recoveryAction = "contain_first_await_safe_configuration";
  }

  const reasons = [];
  if (signalsComplete !== true) reasons.push("signals_incomplete");
  if (unknownTriggers.length > 0) reasons.push("unknown_trigger");
  if (knownTriggers.length === 0) reasons.push("no_recognized_trigger");
  if (rollbackIncompatible) reasons.push("rollback_below_min_safe_version");
  if (hasUnrepresentable) reasons.push("unrepresentable_transitions_held");
  if (failureClass === "restrictive" && !downgradeAllowed) {
    reasons.push("fallback_protection_unproven");
  }

  return Object.freeze({
    schema: ROLLOUT_RECOVERY_SCHEMA,
    currentStage: typeof currentStage === "string" && STAGE_SET.has(currentStage) ? currentStage : null,
    triggers: Object.freeze(knownTriggers),
    unknownTriggers: Object.freeze(unknownTriggers),
    failureClass,
    recoveryAction,
    containedBoundaries,
    stopNewAdmissions: true,
    retainSafeguards: true,
    downgradeAllowed,
    preserveGrants: true,
    preserveAcceptedDecisions: true,
    preserveOutstandingDuties: true,
    preserveReservationGenerations: true,
    preserveUncommittedWorkAndAttribution: true,
    reconcileUncertainSends: true,
    holdUnsupportedTransitions: rollbackIncompatible || hasUnrepresentable || failureClass === "incompatible_migration" || failureClass === "uncertain" || failureClass === "mixed",
    heldTransitions,
    freshCritiqueBudgetGranted: false,
    eraseUnresolvedFindings: false,
    markUnverifiedComplete: false,
    enforcementEnabled: false,
    reasons: Object.freeze(reasons),
  });
}

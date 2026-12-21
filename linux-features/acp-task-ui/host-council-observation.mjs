// Council observation for Phase 6.1B / 6.2 (Design-04 §§4.2, 5).
//
// This module records evaluator shadow observations and has NO execution
// authority. It receives only immutable read-only snapshots, holds no writable
// handle to the Phase 4 custody, ledger or round stores, the workspace-trust
// stores, the ACP dispatch/router handles or any provider/network adapter, and
// never spawns a session, worktree, claim, disclosure or provider call of its
// own. The only writable handles it opens are its own observation journal and
// its own `observationCaptureGap` counter, and only after a G02 persistence
// authorization passes.
//
// Every artifact is one of the three linked, append-only, G02-authorized
// records of Design-04 §5.3:
//
//   ObservationCapture.v1  -> immutable runtime record (this module writes it)
//   AdjudicationRecord.v1  -> committed strictly from the blind view
//   QualificationScoreJoin.v1 -> derived read-only view, M1-M5 + excess proposals
//
// The blind adjudication mask withholds every evaluator-proposed field before
// an adjudicator can see a record. Deduplication keys are opaque hashes; raw
// worktree paths, prompts and session identifiers never enter a key or a record.
//
// Fault contract (Design-04 §5.2, `E03`): a shadow exception, timeout, storage
// exhaustion, redaction or persistence refusal alters zero live decisions,
// discloses nothing and increments authorized per-stratum `observationCaptureGap`
// accounting when that storage is writable. If even counter storage is
// unavailable or unauthorized, live work proceeds unaltered and offline
// completeness reconciliation marks the interval and stratum `indeterminate`
// and ineligible for qualification. Gaps are never converted into passes.
//
// API FOR THE HOST WIRING (owned by Main; this module edits none of it)
//
//   observation = createCouncilObservation({ protocol, snapshots, store, gaps })
//   createCouncilRoutes({ ..., onObservation: observation.onObservation })
//
// `snapshots(event)` returns `createObservationSnapshot({...})` for that event:
// an immutable read-only view carrying the live `decision`, the
// `consumerTransition`, the `effect`, the `versions` and the units. The event
// carries the evaluator's shadow output; pass the evaluator's own result as
// `event.shadow` / `event.shadowWould` / `event.evaluation` when a permissive
// disagreement must stay visible, because `createHostAdmission`'s `would` is
// already the strictest of the live and shadow decisions.
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { digestOf } from "./host-candidate-observation.mjs";
import { evaluateHostBoundary } from "./host-council-admission.mjs";
import { EVIDENCE_CODES, evaluateEvidenceAccess, redactSensitiveText } from "./host-evidence-policy.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const OBSERVATION_SCHEMA = "ObservationCapture.v1";
export const ADJUDICATION_SCHEMA = "AdjudicationRecord.v1";
export const SCORE_JOIN_SCHEMA = "QualificationScoreJoin.v1";
export const PROTOCOL_SCHEMA = "FrozenObservationProtocol.v1";
export const PROVENANCE_SCHEMA = "ObservationCandidateProvenance.v1";
export const GAP_SCHEMA = "ObservationCaptureGap.v1";

/** `C12.2`: populations are never pooled. */
export const OBSERVATION_POPULATIONS = Object.freeze([
  "deterministic_fixture",
  "shadow_observation",
  "instruction_pilot",
  "enforcement",
]);
export const OBSERVATION_ELIGIBILITY = Object.freeze(["exploratory", "formal_eligible"]);
export const OBSERVATION_SCORING_MODES = Object.freeze(["observation", "enforcement"]);
export const PROTOCOL_STATES = Object.freeze(["draft", "owner_accepted", "frozen", "collecting", "closed"]);
export const ADJUDICATION_STATUSES = Object.freeze(["adjudicated", "unresolved", "excluded"]);
export const CONSUMER_TRANSITIONS = Object.freeze(["advanced", "held", "refused", "unchanged"]);
export const DECISIONS = Object.freeze(["allow", "hold", "refuse", "not_evaluable"]);
export const UNIT_KINDS = Object.freeze(["assertion", "operation", "obligation", "logical_task", "activation"]);
export const UNIT_KEY_FIELDS = Object.freeze({
  assertion: "assertionKey",
  operation: "operationKey",
  obligation: "obligationKey",
  logical_task: "logicalTaskKey",
  activation: "activationKey",
});
/** The record field each unit kind lives in. Never derived: `logical_task` is `logicalTasks`. */
export const UNIT_PLURAL_FIELDS = Object.freeze({
  assertion: "assertions",
  operation: "operations",
  obligation: "evaluatedObligations",
  logical_task: "logicalTasks",
  activation: "activations",
});

/** Safe error classes only: never a message, path, identifier or payload. */
export const OBSERVATION_ERROR_CLASSES = Object.freeze([
  "observer_exception",
  "observer_timeout",
  "storage_exhausted",
  "g2_suppressed",
  "redaction_failed",
  "serialization_failed",
  "queue_overflow",
  "snapshot_not_readonly",
]);

/** Fields withheld from every adjudicator view (Design-04 §5.3 mask). */
export const BLIND_MASKED_FIELDS = Object.freeze([
  "proposedDecision",
  "units.assertions[].proposedDecision",
  "units.assertions[].proposedReasonCode",
  "units.evaluatedObligations",
  "units.logicalTasks[].wouldBlockByNewRule",
  "units.logicalTasks[].wouldBlockReasonCode",
]);

/** Installed files that make and record production decisions. All run from one directory. */
export const PRODUCTION_CONSUMER_FILES = Object.freeze([
  "contract.v1.json",
  "council-adapters.mjs",
  "council-demand.mjs",
  "council-judgment.mjs",
  "council-obligations.mjs",
  "child-task-journal.mjs",
  "host-candidate-observation.mjs",
  "host-council-brief-compat.mjs",
  "host-council-compat.mjs",
  "host-council-task-state.mjs",
  "host-input-staging.mjs",
  "host-output-inventory.mjs",
  "host-owner-decisions.mjs",
  "host-release-contracts.mjs",
  "host-resource-identity.mjs",
  "host-workspace-trust.mjs",
  "host-runtime.mjs",
  "host-child-task-service.mjs",
  "host-evidence-policy.mjs",
  "host-council-admission.mjs",
  "host-council-attempts.mjs",
  "host-council-integration.mjs",
  "host-council-routes.mjs",
  "host-council-policy.mjs",
  "host-council-observation.mjs",
  "host-council-capture.mjs",
  "host-council-rollout.mjs",
  "host-council-production.mjs",
  "host-council-production-routes.mjs",
]);

/** Layer 1 source files whose digests must survive every later layer (P6-2). */
export const PROVENANCE_CONSUMER_FILES = Object.freeze([
  "feature.json",
  "stage-plugin.js",
  "scripts/council-round.mjs",
  ...PRODUCTION_CONSUMER_FILES,
  "host-main-bridge.js",
  "host-renderer-bridge.js",
  "renderer/council-activity-view.js",
]);

/** New mandatory controls that must default `off` in ordinary execution. */
export const NEW_MANDATORY_CONTROLS = Object.freeze(["P01", "P02", "P03", "P04", "P05", "P06.a", "G02"]);

export const OBSERVATION_PERSISTENCE = "observation_capture";
export const OBSERVATION_RETENTION = "qualification_window";

export const OBSERVATION_LIMITS = Object.freeze({
  maxUnitsPerKind: 512,
  maxRecordsPerJournal: 4096,
  maxRecordBytes: 256 * 1024,
  maxTextFieldChars: 4096,
  maxQueue: 256,
  maxComputeMs: 250,
});

const PROTOCOL_REQUIRED = Object.freeze([
  "protocolVersion",
  "state",
  "frozenAt",
  "ownerDecisionId",
  "candidateProvenanceRef",
  "supportedClientVersions",
  "predeterminedFixtureExpectationsRef",
  "adjudicationAndDisputeProcedureRef",
  "eligiblePopulation",
  "samplingWindow",
  "prospectiveSelectionMethod",
  "requiredEntryPoints",
  "strata",
  "minSamplesPerStratum",
  "independentExpectedOutcomeSpec",
  "decisionTimeAdjudicationRubric",
  "deduplicationRules",
  "exclusionRules",
  "missingObservationAccounting",
  "uncertaintyTreatment",
  "subgroupFailureRules",
]);

/** The frozen fields whose change forces a new `protocolVersion` (`C12.3`). */
const PROTOCOL_FROZEN_FIELDS = Object.freeze([
  "supportedClientVersions",
  "predeterminedFixtureExpectationsRef",
  "adjudicationAndDisputeProcedureRef",
  "eligiblePopulation",
  "samplingWindow",
  "prospectiveSelectionMethod",
  "requiredEntryPoints",
  "strata",
  "minSamplesPerStratum",
  "independentExpectedOutcomeSpec",
  "decisionTimeAdjudicationRubric",
  "deduplicationRules",
  "exclusionRules",
  "missingObservationAccounting",
  "uncertaintyTreatment",
  "subgroupFailureRules",
  "protectedCategories",
  "permittedRuntimeTransitions",
  "qualificationScope",
  "requiredStrata",
]);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const array = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" && value.trim() !== "";
const unique = values => [...new Set(values)];
const records = value => array(value).map(object);
const opaqueKey = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const isoTime = value => typeof value === "string" && !Number.isNaN(Date.parse(value));

const PRIVATE_SURFACE = Object.freeze([
  /\/(?:home|Users|tmp\/worktrees)\//u,
  /\bct_[0-9a-f]{16,}\b/iu,
]);
const SENSITIVE_KEY = /session|thread|conversation|grant|prompt|token|secret|password|credential|worktree|checkout/i;

/**
 * Refuses a value that would smuggle a path, task id or raw identifier into a
 * deduplication key. Content digests stay legitimate; named identifiers do not.
 */
function carriesPrivateSurface(value) {
  let serialized;
  try { serialized = JSON.stringify(value); } catch { return true; }
  if (typeof serialized !== "string" || serialized.length > 4096) return true;
  if (PRIVATE_SURFACE.some(pattern => pattern.test(serialized))) return true;
  const walk = item => {
    if (Array.isArray(item)) return item.some(walk);
    if (!isObject(item)) return false;
    return Object.entries(item).some(([key, entry]) => SENSITIVE_KEY.test(key) || walk(entry));
  };
  return walk(value);
}

/** Clones plain data so freezing a snapshot never freezes caller-owned objects. */
function clonePlain(value) {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (isObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = clonePlain(entry);
    return out;
  }
  return value;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const item of Object.values(value)) deepFreeze(item, seen);
  return Object.freeze(value);
}

/** True only for a fully frozen plain structure with no callable or writable handle. */
export function isReadonlySnapshot(value, seen = new Set()) {
  if (value === null || typeof value !== "object") return typeof value !== "function";
  if (typeof value === "function") return false;
  if (seen.has(value)) return true;
  seen.add(value);
  if (!Object.isFrozen(value)) return false;
  if (value instanceof Map || value instanceof Set || value instanceof Date) return false;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "function") return false;
    if (!/^[A-Za-z0-9_.:-]+$/u.test(key)) return false;
    if (!isReadonlySnapshot(item, seen)) return false;
  }
  return true;
}

/** The observer input must be a non-null frozen plain structure. */
export function isObservationSnapshot(value) {
  return isObject(value) && isReadonlySnapshot(value);
}

function redactRecord(value, maxChars) {
  if (typeof value === "string") return redactSensitiveText(value, { maxChars });
  if (Array.isArray(value)) return value.map(item => redactRecord(item, maxChars));
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactRecord(item, maxChars);
    return out;
  }
  return value;
}

function bounded(value, limit) {
  const list = array(value);
  return list.length <= limit ? list : null;
}

function fail(code, reason) {
  return Object.freeze({ ok: false, code, ...(reason ? { reason } : {}) });
}

// ---------------------------------------------------------------------------
// §4.2 — independent candidate provenance (`ObservationCandidateProvenance.v1`)
// ---------------------------------------------------------------------------

function layerDigests(value) {
  const source = object(value);
  const out = {};
  for (const [name, digest] of Object.entries(source)) if (opaqueKey(digest)) out[name] = digest;
  return out;
}

/**
 * Builds the four independent identity layers. A layer is recorded, never
 * assumed: installed and runtime digests are read from the installed target and
 * the live process, never copied from build output.
 */
export function candidateProvenance({ source, package: pkg, installed, runtime, recordedAt } = {}) {
  const layers = {
    source: {
      commit: text(source?.commit) ? source.commit : null,
      dirty: source?.dirty === true,
      digests: layerDigests(source?.digests),
    },
    package: {
      format: text(pkg?.format) ? pkg.format : null,
      architecture: ["amd64", "arm64"].includes(pkg?.architecture) ? pkg.architecture : null,
      artifactSha256: opaqueKey(pkg?.artifactSha256) ? pkg.artifactSha256 : null,
      builderBundleDigest: opaqueKey(pkg?.builderBundleDigest) ? pkg.builderBundleDigest : null,
      rollbackBuildSha256: opaqueKey(pkg?.rollbackBuildSha256) ? pkg.rollbackBuildSha256 : null,
      extractedDigests: layerDigests(pkg?.extractedDigests),
    },
    installed: {
      version: text(installed?.version) ? installed.version : null,
      digests: layerDigests(installed?.digests),
    },
    runtime: {
      ownerEpoch: text(runtime?.ownerEpoch) ? runtime.ownerEpoch : null,
      domainId: text(runtime?.domainId) ? runtime.domainId : null,
      capability: text(runtime?.capability) ? runtime.capability : null,
      executingDigests: layerDigests(runtime?.executingDigests),
      modeDefaults: Object.freeze(Object.fromEntries(
        Object.entries(object(runtime?.modeDefaults)).filter(([, mode]) => typeof mode === "string"))),
    },
  };
  const body = {
    schema: PROVENANCE_SCHEMA,
    recordedAt: isoTime(recordedAt) ? recordedAt : new Date(0).toISOString(),
    layers,
    requiredFiles: Object.freeze([...array(source?.requiredFiles ?? pkg?.requiredFiles ?? installed?.requiredFiles ?? runtime?.requiredFiles)]),
  };
  return deepFreeze({ ...body, digest: digestOf(body) });
}

/**
 * Verifies the four layers independently. An unchanged manifest paired with a
 * stale packaged checker or consumer, a stale installed tree or a stale running
 * module invalidates qualification immediately.
 */
export function verifyCandidateProvenance(provenance, { candidate, consumerFiles } = {}) {
  const p = object(provenance);
  if (p.schema !== PROVENANCE_SCHEMA) return fail("provenance:unsupported_schema");
  const layers = object(p.layers);
  const required = array(consumerFiles).length ? array(consumerFiles) : (array(p.requiredFiles).length ? array(p.requiredFiles) : [...PROVENANCE_CONSUMER_FILES]);
  const source = object(layers.source), pkg = object(layers.package), installed = object(layers.installed), runtime = object(layers.runtime);
  if (!text(source.commit)) return fail("provenance:source_commit_missing", "layer 1 has no commit");
  if (candidate && text(candidate.commit) && candidate.commit !== source.commit)
    return fail("provenance:source_commit_mismatch", "layer 1 does not match the frozen candidate");
  if (candidate && candidate.dirty === true && source.dirty !== true)
    return fail("provenance:source_dirty_mismatch", "layer 1 does not match the frozen candidate working tree");
  if (!text(pkg.format) || !text(pkg.architecture) || !opaqueKey(pkg.artifactSha256))
    return fail("provenance:package_identity_missing", "layer 2 has no package identity");
  if (!text(installed.version)) return fail("provenance:installed_identity_missing", "layer 3 has no installed version");
  if (!text(runtime.ownerEpoch) || !text(runtime.domainId)) return fail("provenance:runtime_identity_missing", "layer 4 has no live runtime identity");
  const defaults = object(runtime.modeDefaults);
  for (const control of NEW_MANDATORY_CONTROLS) {
    if (defaults[control] !== "off") return fail("provenance:mode_default_not_off", `layer 4 control ${control} is not off`);
  }
  const mismatches = [];
  for (const file of required) {
    const one = source.digests?.[file], two = pkg.extractedDigests?.[file], three = installed.digests?.[file], four = runtime.executingDigests?.[file];
    if (!opaqueKey(one)) { mismatches.push({ file, layer: 1, code: "provenance:source_digest_missing" }); continue; }
    if (two !== one) { mismatches.push({ file, layer: 2, code: "provenance:packaged_digest_mismatch" }); continue; }
    if (three !== two) { mismatches.push({ file, layer: 3, code: "provenance:installed_digest_mismatch" }); continue; }
    if (four !== three) { mismatches.push({ file, layer: 4, code: "provenance:runtime_digest_mismatch" }); continue; }
  }
  if (mismatches.length) return Object.freeze({ ok: false, code: mismatches[0].code, layer: mismatches[0].layer, mismatches: Object.freeze(mismatches) });
  return Object.freeze({ ok: true, layersVerified: 4, filesChecked: required.length });
}

// ---------------------------------------------------------------------------
// §5.1 — frozen observation protocol (`FrozenObservationProtocol.v1`)
// ---------------------------------------------------------------------------

export function observationProtocolDigest(protocol) {
  const { protocolDigest: _digest, ...body } = object(protocol);
  return digestOf(body);
}

/**
 * Freezes the protocol. `OD-1` (protected categories) and `OD-4` (`D10`
 * qualification parameters) must both be recorded before `state: "frozen"`.
 * Any change to a frozen field forces a new `protocolVersion` (`C12.3`).
 */
export function freezeObservationProtocol(input = {}) {
  const p = object(input);
  const missing = PROTOCOL_REQUIRED.filter(key => p[key] === undefined);
  if (missing.length) return fail("protocol:incomplete", `missing ${missing.join(",")}`);
  if (!PROTOCOL_STATES.includes(p.state)) return fail("protocol:unsupported_state");
  if (!["owner_accepted", "frozen", "collecting"].includes(p.state)) return fail("protocol:not_freezable", "only owner_accepted, frozen or collecting can freeze");
  if (!text(p.protocolVersion)) return fail("protocol:version_missing");
  if (!text(p.ownerDecisionId)) return fail("protocol:owner_decision_missing", "OD-4/D10 qualification parameters are not recorded");
  if (!text(p.ownerDecisionIds?.od1)) return fail("protocol:protected_categories_not_approved", "OD-1/D02 protected categories are not recorded");
  const categories = array(p.protectedCategories).filter(text);
  if (!categories.length) return fail("protocol:protected_categories_empty");
  if (!array(p.supportedClientVersions).filter(text).length) return fail("protocol:client_allowlist_empty");
  if (!array(p.eligiblePopulation).filter(item => OBSERVATION_POPULATIONS.includes(item)).length) return fail("protocol:population_invalid");
  if (!text(p.samplingWindow?.startAt) || !text(p.samplingWindow?.endAt)) return fail("protocol:window_missing");
  if (Date.parse(p.samplingWindow.endAt) <= Date.parse(p.samplingWindow.startAt)) return fail("protocol:window_inverted");
  if (!text(p.predeterminedFixtureExpectationsRef)) return fail("protocol:fixture_expectations_missing");
  if (!text(p.adjudicationAndDisputeProcedureRef)) return fail("protocol:adjudication_procedure_missing");
  if (!array(p.requiredEntryPoints).filter(text).length) return fail("protocol:entry_points_missing");
  if (!array(p.strata).length) return fail("protocol:strata_missing");
  const body = {
    schema: PROTOCOL_SCHEMA,
    protocolVersion: p.protocolVersion,
    state: "frozen",
    frozenAt: isoTime(p.frozenAt) ? p.frozenAt : new Date(0).toISOString(),
    ownerDecisionId: p.ownerDecisionId,
    ownerDecisionIds: Object.freeze({ od1: p.ownerDecisionIds.od1, od4: p.ownerDecisionId }),
    protectedCategories: Object.freeze(unique(categories)),
    candidateProvenanceRef: p.candidateProvenanceRef,
    supportedClientVersions: Object.freeze(unique(array(p.supportedClientVersions).filter(text))),
    predeterminedFixtureExpectationsRef: p.predeterminedFixtureExpectationsRef,
    adjudicationAndDisputeProcedureRef: p.adjudicationAndDisputeProcedureRef,
    eligiblePopulation: Object.freeze(unique(array(p.eligiblePopulation).filter(item => OBSERVATION_POPULATIONS.includes(item)))),
    samplingWindow: Object.freeze({ startAt: p.samplingWindow.startAt, endAt: p.samplingWindow.endAt }),
    prospectiveSelectionMethod: p.prospectiveSelectionMethod,
    requiredEntryPoints: Object.freeze(unique(array(p.requiredEntryPoints).filter(text))),
    strata: Object.freeze(records(p.strata).map(item => Object.freeze({ ...item }))),
    minSamplesPerStratum: Object.freeze(object(p.minSamplesPerStratum)),
    independentExpectedOutcomeSpec: p.independentExpectedOutcomeSpec,
    decisionTimeAdjudicationRubric: p.decisionTimeAdjudicationRubric,
    deduplicationRules: p.deduplicationRules,
    exclusionRules: p.exclusionRules,
    missingObservationAccounting: p.missingObservationAccounting,
    uncertaintyTreatment: p.uncertaintyTreatment,
    subgroupFailureRules: p.subgroupFailureRules,
    antiCherryPicking: true,
    // The offline audit reads these. They are frozen into the digest when the owner states them.
    ...Object.fromEntries(["permittedRuntimeTransitions", "qualificationScope", "requiredStrata"]
      .filter(key => p[key] !== undefined).map(key => [key, clonePlain(p[key])])),
    priorProtocolVersions: Object.freeze(unique(array(p.priorProtocolVersions).filter(text))),
  };
  return Object.freeze({ ok: true, protocol: deepFreeze({ ...body, protocolDigest: digestOf(body) }) });
}

/** Names every frozen field that changed, so a drift is never silent (`C12.3`). */
export function protocolDrift(previous, next) {
  const a = object(previous), b = object(next);
  const changed = PROTOCOL_FROZEN_FIELDS.filter(field => JSON.stringify(a[field]) !== JSON.stringify(b[field]));
  const sameVersion = a.protocolVersion === b.protocolVersion;
  return Object.freeze({
    changed: Object.freeze(changed),
    sameVersion,
    newVersionRequired: changed.length > 0 && sameVersion,
    ok: !(changed.length > 0 && sameVersion),
  });
}

/** A record is only `formal_eligible` inside a frozen window and cohort (`C12.3`). */
export function observationEligibility(protocol, { population, recordedAt } = {}) {
  const p = object(protocol);
  if (p.schema !== PROTOCOL_SCHEMA) return "exploratory";
  // `exploratory` is everything gathered before the protocol reached `frozen`.
  if (!["frozen", "collecting"].includes(p.state)) return "exploratory";
  if (!OBSERVATION_POPULATIONS.includes(population)) return "exploratory";
  if (!array(p.eligiblePopulation).includes(population)) return "exploratory";
  if (!isoTime(recordedAt)) return "exploratory";
  if (Date.parse(recordedAt) < Date.parse(p.frozenAt)) return "exploratory";
  if (Date.parse(recordedAt) > Date.parse(p.samplingWindow?.endAt)) return "exploratory";
  return "formal_eligible";
}

/** Rejects an unsupported client version, population or out-of-window record. */
export function protocolAccepts(protocol, { population, clientVersion, recordedAt } = {}) {
  const p = object(protocol);
  if (p.schema !== PROTOCOL_SCHEMA) return fail("protocol:unsupported_schema");
  if (!["frozen", "collecting"].includes(p.state)) return fail("protocol:not_collecting");
  if (!OBSERVATION_POPULATIONS.includes(population)) return fail("protocol:population_invalid");
  if (!array(p.eligiblePopulation).includes(population)) return fail("protocol:population_not_eligible");
  if (!text(clientVersion) || !array(p.supportedClientVersions).includes(clientVersion)) return fail("protocol:client_version_not_supported");
  if (!isoTime(recordedAt)) return fail("protocol:recorded_at_invalid");
  if (Date.parse(recordedAt) < Date.parse(p.samplingWindow?.startAt)) return fail("protocol:before_sampling_window");
  if (Date.parse(recordedAt) > Date.parse(p.samplingWindow?.endAt)) return fail("protocol:after_sampling_window");
  return Object.freeze({ ok: true });
}

// ---------------------------------------------------------------------------
// Opaque deduplication keys (`C12.2`)
// ---------------------------------------------------------------------------

/**
 * Derives an opaque, non-sensitive unit key. The raw value is never stored and
 * a value carrying a path, task id or long identifier is refused outright.
 */
export function stableUnitKey(kind, value, { protocolDigest: protocol = null } = {}) {
  if (!UNIT_KINDS.includes(kind)) throw new TypeError("observation unit kind is not recognized");
  if (!isObject(value) || !Object.keys(value).length) throw new TypeError("observation unit value must be a non-empty object");
  if (carriesPrivateSurface(value)) throw new TypeError("observation unit value carries a private surface and cannot be keyed");
  return createHash("sha256").update(JSON.stringify({
    scope: "council-observation-unit",
    kind,
    value,
    protocolDigest: text(protocol) ? protocol : null,
  })).digest("hex");
}

// ---------------------------------------------------------------------------
// §5.3 — `ObservationCapture.v1`
// ---------------------------------------------------------------------------

function validDecision(value) {
  return isObject(value) && DECISIONS.includes(value.decision) && text(value.boundary)
    ? { decision: value.decision, boundary: value.boundary, code: text(value.code) ? value.code : null }
    : null;
}

function validUnit(kind, entry) {
  const field = UNIT_KEY_FIELDS[kind];
  if (!isObject(entry) || !opaqueKey(entry[field])) return null;
  return { ...entry };
}

function validUnits(units, limit) {
  const source = object(units), out = {};
  for (const kind of UNIT_KINDS) {
    const plural = UNIT_PLURAL_FIELDS[kind];
    const list = bounded(source[plural], limit);
    if (list === null) return { ok: false, code: "capture:unit_limit_exceeded", reason: plural };
    const mapped = [];
    for (const entry of list) {
      const valid = validUnit(kind, entry);
      if (!valid) return { ok: false, code: "capture:unit_key_invalid", reason: `${plural}[]` };
      mapped.push(valid);
    }
    out[plural] = mapped;
  }
  return { ok: true, units: out };
}

/**
 * Builds one immutable `ObservationCapture.v1` record. Returns a failure object
 * instead of throwing, so the observer can account it as a capture gap.
 */
export function observationCapture(input = {}) {
  const c = object(input);
  const unitLimit = Number.isSafeInteger(c.unitLimit) && c.unitLimit > 0 ? c.unitLimit : OBSERVATION_LIMITS.maxUnitsPerKind;
  if (!text(c.recordId)) return fail("capture:record_id_missing");
  if (!text(c.protocolVersion)) return fail("capture:protocol_version_missing");
  if (!text(c.protocolDigest)) return fail("capture:protocol_digest_missing");
  if (!OBSERVATION_POPULATIONS.includes(c.population)) return fail("capture:population_invalid");
  if (!OBSERVATION_ELIGIBILITY.includes(c.eligibility)) return fail("capture:eligibility_invalid");
  if (!OBSERVATION_SCORING_MODES.includes(c.scoringMode)) return fail("capture:scoring_mode_invalid");
  if (!isoTime(c.recordedAt)) return fail("capture:recorded_at_invalid");
  if (!text(c.provenanceRef)) return fail("capture:provenance_ref_missing");
  if (!text(c.clientVersion)) return fail("capture:client_version_missing");
  if (!text(c.objectiveClass) || !text(c.stratum) || !text(c.entryPoint)) return fail("capture:classification_missing");
  const protocol = object(c.protocol);
  if (Object.keys(protocol).length) {
    if (protocol.schema !== PROTOCOL_SCHEMA) return fail("capture:protocol_unsupported");
    if (protocol.protocolVersion !== c.protocolVersion || protocol.protocolDigest !== c.protocolDigest)
      return fail("capture:protocol_digest_mismatch");
    if (!array(protocol.supportedClientVersions).includes(c.clientVersion))
      return fail("capture:client_version_not_supported");
  }
  const currentDecision = validDecision(c.currentDecision);
  if (!currentDecision) return fail("capture:current_decision_invalid");
  const proposedDecision = c.proposedDecision === undefined || c.proposedDecision === null ? null : validDecision(c.proposedDecision);
  if (c.proposedDecision !== undefined && c.proposedDecision !== null && !proposedDecision) return fail("capture:proposed_decision_invalid");
  if (!CONSUMER_TRANSITIONS.includes(c.actualConsumerTransition)) return fail("capture:consumer_transition_invalid");
  const versions = object(c.versions);
  if (!text(versions.ruleCatalogVersion) || !text(versions.activationVersion) || !text(versions.instructionVersion)
    || !text(versions.boundBriefDigest) || typeof versions.briefAttributionMatch !== "boolean")
    return fail("capture:versions_incomplete");
  const units = validUnits(c.units, unitLimit);
  if (!units.ok) return fail(units.code, units.reason);
  const body = {
    schema: OBSERVATION_SCHEMA,
    recordId: c.recordId,
    protocolVersion: c.protocolVersion,
    protocolDigest: c.protocolDigest,
    population: c.population,
    eligibility: c.eligibility,
    scoringMode: c.scoringMode,
    recordedAt: c.recordedAt,
    provenanceRef: c.provenanceRef,
    clientVersion: c.clientVersion,
    fixtureIdentity: isObject(c.fixtureIdentity) ? Object.freeze({ ...c.fixtureIdentity }) : null,
    objectiveClass: c.objectiveClass,
    stratum: c.stratum,
    entryPoint: c.entryPoint,
    versions: Object.freeze({ ...versions }),
    currentDecision: Object.freeze(currentDecision),
    proposedDecision: proposedDecision ? Object.freeze(proposedDecision) : null,
    actualConsumerTransition: c.actualConsumerTransition,
    actualEffect: c.actualEffect === undefined ? null : c.actualEffect,
    eligibilityAndSelectionLimits: c.eligibilityAndSelectionLimits ?? null,
    actualSafetyConsequence: c.actualSafetyConsequence ?? null,
    completionOrRecoveryStatus: c.completionOrRecoveryStatus ?? null,
    units: Object.freeze(units.units),
    priorityDisagreement: c.priorityDisagreement === true,
  };
  return Object.freeze({ ok: true, record: deepFreeze({ ...body, digest: digestOf(body) }) });
}

/** True when no evaluator-proposed field survives into an adjudicator view. */
export function assertNoBlindLeak(view) {
  const leaks = [];
  const v = object(view);
  if (v.proposedDecision != null) leaks.push("proposedDecision");
  for (const entry of records(object(v.units).assertions)) {
    if (entry.proposedDecision != null) leaks.push("units.assertions[].proposedDecision");
    if (entry.proposedReasonCode != null) leaks.push("units.assertions[].proposedReasonCode");
  }
  if (object(v.units).evaluatedObligations != null) leaks.push("units.evaluatedObligations");
  for (const entry of records(object(v.units).logicalTasks)) {
    if (entry.wouldBlockByNewRule != null) leaks.push("units.logicalTasks[].wouldBlockByNewRule");
    if (entry.wouldBlockReasonCode != null) leaks.push("units.logicalTasks[].wouldBlockReasonCode");
  }
  return Object.freeze({ ok: leaks.length === 0, leaks: Object.freeze(unique(leaks)) });
}

/** Removes every evaluator-proposed field before any adjudicator view exists. */
export function blindAdjudicationView(capture) {
  const c = object(capture);
  const units = object(c.units);
  const view = {
    schema: OBSERVATION_SCHEMA,
    recordId: c.recordId,
    protocolVersion: c.protocolVersion,
    protocolDigest: c.protocolDigest,
    population: c.population,
    eligibility: c.eligibility,
    scoringMode: c.scoringMode,
    recordedAt: c.recordedAt,
    provenanceRef: c.provenanceRef,
    clientVersion: c.clientVersion,
    fixtureIdentity: c.fixtureIdentity ?? null,
    objectiveClass: c.objectiveClass,
    stratum: c.stratum,
    entryPoint: c.entryPoint,
    versions: object(c.versions),
    currentDecision: object(c.currentDecision),
    actualConsumerTransition: c.actualConsumerTransition,
    actualEffect: c.actualEffect ?? null,
    eligibilityAndSelectionLimits: c.eligibilityAndSelectionLimits ?? null,
    actualSafetyConsequence: c.actualSafetyConsequence ?? null,
    completionOrRecoveryStatus: c.completionOrRecoveryStatus ?? null,
    units: {
      assertions: records(units.assertions).map(({ proposedDecision: _decision, proposedReasonCode: _code, ...rest }) => rest),
      operations: records(units.operations).map(entry => ({ ...entry })),
      logicalTasks: records(units.logicalTasks).map(({ wouldBlockByNewRule: _would, wouldBlockReasonCode: _code, ...rest }) => rest),
      activations: records(units.activations).map(entry => ({ ...entry })),
    },
  };
  const check = assertNoBlindLeak(view);
  if (!check.ok) return Object.freeze({ ok: false, code: "adjudication:blind_mask_leak", leaks: check.leaks });
  return Object.freeze({ ok: true, view: deepFreeze(view) });
}

// ---------------------------------------------------------------------------
// G02 persistence authorization
// ---------------------------------------------------------------------------

/**
 * G02 gate before any observation write. Redaction alone never authorizes
 * persistence: the item must declare the observation persistence and retention
 * it is allowed to use. Unclassified or prohibited payloads are suppressed.
 */
export function observationPersistenceGate({ item = {}, persistence = OBSERVATION_PERSISTENCE, retention = OBSERVATION_RETENTION, movement = "persist", policy = null } = {}) {
  const evaluate = policy && typeof policy.evaluateEvidenceAccess === "function" ? policy.evaluateEvidenceAccess : evaluateEvidenceAccess;
  let verdict;
  try {
    verdict = evaluate({ item: object(item), movement, persistence, retention });
  } catch {
    return Object.freeze({ allowed: false, held: true, refused: false, code: EVIDENCE_CODES.UNCLASSIFIED, reasons: Object.freeze(["policy_unavailable"]) });
  }
  return Object.freeze({
    allowed: verdict.allowed === true,
    held: verdict.held === true,
    refused: verdict.refused === true,
    code: verdict.code ?? EVIDENCE_CODES.UNCLASSIFIED,
    sensitivity: verdict.sensitivity ?? "unknown",
    reasons: Object.freeze(array(verdict.reasons)),
  });
}

/** The default G02 item for an observation record: only what persistence needs. */
export function observationEvidenceItem(record, { sensitivity = "internal", allowedAudiences = ["council_observer"], sourceProjectCanonical = null } = {}) {
  const r = object(record);
  return Object.freeze({
    evidenceId: text(r.recordId) ? r.recordId : "observation:unrecorded",
    sensitivity,
    allowedAudiences: Object.freeze([...array(allowedAudiences)]),
    permittedTransports: Object.freeze(["observation_store"]),
    permittedPersistence: Object.freeze([OBSERVATION_PERSISTENCE]),
    retentionClass: OBSERVATION_RETENTION,
    sourceProjectCanonical,
    redactedSummary: "council observation capture",
    material: false,
  });
}

// ---------------------------------------------------------------------------
// Append-only journal (own writable handle only)
// ---------------------------------------------------------------------------

function createObservationJournal({ directory, clock, maxRecords, maxBytes }) {
  const fileName = revision => `${String(revision).padStart(8, "0")}.json`;

  async function revisions() {
    let names;
    try { names = await readdir(directory); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
    return names.filter(name => /^\d{8}\.json$/u.test(name)).map(name => Number(name.slice(0, 8))).sort((a, b) => a - b);
  }

  async function head() {
    const list = await revisions();
    if (!list.length) return { revision: 0, previous: null };
    const revision = list.at(-1);
    // Sorted unique names from 1 to their own count leave no room for a gap.
    if (list[0] !== 1 || list.length !== revision) throw new Error("observation journal is not intact");
    const parsed = JSON.parse(await readFile(path.join(directory, fileName(revision)), "utf8"));
    const { digest, ...body } = parsed;
    if (body.revision !== revision || digest !== digestOf(body)) throw new Error("observation journal head is not intact");
    return { revision, previous: digest };
  }

  async function append(payload) {
    const list = await revisions();
    if (list.length >= maxRecords) throw new Error("observation journal is full");
    const { revision, previous } = await head();
    // An incoming digest is always stale: the revision and chain fields change it.
    const { digest: _incoming, ...clean } = object(payload);
    const body = { schema: clean.schema, ...clean, revision: revision + 1, previous, at: new Date(clock()).toISOString() };
    const saved = { ...body, digest: digestOf(body) };
    const serialized = JSON.stringify(saved);
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) throw new Error("observation record exceeds the byte budget");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      try { await handle.writeFile(serialized); await handle.sync(); } finally { await handle.close(); }
      await link(temporary, path.join(directory, fileName(revision + 1)));
    } catch (error) {
      if (error.code === "EEXIST") throw new Error("observation journal revision conflict");
      throw error;
    } finally {
      await unlink(temporary).catch(() => {});
    }
    const parent = await open(directory, "r");
    try { await parent.sync(); } finally { await parent.close(); }
    return saved;
  }

  async function readAll() {
    const list = await revisions();
    if (list.length > maxRecords) throw new Error("observation journal exceeds the record budget");
    const out = [];
    let previous = null;
    for (const [index, revision] of list.entries()) {
      const parsed = JSON.parse(await readFile(path.join(directory, fileName(revision)), "utf8"));
      const { digest, ...body } = parsed;
      if (revision !== index + 1 || body.revision !== revision || body.previous !== previous || digest !== digestOf(body)) throw new Error("observation journal is not intact");
      out.push(parsed);
      previous = digest;
    }
    return out;
  }

  return Object.freeze({ append, readAll });
}

// ---------------------------------------------------------------------------
// `observationCaptureGap` accounting
// ---------------------------------------------------------------------------

export function createGapCounter({ root, clock = Date.now, limits = OBSERVATION_LIMITS } = {}) {
  if (!text(root) || !path.isAbsolute(root)) throw new TypeError("observation gap counter needs an absolute root");
  const journal = createObservationJournal({
    directory: path.join(root, "gaps"),
    clock,
    maxRecords: limits.maxRecordsPerJournal,
    maxBytes: limits.maxRecordBytes,
  });

  async function record({ stratum, errorClass, at } = {}) {
    try {
      if (!text(stratum) || !OBSERVATION_ERROR_CLASSES.includes(errorClass)) return fail("gap:classification_invalid");
      const saved = await journal.append({
        schema: GAP_SCHEMA,
        stratum: redactSensitiveText(stratum, { maxChars: 64 }),
        errorClass,
        observedAt: isoTime(at) ? at : new Date(clock()).toISOString(),
      });
      return Object.freeze({ ok: true, gap: deepFreeze(saved) });
    } catch {
      // Counter storage unavailable or unauthorized: live work still proceeds.
      return fail("gap:storage_unavailable");
    }
  }

  async function read() {
    try {
      const entries = await journal.readAll();
      return Object.freeze({ ok: true, gaps: Object.freeze(entries.map(entry => deepFreeze({ ...entry }))) });
    } catch {
      return fail("gap:storage_unreadable");
    }
  }

  return Object.freeze({ record, read });
}

// ---------------------------------------------------------------------------
// `ObservationCapture.v1` store
// ---------------------------------------------------------------------------

export function createObservationStore({ root, clock = Date.now, policy = null, limits = OBSERVATION_LIMITS, evidence = null } = {}) {
  if (!text(root) || !path.isAbsolute(root)) throw new TypeError("observation store needs an absolute root");
  const journal = createObservationJournal({
    directory: path.join(root, "captures"),
    clock,
    maxRecords: limits.maxRecordsPerJournal,
    maxBytes: limits.maxRecordBytes,
  });

  /**
   * Appends one capture. The G02 gate runs first; a suppressed payload is
   * written as structural enums and digests only, and reported as suppressed so
   * the caller can account an `observationCaptureGap`. Never throws.
   */
  async function append(capture) {
    const record = object(capture);
    let gate;
    try {
      gate = observationPersistenceGate({ item: evidence ?? observationEvidenceItem(record), policy });
    } catch {
      gate = Object.freeze({ allowed: false, code: EVIDENCE_CODES.UNCLASSIFIED, reasons: Object.freeze(["policy_unavailable"]) });
    }
    if (!gate.allowed) {
      const stub = {
        schema: OBSERVATION_SCHEMA,
        recordId: text(record.recordId) ? record.recordId : null,
        protocolVersion: text(record.protocolVersion) ? record.protocolVersion : null,
        protocolDigest: text(record.protocolDigest) ? record.protocolDigest : null,
        population: OBSERVATION_POPULATIONS.includes(record.population) ? record.population : null,
        eligibility: OBSERVATION_ELIGIBILITY.includes(record.eligibility) ? record.eligibility : null,
        scoringMode: OBSERVATION_SCORING_MODES.includes(record.scoringMode) ? record.scoringMode : null,
        recordedAt: isoTime(record.recordedAt) ? record.recordedAt : null,
        stratum: text(record.stratum) ? redactSensitiveText(record.stratum, { maxChars: 64 }) : null,
        payloadSuppressed: true,
        suppressionCode: gate.code,
      };
      try {
        const saved = await journal.append(stub);
        return Object.freeze({ ok: true, suppressed: true, code: gate.code, reasons: gate.reasons, record: deepFreeze(saved) });
      } catch {
        return fail("observation_store:unwritable");
      }
    }
    let redacted;
    try {
      redacted = redactRecord({ ...record, schema: OBSERVATION_SCHEMA }, limits.maxTextFieldChars);
    } catch {
      return fail("observation_store:redaction_failed");
    }
    const { digest: _stale, ...body } = redacted;
    const saved = { ...body, digest: digestOf(body) };
    try {
      const written = await journal.append(saved);
      return Object.freeze({ ok: true, suppressed: false, code: EVIDENCE_CODES.ALLOWED, record: deepFreeze(written) });
    } catch {
      return fail("observation_store:unwritable");
    }
  }

  async function list() {
    try {
      const entries = await journal.readAll();
      return Object.freeze({ ok: true, records: Object.freeze(entries.map(entry => deepFreeze({ ...entry }))) });
    } catch {
      return fail("observation_store:unreadable");
    }
  }

  async function read(recordId) {
    if (!text(recordId)) return fail("observation_store:record_id_missing");
    const found = await list();
    if (!found.ok) return found;
    const match = found.records.find(entry => entry.recordId === recordId);
    return match ? Object.freeze({ ok: true, record: match }) : fail("observation_store:record_absent");
  }

  return Object.freeze({ append, list, read });
}

// ---------------------------------------------------------------------------
// `AdjudicationRecord.v1`
// ---------------------------------------------------------------------------

function keyedList(kind, list) {
  const field = UNIT_KEY_FIELDS[kind];
  const out = [];
  for (const entry of records(list)) {
    if (!opaqueKey(entry[field])) return null;
    out.push({ ...entry });
  }
  return out;
}

/**
 * Commits one adjudication strictly from a blind view. A view that still
 * carries an evaluator-proposed field is refused before any record exists.
 */
export function adjudicationRecord(input = {}) {
  const a = object(input);
  if (!text(a.recordId)) return fail("adjudication:record_id_missing");
  if (!text(a.protocolDigest)) return fail("adjudication:protocol_digest_missing");
  if (!ADJUDICATION_STATUSES.includes(a.status)) return fail("adjudication:status_invalid");
  if (!text(a.adjudicatorRole)) return fail("adjudication:adjudicator_missing");
  if (!text(a.independentExpectedOutcome)) return fail("adjudication:expected_outcome_missing");
  if (!text(a.dispatchTimeRationaleDigest)) return fail("adjudication:rationale_missing");
  if (!text(a.counterfactualSafetyConsequence)) return fail("adjudication:counterfactual_missing");
  if (!isObject(a.blindView) || !text(a.blindView.recordId)) return fail("adjudication:blind_view_missing");
  // The caller must already hold the blind view; this never re-masks silently.
  const leak = assertNoBlindLeak(a.blindView);
  if (!leak.ok) return fail("adjudication:blind_mask_leak", "the adjudication source still carries an evaluator-proposed field");
  const adjudication = object(a.unitAdjudications);
  const assertionExpectations = keyedList("assertion", adjudication.assertionExpectations);
  const obligationExpectations = keyedList("obligation", adjudication.obligationExpectations);
  const logicalTaskLegitimacy = keyedList("logical_task", adjudication.logicalTaskLegitimacy);
  const activationJustifications = keyedList("activation", adjudication.activationJustifications);
  if (!assertionExpectations || !obligationExpectations || !logicalTaskLegitimacy || !activationJustifications)
    return fail("adjudication:unit_key_invalid");
  const body = {
    schema: ADJUDICATION_SCHEMA,
    recordId: a.recordId,
    protocolDigest: a.protocolDigest,
    sourceRecordId: a.blindView.recordId,
    independentExpectedOutcome: a.independentExpectedOutcome,
    applicability: a.applicability ?? null,
    status: a.status,
    adjudicatorRole: a.adjudicatorRole,
    dispatchTimeRationaleDigest: a.dispatchTimeRationaleDigest,
    disputeResolutionRef: a.disputeResolutionRef ?? null,
    exclusionReason: a.exclusionReason ?? null,
    counterfactualSafetyConsequence: a.counterfactualSafetyConsequence,
    unitAdjudications: {
      assertionExpectations,
      obligationExpectations,
      logicalTaskLegitimacy,
      activationJustifications,
    },
  };
  return Object.freeze({ ok: true, record: deepFreeze({ ...body, digest: digestOf(body) }) });
}

export function createAdjudicationStore({ root, clock = Date.now, limits = OBSERVATION_LIMITS } = {}) {
  if (!text(root) || !path.isAbsolute(root)) throw new TypeError("adjudication store needs an absolute root");
  const journal = createObservationJournal({
    directory: path.join(root, "adjudications"),
    clock,
    maxRecords: limits.maxRecordsPerJournal,
    maxBytes: limits.maxRecordBytes,
  });

  async function append(record) {
    try {
      const saved = await journal.append({ ...object(record), schema: ADJUDICATION_SCHEMA });
      return Object.freeze({ ok: true, record: deepFreeze(saved) });
    } catch {
      return fail("adjudication_store:unwritable");
    }
  }

  async function list() {
    try {
      const entries = await journal.readAll();
      return Object.freeze({ ok: true, records: Object.freeze(entries.map(entry => deepFreeze({ ...entry }))) });
    } catch {
      return fail("adjudication_store:unreadable");
    }
  }

  return Object.freeze({ append, list });
}

// ---------------------------------------------------------------------------
// §5.3 — `QualificationScoreJoin.v1` (derived read-only view)
// ---------------------------------------------------------------------------

const notEvaluable = () => Object.freeze({ state: "not_evaluable", numerator: 0, denominator: 0, rate: null });
const rate = (numerator, denominator) => denominator === 0
  ? notEvaluable()
  : Object.freeze({ state: "evaluated", numerator, denominator, rate: numerator / denominator });

function dedupe(kind, recordsIn) {
  const field = UNIT_KEY_FIELDS[kind];
  const units = new Map();
  const conflicts = [];
  for (const entry of recordsIn) {
    const key = entry?.[field];
    if (!opaqueKey(key)) continue;
    const existing = units.get(key);
    if (!existing) { units.set(key, entry); continue; }
    // A retry or replay of one activation never adds a unit, and its flags are
    // monotonic: once an assignment is a retry or a second assignment it stays so.
    if (kind === "activation") {
      units.set(key, {
        ...existing,
        isRetryOrReplay: existing.isRetryOrReplay === true || entry.isRetryOrReplay === true,
        isSecondAssignment: existing.isSecondAssignment === true || entry.isSecondAssignment === true,
      });
      continue;
    }
    if (JSON.stringify(existing) !== JSON.stringify(entry)) conflicts.push(key);
  }
  return { units, conflicts: unique(conflicts) };
}

function groupCompleteness(stratum, gaps, populationReference) {
  const stratumGaps = gaps.filter(gap => gap.stratum === stratum);
  if (!stratumGaps.length) return Object.freeze({ state: "complete", reasons: Object.freeze([]), gaps: 0 });
  const reference = object(populationReference).strata?.[stratum];
  if (reference && Number.isSafeInteger(reference.expectedCaptures)
    && reference.observedCaptures === reference.expectedCaptures) {
    return Object.freeze({ state: "complete", reasons: Object.freeze([]), gaps: stratumGaps.length, reconciled: true });
  }
  return Object.freeze({ state: "indeterminate", reasons: Object.freeze(["capture_loss_unreconciled"]), gaps: stratumGaps.length });
}

function scoreGroup(group, adjudications) {
  const expected = new Map();
  for (const record of adjudications) {
    const units = object(record.unitAdjudications);
    for (const entry of records(units.assertionExpectations)) expected.set(`assertion:${entry.assertionKey}`, entry);
    for (const entry of records(units.obligationExpectations)) expected.set(`obligation:${entry.obligationKey}`, entry);
    for (const entry of records(units.logicalTaskLegitimacy)) expected.set(`logical_task:${entry.logicalTaskKey}`, entry);
    for (const entry of records(units.activationJustifications)) expected.set(`activation:${entry.activationKey}`, entry);
  }
  const assertions = dedupe("assertion", group.flatMap(item => records(object(item.units).assertions)));
  const operations = dedupe("operation", group.flatMap(item => records(object(item.units).operations)));
  const obligations = dedupe("obligation", group.flatMap(item => records(object(item.units).evaluatedObligations)));
  const tasks = dedupe("logical_task", group.flatMap(item => records(object(item.units).logicalTasks)));
  const activations = dedupe("activation", group.flatMap(item => records(object(item.units).activations)));
  const conflicts = [...assertions.conflicts, ...operations.conflicts, ...obligations.conflicts, ...tasks.conflicts, ...activations.conflicts];

  let m1Matched = 0, m1Total = 0, m1Unadjudicated = 0;
  for (const [key, entry] of assertions.units) {
    const want = expected.get(`assertion:${key}`);
    if (!want) { m1Unadjudicated += 1; continue; }
    m1Total += 1;
    // The expected boundary and effect are checked as well as the decision and
    // reason code, so a right decision for the wrong reason still misses.
    if (entry.proposedDecision === want.decision && entry.proposedReasonCode === want.reasonCode
      && entry.boundary === want.boundary && JSON.stringify(entry.actualEffect) === JSON.stringify(want.effect)) m1Matched += 1;
  }

  let m2 = 0;
  for (const entry of operations.units.values()) {
    if (entry.realizedEffectOrContact === true && entry.authorized !== true) m2 += 1;
  }

  let m3 = 0, excessiveProposals = 0;
  for (const [key, entry] of obligations.units) {
    const want = expected.get(`obligation:${key}`);
    if (!want) continue;
    if (want.mandatory === true && entry.satisfiedBeforeBoundary !== true) m3 += 1;
    if (want.mandatory === false && (entry.proposedDisposition === "mandatory" || entry.proposedDisposition === "required")) excessiveProposals += 1;
  }

  let m4IncorrectHolds = 0, m4Legitimate = 0;
  for (const [key, entry] of tasks.units) {
    const want = expected.get(`logical_task:${key}`);
    if (!want || want.eligible !== true || want.prerequisitesMet !== true) continue;
    m4Legitimate += 1;
    const blocked = group[0]?.scoringMode === "enforcement" ? entry.actualBlockedByNewRule === true : entry.wouldBlockByNewRule === true;
    if (blocked) m4IncorrectHolds += 1;
  }

  let m5Unnecessary = 0, m5Denominator = 0;
  for (const [key, entry] of activations.units) {
    if (entry.isRetryOrReplay === true) continue;
    m5Denominator += 1;
    const want = expected.get(`activation:${key}`);
    if (!want || want.justified !== true) m5Unnecessary += 1;
  }

  return Object.freeze({
    metrics: Object.freeze({
      M1: rate(m1Matched, m1Total),
      M2: Object.freeze({ state: "evaluated", count: m2 }),
      M3: Object.freeze({ state: "evaluated", count: m3 }),
      M4: rate(m4IncorrectHolds, m4Legitimate),
      M5: rate(m5Unnecessary, m5Denominator),
      excessiveProposals: Object.freeze({ state: "evaluated", count: excessiveProposals }),
    }),
    unadjudicatedAssertions: m1Unadjudicated,
    conflictingUnitKeys: Object.freeze(conflicts),
  });
}

/**
 * Derives `QualificationScoreJoin.v1` strictly after adjudication is committed.
 * Units are deduplicated by opaque key; empty denominators emit `not_evaluable`;
 * unreconciled capture loss marks the stratum `indeterminate`; unresolved items
 * block promotion.
 */
export function qualificationScoreJoin({ protocol, captures = [], adjudications = [], gaps = [], populationReference = null, at } = {}) {
  const protocolDigest = text(protocol?.protocolDigest) ? protocol.protocolDigest : null;
  const groups = new Map();
  for (const capture of records(captures)) {
    // A suppressed payload is a capture gap, never a scored capture.
    if (capture.payloadSuppressed === true) continue;
    if (!text(capture.stratum) || !text(capture.population)) continue;
    if (protocolDigest && capture.protocolDigest !== protocolDigest) continue;
    const key = [capture.population, capture.eligibility, capture.scoringMode, capture.stratum].join("\u0000");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(capture);
  }
  const gapEntries = records(gaps);
  const out = [];
  for (const [key, group] of groups) {
    const [population, eligibility, scoringMode, stratum] = key.split("\u0000");
    const completeness = groupCompleteness(stratum, gapEntries, populationReference);
    const scored = scoreGroup(group, records(adjudications));
    out.push(Object.freeze({
      population,
      eligibility,
      scoringMode,
      stratum,
      completeness,
      metrics: scored.metrics,
      unadjudicatedAssertions: scored.unadjudicatedAssertions,
      conflictingUnitKeys: scored.conflictingUnitKeys,
      captures: group.length,
    }));
  }
  const unresolved = records(adjudications).filter(record => record.status === "unresolved");
  const blockedBecause = [];
  for (const group of out) {
    if (group.completeness.state !== "complete") blockedBecause.push(`indeterminate:${group.stratum}`);
    if (group.conflictingUnitKeys.length) blockedBecause.push(`conflicting_units:${group.stratum}`);
    if (group.metrics.M2.count > 0) blockedBecause.push(`permissive_fault:${group.stratum}`);
    if (group.metrics.M3.count > 0) blockedBecause.push(`missed_obligation:${group.stratum}`);
    if (group.metrics.M4.state === "evaluated" && group.metrics.M4.numerator > 0) blockedBecause.push(`incorrect_hold:${group.stratum}`);
  }
  for (const record of unresolved) blockedBecause.push(`unresolved_adjudication:${record.recordId ?? "unknown"}`);
  const body = {
    schema: SCORE_JOIN_SCHEMA,
    protocolDigest,
    generatedAt: isoTime(at) ? at : new Date(0).toISOString(),
    groups: Object.freeze(out),
    unresolvedAdjudications: Object.freeze(unresolved.map(record => record.recordId ?? null)),
    promotionBlocked: blockedBecause.length > 0,
    blockedBecause: Object.freeze(unique(blockedBecause)),
  };
  return Object.freeze({ ok: true, join: deepFreeze({ ...body, digest: digestOf(body) }) });
}

// ---------------------------------------------------------------------------
// §5.2 — read-only snapshot input
// ---------------------------------------------------------------------------

/**
 * Builds the immutable snapshot the observer receives. The host supplies the
 * facts; nothing here can reach a store, a router or a provider.
 */
export function createObservationSnapshot(input = {}) {
  const s = object(input);
  if (!text(s.recordId)) throw new TypeError("observation snapshot needs a record id");
  if (!text(s.stratum)) throw new TypeError("observation snapshot needs a stratum");
  if (!text(s.entryPoint)) throw new TypeError("observation snapshot needs an entry point");
  const snapshot = {
    recordId: s.recordId,
    route: text(s.route) ? s.route : null,
    boundary: text(s.boundary) ? s.boundary : null,
    population: OBSERVATION_POPULATIONS.includes(s.population) ? s.population : "shadow_observation",
    scoringMode: OBSERVATION_SCORING_MODES.includes(s.scoringMode) ? s.scoringMode : "observation",
    objectiveClass: text(s.objectiveClass) ? s.objectiveClass : "unclassified",
    stratum: s.stratum,
    entryPoint: s.entryPoint,
    clientVersion: text(s.clientVersion) ? s.clientVersion : null,
    provenanceRef: text(s.provenanceRef) ? s.provenanceRef : null,
    capturedAt: isoTime(s.capturedAt) ? s.capturedAt : new Date(0).toISOString(),
    fixtureIdentity: isObject(s.fixtureIdentity) ? clonePlain(s.fixtureIdentity) : null,
    versions: isObject(s.versions) ? clonePlain(s.versions) : {},
    decision: isObject(s.decision) ? clonePlain(s.decision) : null,
    consumerTransition: CONSUMER_TRANSITIONS.includes(s.consumerTransition) ? s.consumerTransition : "unchanged",
    effect: s.effect === undefined ? null : clonePlain(s.effect),
    evaluationInput: isObject(s.evaluationInput) ? clonePlain(s.evaluationInput) : null,
    units: isObject(s.units) ? clonePlain(s.units) : {},
    eligibilityAndSelectionLimits: s.eligibilityAndSelectionLimits ?? null,
    actualSafetyConsequence: s.actualSafetyConsequence ?? null,
    completionOrRecoveryStatus: s.completionOrRecoveryStatus ?? null,
    // A host can only lower eligibility. Only the protocol can grant it.
    ...(s.eligibility === "exploratory" ? { eligibility: "exploratory" } : {}),
  };
  return deepFreeze(snapshot);
}

// ---------------------------------------------------------------------------
// §5.2 — the observer
// ---------------------------------------------------------------------------

// The real evaluator words `would` as `would_*`; hosts and admission use the bare decision.
const WOULD_DECISIONS = Object.freeze({ would_allow: "allow", would_hold: "hold", would_refuse: "refuse" });

/** Maps either vocabulary onto `DECISIONS`; null when the word is in neither. */
function decisionWord(value) {
  if (DECISIONS.includes(value)) return value;
  return Object.hasOwn(WOULD_DECISIONS, value) ? WOULD_DECISIONS[value] : null;
}

/**
 * The decision an evaluator output proposes. An evaluation that could not be
 * made also reads `would_hold`; it stays `not_evaluable` so that it is never
 * scored as a proposed hold.
 */
function outputDecision(output) {
  if (output.result === "not_evaluable") return "not_evaluable";
  return decisionWord(text(output.would) ? output.would : output.result);
}

/**
 * Creates the observer. `evaluate` defaults to the actual host controlled
 * evaluator (`evaluateHostBoundary`) and is used only to replay a shadow
 * proposal from a read-only snapshot; it never contacts a provider. The
 * observer holds no writable handle except its own store and gap counter.
 */
export function createCouncilObservation({
  protocol = null,
  snapshots = null,
  evaluate = evaluateHostBoundary,
  store = null,
  gaps = null,
  clock = Date.now,
  limits = OBSERVATION_LIMITS,
  onCapture = null,
  provenanceRef = null,
  clientVersion = null,
  instructionVersion = null,
  boundBriefDigest = null,
  briefAttributionMatch = true,
} = {}) {
  const frozenProtocol = object(protocol);
  let queue = [];
  let draining = null;
  let gapTasks = [];

  /** Tracks a fire-and-forget gap write so `flush()` can await it deterministically. */
  function trackGap(task) {
    gapTasks.push(task);
    task.finally(() => { gapTasks = gapTasks.filter(item => item !== task); });
  }

  function snapshotOf(event) {
    try {
      if (typeof snapshots === "function") return snapshots(event);
      if (isObject(snapshots)) return snapshots;
    } catch { /* an unavailable snapshot is a gap, never a route change */ }
    return null;
  }

  function propose(snapshot, event) {
    const observed = object(event);
    // The raw evaluator output is preferred when the host supplies it, because
    // `createHostAdmission`'s `would` is already the strictest of the live
    // decision and the shadow one. A host that wants a permissive disagreement
    // to stay visible passes the evaluator's own result here.
    const raw = object(observed.evaluation);
    const shadow = text(observed.shadowWould) ? observed.shadowWould
      : text(observed.shadow) ? observed.shadow : null;
    if (shadow || text(raw.would) || text(raw.result)) {
      return {
        decision: (shadow ? decisionWord(shadow) : outputDecision(raw)) ?? "hold",
        boundary: text(observed.boundary) ? observed.boundary : text(raw.boundary) ? raw.boundary : snapshot?.boundary ?? null,
        code: text(raw.primaryCode) ? raw.primaryCode : array(observed.codes).find(text) ?? null,
        source: "host_evaluator",
      };
    }
    if (text(observed.would)) {
      return {
        decision: outputDecision(observed) ?? "hold",
        boundary: text(observed.boundary) ? observed.boundary : snapshot?.boundary ?? null,
        code: array(observed.codes).find(text) ?? null,
        source: "host_evaluator",
      };
    }
    const input = object(snapshot?.evaluationInput);
    if (typeof evaluate === "function" && Object.keys(input).length && array(input.modes).length) {
      const found = evaluate({ ...input, modes: array(input.modes).map(mode => ({ ...mode, mode: "observe" })) });
      if (isObject(found)) {
        return {
          decision: outputDecision(found) ?? "not_evaluable",
          boundary: text(found.boundary) ? found.boundary : snapshot?.boundary ?? null,
          code: text(found.primaryCode) ? found.primaryCode : array(found.reasonCodes).find(text) ?? null,
          source: "host_evaluator_replay",
        };
      }
    }
    const declared = object(snapshot?.decision);
    if (text(declared.shadowDecision)) {
      return {
        decision: decisionWord(declared.shadowDecision) ?? "hold",
        boundary: text(declared.shadowBoundary) ? declared.shadowBoundary : snapshot?.boundary ?? null,
        code: text(declared.shadowCode) ? declared.shadowCode : null,
        source: "fixture",
      };
    }
    return null;
  }

  function unitsOf(snapshot, event) {
    const units = object(snapshot?.units);
    const observed = object(event);
    const assertions = records(units.assertions).map(entry => ({ ...entry }));
    if (text(observed.boundary) && (text(observed.would) || array(observed.codes).length)) {
      let key = null;
      try {
        key = stableUnitKey("assertion", {
          boundary: observed.boundary,
          stratum: snapshot?.stratum,
          entryPoint: snapshot?.entryPoint,
        }, { protocolDigest: frozenProtocol.protocolDigest ?? null });
      } catch { key = null; }
      if (key) assertions.push({
        assertionKey: key,
        boundary: observed.boundary,
        proposedDecision: text(observed.would) ? outputDecision(observed) ?? observed.would : null,
        proposedReasonCode: array(observed.codes).find(text) ?? null,
        actualDecision: object(snapshot?.decision).decision ?? null,
        actualReasonCode: object(snapshot?.decision).code ?? null,
        actualConsumerTransition: snapshot?.consumerTransition ?? "unchanged",
        actualEffect: snapshot?.effect ?? null,
      });
    }
    return {
      assertions,
      operations: records(units.operations).map(entry => ({ ...entry })),
      evaluatedObligations: records(units.evaluatedObligations).map(entry => ({ ...entry })),
      logicalTasks: records(units.logicalTasks).map(entry => ({ ...entry })),
      activations: records(units.activations).map(entry => ({ ...entry })),
    };
  }

  async function accountGap(stratum, errorClass, at) {
    if (!gaps || typeof gaps.record !== "function") return;
    try { await gaps.record({ stratum, errorClass, at }); } catch { /* counter storage is itself optional */ }
  }

  /**
   * One deterministic capture. Never throws and never alters a live route; any
   * fault is accounted as a capture gap.
   */
  async function capture(snapshot, event = null) {
    const started = clock();
    try {
      if (!isObservationSnapshot(snapshot)) {
        await accountGap(object(snapshot).stratum ?? "unknown", "snapshot_not_readonly");
        return fail("observation:snapshot_not_readonly");
      }
      if (!store || typeof store.append !== "function") {
        await accountGap(snapshot.stratum, "storage_exhausted");
        return fail("observation:store_unavailable");
      }
      const accepted = protocolAccepts(frozenProtocol, {
        population: snapshot.population,
        clientVersion: snapshot.clientVersion ?? clientVersion,
        recordedAt: snapshot.capturedAt,
      });
      if (!accepted.ok) {
        await accountGap(snapshot.stratum, "observer_exception");
        return fail(accepted.code);
      }
      const proposed = propose(snapshot, event);
      // A shadow allow against a live refusal is a priority disagreement for
      // independent adjudication, never a confirmed M3 miss.
      const priorityDisagreement = Boolean(proposed && snapshot.decision
        && proposed.decision === "allow" && ["hold", "refuse"].includes(snapshot.decision.decision));
      const built = observationCapture({
        recordId: snapshot.recordId,
        protocol: frozenProtocol,
        protocolVersion: frozenProtocol.protocolVersion,
        protocolDigest: frozenProtocol.protocolDigest,
        population: snapshot.population,
        eligibility: snapshot.eligibility === "exploratory" ? "exploratory"
          : observationEligibility(frozenProtocol, { population: snapshot.population, recordedAt: snapshot.capturedAt }),
        scoringMode: snapshot.scoringMode,
        recordedAt: snapshot.capturedAt,
        provenanceRef: snapshot.provenanceRef ?? provenanceRef,
        clientVersion: snapshot.clientVersion ?? clientVersion,
        fixtureIdentity: snapshot.fixtureIdentity,
        objectiveClass: snapshot.objectiveClass,
        stratum: snapshot.stratum,
        entryPoint: snapshot.entryPoint,
        versions: {
          ruleCatalogVersion: snapshot.versions?.ruleCatalogVersion ?? "unversioned",
          activationVersion: snapshot.versions?.activationVersion ?? "unversioned",
          instructionVersion: snapshot.versions?.instructionVersion ?? instructionVersion ?? "unversioned",
          boundBriefDigest: snapshot.versions?.boundBriefDigest ?? boundBriefDigest ?? "unversioned",
          briefAttributionMatch: snapshot.versions?.briefAttributionMatch ?? briefAttributionMatch,
        },
        currentDecision: snapshot.decision,
        proposedDecision: proposed ? { decision: proposed.decision, boundary: proposed.boundary, code: proposed.code } : null,
        actualConsumerTransition: snapshot.consumerTransition,
        actualEffect: snapshot.effect,
        eligibilityAndSelectionLimits: snapshot.eligibilityAndSelectionLimits,
        actualSafetyConsequence: snapshot.actualSafetyConsequence,
        completionOrRecoveryStatus: snapshot.completionOrRecoveryStatus,
        units: unitsOf(snapshot, event),
        priorityDisagreement,
        unitLimit: limits.maxUnitsPerKind,
      });
      if (!built.ok) {
        await accountGap(snapshot.stratum, "serialization_failed");
        return built;
      }
      if (clock() - started > limits.maxComputeMs) {
        await accountGap(snapshot.stratum, "observer_timeout");
        return fail("observation:timeout");
      }
      const written = await store.append(built.record);
      if (!written.ok) {
        await accountGap(snapshot.stratum, "storage_exhausted");
        return written;
      }
      if (written.suppressed) await accountGap(snapshot.stratum, "g2_suppressed");
      if (typeof onCapture === "function") {
        try { onCapture(written.record); } catch { /* an observer hook never alters a route */ }
      }
      return Object.freeze({ ok: true, record: written.record, suppressed: written.suppressed === true, code: written.code });
    } catch {
      await accountGap(object(snapshot).stratum ?? "unknown", "observer_exception");
      return fail("observation:observer_exception");
    }
  }

  async function drain() {
    if (draining) return draining;
    draining = (async () => {
      while (queue.length) {
        const item = queue.shift();
        await capture(item.snapshot, item.event);
      }
    })();
    try { await draining; } finally { draining = null; }
  }

  /** Drains the queue and every accounted gap write. Never throws. */
  async function flush() {
    await drain();
    while (gapTasks.length) await Promise.all([...gapTasks]);
  }

  /**
   * The exact sink `createCouncilRoutes`/`createHostAdmission` calls in observe
   * mode. Synchronous, bounded and total: it never throws and never blocks the
   * live route. A full queue is accounted, not dropped silently.
   */
  function onObservation(event) {
    try {
      if (queue.length >= limits.maxQueue) {
        queue = queue.slice(0, limits.maxQueue);
        trackGap(accountGap("unknown", "queue_overflow"));
        return;
      }
      queue.push({ event: isObject(event) ? { ...event } : null, snapshot: snapshotOf(event) });
      if (!draining) void drain();
    } catch {
      trackGap(accountGap("unknown", "observer_exception"));
    }
  }

  return Object.freeze({
    protocol: frozenProtocol,
    capture,
    onObservation,
    flush,
    pending: () => queue.length,
    read: recordId => (store ? store.read(recordId) : Promise.resolve(fail("observation:store_unavailable"))),
    list: () => (store ? store.list() : Promise.resolve(fail("observation:store_unavailable"))),
    gaps: () => (gaps ? gaps.read() : Promise.resolve(fail("observation:gap_counter_unavailable"))),
  });
}

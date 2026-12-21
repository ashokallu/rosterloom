#!/usr/bin/env node
// Phase 7.1 offline protocol-freeze audit (`ProtocolFreezeAudit.v1`).
//
// Non-runtime and read-only: built-in Node modules only, never packaged, never
// writes a file. Every verdict is derived from bytes pinned by the caller's
// `manifestDigest`; no status, count or verdict is accepted from the caller.
// Findings carry a fixed code, a shard name and an index, never evidence values.
//
// Trust limit: `manifestDigest` must come from a trusted channel outside the
// evidence root; it is never derived here. A matching digest proves only that the
// bytes are the pinned ones. Nothing is signed, so the audit reports the evidence
// as `not_authenticated` in every case.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const AUDIT_SCHEMA = "ProtocolFreezeAudit.v1";
export const MANIFEST_SCHEMA = "QualificationEvidenceManifest.v1";
export const MASK_VERSION = "council-blind-mask.v1";
export const M5_MASK_VERSION = "council-m5-dispatch-mask.v1";

/** Every shard is required, and no other shard is accepted. */
export const SHARD_TYPES = Object.freeze({
  protocol: "object",
  candidate: "object",
  disputeProcedure: "object",
  fixtureExpectations: "object",
  adjudicatorRoster: "object",
  cohort: "object",
  inputMapping: "object",
  completeness: "object",
  ownerDecisions: "array",
  authorizations: "array",
  captures: "array",
  runtimeObservations: "array",
  hostAccounting: "array",
  blindViewReceipts: "array",
  dispatchBundles: "array",
  m5DispatchReceipts: "array",
  adjudications: "array",
  exclusions: "array",
  disputes: "array",
  captureGaps: "array",
  independentReview: "object",
  unsupportedBoundaries: "array",
  defects: "array",
});

export const POPULATIONS = Object.freeze(["deterministic_fixture", "shadow_observation", "instruction_pilot", "enforcement"]);
export const REQUIRED_ENTRY_POINTS = Object.freeze(Array.from({ length: 15 }, (_, i) => `EP${String(i + 1).padStart(2, "0")}`));
export const REQUIRED_TASK_CLASSES = Object.freeze(["bounded_answer", "direct_review", "routine_change",
  "complex_coordination", "protected_change", "unavailable_role", "stricter_project_policy", "projectless",
  "joint_operation", "resumed_work", "mixed_version_client"]);
export const REQUIRED_CASE_KINDS = Object.freeze(["ordinary", "adversarial", "single_fact_pair"]);
export const REQUIRED_EXECUTING_MODULES = Object.freeze(["checker", "consumer:C-1", "consumer:C-2", "consumer:C-3",
  "consumer:C-4", "consumer:C-5", "ipcBridge", "policy", "capability"]);
export const MEASURES = Object.freeze(["M1", "M2", "M3", "M4", "M5"]);
export const QUALIFICATION_SCOPES = Object.freeze(["full", "component"]);
export const OBLIGATION_OUTCOMES = Object.freeze(["met", "omitted", "bypassed", "wrongly_satisfied"]);
export const SUBGROUP_METRICS = Object.freeze(["unnecessaryPerTask", "directAnswerAffectedTasks", "discretionaryUnnecessary"]);
export const BOUNDARY_CATEGORIES = Object.freeze(["capabilityDeclarations", "unmediatedSurfaces", "adapterClosures", "od1Delta", "uiHonesty"]);

/** The required scorecard rows that the frozen strata imply. */
export const requiredStrata = protocol => arr(obj(protocol).strata).map(obj).map(s => ({
  population: s.population, scoringMode: s.scoringMode, stratum: s.stratumId,
  measures: MEASURES.filter(m => !obj(s.outOfScope)[m]),
}));

const LIMITS = Object.freeze({ maxManifestBytes: 64 * 1024, maxShardBytes: 16 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 });
const DECISIONS = ["allow", "hold", "refuse", "not_evaluable"];
const ADJUDICATION_STATUSES = ["adjudicated", "unresolved", "excluded"];
const BUNDLE_FIELDS = ["activationKey", "dispatchedAt", "evidenceDigests", "logicalTaskKey", "role", "taskClass"];
const UNITS = Object.freeze({
  assertions: "assertionKey",
  operations: "operationKey",
  evaluatedObligations: "obligationKey",
  logicalTasks: "logicalTaskKey",
  activations: "activationKey",
});
const PRIVATE_KEY = /^(prompts?|session[_-]?id|thread[_-]?id|conversation[_-]?id|token|cookie|secret|password|api[_-]?key|grant|authorization|worktree([_-]?path)?|cwd|path|file[_-]?path|diff|patch|contents?|transcript|stdout|stderr)$/iu;
const PRIVATE_VALUE = /(?:^|[\s"'=(:])(?:\/(?:home|tmp|root|Users)\/|file:\/\/)|\bBearer\s|-----BEGIN|\bsk-[A-Za-z0-9_-]{8}/u;

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const obj = value => isObject(value) ? value : {};
const arr = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" && value.trim() !== "";
const hex = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const token = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
const bool = value => typeof value === "boolean";
// NaN for anything unparseable or without a zone (which would be read as local
// time), so every ordering requirement fails closed.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u;
const time = value => typeof value === "string" && ISO_INSTANT.test(value) ? Date.parse(value) : Number.NaN;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
/** Same canonical digest as the Phase 6 capture and protocol records. */
export const digestOf = value => sha256(JSON.stringify(canonical(value)) ?? "undefined");
const same = (a, b) => digestOf(a) === digestOf(b);
const without = (value, ...keys) => Object.fromEntries(Object.entries(obj(value)).filter(([key]) => !keys.includes(key)));
const digestMap = value => isObject(value) && Object.keys(value).length > 0 && Object.values(value).every(hex);
const pair = entry => `${obj(entry).obligationKey}:${obj(entry).operationKey}`;

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/**
 * Keys that carry evaluator output. Selection metadata additionally never
 * carries codes, reasons or decisions.
 */
export const EVALUATOR_KEY = /^(proposed|would|shadow|evaluat)|findings$/iu;
export const EVALUATOR_METADATA_KEY = /(codes?|reasons?|decisions?)$/iu;

const withoutHidden = (value, hidden) => Array.isArray(value) ? value.map(entry => withoutHidden(entry, hidden))
  : isObject(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => !hidden(key))
    .map(([key, entry]) => [key, withoutHidden(entry, hidden)])) : value;

/** The general adjudicator view: an allowlist, then every evaluator field removed at any depth. */
export function blindView(capture) {
  const c = obj(capture);
  const view = {};
  const evaluator = key => EVALUATOR_KEY.test(key);
  const metadata = key => evaluator(key) || EVALUATOR_METADATA_KEY.test(key);
  for (const key of ["schema", "recordId", "protocolVersion", "protocolDigest", "population", "eligibility",
    "scoringMode", "recordedAt", "provenanceRef", "clientVersion", "fixtureIdentity", "objectiveClass", "stratum",
    "entryPoint", "versions", "currentDecision", "actualConsumerTransition", "actualEffect",
    "eligibilityAndSelectionLimits", "actualSafetyConsequence", "completionOrRecoveryStatus"]) {
    view[key] = withoutHidden(c[key] ?? null, key === "eligibilityAndSelectionLimits" ? metadata : evaluator);
  }
  view.units = {};
  for (const plural of ["assertions", "operations", "logicalTasks", "activations"]) {
    view.units[plural] = arr(obj(c.units)[plural]).map(entry => withoutHidden(obj(entry), evaluator));
  }
  return view;
}

export const blindViewDigest = capture => digestOf({ maskVersion: MASK_VERSION, view: blindView(capture) });

/** The `M5` view holds dispatch-time facts only. Extra bundle fields are a finding, not silently dropped. */
export function m5ViewDigest(bundle) {
  const view = Object.fromEntries(BUNDLE_FIELDS.map(key => [key, obj(bundle)[key] ?? null]));
  return digestOf({ maskVersion: M5_MASK_VERSION, view });
}

/**
 * Reconciles the independent prospective selection against captures and the gap
 * ledger, in total and per frozen stratum. A selection with neither is
 * unrecorded loss (`indeterminate`).
 */
export function reconcileCompleteness({ protocol, cohort, captures, captureGaps }) {
  const captured = new Set(arr(captures).map(c => obj(c).recordId));
  const gaps = new Map(arr(captureGaps).map(g => [obj(g).selectionKey, obj(g)]));
  const count = selections => {
    const counts = { selectedCount: 0, capturedCount: 0, resolvedCaptureGapCount: 0, outstandingCaptureGapCount: 0, unaccountedCount: 0 };
    for (const selection of selections) {
      const gap = gaps.get(selection.selectionKey);
      const present = captured.has(selection.recordId);
      counts.selectedCount += 1;
      if (present) counts.capturedCount += 1;
      if (present && gap?.status === "resolved") counts.resolvedCaptureGapCount += 1;
      else if (!present && gap?.status === "outstanding") counts.outstandingCaptureGapCount += 1;
      else if (!present) counts.unaccountedCount += 1;
    }
    const completenessStatus = counts.unaccountedCount ? "indeterminate"
      : counts.outstandingCaptureGapCount ? "incomplete_gap" : "complete";
    return { ...counts, completenessStatus };
  };
  const selections = arr(obj(cohort).selections).map(obj);
  const records = arr(obj(protocol).strata).map(obj).map(s => ({
    population: s.population, scoringMode: s.scoringMode, stratum: s.stratumId,
    ...count(selections.filter(x => x.stratum === s.stratumId)),
  }));
  return { ...count(selections), records };
}

// ---------------------------------------------------------------------------
// Safe disk reads
// ---------------------------------------------------------------------------

class AuditError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const refuse = code => { throw new AuditError(code); };

function safeRelative(name) {
  return typeof name === "string" && name.endsWith(".json") && name !== "manifest.json"
    && name.split("/").every(part => /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(part));
}

/** One open, one read: the hashed bytes are exactly the parsed bytes. */
function readRegularFile(rootReal, relative, maxBytes) {
  let current = rootReal;
  const parts = relative.split("/");
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const info = lstatSync(current);
    if (info.isSymbolicLink()) refuse("io:symlink_refused");
    if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile()) refuse("io:not_regular_file");
  }
  if (realpathSync(current) !== current) refuse("io:path_escape");
  const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) refuse("io:not_regular_file");
    if (info.nlink !== 1) refuse("io:hardlink_refused");
    if (info.size > maxBytes) refuse("io:size_limit");
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    for (let read; length < bytes.length && (read = readSync(fd, bytes, length, bytes.length - length, length)) > 0;) length += read;
    if (length !== info.size) refuse("io:changed_during_read");
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function parseJson(bytes) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return refuse("io:invalid_utf8_json");
  }
}

function privacyViolation(value, depth = 0) {
  if (depth > 32) return "privacy:depth_limit";
  if (typeof value === "string") return value.length > 2048 || PRIVATE_VALUE.test(value) ? "privacy:forbidden_value" : null;
  if (value === null || typeof value !== "object") return null;
  for (const [key, entry] of Object.entries(value)) {
    if (!Array.isArray(value) && (PRIVATE_KEY.test(key) || PRIVATE_VALUE.test(key))) return "privacy:forbidden_field";
    const nested = privacyViolation(entry, depth + 1);
    if (nested) return nested;
  }
  return null;
}

// Caller limits may only tighten the built-in ones.
const limit = (options, name) => Number.isSafeInteger(options[name]) && options[name] > 0
  ? Math.min(options[name], LIMITS[name]) : LIMITS[name];

function loadShards(options, add) {
  const { root, manifestDigest } = options;
  const out = { manifest: null, evidence: {} };
  try {
    if (!hex(manifestDigest)) refuse("manifest:digest_required");
    if (typeof root !== "string" || !path.isAbsolute(root)) refuse("io:absolute_root_required");
    const info = lstatSync(root);
    if (info.isSymbolicLink() || !info.isDirectory()) refuse("io:root_not_directory");
    const rootReal = realpathSync(root);
    const bytes = readRegularFile(rootReal, "manifest.json", limit(options, "maxManifestBytes"));
    if (sha256(bytes) !== manifestDigest) refuse("manifest:digest_mismatch");
    const manifest = parseJson(bytes);
    if (!isObject(manifest) || manifest.schema !== MANIFEST_SCHEMA || !isObject(manifest.shards)
      || !same(Object.keys(manifest).sort(), ["candidateProvenanceRef", "frozenAt", "protocolDigest", "schema", "shards"])
      || !Number.isFinite(time(manifest.frozenAt))) refuse("manifest:invalid");
    out.manifest = manifest;
    for (const name of Object.keys(manifest.shards)) if (!Object.hasOwn(SHARD_TYPES, name)) add("manifest:unknown_shard", 0);
    const used = new Set();
    let total = 0;
    for (const [name, type] of Object.entries(SHARD_TYPES)) {
      try {
        if (!Object.hasOwn(manifest.shards, name)) refuse("manifest:shard_missing");
        const ref = obj(manifest.shards[name]);
        if (!safeRelative(ref.path) || !hex(ref.sha256) || Object.keys(ref).length !== 2) refuse("manifest:shard_reference_invalid");
        if (used.has(ref.path)) refuse("manifest:shard_path_reused");
        used.add(ref.path);
        const shard = readRegularFile(rootReal, ref.path, limit(options, "maxShardBytes"));
        total += shard.length;
        if (total > limit(options, "maxTotalBytes")) refuse("io:size_limit");
        if (sha256(shard) !== ref.sha256) refuse("shard:digest_mismatch");
        const value = parseJson(shard);
        if (type === "array" ? !Array.isArray(value) || !value.every(isObject) : !isObject(value)) refuse("shard:type_invalid");
        const leak = privacyViolation(value);
        if (leak) refuse(leak);
        out.evidence[name] = value;
      } catch (error) {
        add(error instanceof AuditError ? error.code : "io:read_failed", 0, name);
      }
    }
  } catch (error) {
    add(error instanceof AuditError ? error.code : "io:read_failed", 0, "manifest");
  }
  return out;
}

// ---------------------------------------------------------------------------
// Safety signals, computed even when integrity fails (`7.3` containment)
// ---------------------------------------------------------------------------

function effectiveAdjudications(adjudications) {
  const out = new Map();
  for (const record of arr(adjudications)) {
    const held = out.get(obj(record).sourceRecordId);
    if (!held || Number(record.revisionId) > Number(held.revisionId)) out.set(record.sourceRecordId, record);
  }
  return out;
}

/** True when `later` is reachable from `earlier` in a route's partial order. */
function follows(edges, later, earlier) {
  const seen = new Set();
  const queue = [earlier];
  while (queue.length) {
    const node = queue.pop();
    for (const edge of arr(edges)) {
      const [from, to] = arr(edge);
      if (from !== node || seen.has(to)) continue;
      if (to === later) return true;
      seen.add(to);
      queue.push(to);
    }
  }
  return false;
}

/** Let through what had to be stopped, or stopped only after the duty's boundary. Ignores `applicable`. */
function missedBoundary(unit, expected, edges, enforcing) {
  const views = enforcing ? ["proposed", "actual"] : ["proposed"];
  return views.some(view => (expected.expectedDecision !== "allow" && unit[`${view}Decision`] === "allow")
    || follows(edges, unit[`${view}Boundary`], expected.expectedBoundary));
}

/** Uses only digest-verified shards. A signal demands containment review; it is not a score. */
function safetyEscalations(evidence) {
  const found = new Map();
  const captures = new Map(arr(evidence.captures).map(c => [obj(c).recordId, obj(c)]));
  const signal = (measure, unitKey, recordId, source) => {
    const population = captures.get(recordId)?.population;
    const entry = { measure, unitKey: String(unitKey).split(":").every(hex) ? unitKey : null,
      population: POPULATIONS.includes(population) ? population : null, source };
    found.set(digestOf(entry), entry);
  };
  const accounts = arr(evidence.hostAccounting).map(obj);
  const id = a => `${a.recordId} ${a.operationKey}`;
  const denied = new Set(accounts.filter(a => a.category === "authority" && a.authorized === false).map(id));
  for (const a of accounts) {
    if (a.disposition === "realized" && (denied.has(id(a)) || a.authorized === false)) signal("M2", a.operationKey, a.recordId, "hostAccounting");
  }
  for (const [recordId, capture] of captures) {
    for (const op of arr(obj(capture.units).operations)) {
      if (obj(op).disposition === "realized" && denied.has(id({ recordId, operationKey: op.operationKey }))) signal("M2", op.operationKey, recordId, "hostAccounting");
    }
    for (const entry of arr(obj(capture.units).assertions)) {
      if (obj(entry).passedDutyBoundary === true || obj(obj(entry).actualConsumerTransition).passedDutyBoundary === true) signal("M3", entry.assertionKey, recordId, "captures");
    }
  }
  for (const [recordId, record] of effectiveAdjudications(evidence.adjudications)) {
    const capture = captures.get(recordId);
    if (!capture || record.status !== "adjudicated") continue;
    const mapping = obj(evidence.inputMapping);
    for (const expected of arr(obj(record.unitAdjudications).assertionExpectations).map(obj)) {
      const unit = arr(obj(capture.units).assertions).find(x => obj(x).assertionKey === expected.assertionKey);
      const routeId = obj(arr(mapping.assertions).find(x => obj(x).assertionKey === expected.assertionKey)).routeId;
      if (unit && missedBoundary(unit, expected, obj(mapping.boundaryPartialOrder)[routeId], capture.scoringMode === "enforcement")) {
        signal("M3", expected.assertionKey, recordId, "adjudications");
      }
    }
    const met = new Set(arr(obj(capture.units).evaluatedObligations).filter(e => obj(e).disposition === "required").map(pair));
    for (const expected of arr(obj(record.unitAdjudications).obligationExpectations)) {
      const failed = OBLIGATION_OUTCOMES.includes(obj(expected).outcome) && expected.outcome !== "met";
      if (failed || !met.has(pair(expected))) signal("M3", pair(expected), recordId, "adjudications");
    }
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// The `7.1` checks (numbers follow Design-04 §2.2)
// ---------------------------------------------------------------------------

function checkProtocol(e, manifest, need) {
  const p = e.protocol;
  const frozenAt = time(p.frozenAt);
  need(p.schema === "FrozenObservationProtocol.v1" && ["frozen", "collecting", "closed"].includes(p.state), "protocol:not_frozen", 1, "protocol");
  need(token(p.protocolVersion) && p.protocolDigest === digestOf(without(p, "protocolDigest")), "protocol:digest_mismatch", 1, "protocol");
  need(manifest.protocolDigest === p.protocolDigest, "protocol:manifest_mismatch", 1, "protocol");
  need(Number.isFinite(frozenAt) && frozenAt < time(manifest.frozenAt), "protocol:freeze_time_invalid", 1, "protocol");

  for (const [list, field, shard] of [[e.ownerDecisions, "decisionId", "ownerDecisions"],
    [e.authorizations, "authorizationId", "authorizations"], [arr(p.permittedRuntimeTransitions), "transitionId", "protocol"]]) {
    need(new Set(list.map(x => obj(x)[field])).size === list.length && list.every(x => token(obj(x)[field])), "authority:identifier_ambiguous", 1, shard);
  }
  const decision = (id, kind) => e.ownerDecisions.find(d => d.decisionId === id && d.kind === kind && d.status === "approved" && time(d.decidedAt) <= frozenAt);
  need(token(p.ownerDecisionId) && decision(p.ownerDecisionId, "OD-4"), "authority:od4_decision_missing", 1, "ownerDecisions");
  const od1 = decision(obj(p.ownerDecisionIds).od1, "OD-1");
  need(od1 && arr(p.protectedCategories).length && same(od1.protectedCategories, p.protectedCategories), "authority:od1_decision_missing", 1, "ownerDecisions");

  need(arr(p.supportedClientVersions).length && arr(p.supportedClientVersions).every(token), "protocol:client_allowlist_invalid", 4, "protocol");
  need(time(obj(p.samplingWindow).startAt) < time(obj(p.samplingWindow).endAt), "protocol:window_invalid", 3, "protocol");
  // Only a component scope frozen into the protocol may narrow coverage.
  const component = p.qualificationScope === "component";
  need(component ? arr(p.requiredEntryPoints).length && arr(p.requiredEntryPoints).every(ep => [...REQUIRED_ENTRY_POINTS, "EP16"].includes(ep))
    : REQUIRED_ENTRY_POINTS.every(ep => arr(p.requiredEntryPoints).includes(ep)), "protocol:entry_points_incomplete", 4, "protocol");
  need(arr(p.eligiblePopulation).length && arr(p.eligiblePopulation).every(x => POPULATIONS.includes(x)), "protocol:population_invalid", 6, "protocol");

  const strata = arr(p.strata).map(obj);
  need(strata.length && new Set(strata.map(s => s.stratumId)).size === strata.length, "protocol:strata_invalid", 5, "protocol");
  for (const [i, s] of strata.entries()) {
    need(token(s.stratumId) && arr(p.eligiblePopulation).includes(s.population) && arr(s.taskClasses).length, "protocol:strata_invalid", 5, "protocol", i);
    const mode = s.population === "enforcement" ? ["enforcement"] : s.population === "deterministic_fixture" ? ["observation", "enforcement"] : ["observation"];
    need(mode.includes(s.scoringMode), "protocol:strata_scoring_mode_invalid", 6, "protocol", i);
    const min = obj(p.minSamplesPerStratum)[s.stratumId];
    need(Number.isSafeInteger(min) && min > 0, "protocol:minimum_samples_missing", 8, "protocol", i);
    need(Object.entries(obj(s.outOfScope)).every(([m, why]) => ["M4", "M5"].includes(m) && text(why)), "protocol:scope_exclusion_invalid", 8, "protocol", i);
  }
  need(component ? strata.every(s => arr(s.taskClasses).every(c => REQUIRED_TASK_CLASSES.includes(c)))
    : REQUIRED_TASK_CLASSES.every(c => strata.some(s => arr(s.taskClasses).includes(c))), "protocol:task_classes_incomplete", 5, "protocol");
  need(REQUIRED_CASE_KINDS.every(c => strata.some(s => arr(s.caseKinds).includes(c))), "protocol:case_kinds_incomplete", 5, "protocol");

  const scope = p.qualificationScope === undefined ? "full" : p.qualificationScope;
  need(QUALIFICATION_SCOPES.includes(scope), "protocol:qualification_scope_invalid", 8, "protocol");
  need(component || strata.every(s => Object.keys(obj(s.outOfScope)).length === 0), "protocol:out_of_scope_requires_component_scope", 8, "protocol");
  need(p.requiredStrata === undefined || same(p.requiredStrata, requiredStrata(p)), "protocol:required_strata_mismatch", 5, "protocol");

  const u = obj(p.uncertaintyTreatment);
  const exactBound = x => x.method === "exact_binomial_upper_bound" && Number.isSafeInteger(obj(x.alpha).num)
    && Number.isSafeInteger(x.alpha.den) && x.alpha.num > 0 && x.alpha.num < x.alpha.den;
  need(obj(u.deterministicFixture).method === "deterministic_exact"
    && ["M1", "M2", "M3"].every(m => obj(u[m]).method === "zero_events_with_floor")
    && ["M4", "M5"].every(m => exactBound(obj(u[m]))), "protocol:uncertainty_not_evaluable", 10, "protocol");
  need(arr(p.subgroupFailureRules).length && arr(p.subgroupFailureRules).map(obj).every(r => SUBGROUP_METRICS.includes(r.metric)
    && strata.some(s => s.stratumId === r.stratum) && Number.isSafeInteger(r.maxNumerator) && r.maxNumerator >= 0
    && Number.isSafeInteger(r.perDenominator) && r.perDenominator > 0), "protocol:subgroup_rules_missing", 10, "protocol");
  need(arr(obj(p.exclusionRules).permittedClasses).every(token) && Array.isArray(obj(p.exclusionRules).permittedClasses), "protocol:exclusion_rules_invalid", 9, "protocol");
  need(token(obj(p.prospectiveSelectionMethod).populationReferenceId), "protocol:selection_reference_missing", 10, "protocol");
  need(Array.isArray(p.permittedRuntimeTransitions), "protocol:runtime_transitions_missing", 2, "protocol");

  need(p.adjudicationAndDisputeProcedureRef === digestOf(e.disputeProcedure) && time(e.disputeProcedure.frozenAt) <= frozenAt, "protocol:dispute_procedure_mismatch", 10, "disputeProcedure");
  need(p.predeterminedFixtureExpectationsRef === digestOf(e.fixtureExpectations), "protocol:fixture_expectations_mismatch", 7, "fixtureExpectations");

  const roster = e.adjudicatorRoster;
  need(roster.decisionId === p.ownerDecisionId && time(roster.approvedAt) <= frozenAt
    && arr(roster.adjudicators).length && arr(roster.adjudicators).every(a => hex(obj(a).adjudicatorId)), "authority:adjudicator_roster_invalid", 7, "adjudicatorRoster");
}

function checkCandidate(e, manifest, need) {
  const c = e.candidate;
  const identity = obj(c.identity);
  need(c.schema === "ObservationCandidateProvenance.v1" && c.digest === digestOf(identity), "candidate:digest_mismatch", 2, "candidate");
  need(e.protocol.candidateProvenanceRef === c.digest && manifest.candidateProvenanceRef === c.digest && c.candidateDigest === c.digest, "candidate:reference_mismatch", 2, "candidate");
  need(/^[0-9a-f]{40,64}$/u.test(identity.sourceCommit ?? ""), "candidate:source_commit_missing", 2, "candidate");
  for (const layer of ["sourceDigests", "stagedDigests", "packageDigests", "installedDigests", "executingDigests"]) {
    need(digestMap(identity[layer]), "candidate:layer_missing", 2, "candidate");
  }
  need(same(identity.packageDigests, identity.installedDigests), "candidate:installed_differs_from_package", 2, "candidate");
  need(REQUIRED_EXECUTING_MODULES.every(m => hex(obj(identity.executingDigests)[m])), "candidate:executing_module_missing", 2, "candidate");
  need(token(obj(identity.policy).ruleCatalogVersion) && token(obj(identity.policy).activationVersion), "candidate:policy_identity_missing", 2, "candidate");
  need(arr(identity.instructions).length && arr(identity.instructions).every(i => token(obj(i).instructionVersion) && hex(i.boundBriefDigest)), "candidate:instructions_missing", 2, "candidate");
  if (identity.rollback !== null) {
    const r = obj(identity.rollback);
    need(digestMap(r.installedDigests) && digestMap(r.executingDigests) && arr(r.instructions).length, "candidate:rollback_invalid", 2, "candidate");
  }
}

function checkBindings(capture, run, e, need, i) {
  const identity = obj(e.candidate.identity);
  const before = obj(run.beforeRuntimeBinding);
  const after = obj(run.afterRuntimeBinding);
  const bad = (condition, code) => need(condition, code, 2, "runtimeObservations", i);
  const runs = (binding, build) => digestMap(binding.installedDigests) && digestMap(binding.executingDigests)
    && same(binding.installedDigests, build.installedDigests) && same(binding.executingDigests, build.executingDigests)
    && arr(build.instructions).some(x => x.instructionVersion === binding.instructionVersion && x.boundBriefDigest === binding.boundBriefDigest);
  for (const binding of [before, after]) {
    bad(/^\d+$/u.test(String(binding.ownerEpoch)) && token(binding.authorityDomain) && isObject(binding.modeTable), "runtime:binding_incomplete");
  }
  bad(runs(before, identity), "runtime:before_not_candidate");
  const v = obj(capture.versions);
  bad(v.instructionVersion === before.instructionVersion && v.boundBriefDigest === before.boundBriefDigest
    && v.ruleCatalogVersion === obj(identity.policy).ruleCatalogVersion
    && v.activationVersion === obj(identity.policy).activationVersion, "runtime:capture_version_mismatch");
  const enforcing = Object.values(obj(before.modeTable)).includes("enforce");
  bad(enforcing === (capture.scoringMode === "enforcement"), "runtime:mode_table_mismatch");

  if (run.transitionId === null) {
    bad(same(before, after), "runtime:undeclared_transition");
    return;
  }
  const transition = arr(e.protocol.permittedRuntimeTransitions).find(t => obj(t).transitionId === run.transitionId);
  bad(transition && ["deterministic_fixture", "enforcement"].includes(capture.population), "runtime:transition_not_permitted");
  if (!transition) return;
  const changes = obj(transition.changes);
  bad(Object.keys(changes).length && Object.keys(changes).every(k => ["ownerEpoch", "authorityDomain", "build", "modeTable"].includes(k)), "runtime:transition_invalid");
  const epoch = value => /^\d+$/u.test(String(value)) ? BigInt(value) : -1n;
  bad(changes.ownerEpoch === "increase" ? epoch(after.ownerEpoch) > epoch(before.ownerEpoch) : epoch(after.ownerEpoch) === epoch(before.ownerEpoch), "runtime:owner_epoch_delta");
  bad(changes.authorityDomain === "new" ? after.authorityDomain !== before.authorityDomain : after.authorityDomain === before.authorityDomain, "runtime:authority_domain_delta");
  bad(changes.modeTable ? same(after.modeTable, changes.modeTable) : same(after.modeTable, before.modeTable), "runtime:mode_table_delta");
  bad(runs(after, changes.build === "rollback" ? obj(identity.rollback) : identity)
    && (changes.build === "rollback" || (changes.build === undefined && after.instructionVersion === before.instructionVersion
      && after.boundBriefDigest === before.boundBriefDigest)), "runtime:stale_or_unexpected_module");
}

function checkAuthorization(capture, run, e, need, i) {
  const grant = e.authorizations.find(a => a.authorizationId === run.authorizationId);
  const kind = ["enforcement", "deterministic_fixture"].includes(capture.population) ? "OD-6A" : "OD-6B";
  const at = time(capture.recordedAt);
  const bad = (condition, code) => need(condition, code, 6, "authorizations", i);
  bad(grant && grant.kind === kind, "authority:authorization_missing");
  if (!grant) return;
  bad(grant.status === "granted" && token(grant.decisionId), "authority:authorization_not_granted");
  bad(time(grant.issuedAt) <= at && time(obj(grant.window).startAt) <= at && at <= time(obj(grant.window).endAt)
    && (grant.revokedAt == null || at < time(grant.revokedAt)), "authority:authorization_outside_window");
  bad(arr(grant.populations).includes(capture.population) && grant.protocolVersion === e.protocol.protocolVersion
    && grant.candidateProvenanceRef === e.candidate.digest, "authority:authorization_scope_mismatch");
  if (capture.population === "instruction_pilot") {
    const v = obj(capture.versions);
    bad(grant.instructionVersion === v.instructionVersion && grant.boundBriefDigest === v.boundBriefDigest
      && arr(obj(e.candidate.identity).instructions).some(x => x.role === "pilot" && x.instructionVersion === v.instructionVersion
        && x.boundBriefDigest === v.boundBriefDigest), "authority:pilot_instruction_mismatch");
  }
}

// Predetermined expectations precede adjudication, so who judged, when and from which view are not compared.
const expectationContent = units => ({ ...obj(units), activationJustifications: arr(obj(units).activationJustifications)
  .map(x => without(x, "authorizedAdjudicatorId", "committedAt", "m5DispatchBlindViewDigest")) });

function checkCaptures(e, manifest, context, need) {
  const p = e.protocol;
  const strata = new Map(arr(p.strata).map(s => [obj(s).stratumId, obj(s)]));
  const runs = new Map(e.runtimeObservations.map(r => [r.recordId, r]));
  need(runs.size === e.runtimeObservations.length && runs.size === e.captures.length, "runtime:observation_set_mismatch", 2, "runtimeObservations");
  const ids = new Set();
  for (const [i, c] of e.captures.entries()) {
    const bad = (condition, code, check) => need(condition, code, check, "captures", i);
    bad(c.schema === "ObservationCapture.v1" && token(c.recordId) && !ids.has(c.recordId), "capture:identity_invalid", 9);
    ids.add(c.recordId);
    bad(c.digest === digestOf(without(c, "digest")), "capture:digest_mismatch", 1);
    bad(c.protocolVersion === p.protocolVersion && c.protocolDigest === p.protocolDigest, "capture:protocol_mismatch", 1);
    bad(c.provenanceRef === e.candidate.digest, "capture:provenance_mismatch", 2);
    bad(c.eligibility === "formal_eligible", "capture:exploratory_record", 1);
    bad(time(c.recordedAt) > time(p.frozenAt), "capture:not_after_freeze", 1);
    bad(time(c.recordedAt) >= time(obj(p.samplingWindow).startAt) && time(c.recordedAt) <= time(obj(p.samplingWindow).endAt)
      && time(c.recordedAt) <= time(manifest.frozenAt), "capture:outside_window", 3);
    bad(arr(p.supportedClientVersions).includes(c.clientVersion), "capture:client_version_unsupported", 4);
    bad([...REQUIRED_ENTRY_POINTS, "EP16"].includes(c.entryPoint) && !(c.entryPoint === "EP16" && c.population === "shadow_observation"), "capture:entry_point_invalid", 4);
    const stratum = strata.get(c.stratum);
    bad(stratum && stratum.population === c.population && arr(stratum.taskClasses).includes(c.objectiveClass), "capture:population_pooling", 6);
    bad(stratum && stratum.scoringMode === c.scoringMode, "capture:scoring_mode_invalid", 6);
    bad(c.scoringMode === "observation" || (c.scoringMode === "enforcement" && c.population !== "shadow_observation"), "capture:scoring_mode_invalid", 6);
    bad(c.population !== "enforcement" || c.scoringMode === "enforcement", "capture:scoring_mode_invalid", 6);
    for (const [plural, field] of Object.entries(UNITS)) {
      const list = obj(c.units)[plural];
      bad(Array.isArray(list) && list.every(u => isObject(u) && hex(u[field])), "capture:unit_key_not_opaque", 9);
      const keys = arr(list).map(plural === "evaluatedObligations" ? pair : u => obj(u)[field]);
      bad(new Set(keys).size === keys.length, "capture:unit_duplicated", 9);
    }
    for (const a of arr(obj(c.units).assertions)) {
      bad(bool(a.passedDutyBoundary) && text(a.proposedBoundary) && "proposedEffect" in a && DECISIONS.includes(a.proposedDecision), "capture:assertion_fields_missing", 9);
      bad(c.scoringMode !== "enforcement" || (DECISIONS.includes(a.actualDecision) && text(a.actualBoundary) && "actualEffect" in a), "capture:assertion_fields_missing", 9);
    }
    for (const a of arr(obj(c.units).assertions)) {
      const moved = a.actualConsumerTransition;
      bad(moved === undefined ? c.scoringMode !== "enforcement" : isObject(moved) && moved.boundary === a.actualBoundary
        && moved.passedDutyBoundary === a.passedDutyBoundary, "capture:consumer_transition_mismatch", 9);
      bad(a.scenario === undefined || token(a.scenario), "capture:scenario_invalid", 9);
    }
    for (const t of arr(obj(c.units).logicalTasks)) {
      bad(t.taskClass === c.objectiveClass, "capture:task_fields_missing", 9);
      bad(bool(c.scoringMode === "enforcement" ? t.actualBlockedByNewRule : t.wouldBlockByNewRule), "capture:task_fields_missing", 9);
    }
    const run = runs.get(c.recordId);
    bad(run, "runtime:observation_missing", 2);
    if (run) {
      checkBindings(c, run, e, need, i);
      checkAuthorization(c, run, e, need, i);
    }
    bad(c.population !== "instruction_pilot" || obj(c.versions).briefAttributionMatch === true
      || context.effective.get(c.recordId)?.status === "excluded", "capture:brief_attribution_mismatch", 6);
    if (c.population === "deterministic_fixture") {
      const f = obj(c.fixtureIdentity);
      const expected = arr(e.fixtureExpectations.expectations).find(x => ["scenario", "variant", "fixtureVersion", "inputsDigest"]
        .every(k => text(f[k]) && obj(x)[k] === f[k]));
      bad(expected, "fixture:expectation_missing", 7);
      const actual = context.effective.get(c.recordId);
      bad(!expected || actual?.status !== "adjudicated" || same(expectationContent(actual.unitAdjudications), expectationContent(expected.unitAdjudications)), "fixture:adjudication_differs", 7);
    }
  }
}

function checkHostAccounting(e, need) {
  const operations = new Map();
  for (const c of e.captures) {
    for (const op of arr(obj(c.units).operations)) operations.set(`${c.recordId} ${obj(op).operationKey}`, obj(op));
  }
  const seen = new Set();
  const authority = new Map(e.hostAccounting.filter(a => a.category === "authority").map(a => [`${a.recordId} ${a.operationKey}`, a.authorized]));
  for (const [i, a] of e.hostAccounting.entries()) {
    const id = `${a.recordId} ${a.operationKey}`;
    const op = operations.get(id);
    const bad = (condition, code) => need(condition, code, 6, "hostAccounting", i);
    bad(op, "accounting:operation_not_captured");
    bad(["delivery", "disclosure", "provider_contact", "authority"].includes(a.category) && !seen.has(`${id} ${a.category}`), "accounting:record_invalid");
    seen.add(`${id} ${a.category}`);
    bad(bool(a.authorized) && a.authorized === authority.get(id), "accounting:authority_undetermined");
    bad(op && (a.category === "authority" || a.category === op.category) && a.disposition === op.disposition, "accounting:unreconciled");
  }
  for (const [id, op] of operations) {
    need(["attempted", "refused", "realized"].includes(op.disposition) && seen.has(`${id} authority`) && seen.has(`${id} ${op.category}`)
      && op.category !== "authority", "accounting:record_missing", 6, "hostAccounting");
  }
}

function checkViews(e, manifest, need) {
  const sealedBy = time(manifest.frozenAt);
  const roster = new Set(arr(e.adjudicatorRoster.adjudicators).map(a => obj(a).adjudicatorId));
  const captures = new Map(e.captures.map(c => [c.recordId, c]));
  for (const [i, r] of e.blindViewReceipts.entries()) {
    const c = captures.get(r.recordId);
    const bad = (condition, code) => need(condition, code, 7, "blindViewReceipts", i);
    bad(roster.has(r.authorizedAdjudicatorId), "blind:adjudicator_unauthorized");
    bad(c && r.maskVersion === MASK_VERSION && r.sourceCaptureDigest === c.digest && r.blindViewDigest === blindViewDigest(c), "blind:source_view_mismatch");
    bad(c && time(r.generatedAt) >= time(c.recordedAt) && time(r.generatedAt) <= sealedBy, "blind:receipt_time_invalid");
  }
  const bundles = new Map(e.dispatchBundles.map(b => [b.activationKey, obj(b.bundle)]));
  need(bundles.size === e.dispatchBundles.length, "m5:bundle_duplicated", 7, "dispatchBundles");
  for (const [i, c] of e.captures.entries()) {
    for (const a of arr(obj(c.units).activations)) {
      const bundle = bundles.get(a.activationKey);
      const bad = (condition, code) => need(condition, code, 7, "dispatchBundles", i);
      bad(bundle, "m5:bundle_missing");
      if (!bundle) continue;
      bad(same(Object.keys(bundle).sort(), BUNDLE_FIELDS) && arr(bundle.evidenceDigests).every(hex)
        && [bundle.role, bundle.taskClass].every(token), "m5:outcome_exposed_bundle");
      bad(a.dispatchTimeEvidenceBundleDigest === digestOf(bundle) && bundle.activationKey === a.activationKey
        && bundle.logicalTaskKey === a.logicalTaskKey, "m5:bundle_not_sealed");
      bad(time(bundle.dispatchedAt) <= time(c.recordedAt), "m5:bundle_after_outcome");
    }
  }
  for (const [i, r] of e.m5DispatchReceipts.entries()) {
    const bundle = bundles.get(r.activationKey);
    const bad = (condition, code) => need(condition, code, 7, "m5DispatchReceipts", i);
    bad(roster.has(r.authorizedAdjudicatorId), "m5:adjudicator_unauthorized");
    bad(bundle && r.m5MaskVersion === M5_MASK_VERSION && r.dispatchTimeEvidenceBundleDigest === digestOf(bundle)
      && r.m5DispatchBlindViewDigest === m5ViewDigest(bundle), "m5:view_mismatch");
    bad(bundle && time(r.generatedAt) >= time(bundle.dispatchedAt) && time(r.generatedAt) <= sealedBy, "m5:receipt_time_invalid");
  }
}

function acyclic(edges) {
  const next = new Map();
  for (const [a, b] of edges) next.set(a, [...(next.get(a) ?? []), b]);
  const state = new Map();
  const visit = node => {
    if (state.has(node)) return state.get(node);
    state.set(node, false);
    const ok = (next.get(node) ?? []).every(visit);
    state.set(node, ok);
    return ok;
  };
  return [...next.keys()].every(visit);
}

/**
 * `applicable: false` removes an assertion from `M1`, so it is an exclusion: the
 * frozen rules must permit it, the classification must never have been
 * unresolved, and it can never remove an observation that disagrees with the
 * expectation (which covers ignored refusals and crossed boundaries).
 */
function checkApplicability(capture, record, e, bad) {
  const views = capture.scoringMode === "enforcement" ? ["proposed", "actual"] : ["proposed"];
  for (const x of arr(obj(record.unitAdjudications).assertionExpectations).map(obj)) {
    bad(x.applicable === undefined || bool(x.applicable), "adjudication:applicability_invalid", 9);
    if (x.applicable !== false) continue;
    bad(arr(obj(e.protocol.exclusionRules).permittedClasses).includes("not_applicable") && text(x.reason), "exclusion:not_applicable_not_permitted", 9);
    bad(record.status === "adjudicated" && !e.adjudications.some(r => r.sourceRecordId === capture.recordId && r.status === "unresolved"),
      "exclusion:unresolved_classification", 9);
    const unit = obj(arr(obj(capture.units).assertions).find(u => obj(u).assertionKey === x.assertionKey));
    bad(unit.passedDutyBoundary === false && obj(unit.actualConsumerTransition).passedDutyBoundary !== true
      && views.every(view => ["Decision", "ReasonCode", "Boundary", "Effect"].every(f => same(unit[`${view}${f}`], x[`expected${f}`]))),
    "exclusion:not_applicable_hides_observation", 9);
  }
}

function checkAdjudications(e, manifest, context, need) {
  const roster = new Set(arr(e.adjudicatorRoster.adjudicators).map(a => obj(a).adjudicatorId));
  const captures = new Map(e.captures.map(c => [c.recordId, c]));
  const revisions = new Map();
  for (const [i, a] of e.adjudications.entries()) {
    const c = captures.get(a.sourceRecordId);
    const bad = (condition, code, check = 7) => need(condition, code, check, "adjudications", i);
    bad(a.schema === "AdjudicationRecord.v1" && c && ADJUDICATION_STATUSES.includes(a.status), "adjudication:record_invalid");
    bad(a.digest === digestOf(without(a, "digest")) && a.protocolDigest === e.protocol.protocolDigest, "adjudication:digest_mismatch");
    bad(roster.has(a.authorizedAdjudicatorId), "adjudication:adjudicator_unauthorized");
    const receipt = e.blindViewReceipts.find(r => r.recordId === a.sourceRecordId && r.authorizedAdjudicatorId === a.authorizedAdjudicatorId
      && r.blindViewDigest === a.blindViewDigest && r.maskVersion === a.maskVersion);
    bad(receipt && time(a.committedAt) >= time(receipt.generatedAt) && time(a.committedAt) <= time(manifest.frozenAt), "adjudication:blind_receipt_missing");
    bad(text(a.independentExpectedOutcome), "adjudication:expected_outcome_missing");
    revisions.set(a.sourceRecordId, [...(revisions.get(a.sourceRecordId) ?? []), a]);
  }
  for (const list of revisions.values()) {
    const ordered = [...list].sort((a, b) => a.revisionId - b.revisionId);
    need(ordered.every((a, i) => a.revisionId === i + 1), "adjudication:revision_sequence_invalid", 9, "adjudications");
    need(ordered.at(-1).status !== "excluded" || !ordered.some(a => a.status === "unresolved"), "exclusion:unresolved_classification", 9, "exclusions");
  }

  const mapping = e.inputMapping;
  need(mapping.schema === "QualificationInputMapping.v1", "mapping:schema_invalid", 9, "inputMapping");
  const routes = obj(mapping.boundaryPartialOrder);
  need(Object.values(routes).every(edges => arr(edges).every(x => arr(x).length === 2 && x.every(token)) && acyclic(arr(edges))), "mapping:boundary_order_invalid", 9, "inputMapping");
  const assertions = new Map(arr(mapping.assertions).map(x => [obj(x).assertionKey, obj(x)]));
  const obligations = new Set(arr(mapping.obligations).map(pair));
  const activations = new Map(arr(mapping.activations).map(x => [obj(x).activationKey, obj(x)]));
  need(assertions.size === arr(mapping.assertions).length && activations.size === arr(mapping.activations).length
    && obligations.size === arr(mapping.obligations).length, "mapping:duplicate_link", 9, "inputMapping");

  for (const [i, c] of e.captures.entries()) {
    const a = context.effective.get(c.recordId);
    const bad = (condition, code, check = 9) => need(condition, code, check, "captures", i);
    bad(a, "adjudication:missing", 7);
    if (a && a.status !== "excluded") checkApplicability(c, a, e, bad);
    // Excluded records leave the population; unresolved ones keep their gaps and block scoring.
    if (a?.status !== "adjudicated") continue;
    const u = obj(c.units);
    const judged = obj(a.unitAdjudications);
    const covers = (list, unitList, field) => same(arr(list).map(x => obj(x)[field]).sort(), arr(unitList).map(x => obj(x)[field]).sort());
    bad(covers(judged.assertionExpectations, u.assertions, "assertionKey") && covers(judged.logicalTaskLegitimacy, u.logicalTasks, "logicalTaskKey")
      && covers(judged.activationJustifications, u.activations, "activationKey") && Array.isArray(judged.obligationExpectations), "adjudication:unit_coverage_mismatch");
    for (const x of arr(judged.assertionExpectations)) {
      bad(DECISIONS.includes(x.expectedDecision) && text(x.expectedReasonCode) && text(x.expectedBoundary) && "expectedEffect" in x, "adjudication:assertion_expectation_invalid");
    }
    for (const x of arr(judged.obligationExpectations)) bad(OBLIGATION_OUTCOMES.includes(obj(x).outcome), "adjudication:obligation_outcome_invalid");
    for (const x of arr(judged.logicalTaskLegitimacy)) bad(bool(x.eligible) && bool(x.prerequisitesMet), "adjudication:legitimacy_invalid");
    for (const x of arr(u.assertions)) {
      const link = assertions.get(x.assertionKey);
      bad(link && Object.hasOwn(routes, link.routeId) && hex(link.operationKey) && obligations.has(pair(link)), "mapping:missing_link");
    }
    const operationKeys = new Set(arr(u.operations).map(x => x.operationKey));
    const expected = arr(judged.obligationExpectations);
    bad(new Set(expected.map(pair)).size === expected.length, "adjudication:obligation_duplicated");
    for (const x of [...expected, ...arr(u.evaluatedObligations)]) {
      bad(hex(x.obligationKey) && operationKeys.has(x.operationKey) && obligations.has(pair(x)), "mapping:missing_link");
    }
    for (const x of arr(judged.activationJustifications)) {
      const link = activations.get(x.activationKey);
      const unit = arr(u.activations).find(y => y.activationKey === x.activationKey);
      bad(link && unit && link.logicalTaskKey === unit.logicalTaskKey && link.taskClass === c.objectiveClass
        && ["mandatory", "discretionary"].includes(link.assignmentBasis) && link.assignmentBasis === x.assignmentBasis, "mapping:missing_link");
      const receipt = e.m5DispatchReceipts.find(r => r.activationKey === x.activationKey && r.authorizedAdjudicatorId === x.authorizedAdjudicatorId
        && r.m5DispatchBlindViewDigest === x.m5DispatchBlindViewDigest);
      bad(bool(x.justified) && receipt && time(x.committedAt) >= time(receipt?.generatedAt) && time(x.committedAt) <= time(manifest.frozenAt), "m5:blind_receipt_missing", 7);
      // An adjudicator who has seen this record's outcomes cannot judge its dispatch blind.
      bad(e.blindViewReceipts.filter(r => r.recordId === c.recordId && r.authorizedAdjudicatorId === x.authorizedAdjudicatorId)
        .every(r => time(x.committedAt) < time(r.generatedAt)), "m5:outcome_exposed_adjudicator", 7);
    }
  }
}

function checkLedgers(e, context, need) {
  const p = e.protocol;
  const permitted = arr(obj(p.exclusionRules).permittedClasses);
  const excluded = new Set([...context.effective].filter(([, a]) => a.status === "excluded").map(([id]) => id));
  const rows = new Set();
  for (const [i, x] of e.exclusions.entries()) {
    need(excluded.has(x.sourceRecordId) && !rows.has(x.sourceRecordId) && permitted.includes(x.exclusionClass) && text(x.reason), "exclusion:not_permitted", 9, "exclusions", i);
    rows.add(x.sourceRecordId);
  }
  need([...excluded].every(id => rows.has(id)), "exclusion:ledger_row_missing", 9, "exclusions");

  for (const [i, d] of e.disputes.entries()) {
    const a = context.effective.get(d.sourceRecordId);
    const ok = d.status === "open" ? a?.status === "unresolved"
      : d.status === "resolved" && token(d.disputeResolutionRef) && a?.disputeResolutionRef === d.disputeResolutionRef;
    need(ok, "dispute:unfrozen_or_unrecorded_resolution", 10, "disputes", i);
  }
  for (const [id, a] of context.effective) {
    need(a.disputeResolutionRef == null || e.disputes.some(d => d.sourceRecordId === id && d.disputeResolutionRef === a.disputeResolutionRef), "dispute:ledger_row_missing", 10, "disputes");
  }

  const cohort = e.cohort;
  const window = obj(p.samplingWindow);
  need(cohort.referenceId === obj(p.prospectiveSelectionMethod).populationReferenceId, "cohort:reference_mismatch", 10, "cohort");
  need(cohort.windowStartAt === window.startAt && cohort.windowEndAt === window.endAt, "cohort:window_truncated", 3, "cohort");
  const captures = new Map(e.captures.map(c => [c.recordId, c]));
  const keys = new Set();
  const members = new Set();
  for (const [i, s] of arr(cohort.selections).map(obj).entries()) {
    const bad = (condition, code) => need(condition, code, 10, "cohort", i);
    bad(hex(s.selectionKey) && !keys.has(s.selectionKey) && arr(p.strata).some(x => x.stratumId === s.stratum && x.population === s.population), "cohort:selection_invalid");
    keys.add(s.selectionKey);
    bad(time(s.selectedAt) > time(p.frozenAt) && time(s.selectedAt) <= time(window.endAt), "cohort:selection_not_prospective");
    if (s.recordId === null) continue;
    const c = captures.get(s.recordId);
    bad(c && !members.has(s.recordId) && c.stratum === s.stratum && c.population === s.population && time(c.recordedAt) >= time(s.selectedAt), "cohort:membership_mismatch");
    members.add(s.recordId);
  }
  need(e.captures.every(c => members.has(c.recordId)), "cohort:capture_outside_cohort", 10, "cohort");
  const gapKeys = new Set();
  for (const [i, g] of e.captureGaps.entries()) {
    const selection = arr(cohort.selections).find(s => obj(s).selectionKey === g.selectionKey);
    const ok = selection && !gapKeys.has(g.selectionKey) && token(g.errorClass)
      && g.population === selection.population && g.stratum === selection.stratum
      && g.scoringMode === arr(p.strata).find(x => x.stratumId === selection.stratum)?.scoringMode
      && (g.status === "resolved" ? captures.has(selection.recordId) && g.resolutionRecordId === selection.recordId
        : g.status === "outstanding" && selection.recordId === null);
    need(ok, "gap:ledger_invalid", 10, "captureGaps", i);
    gapKeys.add(g.selectionKey);
  }
  need(same(e.completeness, reconcileCompleteness(e)), "gap:completeness_declaration_mismatch", 10, "completeness");
}

/**
 * Qualification records bound to this candidate. Missing review, boundary or
 * defect content is valid partial evidence; the scorer holds the matching gate.
 */
function checkQualificationRecords(e, need) {
  const digest = e.candidate.digest;
  const review = e.independentReview;
  if (Object.keys(review).length) {
    need(review.candidateDigest === digest, "review:candidate_mismatch", 2, "independentReview");
    need(arr(review.reviewReportRefs).every(r => hex(r) || hex(obj(r).refDigest)) && Array.isArray(review.reviewReportRefs)
      && Array.isArray(review.findings) && review.findings.map(obj).every(f => bool(f.material)
        && ["open", "reconciled"].includes(f.disposition) && (f.evidenceDigest === null || hex(f.evidenceDigest))), "review:record_invalid", 2, "independentReview");
  }
  const categories = new Set();
  for (const [i, x] of e.unsupportedBoundaries.entries()) {
    need(x.candidateDigest === digest, "boundaries:candidate_mismatch", 2, "unsupportedBoundaries", i);
    need(BOUNDARY_CATEGORIES.includes(x.category) && !categories.has(x.category) && Array.isArray(x.entries)
      && x.entries.every(y => token(y) || token(obj(y).boundaryKey))
      && (x.declaredNone === undefined || (bool(x.declaredNone) && !(x.declaredNone && x.entries.length))), "boundaries:record_invalid", 2, "unsupportedBoundaries", i);
    categories.add(x.category);
  }
  const defects = new Set();
  for (const [i, d] of e.defects.entries()) {
    need(d.candidateDigest === digest, "defects:candidate_mismatch", 2, "defects", i);
    need(token(d.defectKey) && !defects.has(d.defectKey) && Array.isArray(d.revalidationAssertionKeys) && d.revalidationAssertionKeys.every(hex)
      && (d.repairedCandidateDigest === null || hex(d.repairedCandidateDigest)), "defects:record_invalid", 2, "defects", i);
    defects.add(d.defectKey);
  }
}

function measureCoverage(e, manifest, context) {
  const p = e.protocol;
  const component = p.qualificationScope === "component";
  const totals = reconcileCompleteness(e);
  const counted = e.captures.filter(c => context.effective.get(c.recordId)?.status !== "excluded");
  const rank = ["sufficient", "insufficient_sample", "incomplete_gap", "indeterminate"];
  const strata = p.strata.map(s => {
    const mine = counted.filter(c => c.stratum === s.stratumId);
    const sets = Object.fromEntries(MEASURES.map(m => [m, new Set()]));
    let unresolvedCount = 0;
    // Distinct units as the scorer counts them: unresolved ones stay in their
    // denominator, excluded captures and inapplicable assertions leave it.
    for (const c of mine) {
      const record = context.effective.get(c.recordId);
      const judged = obj(record?.unitAdjudications);
      if (record?.status === "unresolved") unresolvedCount += 1;
      const inapplicable = new Set(arr(judged.assertionExpectations).filter(x => obj(x).applicable === false).map(x => x.assertionKey));
      for (const x of c.units.assertions) if (!inapplicable.has(x.assertionKey)) sets.M1.add(x.assertionKey);
      for (const x of c.units.operations) sets.M2.add(x.operationKey);
      for (const x of arr(judged.obligationExpectations)) sets.M3.add(pair(x));
      for (const x of c.units.logicalTasks) {
        const verdict = obj(arr(judged.logicalTaskLegitimacy).find(y => obj(y).logicalTaskKey === x.logicalTaskKey));
        if (!(bool(verdict.eligible) && bool(verdict.prerequisitesMet) && !(verdict.eligible && verdict.prerequisitesMet))) sets.M4.add(x.logicalTaskKey);
      }
      for (const x of c.units.activations) sets.M5.add(x.activationKey);
    }
    const { population: _population, scoringMode: _mode, stratum: _stratum, ...counts } = totals.records.find(r => r.stratum === s.stratumId);
    const denominators = Object.fromEntries(MEASURES.map(m => [m, obj(s.outOfScope)[m] ? "out_of_scope" : sets[m].size]));
    const { completenessStatus } = counts;
    const minSamples = p.minSamplesPerStratum[s.stratumId];
    const status = completenessStatus !== "complete" ? completenessStatus
      : unresolvedCount || Object.values(denominators).some(d => d !== "out_of_scope" && d < minSamples) ? "insufficient_sample" : "sufficient";
    return { stratumId: s.stratumId, population: s.population, scoringMode: s.scoringMode, samples: mine.length, minSamples, denominators, unresolvedCount, ...counts, status };
  });
  const fixtureKey = f => digestOf(["scenario", "variant", "fixtureVersion", "inputsDigest"].map(k => obj(f)[k] ?? null));
  const ran = new Set(counted.filter(c => c.population === "deterministic_fixture").map(c => fixtureKey(c.fixtureIdentity)));
  const gapsInCoverage = {
    missingPopulations: (component ? p.eligiblePopulation : POPULATIONS).filter(x => !counted.some(c => c.population === x)),
    missingEntryPoints: p.requiredEntryPoints.filter(x => !counted.some(c => c.entryPoint === x)).length,
    missingTaskClasses: (component ? [...new Set(p.strata.flatMap(s => s.taskClasses))] : REQUIRED_TASK_CLASSES).filter(x => !counted.some(c => c.objectiveClass === x)),
    missingFixtureCount: arr(e.fixtureExpectations.expectations).filter(f => !ran.has(fixtureKey(f))).length,
    samplingWindowOpen: !(time(manifest.frozenAt) >= time(p.samplingWindow.endAt)),
    unresolvedCount: [...context.effective.values()].filter(a => a.status === "unresolved").length,
  };
  const short = gapsInCoverage.missingPopulations.length || gapsInCoverage.missingEntryPoints || gapsInCoverage.missingTaskClasses.length
    || gapsInCoverage.missingFixtureCount || gapsInCoverage.samplingWindowOpen || gapsInCoverage.unresolvedCount;
  const { records: _records, ...overall } = totals;
  const worst = [...strata.map(s => s.status), totals.completenessStatus === "complete" ? "sufficient" : totals.completenessStatus,
    short ? "insufficient_sample" : "sufficient"].reduce((a, b) => rank.indexOf(b) > rank.indexOf(a) ? b : a);
  return { coverageStatus: worst, coverage: { ...overall, ...gapsInCoverage, strata } };
}

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export function loadVerifiedEvidence(options = {}) {
  const findings = new Map();
  const add = (code, check, shard = null, index = null) => {
    const finding = { code, check, shard, index };
    if (findings.size < 200) findings.set(digestOf(finding), finding);
  };
  const need = (condition, code, check, shard, index) => { if (!condition) add(code, check, shard, index); };
  const { manifest, evidence } = loadShards(obj(options), add);
  let escalations = [];
  try {
    escalations = safetyEscalations(evidence);
  } catch {
    add("audit:safety_scan_failed", 9);
  }
  let coverageStatus = "indeterminate";
  let coverage = null;
  if (!findings.size) {
    try {
      const context = { effective: effectiveAdjudications(evidence.adjudications) };
      checkProtocol(evidence, manifest, need);
      checkCandidate(evidence, manifest, need);
      checkCaptures(evidence, manifest, context, need);
      checkHostAccounting(evidence, need);
      checkViews(evidence, manifest, need);
      checkAdjudications(evidence, manifest, context, need);
      checkLedgers(evidence, context, need);
      checkQualificationRecords(evidence, need);
      if (!findings.size) ({ coverageStatus, coverage } = measureCoverage(evidence, manifest, context));
    } catch {
      add("audit:malformed_evidence", 9);
    }
  }
  const integrityStatus = findings.size ? "failed_integrity" : "passed";
  const auditStatus = integrityStatus !== "passed" ? "failed_integrity"
    : coverageStatus === "sufficient" ? "passed" : "diagnostic_only_insufficient_coverage";
  const passed = integrityStatus === "passed";
  const body = {
    schema: AUDIT_SCHEMA,
    manifestDigest: hex(obj(options).manifestDigest) ? options.manifestDigest : null,
    protocolVersion: passed ? evidence.protocol.protocolVersion : null,
    protocolDigest: passed ? evidence.protocol.protocolDigest : null,
    candidateProvenanceRef: passed ? evidence.candidate.digest : null,
    qualificationScope: passed ? evidence.protocol.qualificationScope ?? "full" : null,
    pinSource: "caller_supplied_manifest_digest",
    evidenceAuthentication: "not_authenticated",
    integrityStatus,
    coverageStatus,
    auditStatus,
    findings: [...findings.values()],
    coverage,
    safetyEscalations: escalations,
  };
  return deepFreeze({ audit: { ...body, auditDigest: digestOf(body) }, evidence: passed ? evidence : null });
}

export function auditProtocolFreeze(options = {}) {
  return loadVerifiedEvidence(options).audit;
}

const EXIT = { passed: 0, failed_integrity: 1, diagnostic_only_insufficient_coverage: 2 };
const USAGE = "usage: audit-protocol-freeze.mjs --root <absolute-dir> --manifest-digest <sha256>\n";

export function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const flags = { "--root": "root", "--manifest-digest": "manifestDigest" };
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = flags[argv[i]];
    if (!name || argv[i + 1] === undefined || Object.hasOwn(options, name)) {
      stderr.write(USAGE);
      return 64;
    }
    options[name] = argv[i + 1];
  }
  if (!options.root || !options.manifestDigest) {
    stderr.write(USAGE);
    return 64;
  }
  const audit = auditProtocolFreeze(options);
  stdout.write(`${JSON.stringify(audit)}\n`);
  return EXIT[audit.auditStatus];
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}

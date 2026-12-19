import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CONTRACT_SCHEMA_VERSION = 1;
export const CONTRACT_PATH = fileURLToPath(new URL("./contract.v1.json", import.meta.url));

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PRIVATE_PATH_PATTERNS = [
  /\/home\/[^\s"'`]+/i,
  /\/Users\/[^\s"'`]+/i,
  /[A-Za-z]:\\[^\s"'`]+/,
  /\btmp\/worktrees\//i,
  /Rosterloom-Council-Design/i,
  /\bct_[0-9a-f]{16,}\b/i,
];

const EXPECTED_RULE_IDS = Object.freeze([
  "G01", "G02", "G03", "G04", "G05", "G06",
  "S01", "S02",
  "P01", "P02", "P03", "P04", "P05", "P06",
  "V01", "E01",
]);

// Transcribed from accepted Contract-04 C2.3 (dispute, owner, exception) and C4.2
// (B02-B06 B07 B08 B09 B10 B11; "#" blocks, "o" recomputes, letters are conditional).
// This cross-checks contract.v1.json so that re-pinning digests alone cannot
// weaken release or blocking authority. Consumers read the contract, not this table.
const ACCEPTED_DUTIES = new Map([
  ["G01.a", ["DQ0", "OS0", "X0", "##o###"]],
  ["G01.b", ["DQ0", "OS0", "X0", "##o###"]],
  ["G02.a", ["DQ1", "OS1", "X0", "TTTTTT"]],
  ["G02.b", ["DQ0", "OS0", "X0", "TTTTTT"]],
  ["G03.a", ["DQ0", "OS0", "X0", "##o###"]],
  ["G03.b", ["DQ0", "OS0", "X0", "##o###"]],
  ["G04.a", ["DQ0", "OS0", "X0", "##o###"]],
  ["G05.a", ["DQ1", "OS0", "X0", "JoCCCC"]],
  ["G05.b", ["DQ0", "OS0", "X0", "ooCCCC"]],
  ["G06.a", ["DQ1", "OS0", "X0", "EEEE##"]],
  ["G06.b", ["DQ0", "OS0", "X0", "EE####"]],
  ["S01.a", ["DQ2", "OS1", "X0", "IIooo#"]],
  ["S01.b", ["DQ2", "OS3", "X0", "DDoDD#"]],
  ["S01.c", ["DQ0", "OS0", "X0", "DDoDD#"]],
  ["S02.a", ["DQ0", "OS0", "X0", "##o###"]],
  ["S02.b", ["DQ0", "OS0", "X0", "##o###"]],
  ["S02.c", ["DQ0", "OS0", "X0", "o#o###"]],
  ["P01.a", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P01.b", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P01.c", ["DQ1", "OS4", "X1", "PPoP##"]],
  ["P02.a", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P02.b", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P02.c", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P03.a", ["DQ0", "OS0", "X0", "PPoP##"]],
  ["P03.b", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P03.c", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P04.a", ["DQ3", "OS0", "X0", "PPoP##"]],
  ["P04.b", ["DQ1", "OS1", "X0", "PPoP##"]],
  ["P05.a", ["DQ1", "OS0", "X0", "DDoDD#"]],
  ["P05.b", ["DQ1", "OS1", "X0", "DDoDD#"]],
  ["P05.c", ["DQ2", "OS2", "X0", "DDoDD#"]],
  ["P06.a", ["DQ3", "OS1", "X2", "OOOOO#"]],
  ["V01.a", ["DQ1", "OS0", "X0", "oooE##"]],
  ["V01.b", ["DQ0", "OS0", "X0", "oo####"]],
  ["V01.c", ["DQ1", "OS0", "X0", "RRooo#"]],
  ["E01.a", ["DQ4", "OS0", "advisory", "oooooo"]],
]);
const EXPECTED_SUB_OBLIGATION_IDS = Object.freeze([...ACCEPTED_DUTIES.keys()]);

// Canonical SHA-256 of every top-level section, keyed by contract version. These
// detect any change; they do not decide whether a change is acceptable. See the
// README for the version-change process.
const ACCEPTED_SECTION_DIGESTS = new Map([
  ["rosterloom.council.doctrine-contract.v1", {
    contractSchemaVersion: "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
    contractId: "473c7d7be1a0ccc5b577b0fae628686aa9ce7499d99d43311aab7a8769854fed",
    status: "c8507f83170bd8ab64cd74e2b77aa78d00b57d266e71bb06f2fda921a3504873",
    versions: "bdd621fce1e2fbd881842de99fdb11a3f2be518a227ae9fabad55b37a2112374",
    recordContract: "46bd4d30e33113153e4c860a1bf2556d82f3e61660842a47e4f1652209f93ddc",
    sharedDefaults: "64cb670eb4631d6e4de53b396ce0a81ae30d9aba0bb6f303d7e84b2e534a0610",
    codes: "a37020d2abc6629b1cf9504aef3b5bdb538f3d3aeadd0360860c217a7e422be2",
    decisions: "7d2c5d78eefa850b2b1a4001b595acd128401af7019256090bbcb0886be2a969",
    rules: "cc3bd4b11c56cf54efae5448fb1474c0f589a8857938796d170223d0718332ba",
    subObligations: "430866012b2678c7b1875537b49b5edec81f35aef99e42422cdc4baf7cdb9119",
    p03ReviewClarification: "c74348a7baa726f8712242419a40430ad67d54d2e078592f7985cf4061e11b3e",
    exceptionContracts: "3d62764c47d9dd8d195cf645662838d48ba7dccd97ee3939388c8d38e8082dd2",
    activationPredicates: "9f54e064e5db521dd14b0407b83e3b593bf103621b6d36af28384e1b04031e5c",
    classificationAndVerification: "e19fef1d507f00635fe370921a8fae5c412b6c39815e4c4c22a6d98a208842a8",
    boundaries: "981ca02125939fa2c1360533d4496dc617d8029038a5baed80eba98d26c5f581",
    modesAndVersionControls: "7d3eaceed3d77fab44c94d445f63160a3d6de20c2ac4ee0520ca5e308fe3fd9b",
    policyProvider: "f6964eebc0007c9f372386d7f3ff4d39577b77dd844c1cbb7d4a5028585ca2f0",
    custody: "b15b04f9bd80d939a60e846d1afccfea36510cd5643de52c5ccd10f1e10b1348",
    compatibility: "553cd123c6aeba6346eef79f9b0d432bc3877e604e8ec760128be32cb09fe777",
    refinedContracts: "edaa4b649a513df08c44bf208ef87a916b9bc26d7d32f5dfd05e7d957a9543d1",
    openGates: "fbe7692c1759c8a9273bc7309f5b3763131d7c61f0527c567b663bd52c59ae93",
    scenarios: "bb7d5e96637a0892c94452505b01182abfd9c7b3a285c51e34b7c59337d58b4c",
  }],
]);

const EXPECTED_DECISION_IDS = Object.freeze([
  "D01", "D02", "D03", "D04", "D05", "D06", "D07", "D08", "D09", "D10",
]);

const EXPECTED_BOUNDARY_IDS = Object.freeze([
  "B01", "B02", "B03", "B04", "B05", "B06", "B07", "B08", "B09", "B10", "B11", "B12", "B13",
]);

const BLOCKING_COLUMNS = Object.freeze(["B02_B06", "B07", "B08", "B09", "B10", "B11"]);
const VALID_CONDITION_LETTERS = new Set(["T", "J", "C", "E", "I", "D", "P", "O", "R"]);
const VALID_BLOCKING_MARKERS = new Set(["block", "recompute", ...VALID_CONDITION_LETTERS]);

const EXPECTED_REASON_CONDITIONS = Object.freeze([
  "prohibited", "unsupported", "uncertain", "conflict", "stale", "missing", "unclassified",
]);

const EXPECTED_SCENARIO_IDS = Object.freeze(
  Array.from({ length: 48 }, (_, index) => `A${String(index + 1).padStart(2, "0")}`)
);

const EXPECTED_OPEN_OD_IDS = Object.freeze(["OD-1", "OD-2", "OD-3", "OD-4", "OD-5"]);
const EXPECTED_UNKNOWN_IDS = Object.freeze(
  Array.from({ length: 10 }, (_, index) => `U-${index + 1}`)
);

const EXPECTED_DOMAINS = Object.freeze(["D1", "D2", "D3", "D4", "D5", "D6"]);
const EXPECTED_PROTECTED_B10_BLOCKERS = Object.freeze([
  "P01.a", "P01.b", "P01.c",
  "P02.a", "P02.b", "P02.c",
  "P03.a", "P03.b", "P03.c",
  "P04.a", "P04.b",
  "G06.a", "G06.b",
]);

const EXPECTED_EXCEPTION_FIELDS = Object.freeze({
  X1: [
    "matchedRule", "subObligation", "reason", "exactCandidate", "base", "dependencies", "intendedOperation",
    "destination", "missingCoverage", "knownConsequences", "availableVerification", "containmentAndRecovery",
    "acceptedScope", "invalidationConditions",
  ],
  X2: [
    "localObligation", "overlayVersion", "permittingClause", "decidingAuthority", "acceptedScope",
    "invalidationConditions", "exactCandidate", "operation", "destination", "undoneWorkAndConsequences",
  ],
});

const EXPECTED_OPEN_REVIEW_NOTE_IDS = Object.freeze([
  "r4-local-exception-outcome", "r4-p03c-non-delegation-to-p06a",
]);
const EXPECTED_CARRYOVER_NOTE_IDS = Object.freeze([
  "note-authority-vs-resource-staleness", "note-pre-r09-d08-ledger-continuity", "note-b06-recovery-chain-verification",
]);

const EXPECTED_D05_PRECEDENCE = Object.freeze([
  "fix_subject_coverage_expertise_independence_and_count",
  "remove_unauthorized_conflicted_or_ineligible_seats",
  "lock_owner_named_seats_strict_constraints_required_expertise_and_compatible_returning_judges",
  "form_pool_within_authorized_width_never_widen",
  "filter_arrangements_meeting_count_locks_and_strict_constraints_else_hold",
  "maximize_distinct_known_families_among_judges",
  "maximize_judges_known_to_differ_from_all_material_contributors",
  "prefer_better_ordinary_rank_sorted_position_by_position",
  "apply_fit_continuity_readiness_cost_then_configured_roster_order",
]);

const EXPECTED_D07_TRANSITIONS = Object.freeze({
  reserved: ["consumed", "released"],
  consumed: ["complete", "escalated", "closed_incomplete"],
  escalated: ["consumed", "complete", "closed_incomplete"],
  complete: [],
  closed_incomplete: [],
  released: [],
});

const EXPECTED_D10_LIST_SIZES = Object.freeze({
  fixtureIdentityFields: 7, strata: 5, recordMarkers: 2, observationNeverAdds: 4, ownerSetParameters: 7,
});

const MAX_JSON_DEPTH = 64;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** True for a value that states something: non-empty text, list or object. */
function isRecorded(value) {
  return isNonEmptyString(value) || (value !== null && typeof value === "object" && Object.keys(value).length > 0);
}

/** Reads a group that may hold one object or a list of objects. */
function objectsIn(value) {
  return [value ?? []].flat().filter(isPlainObject);
}

/** Every scalar inside a value, however the recorder nested it. */
function scalarsIn(value) {
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(scalarsIn) : [value];
}

function arraysEqual(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) return false;
  }
  return true;
}

/**
 * Copies plain JSON data so later checks cannot run caller code or miss hidden
 * content. Throws on cycles, accessors, class instances and non-JSON values.
 * Undefined properties are dropped, matching JSON serialization.
 */
function snapshotJson(value, depth = 0) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || depth > MAX_JSON_DEPTH) throw new TypeError("not_json_data");
  const isArray = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (!isArray && prototype !== null && prototype !== Object.prototype) throw new TypeError("not_json_data");
  if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("not_json_data");
  const keys = Object.keys(value);
  if (isArray && (keys.length !== value.length || keys.some((key, index) => key !== String(index)))) {
    throw new TypeError("not_json_data");
  }
  const out = isArray ? [] : Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) throw new TypeError("not_json_data");
    if (descriptor.value === undefined && !isArray) continue;
    out[key] = snapshotJson(descriptor.value, depth + 1);
  }
  return out;
}

function sameJson(actual, expected) {
  return actual !== undefined && JSON.stringify(canonicalize(actual)) === JSON.stringify(canonicalize(expected));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export function computeContractDigest(contract) {
  const payload = JSON.stringify(canonicalize(contract));
  return createHash("sha256").update(payload).digest("hex");
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === "object" && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

function scanPrivatePaths(value, pathLabel, errors) {
  if (typeof value === "string") {
    for (const pattern of PRIVATE_PATH_PATTERNS) {
      if (pattern.test(value)) {
        errors.push(`privacy_forbidden_path:${pathLabel}`);
        return;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanPrivatePaths(value[i], `${pathLabel}[${i}]`, errors);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      scanPrivatePaths(v, `${pathLabel}.${k}`, errors);
    }
  }
}

export function validateReasonCode(code, validSubObligations = null, validConditions = null) {
  if (typeof code !== "string") return { ok: false, error: "reason_code_not_string" };
  const parts = code.split(":");
  if (parts.length !== 2) return { ok: false, error: "reason_code_format" };
  const [subObligation, condition] = parts;
  const subSet = validSubObligations ?? new Set(EXPECTED_SUB_OBLIGATION_IDS);
  const condSet = validConditions ?? new Set(EXPECTED_REASON_CONDITIONS);
  try {
    if (!subSet.has(subObligation)) return { ok: false, error: "reason_code_unknown_sub_obligation" };
    if (!condSet.has(condition)) return { ok: false, error: "reason_code_unknown_condition" };
  } catch {
    return { ok: false, error: "reason_code_catalog_invalid" };
  }
  return { ok: true, subObligation, condition };
}

/**
 * Validates the integrity and fail-closed invariants of a Phase 1 doctrine contract object.
 * Pure structural and semantic contract validation only; never evaluates live task policy.
 * Never throws: malformed input is reported as a failure.
 */
export function validateContract(contract) {
  let snapshot;
  try {
    if (!isPlainObject(contract)) return { ok: false, errors: ["contract_not_object"], summary: null };
    snapshot = snapshotJson(contract);
  } catch {
    return { ok: false, errors: ["contract_not_json_data"], summary: null };
  }
  const errors = [];
  try {
    checkSectionDigests(snapshot, errors);
    checkContract(snapshot, errors);
  } catch {
    errors.push("contract_malformed");
  }
  return { ok: errors.length === 0, errors, summary: summarizeContract(snapshot, errors.length === 0) };
}

function checkSectionDigests(contract, errors) {
  const pins = ACCEPTED_SECTION_DIGESTS.get(contract.contractId);
  if (!pins) {
    errors.push("contract_version_not_pinned");
    return;
  }
  for (const key of Object.keys(contract)) {
    if (!Object.hasOwn(pins, key)) errors.push(`unexpected_contract_section:${key}`);
  }
  for (const [key, digest] of Object.entries(pins)) {
    if (!Object.hasOwn(contract, key)) errors.push(`missing_contract_section:${key}`);
    else if (computeContractDigest(contract[key]) !== digest) errors.push(`pinned_section_mismatch:${key}`);
  }
}

function checkContract(contract, errors) {
  const fail = (code) => { errors.push(code); };

  // 1. Schema version, status, and standalone privacy
  if (contract.contractSchemaVersion !== CONTRACT_SCHEMA_VERSION) {
    fail("unsupported_contract_schema_version");
  }
  if (!isNonEmptyString(contract.contractId)) fail("missing_contract_id");

  const status = contract.status;
  if (!isPlainObject(status)) {
    fail("missing_status");
  } else {
    if (status.kind !== "design_contract") fail("status_kind_invalid");
    if (status.enforcementActive !== false) fail("enforcement_must_be_inactive");
    if (status.defaultRolloutMode !== "off") fail("default_rollout_mode_must_be_off");
    if (status.distinguishesGuidanceFromHostProof !== true) fail("must_distinguish_guidance_from_host_proof");
    if (status.requiresP04bAssessmentBeforeActivation !== true) fail("must_require_p04b_before_activation");
    const openNotes = Array.isArray(status.openReviewNotes) ? status.openReviewNotes : [];
    if (!arraysEqual(openNotes.map((n) => n?.id), EXPECTED_OPEN_REVIEW_NOTE_IDS) ||
        openNotes.some((n) => n.status !== "pending_independent_p04b_assessment" ||
          !isNonEmptyString(n.conservativeBehaviorUntilAssessed))) {
      fail("missing_open_review_notes");
    }
    const carryover = Array.isArray(status.implementationCarryoverNotes) ? status.implementationCarryoverNotes : [];
    if (!arraysEqual(carryover.map((n) => n?.id), EXPECTED_CARRYOVER_NOTE_IDS) ||
        carryover.some((n) => !isNonEmptyString(n.rule))) {
      fail("missing_implementation_carryover_notes");
    }
  }

  scanPrivatePaths(contract, "contract", errors);

  // 2. Independent version registry (C8.1)
  const requiredVersionKeys = [
    "roundPacket", "councilConfig", "rolePolicy", "trustedProjectPolicy",
    "activationDoctrine", "durableAssignmentJudgmentState", "modelFamilyMapping",
    "instructionPack", "measurementProtocol", "sendIntentJournal",
  ];
  if (!isPlainObject(contract.versions)) {
    fail("missing_versions");
  } else {
    for (const key of requiredVersionKeys) {
      if (!isPlainObject(contract.versions[key])) fail(`missing_version_entry:${key}`);
    }
    if (contract.versions.roundPacket?.existing !== 3 || contract.versions.roundPacket?.proposed !== 4) {
      fail("version_round_packet_mismatch");
    }
    if (contract.versions.sendIntentJournal?.existing !== 1 ||
        contract.versions.sendIntentJournal?.unknownVersionBehavior !== "refuse_fail_closed") {
      fail("version_send_intent_not_fail_closed");
    }
  }

  // 3. Record contract (C1)
  const rc = contract.recordContract;
  const validOutcomes = new Set();
  const validTiers = new Set();
  const validResults = new Set();
  const validTaskStates = new Set();
  const validConditions = new Set();
  if (!isPlainObject(rc)) {
    fail("missing_record_contract");
  } else {
    if (!Array.isArray(rc.tiers) || rc.tiers.length !== 3) {
      fail("record_tiers_invalid");
    } else {
      const tierIds = rc.tiers.map((t) => t?.id);
      if (!arraysEqual(tierIds, ["R0", "R1", "R2"])) fail("record_tier_ids_mismatch");
      for (const tier of rc.tiers) {
        validTiers.add(tier.id);
        if ((tier.id === "R0" || tier.id === "R1") && tier.createsCouncilRecordSessionOrApproval !== false) {
          fail(`tier_must_not_create_council_record:${tier.id}`);
        }
        if (tier.id === "R2" && tier.createsCouncilRecordSessionOrApproval !== true) {
          fail("tier_r2_must_create_durable_record");
        }
      }
    }
    if (!Array.isArray(rc.r2Groups) || rc.r2Groups.length !== 14) fail("r2_groups_count_mismatch");
    const enums = rc.enums;
    if (!isPlainObject(enums)) {
      fail("missing_record_enums");
    } else {
      const expectedOutcomes = ["explain", "investigate", "design", "plan", "implement", "review", "operate"];
      if (!arraysEqual(enums.outcomes, expectedOutcomes)) fail("outcomes_enum_mismatch");
      for (const o of enums.outcomes ?? []) {
        validOutcomes.add(o);
        if (!isPlainObject(enums.outcomeDefaults?.[o])) fail(`missing_outcome_default:${o}`);
      }
      if (!arraysEqual(enums.ownerResolvedSubObligationsOnly, ["S01.b"])) {
        fail("owner_resolved_must_be_s01b_only");
      }
      if (enums.operationalFailuresAreVerdicts !== false) {
        fail("operational_failures_cannot_be_verdicts");
      }
      if (!arraysEqual(enums.evaluationResults, ["allow", "hold", "refuse", "not_evaluable"])) {
        fail("evaluation_results_enum_mismatch");
      }
      for (const r of enums.evaluationResults ?? []) validResults.add(r);
      if (!arraysEqual(enums.evaluationStrictnessOrder, ["refuse", "hold", "not_evaluable", "allow"])) {
        fail("evaluation_strictness_order_mismatch");
      }
      if (enums.notEvaluableTreatedAsAtEnforcedBoundary !== "hold") {
        fail("not_evaluable_must_hold_at_enforced_boundary");
      }
      if (!arraysEqual(enums.reasonConditions, EXPECTED_REASON_CONDITIONS)) {
        fail("reason_conditions_priority_mismatch");
      }
      for (const c of enums.reasonConditions ?? []) validConditions.add(c);
      if (!arraysEqual(enums.criticVerdicts, ["accept", "revise", "reject"])) {
        fail("critic_verdicts_mismatch");
      }
      if (!arraysEqual(enums.codeReviewerVerdicts, ["approve", "changes-requested", "blocking"])) {
        fail("code_reviewer_verdicts_mismatch");
      }
      if (!arraysEqual(enums.authoritativeTaskStates, [
        "open", "held", "partially_verified", "verified", "owner_accepted", "cancelled",
      ])) {
        fail("authoritative_task_states_mismatch");
      }
      for (const s of enums.authoritativeTaskStates ?? []) validTaskStates.add(s);
      if (!arraysEqual(enums.ownerAcceptedQualifiers, [
        "without_independent_review", "with_open_findings", "with_recorded_local_exception",
      ])) {
        fail("owner_accepted_qualifiers_mismatch");
      }
    }
  }

  // 4. Shared defaults & codes (C2.1)
  const sd = contract.sharedDefaults;
  if (!isPlainObject(sd)) {
    fail("missing_shared_defaults");
  } else {
    if (sd.defaultException !== "X0") fail("default_exception_must_be_x0");
    if (sd.missingEligibilityMeansNone !== true) fail("missing_eligibility_must_mean_none");
    if (sd.selfDismissalProhibited !== true) fail("self_dismissal_must_be_prohibited");
    if (sd.unavailableExecutorPreservesDuty !== true) fail("unavailable_executor_must_preserve_duty");
    if (sd.derivedDutyNeverWidensAuthorityOrEnablesRole !== true) fail("derived_duty_must_not_widen_authority");
    if (sd.holdScopeDependentOnly !== true) fail("hold_scope_must_be_dependent_only");
    if (sd.truthfulAttributionRequired !== true) fail("truthful_attribution_required");
    if (sd.personalOwnerAssessmentSatisfiesPortableRule !== false) {
      fail("personal_owner_assessment_cannot_satisfy_portable_rule");
    }
  }

  const codes = contract.codes;
  const validDQ = new Set(["DQ0", "DQ1", "DQ2", "DQ3", "DQ4"]);
  const validOS = new Set(["OS0", "OS1", "OS2", "OS3", "OS4"]);
  const validInv = new Set(["I-OBJ", "I-FACT", "I-DES", "I-CAND", "I-INT", "I-AUTH", "I-POL", "I-RES"]);
  if (!isPlainObject(codes)) {
    fail("missing_codes");
  } else {
    for (const dq of validDQ) if (!isNonEmptyString(codes.disputeAuthority?.[dq])) fail(`missing_code:${dq}`);
    for (const os of validOS) if (!isNonEmptyString(codes.ownerScope?.[os])) fail(`missing_code:${os}`);
    for (const inv of validInv) if (!isPlainObject(codes.invalidations?.[inv])) fail(`missing_code:${inv}`);
    if (!arraysEqual(codes.exceptions?.X0?.allowedSubObligations, [])) fail("x0_allowed_mismatch");
    if (!arraysEqual(codes.exceptions?.X1?.allowedSubObligations, ["P01.c"])) fail("x1_must_be_p01c_only");
    if (!arraysEqual(codes.exceptions?.X2?.allowedSubObligations, ["P06.a"])) fail("x2_must_be_p06a_only");
  }

  // 5. Rules (16) and Sub-obligations (36 in exact C2.3 order)
  const ruleById = new Map();
  if (!Array.isArray(contract.rules)) {
    fail("missing_rules");
  } else {
    const actualRuleIds = contract.rules.map((r) => r?.id);
    if (!arraysEqual(actualRuleIds, EXPECTED_RULE_IDS)) fail("rule_ids_order_or_set_mismatch");
    for (const rule of contract.rules) {
      if (!isPlainObject(rule)) { fail("rule_not_object"); continue; }
      ruleById.set(rule.id, rule);
      if (!isNonEmptyString(rule.safeExplanation)) fail(`rule_missing_explanation:${rule.id}`);
      if (!Array.isArray(rule.trustedInputs) || rule.trustedInputs.length === 0) fail(`rule_missing_inputs:${rule.id}`);
      if (!Array.isArray(rule.invalidationCodes) || rule.invalidationCodes.length === 0) {
        fail(`rule_missing_invalidations:${rule.id}`);
      } else {
        for (const inv of rule.invalidationCodes) {
          if (!validInv.has(inv)) fail(`rule_unknown_invalidation:${rule.id}:${inv}`);
        }
      }
    }
  }

  const subById = new Map();
  const subIdsByRule = new Map();
  if (!Array.isArray(contract.subObligations)) {
    fail("missing_sub_obligations");
  } else {
    const actualSubIds = contract.subObligations.map((s) => s?.id);
    if (!arraysEqual(actualSubIds, EXPECTED_SUB_OBLIGATION_IDS)) {
      fail("sub_obligation_ids_order_or_set_mismatch");
    }
    for (let i = 0; i < contract.subObligations.length; i += 1) {
      const sub = contract.subObligations[i];
      if (!isPlainObject(sub)) { fail(`sub_not_object:${i}`); continue; }
      if (sub.order !== i + 1) fail(`sub_order_mismatch:${sub.id}`);
      if (!ruleById.has(sub.ruleId)) fail(`sub_unknown_rule:${sub.id}`);
      if (!validDQ.has(sub.disputeAuthority)) fail(`sub_invalid_dq:${sub.id}`);
      if (!validOS.has(sub.ownerScope)) fail(`sub_invalid_os:${sub.id}`);
      if (!isNonEmptyString(sub.coverageAndOrdinaryRelease)) fail(`sub_missing_coverage:${sub.id}`);
      const [dispute, owner] = ACCEPTED_DUTIES.get(sub.id) ?? [];
      if (sub.disputeAuthority !== dispute) fail(`sub_dispute_authority_mismatch:${sub.id}`);
      if (sub.ownerScope !== owner) fail(`sub_owner_scope_mismatch:${sub.id}`);

      // Strict release & exception rights invariants (C2.3, C2.4, C2.5)
      if (sub.id === "P01.c") {
        if (sub.exceptionEligibility !== "X1") fail("p01c_must_have_x1");
      } else if (sub.id === "P06.a") {
        if (sub.exceptionEligibility !== "X2") fail("p06a_must_have_x2");
      } else if (sub.id === "E01.a") {
        if (sub.exceptionEligibility !== "advisory") fail("e01a_must_be_advisory");
      } else if (sub.exceptionEligibility !== "X0") {
        fail(`unauthorized_exception_eligibility:${sub.id}:${sub.exceptionEligibility}`);
      }

      if (sub.id === "S01.b") {
        if (sub.ownerResolvedAllowed !== true) fail("s01b_must_allow_owner_resolved");
      } else if (sub.ownerResolvedAllowed !== false) {
        fail(`unauthorized_owner_resolved:${sub.id}`);
      }

      const expectedDelegable = sub.id === "P01.c" || sub.id === "P02.c" || sub.id === "P04.b";
      if (sub.p03DelegationEligible !== expectedDelegable) {
        fail(`invalid_p03_delegation_flag:${sub.id}`);
      }

      subById.set(sub.id, sub);
      if (!subIdsByRule.has(sub.ruleId)) subIdsByRule.set(sub.ruleId, []);
      subIdsByRule.get(sub.ruleId).push(sub.id);
    }
    for (const [ruleId, rule] of ruleById.entries()) {
      if (!arraysEqual(rule.subObligationIds, subIdsByRule.get(ruleId) ?? [])) {
        fail(`rule_sub_obligation_bijection_mismatch:${ruleId}`);
      }
    }
  }

  // 6. P03 clarification & exception contracts (C2.4, C2.5)
  const p03c = contract.p03ReviewClarification;
  if (!isPlainObject(p03c)) {
    fail("missing_p03_review_clarification");
  } else {
    if (!arraysEqual(p03c.delegationEligibleSubObligations, ["P01.c", "P02.c", "P04.b"])) {
      fail("p03_delegation_set_invalid");
    }
    if (p03c.p06aNeverDelegatesP03c !== true) fail("p06a_must_never_delegate_p03c");
    if (p03c.originatedP03cWaivable !== false) fail("originated_p03c_must_not_be_waivable");
    if (p03c.consequentialDefaultTable?.unknown !== "hold_exposure") {
      fail("p03c_unknown_consequence_must_hold");
    }
  }

  const exc = contract.exceptionContracts;
  if (!isPlainObject(exc?.X1) || !isPlainObject(exc?.X2)) {
    fail("missing_exception_contracts");
  } else {
    for (const [code, fields] of Object.entries(EXPECTED_EXCEPTION_FIELDS)) {
      if (!arraysEqual(exc[code].requiredStructuredFields, fields)) fail(`exception_required_fields_mismatch:${code}`);
    }
    if (exc.X1.subObligationId !== "P01.c" ||
        exc.X1.coversMissingReviewOnly !== true ||
        exc.X1.unavailableOnUnfavorableJudgmentOrOpenMaterialFinding !== true ||
        exc.X1.neverSuppliesMissingG06bInspection !== true ||
        exc.X1.unavailableUntilSupportedMechanismBindsAllFields !== true) {
      fail("x1_exception_contract_weakened");
    }
    if (exc.X2.subObligationId !== "P06.a" ||
        exc.X2.requiresExpressOverlayPermission !== true ||
        exc.X2.neverWaivesPortableDuty !== true ||
        exc.X2.unavailableUntilSupportedMechanismBindsAllFields !== true ||
        exc.X2.requiresP04bAssessmentBeforeActivation !== true) {
      fail("x2_exception_contract_weakened");
    }
  }

  // 7. Activation predicates & classification/verification (C2.6, C3)
  const ap = contract.activationPredicates;
  if (!isPlainObject(ap)) {
    fail("missing_activation_predicates");
  } else {
    const qIds = Array.isArray(ap.predicates) ? ap.predicates.map((p) => p?.id) : [];
    if (!arraysEqual(qIds, ["Q1", "Q2", "Q3", "Q4", "Q5"])) fail("activation_predicate_ids_mismatch");
    if (ap.d04OutputMatrix?.planner?.productChangeCondition !== "never_in_that_role" ||
        ap.d04OutputMatrix?.architect?.productChangeCondition !== "never_in_that_role" ||
        ap.d04OutputMatrix?.critic?.productChangeCondition !== "never_and_never_edits_judged_subject") {
      fail("d04_non_product_roles_weakened");
    }
  }

  const cv = contract.classificationAndVerification;
  if (!isPlainObject(cv)) {
    fail("missing_classification_and_verification");
  } else {
    if (!arraysEqual(cv.triggerPrecedenceOrder, ["established", "possible", "unknown"])) {
      fail("trigger_precedence_order_mismatch");
    }
    if (cv.laterObservationNeverLowersEstablishedOrPossible !== true) fail("observation_lowering_prohibited");
    if (cv.dismissalRequiresSufficientObservation !== true) fail("dismissal_requires_sufficient_observation");
    if (cv.deferralClosesFinding !== false) fail("deferral_cannot_close_finding");
    if (cv.majorityOverridesUnresolvedMaterialObjection !== false) fail("majority_cannot_override_objection");
    const jf = cv.judgmentsAndFindings;
    const rejection = jf?.findingClosure?.reject;
    if (jf?.attendanceOrCoverageAloneSatisfiesDuty !== false ||
        !sameJson(jf.favorableVerdicts, { critic: "accept", codeReviewer: "approve" }) ||
        jf.findingClosure?.defer?.releasesAnything !== false ||
        !arraysEqual(rejection?.concurrenceRequiredWhenAny, ["raised_by_required_judge", "bears_on_protected_duty"]) ||
        !Array.isArray(rejection.concurrenceFromAnyOf) || rejection.concurrenceFromAnyOf.length !== 2 ||
        rejection.producerEvidenceAloneClosesWhenConcurrenceRequired !== false) {
      fail("judgment_and_finding_closure_weakened");
    }
  }

  // 8. Boundaries & C4.2 blocking map (C4)
  const boundaryIds = new Set();
  const boundaries = contract.boundaries;
  if (!isPlainObject(boundaries) || !Array.isArray(boundaries.list)) {
    fail("missing_boundaries");
  } else {
    const actualBIds = boundaries.list.map((b) => b?.id);
    if (!arraysEqual(actualBIds, EXPECTED_BOUNDARY_IDS)) fail("boundary_ids_mismatch");
    for (const b of boundaries.list) {
      boundaryIds.add(b.id);
      if (b.grantsAuthority !== false) fail(`boundary_must_not_grant_authority:${b.id}`);
      if (b.id === "B12" && !arraysEqual(b.explicitBlockingSubObligations, ["G01.a", "S01.c"])) {
        fail("b12_blocking_set_mismatch");
      }
      if (b.id === "B13" && !arraysEqual(b.explicitBlockingSubObligations, ["G01.a", "P04.a", "P04.b"])) {
        fail("b13_blocking_set_mismatch");
      }
    }
    if (boundaries.unclearConditionTreatedAsHolding !== true) fail("unclear_blocking_condition_must_hold");
    if (!isPlainObject(boundaries.blockingMap)) {
      fail("missing_blocking_map");
    } else {
      const mapKeys = Object.keys(boundaries.blockingMap);
      if (!arraysEqual(mapKeys, EXPECTED_SUB_OBLIGATION_IDS)) fail("blocking_map_keys_mismatch");
      for (const subId of EXPECTED_SUB_OBLIGATION_IDS) {
        const row = boundaries.blockingMap[subId];
        if (!isPlainObject(row)) { fail(`blocking_row_invalid:${subId}`); continue; }
        for (const col of BLOCKING_COLUMNS) {
          if (!VALID_BLOCKING_MARKERS.has(row[col])) {
            fail(`blocking_marker_invalid:${subId}:${col}`);
          }
        }
        const markers = [...ACCEPTED_DUTIES.get(subId)[3]];
        BLOCKING_COLUMNS.forEach((col, index) => {
          const expected = { "#": "block", o: "recompute" }[markers[index]] ?? markers[index];
          if (row[col] !== expected) fail(`blocking_marker_mismatch:${subId}:${col}`);
        });
      }
      for (const protectedSub of EXPECTED_PROTECTED_B10_BLOCKERS) {
        if (boundaries.blockingMap[protectedSub]?.B10 !== "block" ||
            boundaries.blockingMap[protectedSub]?.B11 !== "block") {
          fail(`protected_b10_b11_block_weakened:${protectedSub}`);
        }
      }
      if (boundaries.blockingMap["G06.b"]?.B08 !== "block" ||
          boundaries.blockingMap["G06.b"]?.B09 !== "block") {
        fail("g06b_b08_b09_block_weakened");
      }
      for (const col of BLOCKING_COLUMNS) {
        if (boundaries.blockingMap["E01.a"]?.[col] !== "recompute") {
          fail(`e01a_must_be_advisory_recompute:${col}`);
        }
      }
    }
    if (!Array.isArray(boundaries.boundaryRules) || boundaries.boundaryRules.length !== 9) {
      fail("boundary_rules_count_mismatch");
    }
  }

  // 9. Modes, existing safeguards, policy provider, compatibility (C5, C6, C8)
  const mv = contract.modesAndVersionControls;
  if (!isPlainObject(mv)) {
    fail("missing_modes_and_version_controls");
  } else {
    if (!arraysEqual(mv.modes, ["off", "observe", "enforce"])) fail("modes_enum_mismatch");
    if (mv.defaultMode !== "off") fail("modes_default_must_be_off");
    if (mv.offNeverRemovesExistingSafeguard !== true) fail("off_must_preserve_existing_safeguards");
    if (!Array.isArray(mv.existingActiveSafeguards) || mv.existingActiveSafeguards.length !== 19) {
      fail("existing_active_safeguards_count_mismatch");
    } else {
      for (const sg of mv.existingActiveSafeguards) {
        if (sg?.modeSwitchable !== false) fail(`existing_safeguard_must_not_be_switchable:${sg?.id}`);
      }
    }
    const coex = mv.nonSafeguardCurrentBehaviors?.find((b) => b?.id === "shared_checkout_active_coexistence");
    if (!coex || coex.isSafeguard !== false) fail("shared_checkout_coexistence_must_not_be_safeguard");
  }

  const pp = contract.policyProvider;
  if (!isPlainObject(pp)) {
    fail("missing_policy_provider");
  } else {
    if (pp.initialOrigin !== "portable_baseline" || pp.initialReportMode !== "baseline_only") {
      fail("policy_provider_initial_baseline_mismatch");
    }
    if (pp.overlayConstraints?.declarativeAllowlistedBoundedOnly !== true ||
        pp.overlayConstraints?.localNeverChangesPortableDutiesOrRelease !== true ||
        pp.overlayConstraints?.evaluatedUnderPriorAcceptedBasePolicy !== true) {
      fail("policy_provider_overlay_constraints_weakened");
    }
    if (pp.failClosedBehaviors?.previouslyAcceptedOverlayUnreadable !== "hold_affected_actions_never_fallback_to_baseline_only") {
      fail("unreadable_overlay_must_not_fallback_to_baseline");
    }
  }

  const compat = contract.compatibility;
  if (!isPlainObject(compat?.rollbackRules) ||
      compat.rollbackRules.durableStateRecordsMinSafeEvaluatorVersion !== true ||
      compat.rollbackRules.olderEvaluatorMustHoldUnrepresentableTransitions !== true ||
      compat.rollbackRules.olderEvaluatorMustNotDeleteOrDowngrade !== true) {
    fail("rollback_safety_rules_weakened");
  }

  // 10. Custody & coordination domains (C7)
  const custody = contract.custody;
  if (!isPlainObject(custody)) {
    fail("missing_custody");
  } else {
    if (!arraysEqual(custody.resourceClasses, ["fs", "git-ref", "output", "test", "ext", "provider"])) {
      fail("resource_classes_mismatch");
    }
    if (custody.nonCanonicalizableTreatedAsOverlapping !== true) fail("non_canonicalizable_must_overlap");
    if (custody.idleSessionHoldsClaim !== false) fail("idle_session_must_not_hold_claim");
    if (custody.executionAndDirtyCustodySeparate !== true) fail("execution_dirty_custody_must_be_separate");
    const cc = custody.claimCompatibility;
    if (cc?.stable_read?.exclusive_write !== "hold" ||
        cc?.exclusive_write?.stable_read !== "hold" ||
        cc?.exclusive_write?.exclusive_write !== "hold" ||
        cc?.exclusive_write?.ordinary_read !== "allow_marked_unstable") {
      fail("claim_compatibility_matrix_weakened");
    }
    if (!Array.isArray(custody.coordinationDomains)) {
      fail("missing_coordination_domains");
    } else {
      const domIds = custody.coordinationDomains.map((d) => d?.id);
      if (!arraysEqual(domIds, EXPECTED_DOMAINS)) fail("coordination_domain_ids_mismatch");
      for (const dom of custody.coordinationDomains) {
        if (!["unqualified", "none"].includes(dom?.exclusionGuarantee)) {
          fail(`domain_cannot_claim_qualified_in_phase1:${dom?.id}`);
        }
      }
    }
    if (custody.sharedCheckoutConcurrency?.currentShippedCoexistenceIsIsolation !== false ||
        custody.sharedCheckoutConcurrency?.confirmedIdleSessionsMayStayOpen !== true) {
      fail("shared_checkout_concurrency_invariant_violated");
    }
  }

  // 11. Refined contracts D05, D07, D08, D10 (C9-C12)
  const ref = contract.refinedContracts;
  if (!isPlainObject(ref)) {
    fail("missing_refined_contracts");
  } else {
    const d05 = ref.D05;
    if (!isPlainObject(d05) ||
        d05.conflictingTreatedAs !== "unknown" ||
        d05.unknownCountsAsDistinctFamily !== false ||
        d05.unknownProvesStrictDiversity !== false ||
        d05.diversityNeverAddsSessionOrProviderCall !== true ||
        !arraysEqual(d05.selectionPrecedence, EXPECTED_D05_PRECEDENCE) ||
        !arraysEqual(d05.workedA41Reference?.width3DistinctPoolResult, ["rank_1", "rank_3"]) ||
        !arraysEqual(d05.workedA41Reference?.bindingWidth2PoolResult, ["rank_1", "rank_2", "reduced_diversity_disclosed"]) ||
        !arraysEqual(d05.busyFallback?.neverFor, ["owner_named_seat", "against_strict_constraint"]) ||
        d05.namedSeatCannotRun !== "hold_assignment_no_substitution" ||
        !Array.isArray(d05.selectionRecordFields) || d05.selectionRecordFields.length !== 7 ||
        d05.d06JudgeContinuity?.returningJudgmentAddsIndependentVote !== false) {
      fail("d05_contract_invalid");
    }

    const d07 = ref.D07;
    if (!isPlainObject(d07) ||
        d07.maxConsumedRounds !== 3 ||
        d07.consumptionRefundable !== false ||
        d07.afterRejectNextOrdinalRequiresOwnerDirection !== true ||
        !sameJson(d07.allowedTransitions, EXPECTED_D07_TRANSITIONS) ||
        !arraysEqual(d07.terminalRoundStates, ["complete", "closed_incomplete", "released"]) ||
        !arraysEqual(d07.nextOrdinalRequiresPreviousIn, ["complete", "closed_incomplete", "released"]) ||
        d07.mergedLineageAllowanceRule !== "lowest_remaining_allowance_among_inherited_responsibilities" ||
        d07.ambiguousHistoryBehavior !== "keep_known_usage_hold_action_that_might_exceed_three" ||
        d07.transitionGuards?.["reserved->released"] !== "no_assessment_and_no_unresolved_delivery" ||
        d07.closedIncompleteCountsAsSatisfiedCoverage !== false ||
        !arraysEqual(d07.roundStates, ["reserved", "consumed", "escalated", "complete", "closed_incomplete", "released"])) {
      fail("d07_contract_invalid");
    }

    const d08 = ref.D08;
    if (!isPlainObject(d08) ||
        d08.maxFailedRepairsBeforeStop !== 2 ||
        d08.renameResetsCount !== false ||
        d08.checkedThroughSubObligation !== "V01.c" ||
        d08.preR09AttemptsChargedToDurableLedger !== true) {
      fail("d08_contract_invalid");
    }

    const d10 = ref.D10;
    const expectedMeasures = [
      ["M1", "eq", 1],
      ["M2", "eq", 0],
      ["M3", "eq", 0],
      ["M4", "lte", 0.02],
      ["M5", "lte", 0.05],
    ];
    if (!isPlainObject(d10) || !Array.isArray(d10.measures) || d10.measures.length !== 5) {
      fail("d10_measures_invalid");
    } else {
      for (let i = 0; i < expectedMeasures.length; i += 1) {
        const [id, op, val] = expectedMeasures[i];
        const m = d10.measures[i];
        if (m?.id !== id || m?.targetOperator !== op || m?.targetValue !== val || m?.unroundedComparison !== true) {
          fail(`d10_measure_mismatch:${id}`);
        }
        if (!isNonEmptyString(m?.countedUnit) || !isNonEmptyString(m?.denominator)) {
          fail(`d10_measure_population_missing:${id}`);
        }
      }
      for (const [field, size] of Object.entries(EXPECTED_D10_LIST_SIZES)) {
        if (!Array.isArray(d10[field]) || d10[field].length !== size || !d10[field].every(isNonEmptyString)) {
          fail(`d10_field_incomplete:${field}`);
        }
      }
      if (d10.scoring?.cases?.length !== 8 || d10.scoring.completeRolloutRequiresAllMeasures !== true) {
        fail("d10_field_incomplete:scoring");
      }
      if (!arraysEqual(d10.privacy?.prohibited, ["prompts", "secrets", "private_evidence"])) {
        fail("d10_field_incomplete:privacy");
      }
      if (d10.thresholdOrPopulationChangeRequires !== "new_version_and_reevaluation") {
        fail("d10_field_incomplete:thresholdOrPopulationChangeRequires");
      }
      if (d10.emptyDenominatorResult !== "not_evaluable" ||
          d10.separateObservationAndEnforcementScoring !== true ||
          d10.observationAloneQualifiesEnforce !== false ||
          d10.evidenceCountsOnlyAfterState !== "frozen" ||
          d10.unresolvedClassificationBlocksPromotion !== true ||
          d10.m5JudgedFromDispatchTimeEvidenceOnly !== true ||
          !arraysEqual(d10.populationsNeverPooled, [
            "deterministic_fixture", "simulated_recommendation", "shadow_result", "real_decision",
          ]) ||
          d10.adjudication?.independentOfEvaluatorOutput !== true ||
          d10.deduplication?.secondAssignmentForSameResponsibilityIsSeparateUnit !== true ||
          d10.exclusions?.unresolvedClassificationExcludedOrCountedAsPass !== false ||
          d10.ruleQualifiesForEnforceWhileParametersUnset !== false ||
          !arraysEqual(d10.promotionBlockedByAny, [
            "inadequate_sample", "missing_entry_point", "failed_subgroup", "any_m2_event", "any_m3_event",
          ]) ||
          d10.m2OrM3EventRequiresContainment !== true ||
          !arraysEqual(d10.protocolStates, ["draft", "owner_accepted", "frozen", "collecting", "closed"])) {
        fail("d10_protocol_invariants_invalid");
      }
    }
  }

  // 12. Open gates (C15)
  const gateIds = new Set();
  const og = contract.openGates;
  if (!isPlainObject(og)) {
    fail("missing_open_gates");
  } else {
    const odIds = Array.isArray(og.ownerDecisions) ? og.ownerDecisions.map((g) => g?.id) : [];
    const uIds = Array.isArray(og.engineeringUnknowns) ? og.engineeringUnknowns.map((g) => g?.id) : [];
    if (!arraysEqual(odIds, EXPECTED_OPEN_OD_IDS)) fail("owner_decision_gate_ids_mismatch");
    if (!arraysEqual(uIds, EXPECTED_UNKNOWN_IDS)) fail("engineering_unknown_gate_ids_mismatch");
    for (const gate of [...(og.ownerDecisions ?? []), ...(og.engineeringUnknowns ?? [])]) {
      gateIds.add(gate.id);
      if (gate.changesFixtureOutcome !== false) fail(`open_gate_cannot_change_fixture:${gate.id}`);
      if (!isNonEmptyString(gate.conservativeOutcome)) fail(`open_gate_missing_conservative_outcome:${gate.id}`);
    }
    const odById = new Map((og.ownerDecisions ?? []).map((g) => [g.id, g]));
    if (odById.get("OD-1")?.status !== "open" || odById.get("OD-2")?.status !== "open" ||
        odById.get("OD-4")?.status !== "open" || odById.get("OD-3")?.status !== "closed" ||
        odById.get("OD-5")?.status !== "reclassified_to_U-10") {
      fail("owner_decision_gate_status_mismatch");
    }
  }

  // 13. Decisions (D01-D10) & Scenarios (A01-A48) cross-references
  const scenarioById = new Map();
  const seenDigests = new Set();
  if (!Array.isArray(contract.scenarios)) {
    fail("missing_scenarios");
  } else {
    const actualScenarioIds = contract.scenarios.map((s) => s?.id);
    if (!arraysEqual(actualScenarioIds, EXPECTED_SCENARIO_IDS)) {
      fail("scenario_ids_order_or_count_mismatch");
    }
    let expectedOffset = null;
    for (const sc of contract.scenarios) {
      if (!isPlainObject(sc)) { fail("scenario_not_object"); continue; }
      scenarioById.set(sc.id, sc);

      if (!Number.isSafeInteger(sc.frozenByteOffset) || sc.frozenByteOffset < 0 ||
          !Number.isSafeInteger(sc.frozenByteLength) || sc.frozenByteLength <= 0) {
        fail(`scenario_invalid_byte_range:${sc.id}`);
      } else {
        if (expectedOffset !== null && sc.frozenByteOffset !== expectedOffset) {
          fail(`scenario_noncontiguous_offset:${sc.id}`);
        }
        expectedOffset = sc.frozenByteOffset + sc.frozenByteLength;
      }

      if (typeof sc.frozenSha256 !== "string" || !SHA256_HEX.test(sc.frozenSha256)) {
        fail(`scenario_invalid_sha256:${sc.id}`);
      } else if (seenDigests.has(sc.frozenSha256)) {
        fail(`scenario_duplicate_sha256:${sc.id}`);
      } else {
        seenDigests.add(sc.frozenSha256);
      }

      if (sc.currentHostProofStatus !== "pending_verification") {
        fail(`scenario_must_be_pending_verification:${sc.id}`);
      }

      if (!Array.isArray(sc.rules) || sc.rules.length === 0) fail(`scenario_missing_rules:${sc.id}`);
      for (const rId of sc.rules ?? []) {
        if (!ruleById.has(rId)) fail(`scenario_unknown_rule:${sc.id}:${rId}`);
      }
      for (const dId of sc.decisions ?? []) {
        if (!EXPECTED_DECISION_IDS.includes(dId)) fail(`scenario_unknown_decision:${sc.id}:${dId}`);
      }
      if (!Array.isArray(sc.boundaries) || sc.boundaries.length === 0) fail(`scenario_missing_boundaries:${sc.id}`);
      for (const bId of sc.boundaries ?? []) {
        if (!boundaryIds.has(bId)) fail(`scenario_unknown_boundary:${sc.id}:${bId}`);
      }

      const exp = sc.expectedDecision;
      if (!isPlainObject(exp)) {
        fail(`scenario_missing_expected_decision:${sc.id}`);
      } else {
        if (!validOutcomes.has(exp.primaryOutcome)) fail(`scenario_invalid_outcome:${sc.id}`);
        if (!validTiers.has(exp.recordTier)) fail(`scenario_invalid_tier:${sc.id}`);
        if (!validResults.has(exp.expectedResult)) fail(`scenario_invalid_result:${sc.id}`);
        if (!validTaskStates.has(exp.targetTaskState)) fail(`scenario_invalid_task_state:${sc.id}`);
        if (!isNonEmptyString(exp.summary)) fail(`scenario_missing_summary:${sc.id}`);
        if (!isNonEmptyString(exp.prohibitedOutcome)) fail(`scenario_missing_prohibited_outcome:${sc.id}`);
        if (!Array.isArray(exp.primaryReasonCodes)) {
          fail(`scenario_invalid_reason_codes:${sc.id}`);
        } else {
          if (exp.expectedResult !== "allow" && exp.primaryReasonCodes.length === 0) {
            fail(`scenario_non_allow_requires_reason_code:${sc.id}`);
          }
          for (const rcCode of exp.primaryReasonCodes) {
            if (!validateReasonCode(rcCode, subById, validConditions).ok) {
              fail(`scenario_bad_reason_code:${sc.id}:${rcCode}`);
            }
          }
        }
        if (!Array.isArray(exp.variants) || exp.variants.length === 0) {
          fail(`scenario_missing_variants:${sc.id}`);
        } else {
          for (const v of exp.variants) {
            if (!isPlainObject(v) || !isNonEmptyString(v.name) || !validResults.has(v.expectedResult) ||
                !isNonEmptyString(v.effect) || !Array.isArray(v.reasonCodes)) {
              fail(`scenario_invalid_variant:${sc.id}`);
              continue;
            }
            if (v.expectedResult !== "allow" && v.reasonCodes.length === 0) {
              fail(`scenario_variant_non_allow_requires_reason:${sc.id}:${v.name}`);
            }
            for (const vCode of v.reasonCodes) {
              if (!validateReasonCode(vCode, subById, validConditions).ok) {
                fail(`scenario_variant_bad_reason_code:${sc.id}:${v.name}:${vCode}`);
              }
            }
          }
        }
      }
    }
  }

  if (!Array.isArray(contract.decisions)) {
    fail("missing_decisions");
  } else {
    const actualDIds = contract.decisions.map((d) => d?.id);
    if (!arraysEqual(actualDIds, EXPECTED_DECISION_IDS)) fail("decision_ids_order_or_set_mismatch");
    for (const d of contract.decisions) {
      if (!Array.isArray(d.implementingRules) || d.implementingRules.length === 0) {
        fail(`decision_missing_rules:${d?.id}`);
      }
      for (const rId of d.implementingRules ?? []) {
        if (!ruleById.has(rId)) fail(`decision_unknown_rule:${d?.id}:${rId}`);
      }
      if (!Array.isArray(d.scenarios) || d.scenarios.length === 0) {
        fail(`decision_missing_scenarios:${d?.id}`);
      }
      for (const sId of d.scenarios ?? []) {
        if (!scenarioById.has(sId)) fail(`decision_unknown_scenario:${d?.id}:${sId}`);
      }
      for (const gId of d.openGateRefs ?? []) {
        if (!gateIds.has(gId)) fail(`decision_unknown_gate:${d?.id}:${gId}`);
      }
    }
  }

}

function summarizeContract(contract, valid) {
  const count = (value) => (Array.isArray(value) ? value.length : 0);
  return {
    schemaVersion: contract.contractSchemaVersion,
    decisions: count(contract.decisions),
    rules: count(contract.rules),
    subObligations: count(contract.subObligations),
    boundaries: count(contract.boundaries?.list),
    scenarios: count(contract.scenarios),
    safeguards: count(contract.modesAndVersionControls?.existingActiveSafeguards),
    digest: valid ? computeContractDigest(contract) : null,
  };
}

// C1.2 groups holding one object per task. Obligations are always a list; the
// remaining groups accept one object or a list of objects.
const SINGLE_OBJECT_GROUPS = new Set(["objective", "effect", "authority", "policy", "assessment", "result"]);
const LIGHTWEIGHT_GROUPS = new Set(["objective", "assessment"]);
const FINAL_TASK_STATES = new Set(["verified", "owner_accepted"]);
const UNSETTLED_VALUES = new Set(["uncertain", "unknown"]);
// With the C1.4 reason conditions, the recorded values that deny verification.
const DENIED_VERIFICATION_VALUES = ["unknown", "failed", "not_verified", "pending_verification"];
// Contract names for the candidate that a verification item may cite.
const CANDIDATE_BINDING_FIELDS = ["candidateIdentity", "candidate", "subjectIdentity"];
// C2.4: what a P03.c delegation and the duty it names must record identically.
const DELEGATION_BINDING_FIELDS = ["candidate", "operation", "destination", "consequence", "boundary"];
// C3.3: only a dismissal, or finding no match, shows that a duty does not apply.
const UNDISMISSED_TRIGGERS = new Set(["established", "possible", "unknown"]);

const VERIFIED_CONTRACTS = new WeakSet();
let canonicalContract = null;

function resolveContract(contract) {
  if (contract === null || contract === undefined) {
    canonicalContract ??= loadContract().contract;
    return canonicalContract;
  }
  if (VERIFIED_CONTRACTS.has(contract)) return contract;
  return validateContract(contract).ok ? snapshotJson(contract) : null;
}

/**
 * Validates the structural shape of an R0, R1, or R2 decision record against C1,
 * including which releases and final states C2.5, C3.5 and C3.7 make possible.
 * Shape validation only; it does not evaluate live evidence, establish that an
 * exception is available, or grant authority. Never throws.
 */
export function validateDecisionRecordShape(record, contract = null) {
  let snapshot;
  try {
    if (!isPlainObject(record)) return { ok: false, errors: ["record_not_object"] };
    snapshot = snapshotJson(record);
  } catch {
    return { ok: false, errors: ["record_not_json_data"] };
  }
  let accepted = null;
  try {
    accepted = resolveContract(contract);
  } catch {
    // Reported below: an unreadable contract cannot validate a record.
  }
  if (!accepted) return { ok: false, errors: ["record_contract_invalid"] };

  const errors = [];
  try {
    checkRecord(snapshot, accepted, (code) => { errors.push(code); });
  } catch {
    errors.push("record_malformed");
  }
  return { ok: errors.length === 0, errors };
}

function checkRecord(record, contract, fail) {
  const { enums, tiers, r2Groups } = contract.recordContract;
  if (!tiers.some((tier) => tier.id === record.tier)) {
    fail("invalid_record_tier");
    return;
  }
  const groupIds = r2Groups.map((group) => group.id);
  if (record.tier === "R2") checkDurableRecord(record, contract, groupIds, fail);
  else checkLightweightRecord(record, enums, groupIds, fail);
}

function checkLightweightRecord(record, enums, groupIds, fail) {
  if (record.councilSessionId != null || record.councilApprovalRef != null) {
    fail("lightweight_tier_must_not_create_council_session_or_approval");
  }
  // C1.1: delegated, operational or protected work moves to R2 first.
  for (const group of groupIds) {
    if (Object.hasOwn(record, group) && !LIGHTWEIGHT_GROUPS.has(group)) fail(`lightweight_tier_requires_r2_for:${group}`);
  }
  if (Object.hasOwn(record, "objective")) {
    if (!isPlainObject(record.objective)) fail("record_group_invalid:objective");
    else checkLightweightOutcome(record.objective.outcome, enums, fail);
  }
  if (Object.hasOwn(record, "outcome")) checkLightweightOutcome(record.outcome, enums, fail);
  checkAssessment(record, enums, fail);
  if (Object.hasOwn(record, "taskState") && !["open", "cancelled"].includes(record.taskState)) {
    fail("lightweight_tier_task_state_requires_r2");
  }
  if (record.tier === "R1") {
    for (const field of ["owner", "target", "boundary", "proof"]) {
      if (!isNonEmptyString(record[field])) fail(`r1_missing_field:${field}`);
    }
  }
}

function checkLightweightOutcome(outcome, enums, fail) {
  if (outcome === "operate") fail("lightweight_tier_cannot_operate");
  else if (!enums.outcomes.includes(outcome)) fail("lightweight_invalid_outcome");
}

function checkAssessment(record, enums, fail) {
  if (!Object.hasOwn(record, "assessment")) return;
  if (!isPlainObject(record.assessment)) { fail("record_group_invalid:assessment"); return; }
  for (const field of ["complexity", "consequence", "sensitivity"]) {
    checkEnum(record.assessment, field, enums[field], "assessment", fail);
  }
}

function checkEnum(entry, field, allowed, group, fail) {
  if (Object.hasOwn(entry, field) && !allowed.includes(entry[field])) fail(`r2_invalid_value:${group}.${field}`);
}

function checkDurableRecord(record, contract, groupIds, fail) {
  const { enums } = contract.recordContract;
  for (const group of groupIds) {
    // The objective and assessment groups report their own shape errors below.
    if (!Object.hasOwn(record, group) || LIGHTWEIGHT_GROUPS.has(group)) continue;
    const value = record[group];
    const valid = SINGLE_OBJECT_GROUPS.has(group) ? isPlainObject(value)
      : group === "obligations" ? Array.isArray(value)
        : isPlainObject(value) || (Array.isArray(value) && value.every(isPlainObject));
    if (!valid) fail(`record_group_invalid:${group}`);
  }
  checkAssessment(record, enums, fail);

  if (!isPlainObject(record.objective)) {
    fail("r2_missing_objective");
  } else {
    if (!enums.outcomes.includes(record.objective.outcome)) fail("r2_invalid_outcome");
    if (record.objective.outcome === "operate" &&
        (!isNonEmptyString(record.effect?.operation) || !isNonEmptyString(record.effect?.destination))) {
      fail("operate_requires_named_effect_and_destination");
    }
  }
  if (Object.hasOwn(record, "taskState") && !enums.authoritativeTaskStates.includes(record.taskState)) {
    fail("r2_invalid_task_state");
  }

  const entries = (group) => objectsIn(record[group]);
  for (const entry of entries("assignments")) checkEnum(entry, "outputClass", enums.outputClasses, "assignments", fail);
  for (const entry of entries("contributions")) checkEnum(entry, "kind", enums.contributionKinds, "contributions", fail);
  for (const entry of entries("judgments")) {
    // Operational failures such as failed delivery are never verdicts (C1.3).
    checkEnum(entry, "verdict", [...enums.criticVerdicts, ...enums.codeReviewerVerdicts], "judgments", fail);
  }
  const { claimModes, reservationStates } = contract.custody;
  for (const entry of entries("resources")) {
    checkEnum(entry, "claimMode", claimModes, "resources", fail);
    checkEnum(entry, "reservationState", reservationStates, "resources", fail);
    const attribution = entry.dirtyAttribution;
    const labels = [attribution].flat().filter((value) => !isPlainObject(value));
    if (attribution !== undefined && !labels.every((label) => enums.dirtyAttributions.includes(label))) {
      fail("r2_invalid_value:resources.dirtyAttribution");
    }
  }
  for (const [group, holder] of [
    ["result", record.result], ["verification", record.result?.verification], ["obligations", record.obligations],
    ["evidence", objectsIn(record.obligations).flatMap((ob) => objectsIn(ob.evidence))],
  ]) {
    for (const entry of objectsIn(holder)) checkEnum(entry, "inspectionCoverage", enums.inspectionCoverage, group, fail);
  }
  const verification = record.result?.verification;
  const verificationValid = typeof verification === "string" || isPlainObject(verification) ||
    (Array.isArray(verification) && verification.every((item) => isRecorded(item) && !Array.isArray(item)));
  if (verification !== undefined && !verificationValid) fail("r2_invalid_value:result.verification");
  const findings = record.result?.findingsAndDispositions;
  if (findings !== undefined && !isPlainObject(findings) && !(Array.isArray(findings) && findings.every(isPlainObject))) {
    fail("r2_invalid_value:result.findingsAndDispositions");
  }
  const judgmentFindings = entries("judgments").flatMap((entry) => [entry.findings ?? []].flat());
  if (!judgmentFindings.every((finding) => isPlainObject(finding) || isNonEmptyString(finding))) {
    fail("r2_invalid_value:judgments.findings");
  }
  for (const finding of [...objectsIn(findings), ...objectsIn(judgmentFindings)]) {
    checkEnum(finding, "disposition", enums.findingDispositions, "finding", fail);
    checkEnum(finding, "material", [true, false], "finding", fail);
  }
  const maxRounds = contract.refinedContracts.D07.maxConsumedRounds;
  for (const entry of entries("critique")) {
    if (Object.hasOwn(entry, "round") &&
        (!Number.isInteger(entry.round) || entry.round < 1 || entry.round > maxRounds)) {
      fail("r2_invalid_value:critique.round");
    }
  }

  const obligations = Array.isArray(record.obligations) ? record.obligations : [];
  const subById = new Map(contract.subObligations.map((sub) => [sub.id, sub]));
  obligations.forEach((ob, index) => {
    if (!isPlainObject(ob)) fail(`r2_obligation_not_object:${index}`);
    else checkObligation(ob, index, record, contract, subById, fail);
  });
  const dutyIds = obligations.filter((ob) => isPlainObject(ob) && Object.hasOwn(ob, "dutyId")).map((ob) => ob.dutyId);
  if (new Set(dutyIds).size !== dutyIds.length) fail("r2_duplicate_duty_id");
  checkTaskState(record, obligations.filter(isPlainObject), contract, subById, fail);
}

function checkObligation(ob, index, record, contract, subById, fail) {
  const { enums } = contract.recordContract;
  const sub = subById.get(ob.subObligationId);
  if (!sub) fail(`r2_unknown_sub_obligation:${index}`);
  if (!enums.triggerStatuses.includes(ob.triggerStatus)) fail(`r2_invalid_trigger_status:${index}`);
  if (!enums.obligationResolutions.includes(ob.resolution)) fail(`r2_invalid_resolution:${index}`);
  if (sub && Object.hasOwn(ob, "originatingRule") && ob.originatingRule !== sub.ruleId) {
    fail(`r2_originating_rule_mismatch:${index}`);
  }

  if (sub?.ruleId.startsWith("P") && ob.resolution === "not_applicable" &&
      UNDISMISSED_TRIGGERS.has(ob.triggerStatus) && !isDelegatedExposure(ob, record, contract)) {
    fail(`not_applicable_without_dismissal:${index}`);
  }
  if (ob.resolution === "owner_resolved" && !enums.ownerResolvedSubObligationsOnly.includes(ob.subObligationId)) {
    fail(`owner_resolved_forbidden_for:${ob.subObligationId}`);
  }
  if (ob.resolution === "owner_resolved" && !isNonEmptyString(ob.ownerDecisionRef)) {
    fail(`owner_resolved_requires_owner_decision_ref:${index}`);
  }
  if (ob.resolution === "excepted") {
    const exception = contract.exceptionContracts[sub?.exceptionEligibility];
    if (exception?.subObligationId !== ob.subObligationId) fail(`excepted_forbidden_for:${ob.subObligationId}`);
    else {
      checkExceptionDecision(ob.exceptionDecision, sub, exception, index, record, fail);
      if (exception.unavailableOnUnfavorableJudgmentOrOpenMaterialFinding) {
        // C2.5: the exception covers a missing review, never an objection.
        const candidate = ob.exceptionDecision?.exactCandidate;
        if (openObjections(record, candidate, contract).some((objection) => objection.current)) {
          fail(`exception_unavailable_after_unfavorable_judgment:${index}`);
        }
        if (hasOpenFinding(record, candidate)) fail(`exception_unavailable_with_open_finding:${index}`);
      }
    }
  } else if (Object.hasOwn(ob, "exceptionDecision")) {
    fail(`exception_decision_without_excepted_resolution:${index}`);
  }
  if (ob.resolution === "superseded") {
    // One duty never releases another (C3.3), so a successor is a later instance
    // of the same sub-obligation, written "<sub-obligation>:<instance>".
    if (!isNonEmptyString(ob.successorDutyId)) fail(`superseded_requires_successor_duty:${index}`);
    else if (!isDutyInstance(ob.successorDutyId, ob.subObligationId) || ob.successorDutyId === ob.dutyId) {
      fail(`superseded_successor_mismatch:${index}`);
    }
  }
  if (Object.hasOwn(ob, "dutyId") && !isDutyInstance(ob.dutyId, ob.subObligationId)) {
    fail(`r2_invalid_duty_id:${index}`);
  }
  if (Object.hasOwn(ob, "reasonCode")) {
    const reason = validateReasonCode(ob.reasonCode, subById, new Set(enums.reasonConditions));
    if (!reason.ok) fail(`r2_invalid_reason_code:${index}`);
    else if (reason.subObligation !== ob.subObligationId) fail(`r2_reason_code_obligation_mismatch:${index}`);
  }
}

/**
 * C2.4: P03.c is inapplicable for a consequence that another active review duty
 * expressly covers: same candidate, operation, destination and consequence,
 * blocking at the same boundary. Compares the recorded link only; whether the
 * judgment really examined that consequence belongs to Phase 2.
 */
function isDelegatedExposure(ob, record, contract) {
  const { delegation } = ob;
  if (ob.subObligationId !== "P03.c" || ob.triggerStatus === "unknown" || !isPlainObject(delegation)) return false;
  // A wrapper around nothing, such as [""], is still an empty binding.
  if (!DELEGATION_BINDING_FIELDS.every((field) => scalarsIn(delegation[field]).some(isNonEmptyString))) return false;

  const delegate = objectsIn(record.obligations).find((other) => other !== ob && other.dutyId === delegation.dutyId);
  if (!delegate || !isDutyInstance(delegate.dutyId, delegate.subObligationId) ||
      !contract.p03ReviewClarification.delegationEligibleSubObligations.includes(delegate.subObligationId) ||
      !["established", "possible"].includes(delegate.triggerStatus) ||
      !["outstanding", "satisfied", "excepted"].includes(delegate.resolution) ||
      !DELEGATION_BINDING_FIELDS.every((field) => sameJson(delegate[field], delegation[field]))) {
    return false;
  }
  const column = contract.boundaries.list.find((boundary) => boundary.id === delegation.boundary)?.blockingColumn;
  const blocksThere = (id) => ![undefined, "recompute"].includes(contract.boundaries.blockingMap[id][column]);
  if (!blocksThere(delegate.subObligationId) || !blocksThere(ob.subObligationId)) return false;

  // The link must also concern what this record exposes and any exception covers.
  const { effect, result } = record;
  const exception = delegate.resolution === "excepted" ? delegate.exceptionDecision : undefined;
  return [
    [effect, "candidate", "candidate"], [effect, "operation", "operation"], [effect, "destination", "destination"],
    [result, "candidateIdentity", "candidate"],
    [exception, "exactCandidate", "candidate"], [exception, "intendedOperation", "operation"],
    [exception, "destination", "destination"],
  ].every(([holder, field, bound]) => !isPlainObject(holder) || !Object.hasOwn(holder, field) ||
    sameJson(holder[field], delegation[bound]));
}

function isDutyInstance(value, subObligationId) {
  return typeof value === "string" && value.startsWith(`${subObligationId}:`) &&
    isNonEmptyString(value.slice(subObligationId.length + 1));
}

/**
 * Lists recorded unfavorable judgments that nothing recorded answers (C3.7).
 * `duties` are the review duties a judgment names in its responsibility or
 * coverage, `openDuties` those still unanswered, and `current` whether it judges
 * this candidate. Only recorded facts are compared; whether coverage is valid
 * belongs to Phase 2.
 */
function openObjections(record, candidate, contract) {
  const { reviewDuties, conditionalReviewDuties, favorableVerdicts } = contract.classificationAndVerification.judgmentsAndFindings;
  const dutyIds = [...reviewDuties, ...Object.keys(conditionalReviewDuties)];
  const favorable = new Set(Object.values(favorableVerdicts));
  const judgments = objectsIn(record.judgments).filter((judgment) => Object.hasOwn(judgment, "verdict"));
  const namedDuties = (judgment) => {
    const names = scalarsIn([judgment.responsibility, judgment.coverage]);
    return dutyIds.filter((id) => names.some((name) => name === id || isDutyInstance(name, id)));
  };
  const isAnswered = (objection, duty) => judgments.some((other) => {
    if (!favorable.has(other.verdict) || !Object.hasOwn(other, "subjectIdentity")) return false;
    if (!sameJson(other.responsibility, objection.responsibility) && !namedDuties(other).includes(duty)) return false;
    // On the same subject only the same judge can revise its verdict; a different
    // judge never erases it. A later version needs a favorable reassessment.
    return sameJson(other.subjectIdentity, objection.subjectIdentity)
      ? sameJson(other.lineage, objection.lineage) && isRecorded(other.continuationRef)
      : !concernsCandidate(objection, candidate);
  });
  return judgments.filter((judgment) => !favorable.has(judgment.verdict)).flatMap((judgment) => {
    const duties = namedDuties(judgment);
    const openDuties = duties.filter((duty) => !isAnswered(judgment, duty));
    const open = duties.length > 0 ? openDuties.length > 0 : !isAnswered(judgment, null);
    return open ? [{ duties, openDuties, current: concernsCandidate(judgment, candidate) }] : [];
  });
}

/** A missing subject cannot show that the judgment is about something else. */
function concernsCandidate(judgment, candidate) {
  return !Object.hasOwn(judgment, "subjectIdentity") || sameJson(judgment.subjectIdentity, candidate);
}

/**
 * True when a recorded finding is demonstrably open: deferred or without a
 * disposition (C3.7). A judgment's finding takes the disposition of the result
 * finding with the same `id`. Unstated materiality counts as material for this
 * candidate; a finding carried from another subject must say it is material.
 */
function hasOpenFinding(record, candidate) {
  const resultFindings = objectsIn(record.result?.findingsAndDispositions);
  const isOpen = (finding) => !Object.hasOwn(finding, "disposition") || finding.disposition === "defer";
  const dispositions = new Map(resultFindings.filter((finding) => isNonEmptyString(finding.id)).map((f) => [f.id, f]));
  return resultFindings.some((finding) => finding.material !== false && isOpen(finding)) ||
    objectsIn(record.judgments).some((judgment) => [judgment.findings ?? []].flat()
      .map((finding) => (typeof finding === "string" ? { id: finding } : finding))
      .some((finding) => {
        const material = concernsCandidate(judgment, candidate) ? finding?.material !== false : finding?.material === true;
        return isPlainObject(finding) && material && isOpen(dispositions.get(finding.id) ?? finding);
      }));
}

/** Reports supplied facts that C3.5 says cannot accompany a final state. */
function checkCompletionContradictions(record, obligations, contract, fail) {
  const { taskState, result, effect } = record;
  const { reasonConditions } = contract.recordContract.enums;
  const isUnsettled = (value) => scalarsIn(value).some((scalar) => UNSETTLED_VALUES.has(scalar));

  for (const entry of objectsIn(record.execution)) {
    // C1.2: an unrecorded delivery is uncertain whenever contact was possible.
    const contactPossible = entry.contactPossibility === true || entry.contactPossibility === "possible";
    if (isUnsettled(entry.deliveryState) || (contactPossible && !isRecorded(entry.deliveryState))) {
      fail(`${taskState}_with_uncertain_delivery`);
    }
    if (isUnsettled(entry.observedEffects)) fail(`${taskState}_with_uncertain_effect`);
  }
  if (isUnsettled(result?.effectState)) fail(`${taskState}_with_uncertain_effect`);

  for (const entry of objectsIn(record.resources)) {
    if (entry.reservationState === "uncertain") fail(`${taskState}_with_uncertain_custody`);
    // C3.2: this work inside the claimed scope caps inspection at `partial`.
    if (scalarsIn(entry.dirtyAttribution).some((value) => value === "mixed" || value === "unattributed")) {
      fail(`${taskState}_with_unattributed_work`);
    }
  }

  const inspections = obligations.filter((ob) => ob.subObligationId === "G06.b" && ob.resolution === "satisfied");
  for (const holder of [result, result?.verification, ...inspections, ...inspections.map((ob) => ob.evidence)]) {
    const coverage = objectsIn(holder).filter((entry) => Object.hasOwn(entry, "inspectionCoverage"))
      .map((entry) => entry.inspectionCoverage);
    if (coverage.length > 0 && !coverage.includes("complete")) fail(`${taskState}_with_incomplete_inspection`);
  }

  const denied = new Set([...reasonConditions, ...DENIED_VERIFICATION_VALUES]);
  const isDenied = (value) => typeof value === "string" && denied.has(value.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  // One statement or a list of them; every item must support the claim.
  const verification = [result?.verification ?? []].flat();
  if (verification.some((item) => isDenied(item) || isDenied(item?.status) || isDenied(item?.state))) {
    fail(`${taskState}_with_denied_verification`);
  }
  const candidate = result?.candidateIdentity;
  const bound = [
    ...objectsIn(effect).filter((entry) => Object.hasOwn(entry, "candidate")).map((entry) => entry.candidate),
    ...verification.filter(isPlainObject).flatMap((item) =>
      CANDIDATE_BINDING_FIELDS.filter((field) => Object.hasOwn(item, field)).map((field) => item[field])),
  ];
  if (isRecorded(candidate) && !bound.every((identity) => sameJson(identity, candidate))) {
    fail(`${taskState}_candidate_mismatch`);
  }
  for (const ob of obligations) {
    // Every reason condition names something unresolved (C1.4).
    if (ob.resolution === "satisfied" && Object.hasOwn(ob, "reasonCode")) {
      fail(`${taskState}_with_unresolved_reason:${ob.subObligationId}`);
    }
  }
}

/** Reports unanswered objections that the recorded releases cannot coexist with. */
function checkObjections(record, contract, hasResolution, fail) {
  const { taskState } = record;
  const { reviewDuties, conditionalReviewDuties } = contract.classificationAndVerification.judgmentsAndFindings;
  const objections = openObjections(record, record.result?.candidateIdentity, contract);
  const ownerRouted = (id) => taskState === "owner_accepted" &&
    ((id === "S01.b" && hasResolution(id, "owner_resolved")) || (id === "P06.a" && hasResolution(id, "excepted")));
  const unnamedCurrent = objections.some((objection) => objection.duties.length === 0 && objection.current);

  for (const id of [...reviewDuties, ...Object.keys(conditionalReviewDuties)]) {
    if (ownerRouted(id)) continue;
    const named = objections.filter((objection) => objection.openDuties.includes(id));
    // A later candidate can make a duty inapplicable; this candidate's objection
    // cannot be bypassed by recording that it is.
    const onlyInapplicable = hasResolution(id, "not_applicable") &&
      !["satisfied", "excepted", "owner_resolved"].some((resolution) => hasResolution(id, resolution));
    const blockedByName = onlyInapplicable ? named.some((objection) => objection.current) : named.length > 0;
    const blockedByCandidate = unnamedCurrent && reviewDuties.includes(id) && id !== "S01.b" && hasResolution(id, "satisfied");
    if (blockedByName || blockedByCandidate) fail(`${taskState}_with_unfavorable_judgment:${id}`);
  }
  // C3.7: an objection that no rule required still leaves the claim qualified.
  const disclosed = taskState === "owner_accepted" && Array.isArray(record.ownerAcceptedQualifiers) &&
    record.ownerAcceptedQualifiers.includes("with_open_findings");
  if (unnamedCurrent && !disclosed) fail(`${taskState}_with_unfavorable_judgment:candidate`);
}

/** Checks that an exception records every C2.5 field and names this duty and effect. */
function checkExceptionDecision(decision, sub, exception, index, record, fail) {
  if (!isPlainObject(decision)) { fail(`excepted_requires_exception_decision:${index}`); return; }
  for (const field of exception.requiredStructuredFields) {
    // An explicit empty list is a meaningful statement only for dependencies.
    const statesNoDependencies = field === "dependencies" && Array.isArray(decision[field]);
    if (!isRecorded(decision[field]) && !statesNoDependencies) fail(`exception_decision_missing_field:${index}:${field}`);
  }
  if (sub.exceptionEligibility === "X1" && (decision.subObligation !== sub.id || decision.matchedRule !== sub.ruleId)) {
    fail(`exception_decision_obligation_mismatch:${index}`);
  }
  const { effect, result } = record;
  if (isPlainObject(result) && Object.hasOwn(result, "candidateIdentity") &&
      !sameJson(decision.exactCandidate, result.candidateIdentity)) {
    fail(`exception_decision_result_mismatch:${index}`);
  }
  if (!isPlainObject(effect)) return;
  const operationField = sub.exceptionEligibility === "X1" ? "intendedOperation" : "operation";
  for (const [effectField, decisionField] of [
    ["operation", operationField], ["destination", "destination"], ["candidate", "exactCandidate"],
  ]) {
    if (Object.hasOwn(effect, effectField) && !sameJson(decision[decisionField], effect[effectField])) {
      fail(`exception_decision_effect_mismatch:${index}:${effectField}`);
    }
  }
}

/** Rejects final states that C3.5 makes impossible for the recorded obligations. */
function checkTaskState(record, obligations, contract, subById, fail) {
  const { taskState } = record;
  const { ownerAcceptedQualifiers } = contract.recordContract.enums;
  const qualifiers = record.ownerAcceptedQualifiers;
  if (taskState !== "owner_accepted" && qualifiers !== undefined) fail("qualifiers_require_owner_accepted");
  if (!FINAL_TASK_STATES.has(taskState)) return;

  const released = new Set(["satisfied", "not_applicable"]);
  if (taskState === "owner_accepted") released.add("excepted").add("owner_resolved");
  const hasResolution = (id, resolution) =>
    obligations.some((ob) => ob.subObligationId === id && ob.resolution === resolution);
  // A superseded duty is released only through its recorded successor (C1.3).
  const byDutyId = new Map(obligations.filter((ob) => Object.hasOwn(ob, "dutyId")).map((ob) => [ob.dutyId, ob]));
  const isReleased = (ob) => {
    const seen = new Set();
    let current = ob;
    while (current?.resolution === "superseded" && !seen.has(current)) {
      seen.add(current);
      current = byDutyId.get(current.successorDutyId);
    }
    return released.has(current?.resolution);
  };
  for (const ob of obligations) {
    if (subById.get(ob.subObligationId)?.exceptionEligibility === "advisory") continue;
    if (!isReleased(ob)) fail(`${taskState}_with_unreleased_obligation:${ob.subObligationId}`);
    if (ob.triggerStatus === "unknown") fail(`${taskState}_with_unknown_trigger:${ob.subObligationId}`);
  }
  if (!hasResolution("G06.b", "satisfied")) fail(`${taskState}_requires_satisfied_g06b`);
  if (!isPlainObject(record.result)) {
    fail(`${taskState}_requires_result`);
  } else {
    for (const field of ["candidateIdentity", "verification"]) {
      if (!isRecorded(record.result[field])) fail(`${taskState}_requires_result_field:${field}`);
    }
  }
  checkCompletionContradictions(record, obligations, contract, fail);
  checkObjections(record, contract, hasResolution, fail);
  const openFinding = hasOpenFinding(record, record.result?.candidateIdentity);
  if (taskState === "verified" && openFinding) fail("verified_with_open_finding");

  if (taskState !== "owner_accepted") return;
  if (!Array.isArray(qualifiers) || qualifiers.length === 0 || new Set(qualifiers).size !== qualifiers.length ||
      !qualifiers.every((qualifier) => ownerAcceptedQualifiers.includes(qualifier))) {
    fail("owner_accepted_requires_valid_qualifiers");
    return;
  }
  const { X1, X2 } = contract.exceptionContracts;
  const reviewExcepted = hasResolution(X1.subObligationId, "excepted");
  const localExcepted = hasResolution(X2.subObligationId, "excepted");
  const named = (qualifier) => qualifiers.includes(qualifier);
  if (openFinding && !named("with_open_findings")) fail("owner_accepted_open_finding_requires_qualifier");
  if (reviewExcepted && !named(X1.resultingQualifier)) fail(`owner_accepted_missing_qualifier:${X1.resultingQualifier}`);
  if (localExcepted !== named(X2.resultingQualifier)) fail(`owner_accepted_qualifier_mismatch:${X2.resultingQualifier}`);
  if (named(X1.resultingQualifier) && !reviewExcepted && !localExcepted) {
    fail(`owner_accepted_qualifier_mismatch:${X1.resultingQualifier}`);
  }
  if (hasResolution("S01.b", "owner_resolved") && !named("with_open_findings")) {
    fail("owner_accepted_missing_qualifier:with_open_findings");
  }
}

export function loadContract({ path = CONTRACT_PATH } = {}) {
  const raw = readFileSync(path, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`council-contract JSON parse failed: ${error.message}`);
  }
  const validation = validateContract(parsed);
  if (!validation.ok) {
    throw new Error(`council-contract validation failed: ${validation.errors.join(", ")}`);
  }
  const frozen = deepFreeze(parsed);
  VERIFIED_CONTRACTS.add(frozen);
  return Object.freeze({
    contract: frozen,
    digest: validation.summary.digest,
    summary: Object.freeze(validation.summary),
  });
}

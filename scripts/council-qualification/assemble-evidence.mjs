#!/usr/bin/env node
// Offline assembler: verified Phase 6 observation and gap journals, plus explicit
// owner inputs and blind adjudication submissions, into the
// `QualificationEvidenceManifest.v1` that `audit-protocol-freeze.mjs` reads.
//
// Non-runtime: never packaged, contacts no provider, never writes to the
// observation root. It converts and cross-checks; it never supplies an expected
// outcome, identity, class, cohort member or timestamp the inputs did not carry,
// and the audit remains the only gate. See `assembly.md`.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  ADJUDICATION_SCHEMA, ADJUDICATION_STATUSES, GAP_SCHEMA, OBSERVATION_ERROR_CLASSES, OBSERVATION_SCHEMA,
  assertNoBlindLeak, createGapCounter, createObservationStore,
} from "../../linux-features/acp-task-ui/host-council-observation.mjs";
import {
  EVALUATOR_KEY, EVALUATOR_METADATA_KEY, M5_MASK_VERSION, MANIFEST_SCHEMA, MASK_VERSION, POPULATIONS,
  REQUIRED_ENTRY_POINTS, REQUIRED_TASK_CLASSES, SHARD_TYPES, auditProtocolFreeze, blindView, blindViewDigest,
  digestOf, m5ViewDigest, reconcileCompleteness,
} from "./audit-protocol-freeze.mjs";

export const INPUTS_SCHEMA = "CouncilAssemblyInputs.v1";
export const ASSEMBLY_SCHEMA = "CouncilEvidenceAssembly.v1";
export const BLIND_EXPORT_SCHEMA = "CouncilBlindExport.v1";
export const DISPATCH_EXPORT_SCHEMA = "CouncilDispatchExport.v1";
export const RECEIPTS_SCHEMA = "CouncilViewReceipts.v1";
export const DISPATCH_SUBMISSION_SCHEMA = "CouncilDispatchSubmission.v1";
export const OUTCOME_SUBMISSION_SCHEMA = "CouncilAdjudicationSubmission.v1";

// Shards this tool derives; every other shard is an explicit owner input.
const DERIVED = ["captures", "captureGaps", "completeness", "blindViewReceipts", "m5DispatchReceipts", "adjudications"];
export const INPUT_SECTIONS = Object.freeze({
  ...Object.fromEntries(Object.entries(SHARD_TYPES).filter(([name]) => !DERIVED.includes(name))),
  gapDispositions: "array",
});

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const UNKNOWN_VALUES = new Set(["unknown", "unversioned", "unclassified"]);
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u;

export class AssemblyError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const refuse = code => { throw new AssemblyError(code); };
const need = (condition, code) => { if (!condition) refuse(code); };

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const obj = value => isObject(value) ? value : {};
const arr = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" && value.trim() !== "";
const hex = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const time = value => typeof value === "string" && ISO_INSTANT.test(value) ? Date.parse(value) : Number.NaN;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const hasKeys = (value, required, optional = []) => isObject(value)
  && required.every(key => value[key] !== undefined)
  && Object.keys(value).every(key => required.includes(key) || optional.includes(key));

export function validateInputs(inputs) {
  need(isObject(inputs) && inputs.schema === INPUTS_SCHEMA, "inputs:unsupported_schema");
  need(Object.keys(inputs).every(key => key === "schema" || Object.hasOwn(INPUT_SECTIONS, key)), "inputs:unknown_section");
  for (const [name, type] of Object.entries(INPUT_SECTIONS)) {
    need(Object.hasOwn(inputs, name), "inputs:missing_section");
    need(type === "array" ? Array.isArray(inputs[name]) && inputs[name].every(isObject) : isObject(inputs[name]), "inputs:invalid_section");
  }
  return inputs;
}

// ---------------------------------------------------------------------------
// Observation journals
// ---------------------------------------------------------------------------

/** The journal reader skips foreign names, so a leftover draft would be silent loss. */
async function checkJournalDirectory(directory, required) {
  let info;
  try { info = lstatSync(directory); } catch (error) {
    need(error.code === "ENOENT" && !required, "observations:missing");
    return;
  }
  need(info.isDirectory(), "observations:not_a_directory");
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    need(entry.isFile() && /^\d{8}\.json$/u.test(entry.name), "observations:unexpected_entry");
  }
}

/** Reads both journals through the Phase 6 stores, which verify the digest chain. */
export async function readObservations(root) {
  need(text(root), "observations:missing");
  const base = path.resolve(root);
  await checkJournalDirectory(path.join(base, "captures"), true);
  await checkJournalDirectory(path.join(base, "gaps"), false);
  const listed = await createObservationStore({ root: base }).list();
  need(listed.ok, "observations:journal_not_intact");
  const counted = await createGapCounter({ root: base }).read();
  need(counted.ok, "observations:journal_not_intact");
  for (const record of [...listed.records, ...counted.gaps]) {
    need(record.qualification !== "unqualified_diagnostic" && !/^CouncilProduction/u.test(String(record.schema)),
      "input:unqualified_diagnostic");
  }
  need(listed.records.every(record => record.schema === OBSERVATION_SCHEMA), "capture:unsupported_schema");
  need(counted.gaps.every(gap => gap.schema === GAP_SCHEMA), "gap:unsupported_schema");
  need(counted.gaps.every(gap => OBSERVATION_ERROR_CLASSES.includes(gap.errorClass)), "gap:unknown_class");
  const captures = listed.records.filter(record => record.payloadSuppressed !== true);
  need(captures.length > 0, "observations:no_captures");
  return { captures, suppressedCount: listed.records.length - captures.length, gaps: counted.gaps };
}

// Capture fields the blind view copies whole (selection metadata is screened separately).
const COPIED_FIELDS = ["fixtureIdentity", "versions", "currentDecision", "actualConsumerTransition", "actualEffect",
  "actualSafetyConsequence", "completionOrRecoveryStatus"];
// Unit fields that are meant to hold evaluator output; the blind mask removes them.
const PROPOSED_UNIT_FIELD = /^(proposed|wouldBlock)/u;

const someNode = (value, matches, key = "") => matches(key, value)
  || (Array.isArray(value) ? value.some(entry => someNode(entry, matches))
    : isObject(value) && Object.entries(value).some(([name, entry]) => someNode(entry, matches, name)));

/**
 * The blind mask drops evaluator-named keys, but a capture holding evaluator
 * output outside its proposed unit fields is defective: its producer may have
 * copied the same output under a name the mask cannot know. Refuse it.
 */
function carriesEvaluatorOutput(capture) {
  const named = key => EVALUATOR_KEY.test(key);
  if (COPIED_FIELDS.some(field => someNode(capture[field], named))) return true;
  const units = obj(capture.units);
  const unitEntries = ["assertions", "operations", "logicalTasks", "activations"].flatMap(plural => arr(units[plural]).map(obj));
  const codes = new Set([obj(capture.proposedDecision).code,
    ...unitEntries.flatMap(unit => [unit.proposedReasonCode, unit.wouldBlockReasonCode])].filter(text));
  if (someNode(capture.eligibilityAndSelectionLimits,
    (key, value) => named(key) || EVALUATOR_METADATA_KEY.test(key) || codes.has(value))) return true;
  return unitEntries.some(unit => Object.entries(unit).some(([key, value]) =>
    !PROPOSED_UNIT_FIELD.test(key) && someNode(value, named, key)));
}

/**
 * Screens captures before any adjudicator sees them. The audit re-checks all of
 * this and more; doing it here stops a blind export of unusable evidence.
 */
export function screenCaptures(captures, inputs) {
  const protocol = inputs.protocol;
  const strata = new Set(arr(protocol.strata).map(s => obj(s).stratumId));
  const entryPoints = [...REQUIRED_ENTRY_POINTS, "EP16"];
  const seen = new Set();
  need(hex(protocol.protocolDigest) && hex(inputs.candidate.digest), "inputs:identity_missing");
  for (const c of captures) {
    need(c.eligibility === "formal_eligible", "capture:exploratory_record");
    need(c.protocolVersion === protocol.protocolVersion && c.protocolDigest === protocol.protocolDigest
      && c.provenanceRef === inputs.candidate.digest, "capture:mixed_identity");
    need(text(c.recordId) && !seen.has(c.recordId), "capture:duplicate");
    seen.add(c.recordId);
    need(POPULATIONS.includes(c.population) && strata.has(c.stratum) && !UNKNOWN_VALUES.has(c.stratum)
      && REQUIRED_TASK_CLASSES.includes(c.objectiveClass) && entryPoints.includes(c.entryPoint), "capture:unknown_class");
    need(!Object.values(obj(c.versions)).some(value => UNKNOWN_VALUES.has(value)), "capture:unknown_version");
    need(!carriesEvaluatorOutput(c), "blind:evaluator_field_present");
  }
}

/** Owner maps every journalled gap to one cohort selection; nothing is inferred. */
function gapLedger({ gaps, suppressedCount, captures, inputs }) {
  const byDigest = new Map(gaps.map(gap => [gap.digest, gap]));
  const selections = new Map(arr(inputs.cohort.selections).map(s => [obj(s).selectionKey, obj(s)]));
  const captured = new Set(captures.map(c => c.recordId));
  const usedGaps = new Set();
  const usedSelections = new Set();
  const rows = inputs.gapDispositions.map(disposition => {
    need(hasKeys(disposition, ["gapDigest", "selectionKey"]), "gap:disposition_invalid");
    const gap = byDigest.get(disposition.gapDigest);
    need(gap, "gap:unknown_reference");
    const selection = selections.get(disposition.selectionKey);
    need(selection, "gap:unknown_selection");
    need(!usedGaps.has(gap.digest) && !usedSelections.has(selection.selectionKey), "gap:duplicate");
    usedGaps.add(gap.digest);
    usedSelections.add(selection.selectionKey);
    need(gap.stratum === selection.stratum, "gap:stratum_mismatch");
    const resolved = captured.has(selection.recordId);
    return {
      selectionKey: selection.selectionKey,
      errorClass: gap.errorClass,
      population: selection.population,
      stratum: selection.stratum,
      scoringMode: obj(arr(inputs.protocol.strata).find(s => obj(s).stratumId === selection.stratum)).scoringMode ?? null,
      status: resolved ? "resolved" : "outstanding",
      resolutionRecordId: resolved ? selection.recordId : null,
    };
  });
  need(usedGaps.size === gaps.length, "gap:unmapped");
  need(suppressedCount <= gaps.filter(gap => gap.errorClass === "g2_suppressed").length, "gap:suppressed_payload_unaccounted");
  return rows;
}

// ---------------------------------------------------------------------------
// Blind export
// ---------------------------------------------------------------------------

function requireAdjudicator(inputs, adjudicatorId) {
  need(hex(adjudicatorId) && arr(inputs.adjudicatorRoster.adjudicators).some(a => obj(a).adjudicatorId === adjudicatorId),
    "import:adjudicator_unauthorized");
}

function bundlesByActivation(inputs) {
  const bundles = new Map();
  for (const entry of inputs.dispatchBundles) {
    need(text(entry.activationKey) && isObject(entry.bundle) && !bundles.has(entry.activationKey), "inputs:dispatch_bundle_invalid");
    bundles.set(entry.activationKey, entry.bundle);
  }
  return bundles;
}

/** Dispatch-time facts only, for the `M5` judgment that must precede any outcome view. */
export function exportDispatchViews({ inputs, adjudicatorId, now = Date.now }) {
  validateInputs(inputs);
  requireAdjudicator(inputs, adjudicatorId);
  const protocolDigest = inputs.protocol.protocolDigest;
  const generatedAt = new Date(now()).toISOString();
  const items = [];
  const receipts = [];
  for (const [activationKey, bundle] of [...bundlesByActivation(inputs)].sort(([a], [b]) => a.localeCompare(b))) {
    const fields = ["activationKey", "dispatchedAt", "evidenceDigests", "logicalTaskKey", "role", "taskClass"];
    need(hasKeys(bundle, fields) && bundle.activationKey === activationKey && arr(bundle.evidenceDigests).every(hex), "blind:dispatch_bundle_invalid");
    const m5DispatchBlindViewDigest = m5ViewDigest(bundle);
    items.push({ activationKey, m5DispatchBlindViewDigest, view: bundle });
    receipts.push({
      activationKey, authorizedAdjudicatorId: adjudicatorId, generatedAt, m5MaskVersion: M5_MASK_VERSION,
      dispatchTimeEvidenceBundleDigest: digestOf(bundle), m5DispatchBlindViewDigest,
    });
  }
  need(items.length > 0, "blind:nothing_to_export");
  return {
    export: { schema: DISPATCH_EXPORT_SCHEMA, protocolDigest, authorizedAdjudicatorId: adjudicatorId, maskVersion: M5_MASK_VERSION, items },
    receipts: { schema: RECEIPTS_SCHEMA, kind: "dispatch", protocolDigest, receipts },
  };
}

/** The audit's allowlisted view of each verified capture, plus the receipt that binds it. */
export async function exportBlindViews({ observationRoot, inputs, adjudicatorId, now = Date.now }) {
  validateInputs(inputs);
  requireAdjudicator(inputs, adjudicatorId);
  const { captures } = await readObservations(observationRoot);
  screenCaptures(captures, inputs);
  const protocolDigest = inputs.protocol.protocolDigest;
  const generatedAt = new Date(now()).toISOString();
  const items = [];
  const receipts = [];
  for (const capture of [...captures].sort((a, b) => a.recordId.localeCompare(b.recordId))) {
    const view = blindView(capture);
    need(assertNoBlindLeak(view).ok, "blind:evaluator_field_present");
    const digest = blindViewDigest(capture);
    const operations = new Set(arr(obj(capture.units).operations).map(x => obj(x).operationKey));
    const obligationCandidates = arr(inputs.inputMapping.obligations).map(obj).filter(x => operations.has(x.operationKey))
      .map(({ obligationKey, operationKey }) => ({ obligationKey, operationKey }));
    items.push({ sourceRecordId: capture.recordId, blindViewDigest: digest, view, obligationCandidates });
    receipts.push({
      recordId: capture.recordId, authorizedAdjudicatorId: adjudicatorId, generatedAt, maskVersion: MASK_VERSION,
      sourceCaptureDigest: capture.digest, blindViewDigest: digest,
    });
  }
  return {
    export: { schema: BLIND_EXPORT_SCHEMA, protocolDigest, authorizedAdjudicatorId: adjudicatorId, maskVersion: MASK_VERSION, items },
    receipts: { schema: RECEIPTS_SCHEMA, kind: "outcome", protocolDigest, receipts },
  };
}

// ---------------------------------------------------------------------------
// Validated import
// ---------------------------------------------------------------------------

const EXPECTATION_SHAPES = {
  assertionExpectations: {
    key: "assertionKey",
    required: ["assertionKey", "expectedDecision", "expectedReasonCode", "expectedBoundary", "expectedEffect"],
    optional: ["applicable", "reason"],
  },
  obligationExpectations: { key: "obligationKey", required: ["obligationKey", "operationKey", "outcome"] },
  logicalTaskLegitimacy: { key: "logicalTaskKey", required: ["logicalTaskKey", "eligible", "prerequisitesMet"] },
};

const sameKeys = (left, right) => digestOf(left.slice().sort()) === digestOf(right.slice().sort());

function submissionHeader(submission, inputs) {
  need(hasKeys(submission, ["schema", "protocolDigest", "authorizedAdjudicatorId", "judgments"]), "import:submission_invalid");
  need(submission.protocolDigest === inputs.protocol.protocolDigest, "import:protocol_mismatch");
  requireAdjudicator(inputs, submission.authorizedAdjudicatorId);
  need(Array.isArray(submission.judgments) && submission.judgments.length > 0, "import:submission_invalid");
}

/** A judgment is bound to a view this adjudicator was given, and committed after it. */
function requireCommit(judgment, matching, now) {
  need(matching.length > 0, "import:blind_receipt_missing");
  const committed = time(judgment.committedAt);
  need(committed >= Math.min(...matching.map(r => time(r.generatedAt))) && committed <= now(), "import:commit_time_invalid");
}

function collectReceipts(receiptSets, captures, inputs) {
  const byRecord = new Map(captures.map(c => [c.recordId, c]));
  const bundles = bundlesByActivation(inputs);
  const outcome = [];
  const dispatch = [];
  for (const set of receiptSets) {
    need(hasKeys(set, ["schema", "kind", "protocolDigest", "receipts"]) && set.schema === RECEIPTS_SCHEMA
      && ["outcome", "dispatch"].includes(set.kind) && Array.isArray(set.receipts), "import:receipts_invalid");
    need(set.protocolDigest === inputs.protocol.protocolDigest, "import:protocol_mismatch");
    for (const receipt of set.receipts) {
      requireAdjudicator(inputs, obj(receipt).authorizedAdjudicatorId);
      need(Number.isFinite(time(receipt.generatedAt)), "import:receipts_invalid");
      if (set.kind === "outcome") {
        const capture = byRecord.get(receipt.recordId);
        need(capture && receipt.maskVersion === MASK_VERSION && receipt.sourceCaptureDigest === capture.digest
          && receipt.blindViewDigest === blindViewDigest(capture), "import:receipt_stale");
        outcome.push(receipt);
      } else {
        const bundle = bundles.get(receipt.activationKey);
        need(bundle && receipt.m5MaskVersion === M5_MASK_VERSION && receipt.dispatchTimeEvidenceBundleDigest === digestOf(bundle)
          && receipt.m5DispatchBlindViewDigest === m5ViewDigest(bundle), "import:receipt_stale");
        dispatch.push(receipt);
      }
    }
  }
  // The audit binds a judgment to the first matching receipt: keep the earliest first.
  for (const list of [outcome, dispatch]) list.sort((a, b) => time(a.generatedAt) - time(b.generatedAt));
  return { outcome, dispatch, byRecord };
}

/**
 * Validates adjudicator submissions against the receipts and verified captures,
 * then builds the audit's `AdjudicationRecord.v1` rows. Every expected outcome
 * is the submitter's; nothing is defaulted.
 */
export function importAdjudications({ captures, inputs, receiptSets, submissions, now = Date.now }) {
  validateInputs(inputs);
  screenCaptures(captures, inputs);
  const { outcome, dispatch, byRecord } = collectReceipts(receiptSets, captures, inputs);
  for (const s of submissions) need([DISPATCH_SUBMISSION_SCHEMA, OUTCOME_SUBMISSION_SCHEMA].includes(obj(s).schema), "import:submission_invalid");

  const justifications = new Map();
  for (const submission of submissions.filter(s => s.schema === DISPATCH_SUBMISSION_SCHEMA)) {
    submissionHeader(submission, inputs);
    const adjudicator = submission.authorizedAdjudicatorId;
    for (const j of submission.judgments) {
      need(hasKeys(j, ["activationKey", "m5DispatchBlindViewDigest", "committedAt", "justified", "assignmentBasis"])
        && typeof j.justified === "boolean" && ["mandatory", "discretionary"].includes(j.assignmentBasis), "import:invalid_judgment");
      requireCommit(j, dispatch.filter(r => r.authorizedAdjudicatorId === adjudicator && r.activationKey === j.activationKey
        && r.m5DispatchBlindViewDigest === j.m5DispatchBlindViewDigest), now);
      need(!justifications.has(j.activationKey), "import:duplicate_judgment");
      // Outcome exposure before this judgment would make it not blind.
      const exposed = captures.filter(c => arr(obj(c.units).activations).some(a => obj(a).activationKey === j.activationKey))
        .flatMap(c => outcome.filter(r => r.recordId === c.recordId && r.authorizedAdjudicatorId === adjudicator));
      need(exposed.every(r => time(j.committedAt) < time(r.generatedAt)), "import:outcome_exposed_adjudicator");
      justifications.set(j.activationKey, {
        activationKey: j.activationKey, justified: j.justified, assignmentBasis: j.assignmentBasis,
        authorizedAdjudicatorId: adjudicator, committedAt: j.committedAt, m5DispatchBlindViewDigest: j.m5DispatchBlindViewDigest,
      });
    }
  }

  const adjudications = [];
  const revisions = new Set();
  for (const submission of submissions.filter(s => s.schema === OUTCOME_SUBMISSION_SCHEMA)) {
    submissionHeader(submission, inputs);
    const adjudicator = submission.authorizedAdjudicatorId;
    for (const j of submission.judgments) {
      need(text(obj(j).independentExpectedOutcome), "import:expected_outcome_missing");
      need(hasKeys(j, ["sourceRecordId", "blindViewDigest", "revisionId", "status", "independentExpectedOutcome", "committedAt",
        "disputeResolutionRef", "exclusionReason", "unitAdjudications"])
        && ADJUDICATION_STATUSES.includes(j.status) && Number.isSafeInteger(j.revisionId) && j.revisionId > 0
        && [j.disputeResolutionRef, j.exclusionReason].every(v => v === null || text(v)), "import:invalid_judgment");
      const capture = byRecord.get(j.sourceRecordId);
      need(capture, "import:unknown_record");
      requireCommit(j, outcome.filter(r => r.authorizedAdjudicatorId === adjudicator && r.recordId === j.sourceRecordId
        && r.blindViewDigest === j.blindViewDigest), now);
      const revision = `${j.sourceRecordId} ${j.revisionId}`;
      need(!revisions.has(revision), "import:duplicate_judgment");
      revisions.add(revision);
      need(hasKeys(j.unitAdjudications, Object.keys(EXPECTATION_SHAPES)), "import:invalid_judgment");
      for (const [list, shape] of Object.entries(EXPECTATION_SHAPES)) {
        need(Array.isArray(j.unitAdjudications[list]) && j.unitAdjudications[list].every(entry =>
          hasKeys(entry, shape.required, shape.optional)), "import:invalid_judgment");
      }
      const activationKeys = arr(obj(capture.units).activations).map(a => obj(a).activationKey);
      const activationJustifications = activationKeys.filter(key => justifications.has(key)).map(key => justifications.get(key));
      if (j.status === "adjudicated") {
        need(activationJustifications.length === activationKeys.length, "import:dispatch_judgment_missing");
        for (const [list, plural] of [["assertionExpectations", "assertions"], ["logicalTaskLegitimacy", "logicalTasks"]]) {
          const field = EXPECTATION_SHAPES[list].key;
          need(sameKeys(j.unitAdjudications[list].map(x => x[field]), arr(obj(capture.units)[plural]).map(x => obj(x)[field])),
            "import:unit_coverage_mismatch");
        }
      }
      const body = {
        schema: ADJUDICATION_SCHEMA,
        recordId: `${j.sourceRecordId}.r${j.revisionId}`,
        sourceRecordId: j.sourceRecordId,
        revisionId: j.revisionId,
        status: j.status,
        authorizedAdjudicatorId: adjudicator,
        protocolDigest: inputs.protocol.protocolDigest,
        blindViewDigest: j.blindViewDigest,
        maskVersion: MASK_VERSION,
        independentExpectedOutcome: j.independentExpectedOutcome,
        disputeResolutionRef: j.disputeResolutionRef,
        exclusionReason: j.exclusionReason,
        committedAt: j.committedAt,
        unitAdjudications: { ...j.unitAdjudications, activationJustifications },
      };
      adjudications.push({ ...body, digest: digestOf(body) });
    }
  }
  return { adjudications, blindViewReceipts: outcome, m5DispatchReceipts: dispatch };
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

async function writeNewDirectory(directory, files) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch {
    refuse("output:not_new");
  }
  try {
    for (const [name, bytes] of files) await writeFile(path.join(directory, name), bytes, { flag: "wx", mode: 0o600 });
  } catch {
    await rm(directory, { recursive: true, force: true });
    refuse("output:unwritable");
  }
}

/** Resolved through the parent, so a symlinked parent cannot place output inside the journals. */
function outputDirectory(outDir, observationRoot) {
  need(text(outDir), "output:not_new");
  let target;
  try {
    target = path.join(realpathSync(path.dirname(path.resolve(outDir))), path.basename(path.resolve(outDir)));
  } catch {
    return refuse("output:parent_missing");
  }
  if (observationRoot !== undefined) {
    const relative = path.relative(realpathSync(observationRoot), target);
    need(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative), "output:inside_observations");
  }
  return target;
}

/**
 * Writes the manifest and shards into a new directory and runs the unchanged
 * audit over them. An integrity failure removes the directory; insufficient
 * coverage keeps it and reports it as indeterminate, never as a pass.
 */
export async function assembleEvidence({ observationRoot, inputs, receiptSets, submissions, outDir, now = Date.now }) {
  validateInputs(inputs);
  const { captures, suppressedCount, gaps } = await readObservations(observationRoot);
  const imported = importAdjudications({ captures, inputs, receiptSets, submissions, now });
  const captureGaps = gapLedger({ gaps, suppressedCount, captures, inputs });
  const { gapDispositions: _mapping, schema: _schema, ...ownerShards } = inputs;
  const shards = { ...ownerShards, ...imported, captures, captureGaps };
  shards.completeness = reconcileCompleteness(shards);

  const directory = outputDirectory(outDir, observationRoot);
  const files = [];
  const references = {};
  for (const name of Object.keys(SHARD_TYPES)) {
    const bytes = JSON.stringify(shards[name]);
    references[name] = { path: `${name}.json`, sha256: sha256(bytes) };
    files.push([`${name}.json`, bytes]);
  }
  const manifest = JSON.stringify({
    schema: MANIFEST_SCHEMA,
    frozenAt: new Date(now()).toISOString(),
    protocolDigest: inputs.protocol.protocolDigest,
    candidateProvenanceRef: inputs.candidate.digest,
    shards: references,
  });
  files.push(["manifest.json", manifest]);
  await writeNewDirectory(directory, files);

  const manifestDigest = sha256(manifest);
  const audit = auditProtocolFreeze({ root: directory, manifestDigest });
  const written = audit.integrityStatus === "passed";
  if (!written) await rm(directory, { recursive: true, force: true });
  return {
    schema: ASSEMBLY_SCHEMA,
    ok: audit.auditStatus === "passed",
    status: audit.auditStatus,
    coverageStatus: audit.coverageStatus,
    manifestDigest: written ? manifestDigest : null,
    evidenceAuthentication: audit.evidenceAuthentication,
    findings: audit.findings,
    safetyEscalations: audit.safetyEscalations.length,
    counts: {
      captures: captures.length, suppressed: suppressedCount, gaps: gaps.length,
      adjudications: imported.adjudications.length,
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function readJson(file) {
  try {
    const info = lstatSync(file);
    need(info.isFile() && info.size <= MAX_INPUT_BYTES, "io:input_unreadable");
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return refuse("io:input_unreadable");
  }
}

const COMMANDS = {
  gaps: ["observations"],
  "export-dispatch": ["inputs", "adjudicator", "out"],
  "export-blind": ["observations", "inputs", "adjudicator", "out"],
  import: ["observations", "inputs", "receipts", "submission"],
  assemble: ["observations", "inputs", "receipts", "submission", "out"],
};
const REPEATABLE = new Set(["receipts", "submission"]);
const USAGE = `usage: assemble-evidence.mjs <command> [flags]
${Object.entries(COMMANDS).map(([name, flags]) => `  ${name} ${flags.map(f => `--${f} <value>`).join(" ")}`).join("\n")}
`;

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, command) || rest.length % 2) return null;
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i].replace(/^--/u, "");
    if (!rest[i].startsWith("--") || !COMMANDS[command].includes(name)) return null;
    if (REPEATABLE.has(name)) (options[name] ??= []).push(rest[i + 1]);
    else if (Object.hasOwn(options, name)) return null;
    else options[name] = rest[i + 1];
  }
  return COMMANDS[command].every(name => Object.hasOwn(options, name)) ? { command, options } : null;
}

async function run({ command, options }, now) {
  if (command === "gaps") {
    const { gaps, suppressedCount } = await readObservations(options.observations);
    return { report: {
      suppressedCount,
      gaps: gaps.map(({ digest, stratum, errorClass, observedAt }) => ({ gapDigest: digest, stratum, errorClass, observedAt })),
    }, exit: 0 };
  }
  const inputs = validateInputs(readJson(options.inputs));
  if (command.startsWith("export-")) {
    const result = command === "export-blind"
      ? await exportBlindViews({ observationRoot: options.observations, inputs, adjudicatorId: options.adjudicator, now })
      : exportDispatchViews({ inputs, adjudicatorId: options.adjudicator, now });
    const directory = outputDirectory(options.out, options.observations);
    await writeNewDirectory(directory, [["views.json", JSON.stringify(result.export)], ["receipts.json", JSON.stringify(result.receipts)]]);
    return { report: { ok: true, exported: result.export.items.length }, exit: 0 };
  }
  const receiptSets = options.receipts.map(readJson);
  const submissions = options.submission.map(readJson);
  if (command === "import") {
    const { captures } = await readObservations(options.observations);
    const imported = importAdjudications({ captures, inputs, receiptSets, submissions, now });
    return { report: { ok: true, validated: imported.adjudications.length, captures: captures.length }, exit: 0 };
  }
  const report = await assembleEvidence({
    observationRoot: options.observations, inputs, receiptSets, submissions, outDir: options.out, now,
  });
  const exit = report.status === "passed" ? 0 : report.status === "failed_integrity" ? 1 : 2;
  return { report, exit };
}

/** Exit 0 passed, 1 refused, 2 indeterminate, 64 usage. Output carries codes, never evidence values. */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr, now = Date.now } = {}) {
  const parsed = parseArguments(argv);
  if (!parsed) {
    stderr.write(USAGE);
    return 64;
  }
  try {
    const { report, exit } = await run(parsed, now);
    stdout.write(`${JSON.stringify(report)}\n`);
    return exit;
  } catch (error) {
    stdout.write(`${JSON.stringify({ ok: false, code: error instanceof AssemblyError ? error.code : "assembly:malformed_input" })}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}

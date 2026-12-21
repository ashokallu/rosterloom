// Controlled owner inputs for capture tests, and an offline-audit bundle built from what the
// capture really stored. Every value here is synthetic. It is not qualification evidence.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { digestOf, MANIFEST_SCHEMA, SHARD_TYPES } from "../../scripts/council-qualification/audit-protocol-freeze.mjs";
import { CAPTURE_ACTIVATION_VERSION, CAPTURE_DIR, CAPTURE_PROTOCOL_FILE, CAPTURE_PROVENANCE_FILE, createProductionCapture,
  readCaptureRuntime } from "./host-council-capture.mjs";
import { createObservationStore, freezeObservationProtocol, PRODUCTION_CONSUMER_FILES,
  PROVENANCE_SCHEMA } from "./host-council-observation.mjs";
import { loadContract, PRODUCTION_CONFIG_FILE, PRODUCTION_DIR } from "./host-council-policy.mjs";

const FEATURE_DIR = dirname(fileURLToPath(import.meta.url));
const sha256 = data => createHash("sha256").update(data).digest("hex");
const FROZEN_AT = "2026-01-01T00:00:00.000Z", WINDOW_END = "2999-01-01T00:00:00.000Z";
const FIRST_SEND = "2026-01-02T00:00:00.000Z", BUNDLE_AT = "2026-01-03T00:00:00.000Z";

export const FIXTURE_CLIENT_VERSION = "1.0.0-fixture";
export const FIXTURE_AUTHORIZATION = "od6b-fixture";
export const FIXTURE_STRATUM = "shadow-routine";
export const FIXTURE_BINDING = Object.freeze({ instructionVersion: "instructions-fixture-1",
  boundBriefDigest: sha256("controlled fixture brief") });
export const FIXTURE_MODULE_FILES = Object.freeze({
  checker: "council-judgment.mjs",
  "consumer:C-1": "host-council-admission.mjs",
  "consumer:C-2": "host-council-attempts.mjs",
  "consumer:C-3": "host-council-routes.mjs",
  "consumer:C-4": "host-council-integration.mjs",
  "consumer:C-5": "host-council-production-routes.mjs",
  ipcBridge: "host-child-task-service.mjs",
  policy: "host-council-policy.mjs",
  capability: "host-runtime.mjs",
});

const DISPUTE_PROCEDURE = Object.freeze({ frozenAt: FROZEN_AT, steps: ["independent_adjudication"] });
const FIXTURE_EXPECTATIONS = Object.freeze({ expectations: [] });

const writeOwner = (directory, name, value) =>
  writeFileSync(join(directory, name), JSON.stringify(value), { mode: 0o600 });

/** A request as the host holds it. Only its identity fields are read by the capture. */
export const fixtureRequest = (name, extra = {}) =>
  ({ parentTaskId: "parent-fixture", intentId: `intent-${name}`, message: "synthetic message", ...extra });

/** A complete observe-mode admission answer. */
export const fixtureAnswer = (would = "allow", extra = {}) => ({ boundary: "B03", mode: "observe", result: "allow",
  would, proceed: true, failed: false, primaryCode: would === "allow" ? null : "fixture_rule", reasons: [], ...extra });

/**
 * Writes one owner folder and a private copy of the running consumer files.
 * `editProtocol`, `editIdentity` and `editConfig` change the inputs before they are pinned.
 */
export function createCaptureFixture({ entryPoints = ["EP01", "EP06", "EP07"], editProtocol, editIdentity, editConfig } = {}) {
  const home = mkdtempSync(join(tmpdir(), "cap-"));
  const rootDir = join(home, "state"), runtimeDir = join(home, "runtime");
  const productionDir = join(rootDir, PRODUCTION_DIR);
  mkdirSync(productionDir, { recursive: true, mode: 0o700 });
  chmodSync(productionDir, 0o700);
  mkdirSync(runtimeDir, { mode: 0o700 });
  for (const file of PRODUCTION_CONSUMER_FILES) copyFileSync(join(FEATURE_DIR, file), join(runtimeDir, file));
  const measured = Object.fromEntries(PRODUCTION_CONSUMER_FILES.map(file =>
    [file, sha256(readFileSync(join(runtimeDir, file)))]));

  const identity = {
    sourceCommit: "0".repeat(40),
    sourceDigests: { ...measured },
    stagedDigests: { ...measured },
    packageDigests: { ...measured },
    installedDigests: { ...measured },
    executingDigests: { ...measured, ...Object.fromEntries(Object.entries(FIXTURE_MODULE_FILES)
      .map(([role, file]) => [role, measured[file]])) },
    moduleFiles: { ...FIXTURE_MODULE_FILES },
    policy: { ruleCatalogVersion: loadContract().contractId, activationVersion: CAPTURE_ACTIVATION_VERSION },
    instructions: [{ ...FIXTURE_BINDING }],
    clientVersion: FIXTURE_CLIENT_VERSION,
    rollback: null,
  };
  editIdentity?.(identity);
  const digest = digestOf(identity);
  const candidate = { schema: PROVENANCE_SCHEMA, identity, digest, candidateDigest: digest };

  const exact = { method: "exact_binomial_upper_bound", alpha: { num: 1, den: 20 } };
  const floor = { method: "zero_events_with_floor" };
  const declared = {
    protocolVersion: "capture-fixture-1",
    state: "owner_accepted",
    frozenAt: FROZEN_AT,
    ownerDecisionId: "od4-fixture",
    ownerDecisionIds: { od1: "od1-fixture" },
    protectedCategories: ["credentials"],
    qualificationScope: "component",
    candidateProvenanceRef: digest,
    supportedClientVersions: [FIXTURE_CLIENT_VERSION],
    predeterminedFixtureExpectationsRef: digestOf(FIXTURE_EXPECTATIONS),
    adjudicationAndDisputeProcedureRef: digestOf(DISPUTE_PROCEDURE),
    eligiblePopulation: ["shadow_observation"],
    samplingWindow: { startAt: FROZEN_AT, endAt: WINDOW_END },
    prospectiveSelectionMethod: { populationReferenceId: "population-fixture" },
    requiredEntryPoints: ["EP01"],
    strata: [{ stratumId: FIXTURE_STRATUM, population: "shadow_observation", scoringMode: "observation",
      taskClasses: ["routine_change"], caseKinds: ["ordinary", "adversarial", "single_fact_pair"], entryPoints }],
    minSamplesPerStratum: { [FIXTURE_STRATUM]: 1 },
    independentExpectedOutcomeSpec: "independent adjudication",
    decisionTimeAdjudicationRubric: "frozen rubric",
    deduplicationRules: { unit: "logical_send" },
    exclusionRules: { permittedClasses: [] },
    missingObservationAccounting: "every missing observation is a gap",
    uncertaintyTreatment: { deterministicFixture: { method: "deterministic_exact" }, M1: floor, M2: floor, M3: floor,
      M4: exact, M5: exact },
    subgroupFailureRules: [{ metric: "unnecessaryPerTask", stratum: FIXTURE_STRATUM, maxNumerator: 0, perDenominator: 1 }],
    permittedRuntimeTransitions: [],
  };
  editProtocol?.(declared);
  const frozen = freezeObservationProtocol(declared);
  if (!frozen.ok) throw new Error(frozen.code);
  const { protocol } = frozen;
  const config = { version: 2, mode: "observe", protocolDigest: protocol.protocolDigest };
  editConfig?.(config);
  writeOwner(productionDir, CAPTURE_PROTOCOL_FILE, declared);
  writeOwner(productionDir, CAPTURE_PROVENANCE_FILE, candidate);
  writeOwner(productionDir, PRODUCTION_CONFIG_FILE, config);

  let time = Date.parse(FIRST_SEND);
  // The observer times its own work with this clock, so each reading moves only slightly.
  const now = () => (time += 1);
  const captureRoot = join(productionDir, CAPTURE_DIR, protocol.protocolDigest);
  return {
    home, rootDir, runtimeDir, productionDir, captureRoot, protocol, candidate, now,
    open: (options = {}) => createProductionCapture({ rootDir, runtimeDir, now, ...options }),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

/** The stored records of one journal under `root`, without suppressed stubs. */
export async function storedCaptures(root) {
  const listed = await createObservationStore({ root }).list();
  if (!listed.ok) throw new Error(listed.code);
  return listed.records.filter(record => record.payloadSuppressed !== true);
}

/**
 * Writes an audit bundle whose protocol, candidate, captures and runtime observations are the real
 * ones. The owner decisions and the authorization are synthetic. Cohort, accounting, views and
 * adjudications are left empty, so the audit still reports those: only C's assembler fills them.
 * `captures` replaces the stored captures, for negative controls.
 */
export async function writeAuditBundle(fixture, { captures } = {}) {
  const { protocol, candidate, captureRoot, home } = fixture;
  const records = captures ?? await storedCaptures(captureRoot);
  const runtime = new Map((await readCaptureRuntime(captureRoot, { authorizationId: FIXTURE_AUTHORIZATION }))
    .map(run => [run.recordId, run]));
  const template = runtime.values().next().value;
  const evidence = Object.fromEntries(Object.entries(SHARD_TYPES).map(([name, type]) => [name, type === "array" ? [] : {}]));
  Object.assign(evidence, {
    protocol,
    candidate,
    disputeProcedure: DISPUTE_PROCEDURE,
    fixtureExpectations: FIXTURE_EXPECTATIONS,
    adjudicatorRoster: { decisionId: "od4-fixture", approvedAt: FROZEN_AT,
      adjudicators: [{ adjudicatorId: sha256("fixture adjudicator") }] },
    ownerDecisions: [
      { decisionId: "od4-fixture", kind: "OD-4", status: "approved", decidedAt: FROZEN_AT },
      { decisionId: "od1-fixture", kind: "OD-1", status: "approved", decidedAt: FROZEN_AT,
        protectedCategories: [...protocol.protectedCategories] },
    ],
    authorizations: [{ authorizationId: FIXTURE_AUTHORIZATION, kind: "OD-6B", status: "granted",
      decisionId: "od6b-decision-fixture", issuedAt: FROZEN_AT, window: { startAt: FROZEN_AT, endAt: WINDOW_END },
      populations: ["shadow_observation"], protocolVersion: protocol.protocolVersion,
      candidateProvenanceRef: candidate.digest }],
    captures: records,
    // A substituted capture borrows a real binding, so that only the capture itself is at fault.
    runtimeObservations: records.map(record => runtime.get(record.recordId)
      ?? (template ? { ...template, recordId: record.recordId } : { recordId: record.recordId })),
  });

  const bundleRoot = mkdtempSync(join(home, "bundle-"));
  const shards = {};
  for (const [name, value] of Object.entries(evidence)) {
    const bytes = JSON.stringify(value);
    writeFileSync(join(bundleRoot, `${name}.json`), bytes, { mode: 0o600 });
    shards[name] = { path: `${name}.json`, sha256: sha256(bytes) };
  }
  // A bundle is frozen after its last capture, also for captures made on the wall clock.
  const frozenAt = new Date(Math.max(Date.parse(BUNDLE_AT),
    ...records.map(record => Date.parse(record.recordedAt) + 1))).toISOString();
  const manifest = JSON.stringify({ schema: MANIFEST_SCHEMA, frozenAt,
    protocolDigest: protocol.protocolDigest, candidateProvenanceRef: candidate.digest, shards });
  writeFileSync(join(bundleRoot, "manifest.json"), manifest, { mode: 0o600 });
  return { root: bundleRoot, manifestDigest: sha256(manifest) };
}

import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { consultProductionRollout, loadProductionActivation } from "./host-council-policy.mjs";
import { createProductionCouncil } from "./host-council-production.mjs";
import { createProductionCouncilRoutes } from "./host-council-production-routes.mjs";
import {
  checkPreTakeoverCompatibility,
  evaluateRecoveryContainment,
  evaluateRolloutReadiness,
  EVERY_BOUNDARY,
  MAX_ROLLOUT_STATE_BYTES,
  planRolloutActivation,
  PRODUCTION_ENFORCEMENT_LOCKED,
  readRolloutSummary,
  resolveStageBoundaries,
  ROLLOUT_EVALUATOR_VERSION,
  ROLLOUT_SCHEMA,
} from "./host-council-rollout.mjs";

const DIGEST = "a".repeat(64);
const PROTOCOL_DIGEST = "b".repeat(64);

function makeSummary(overrides = {}) {
  return {
    schema: ROLLOUT_SCHEMA,
    generation: 1,
    stage: "S02",
    status: "prepared",
    candidateDigest: DIGEST,
    minimumEvaluatorVersion: 1,
    enforcementEnabled: false,
    ...overrides,
  };
}

function passingPreconditions() {
  return {
    identity: {
      candidateDigestMatches: true,
      trustedOwnerDecision: true,
      hostIdentityBound: true,
      noAuthorityExpansion: true,
    },
    custody: {
      phase4Active: true,
      storeOpened: true,
      recovered: true,
      noUncertainIntents: true,
      dirtyTransferSafe: true,
      rollbackSafe: true,
    },
  };
}

async function makeRoot(t, { config = undefined, rolloutText = undefined, rolloutMode = 0o600 } = {}) {
  const rootDir = await mkdtemp(path.join(tmpdir(), "council-rollout-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const prodDir = path.join(rootDir, "council-production");
  if (config !== undefined || rolloutText !== undefined) {
    await mkdir(prodDir, { mode: 0o700 });
    await chmod(prodDir, 0o700);
  }
  if (config !== undefined) {
    const configPath = path.join(prodDir, "config.json");
    await writeFile(configPath, typeof config === "string" ? config : JSON.stringify(config), { mode: 0o600 });
    await chmod(configPath, 0o600);
  }
  if (rolloutText !== undefined) {
    const rolloutDir = path.join(prodDir, "rollout");
    await mkdir(rolloutDir, { mode: 0o700 });
    await chmod(rolloutDir, 0o700);
    const statePath = path.join(rolloutDir, "state.json");
    await writeFile(statePath, rolloutText, { mode: rolloutMode });
    await chmod(statePath, rolloutMode);
  }
  return rootDir;
}

test("evaluateRolloutReadiness accepts only prepared compatible closed summaries", () => {
  assert.deepEqual(evaluateRolloutReadiness(), { ready: false, reason: "absent", enforcementEnabled: false });
  assert.deepEqual(evaluateRolloutReadiness({ record: null }), { ready: false, reason: "absent", enforcementEnabled: false });
  assert.deepEqual(evaluateRolloutReadiness({ record: makeSummary() }), {
    ready: true,
    reason: "prepared_and_compatible",
    enforcementEnabled: false,
  });
  assert.deepEqual(
    evaluateRolloutReadiness({ record: makeSummary({ details: { note: "ok", enforcementEnabled: true } }) }),
    { ready: true, reason: "prepared_and_compatible", enforcementEnabled: false },
  );
  assert.deepEqual(evaluateRolloutReadiness({ record: makeSummary({ minimumEvaluatorVersion: 0 }), evaluatorVersion: 0 }), {
    ready: true,
    reason: "prepared_and_compatible",
    enforcementEnabled: false,
  });
  for (const status of ["held", "contained", "rolled_back"]) {
    assert.deepEqual(evaluateRolloutReadiness({ record: makeSummary({ status }) }), {
      ready: false,
      reason: `status_${status}`,
      enforcementEnabled: false,
    });
  }
  assert.deepEqual(
    evaluateRolloutReadiness({ record: makeSummary({ minimumEvaluatorVersion: 2 }), evaluatorVersion: 1 }),
    { ready: false, reason: "evaluator_version_incompatible", enforcementEnabled: false },
  );
});

test("evaluateRolloutReadiness rejects forged, future, corrupt, and enabling summaries", () => {
  const cases = [
    [makeSummary({ enforcementEnabled: true }), "enforcement_forbidden"],
    [makeSummary({ enforcementEnabled: "false" }), "enforcement_forbidden"],
    [makeSummary({ enforcementEnabled: 0 }), "enforcement_forbidden"],
    [makeSummary({ schema: "CouncilRollout.v2" }), "unsupported_schema"],
    [makeSummary({ mode: "enforce" }), "unexpected_top_level_field"],
    [makeSummary({ override: true }), "unexpected_top_level_field"],
    [makeSummary({ generation: 0 }), "invalid_generation"],
    [makeSummary({ generation: 1.5 }), "invalid_generation"],
    [makeSummary({ stage: "S07" }), "invalid_stage"],
    [makeSummary({ status: "enforcing" }), "invalid_status"],
    [makeSummary({ candidateDigest: "A".repeat(64) }), "invalid_candidate_digest"],
    [makeSummary({ candidateDigest: "abc" }), "invalid_candidate_digest"],
    [makeSummary({ minimumEvaluatorVersion: -1 }), "invalid_minimum_evaluator_version"],
    [makeSummary({ details: "not-an-object" }), "invalid_details"],
    [makeSummary({ details: [] }), "invalid_details"],
  ];
  for (const [record, reason] of cases) {
    assert.deepEqual(evaluateRolloutReadiness({ record }), { ready: false, reason, enforcementEnabled: false });
  }
  const missingFlag = makeSummary();
  delete missingFlag.enforcementEnabled;
  assert.deepEqual(evaluateRolloutReadiness({ record: missingFlag }), {
    ready: false,
    reason: "missing_enforcement_flag",
    enforcementEnabled: false,
  });
  const hostileMissing = { get schema() { throw new Error("synthetic"); } };
  assert.deepEqual(evaluateRolloutReadiness({ record: hostileMissing }), {
    ready: false,
    reason: "missing_required_field",
    enforcementEnabled: false,
  });
  const hostile = makeSummary();
  Object.defineProperty(hostile, "schema", {
    get() { throw new Error("synthetic"); },
    enumerable: true,
    configurable: true,
  });
  assert.deepEqual(evaluateRolloutReadiness({ record: hostile }), {
    ready: false,
    reason: "invalid_summary",
    enforcementEnabled: false,
  });
  assert.deepEqual(evaluateRolloutReadiness({ record: makeSummary(), evaluatorVersion: -1 }), {
    ready: false,
    reason: "invalid_evaluator_version",
    enforcementEnabled: false,
  });
  const hiddenExtra = makeSummary();
  Object.defineProperty(hiddenExtra, "enforce", { value: true, enumerable: false });
  assert.deepEqual(evaluateRolloutReadiness({ record: hiddenExtra }), {
    ready: false,
    reason: "unexpected_top_level_field",
    enforcementEnabled: false,
  });
});

test("stage mapping and physical hard lock govern per-boundary policy decisions", () => {
  assert.equal(PRODUCTION_ENFORCEMENT_LOCKED, true);
  assert.deepEqual(resolveStageBoundaries("S01"), EVERY_BOUNDARY);
  assert.deepEqual(resolveStageBoundaries("S02"), ["B02", "B03", "B04", "B05", "B06", "B08", "B12", "B13"]);
  assert.deepEqual(resolveStageBoundaries("S03"), ["B02", "B03", "B04", "B05", "B06", "B07", "B08", "B12", "B13"]);
  assert.deepEqual(
    resolveStageBoundaries("S04"),
    ["B02", "B03", "B04", "B05", "B06", "B07", "B08", "B09", "B10", "B11", "B12", "B13"],
  );
  assert.deepEqual(resolveStageBoundaries("S05"), EVERY_BOUNDARY);
  assert.deepEqual(resolveStageBoundaries("S06"), EVERY_BOUNDARY);
  assert.equal(resolveStageBoundaries("S99"), null);

  // S01 never plans enforcement even when preconditions pass.
  const s01 = planRolloutActivation({
    record: makeSummary({ stage: "S01" }),
    baseMode: "observe",
    hostPreconditions: passingPreconditions(),
    allowProductionRelease: true,
  });
  assert.deepEqual([s01.productionLocked, s01.effectiveMode, s01.plannedMode, s01.enforcementEnabled], [true, "observe", "observe", false]);
  assert.deepEqual(s01.plannedEnforcedBoundaries, []);

  // S02 holds without identity or Phase 4 custody preconditions.
  const missingCustody = passingPreconditions();
  missingCustody.custody.noUncertainIntents = false;
  const held = planRolloutActivation({
    record: makeSummary({ stage: "S02" }),
    baseMode: "observe",
    hostPreconditions: missingCustody,
    allowProductionRelease: true,
  });
  assert.equal(held.custodySatisfied, false);
  assert.equal(held.plannedMode, "observe");
  assert.equal(held.effectiveMode, "observe");
  assert.equal(held.enforcementEnabled, false);
  assert.ok(held.holds.includes("custody:uncertain_intents_present"));

  // Even when every controlled-test precondition passes, production stays locked off.
  const candidate = planRolloutActivation({
    record: makeSummary({ stage: "S03" }),
    baseMode: "observe",
    hostPreconditions: passingPreconditions(),
    allowProductionRelease: true,
  });
  assert.equal(candidate.productionLocked, true);
  assert.equal(candidate.effectiveMode, "observe");
  assert.equal(candidate.enforcementEnabled, false);
  assert.equal(candidate.plannedMode, "enforce_candidate");
  assert.deepEqual(candidate.plannedEnforcedBoundaries, resolveStageBoundaries("S03"));
  assert.equal(candidate.boundaryModes.B07, "observe");
  assert.equal(candidate.boundaryPolicies.B07.plannedMode, "enforce_candidate");
  assert.equal(candidate.boundaryPolicies.B07.held, true);
  assert.equal(candidate.boundaryPolicies.B09.stageIncluded, false);

  // Forged enabling summary never plans enforcement.
  const forged = planRolloutActivation({
    record: makeSummary({ stage: "S06", enforcementEnabled: true }),
    baseMode: "off",
    hostPreconditions: passingPreconditions(),
    allowProductionRelease: true,
  });
  assert.equal(forged.effectiveMode, "off");
  assert.equal(forged.plannedMode, "observe");
  assert.deepEqual(forged.plannedEnforcedBoundaries, []);
  assert.equal(forged.enforcementEnabled, false);
});

test("pre-takeover compatibility guard is advisory and flags unsafe older evaluators", async t => {
  const absent = await makeRoot(t);
  assert.deepEqual(
    {
      status: checkPreTakeoverCompatibility({ rootDir: absent }).status,
      safeToMutate: checkPreTakeoverCompatibility({ rootDir: absent }).safeToMutate,
      blockLaunch: checkPreTakeoverCompatibility({ rootDir: absent }).blockLaunch,
      dropProtections: checkPreTakeoverCompatibility({ rootDir: absent }).dropProtections,
      warning: checkPreTakeoverCompatibility({ rootDir: absent }).warning,
    },
    { status: "absent", safeToMutate: true, blockLaunch: false, dropProtections: false, warning: null },
  );

  const compatRoot = await makeRoot(t, { rolloutText: JSON.stringify(makeSummary({ minimumEvaluatorVersion: ROLLOUT_EVALUATOR_VERSION })) });
  const compat = checkPreTakeoverCompatibility({ rootDir: compatRoot });
  assert.deepEqual([compat.status, compat.safeToMutate, compat.warning], ["compatible", true, null]);

  const newerRoot = await makeRoot(t, { rolloutText: JSON.stringify(makeSummary({ minimumEvaluatorVersion: ROLLOUT_EVALUATOR_VERSION + 2 })) });
  const olderEval = checkPreTakeoverCompatibility({ rootDir: newerRoot, evaluatorVersion: ROLLOUT_EVALUATOR_VERSION });
  assert.equal(olderEval.status, "incompatible_older_evaluator");
  assert.equal(olderEval.safeToMutate, false);
  assert.equal(olderEval.advisory, true);
  assert.equal(olderEval.blockLaunch, false);
  assert.equal(olderEval.dropProtections, false);
  assert.equal(olderEval.enforcementEnabled, false);
  assert.ok(typeof olderEval.warning === "string" && olderEval.warning.length > 0);

  const dupRoot = await makeRoot(t, {
    rolloutText: `{"schema":"CouncilRollout.v1","schema":"CouncilRollout.v1","generation":1,"stage":"S01","status":"held","candidateDigest":"${DIGEST}","minimumEvaluatorVersion":0,"enforcementEnabled":false}`,
  });
  assert.equal(readRolloutSummary({ rootDir: dupRoot }).status, "invalid");
  assert.equal(checkPreTakeoverCompatibility({ rootDir: dupRoot }).safeToMutate, false);

  assert.equal(MAX_ROLLOUT_STATE_BYTES, 1024 * 1024);
  const wideRoot = await makeRoot(t, { rolloutText: JSON.stringify(makeSummary()), rolloutMode: 0o644 });
  assert.equal(readRolloutSummary({ rootDir: wideRoot }).status, "unsafe");
  assert.equal(checkPreTakeoverCompatibility({ rootDir: wideRoot }).safeToMutate, false);

  const roFileRoot = await makeRoot(t, { rolloutText: JSON.stringify(makeSummary()), rolloutMode: 0o400 });
  assert.equal(readRolloutSummary({ rootDir: roFileRoot }).status, "unsafe");
  assert.equal(checkPreTakeoverCompatibility({ rootDir: roFileRoot }).safeToMutate, false);

  const wideProdRoot = await makeRoot(t, { rolloutText: JSON.stringify(makeSummary()) });
  await chmod(path.join(wideProdRoot, "council-production"), 0o755);
  assert.equal(readRolloutSummary({ rootDir: wideProdRoot }).status, "unsafe");
  assert.equal(checkPreTakeoverCompatibility({ rootDir: wideProdRoot }).safeToMutate, false);

  const wideProdNoRollout = await makeRoot(t, { config: { version: 1, mode: "observe" } });
  await chmod(path.join(wideProdNoRollout, "council-production"), 0o755);
  assert.equal(readRolloutSummary({ rootDir: wideProdNoRollout }).status, "unsafe");

  const wideRolloutDir = await makeRoot(t, { rolloutText: JSON.stringify(makeSummary()) });
  await chmod(path.join(wideRolloutDir, "council-production", "rollout"), 0o755);
  assert.equal(readRolloutSummary({ rootDir: wideRolloutDir }).status, "unsafe");

  const hardlinkRoot = await makeRoot(t, { rolloutText: JSON.stringify(makeSummary()) });
  await link(
    path.join(hardlinkRoot, "council-production", "rollout", "state.json"),
    path.join(hardlinkRoot, "state-alias.json"),
  );
  assert.equal(readRolloutSummary({ rootDir: hardlinkRoot }).status, "unsafe");

  const exactBase = JSON.stringify(makeSummary({ minimumEvaluatorVersion: ROLLOUT_EVALUATOR_VERSION }));
  const exactRoot = await makeRoot(t, {
    rolloutText: exactBase + " ".repeat(MAX_ROLLOUT_STATE_BYTES - Buffer.byteLength(exactBase)),
  });
  assert.equal(readRolloutSummary({ rootDir: exactRoot }).status, "ok");
  assert.equal(checkPreTakeoverCompatibility({ rootDir: exactRoot }).status, "compatible");

  const bigRoot = await makeRoot(t, { rolloutText: " ".repeat(MAX_ROLLOUT_STATE_BYTES + 1) });
  assert.equal(readRolloutSummary({ rootDir: bigRoot }).status, "unsafe");

  const symProdRoot = await makeRoot(t);
  const prodTarget = path.join(symProdRoot, "prod-target");
  await mkdir(prodTarget, { mode: 0o700 });
  await mkdir(path.join(prodTarget, "rollout"), { mode: 0o700 });
  await writeFile(path.join(prodTarget, "rollout", "state.json"), JSON.stringify(makeSummary()), { mode: 0o600 });
  await symlink(prodTarget, path.join(symProdRoot, "council-production"));
  assert.equal(readRolloutSummary({ rootDir: symProdRoot }).status, "unsafe");

  const symRolloutDirRoot = await makeRoot(t, { config: { version: 1, mode: "observe" } });
  const rolloutTarget = path.join(symRolloutDirRoot, "rollout-target");
  await mkdir(rolloutTarget, { mode: 0o700 });
  await writeFile(path.join(rolloutTarget, "state.json"), JSON.stringify(makeSummary()), { mode: 0o600 });
  await symlink(rolloutTarget, path.join(symRolloutDirRoot, "council-production", "rollout"));
  assert.equal(readRolloutSummary({ rootDir: symRolloutDirRoot }).status, "unsafe");

  const symRoot = await makeRoot(t, { config: { version: 1, mode: "observe" } });
  const rolloutDir = path.join(symRoot, "council-production", "rollout");
  await chmod(symRoot, 0o700);
  const target = path.join(symRoot, "state-target.json");
  await writeFile(target, JSON.stringify(makeSummary()), { mode: 0o600 });
  const { mkdir: mk } = await import("node:fs/promises");
  await mk(rolloutDir, { mode: 0o700 });
  await symlink(target, path.join(rolloutDir, "state.json"));
  assert.equal(readRolloutSummary({ rootDir: symRoot }).status, "unsafe");
});

test("production startup consults rollout once safely while preserving v1/v2 off/observe", async t => {
  const warnings = [];
  t.mock.method(console, "warn", message => warnings.push(String(message)));

  // Absent rollout state emits zero warnings and keeps v1/v2 intact.
  const v1Root = await makeRoot(t, { config: { version: 1, mode: "observe" } });
  const v1 = loadProductionActivation({ rootDir: v1Root });
  assert.equal(v1.status, "observe");
  assert.equal(v1.activation.mode, "observe");
  assert.equal(v1.protocolDigest, undefined);
  assert.equal(warnings.length, 0);

  const v2Root = await makeRoot(t, { config: { version: 2, mode: "observe", protocolDigest: PROTOCOL_DIGEST } });
  const v2 = loadProductionActivation({ rootDir: v2Root });
  assert.equal(v2.status, "observe");
  assert.equal(v2.version, 2);
  assert.equal(v2.protocolDigest, PROTOCOL_DIGEST);
  assert.equal(warnings.length, 0);

  // Forged, corrupt, future, and incompatible rollout files warn once and never enable enforcement.
  const hostileStates = [
    JSON.stringify(makeSummary({ enforcementEnabled: true })),
    "{corrupt",
    JSON.stringify(makeSummary({ schema: "CouncilRollout.v99" })),
    JSON.stringify(makeSummary({ minimumEvaluatorVersion: 99 })),
    JSON.stringify(makeSummary({ mode: "enforce" })),
  ];
  for (const rolloutText of hostileStates) {
    warnings.length = 0;
    const rootDir = await makeRoot(t, { config: { version: 1, mode: "observe" }, rolloutText });
    const first = loadProductionActivation({ rootDir });
    const second = loadProductionActivation({ rootDir });
    assert.equal(first.status, "observe");
    assert.equal(first.activation.mode, "observe");
    assert.equal(second.status, "observe");
    assert.equal(warnings.length, 1);
    const advisory = consultProductionRollout({ rootDir });
    assert.equal(advisory.safeToMutate, false);
    assert.equal(advisory.blockLaunch, false);
    assert.equal(advisory.dropProtections, false);
    assert.equal(advisory.enforcementEnabled, false);
    const council = createProductionCouncil({ rootDir });
    assert.deepEqual(Object.keys(council).sort(), ["activation", "flush", "lookup", "mode", "onObservation", "policyProvider", "recordEvent"]);
    assert.equal(council.activation.mode, "observe");
    const routes = createProductionCouncilRoutes(council);
    assert.equal(routes.observeOnly, true);
  }

  // Off config stays off even with a prepared rollout summary.
  warnings.length = 0;
  const offRoot = await makeRoot(t, { config: { version: 2, mode: "off" }, rolloutText: JSON.stringify(makeSummary()) });
  const off = loadProductionActivation({ rootDir: offRoot });
  assert.equal(off.status, "off");
  assert.equal(off.activation, null);
  assert.equal(warnings.length, 0);

  // Static guard: rollout module never references test-only activation helper.
  const source = await readFile(new URL("./host-council-rollout.mjs", import.meta.url), "utf8");
  assert.equal(source.includes("isolatedActivation"), false);
});

test("recovery and containment preserve safeguards, grants, history, and hold unsafe transitions", () => {
  const permissive = evaluateRecoveryContainment({
    triggers: ["T01", "T02"],
    boundary: "B02",
    affectedBoundaries: ["B04"],
    currentStage: "S03",
    fallbackPreservesMandatoryProtection: true,
  });
  assert.equal(permissive.failureClass, "permissive");
  assert.equal(permissive.recoveryAction, "contain_route_retain_enforcement");
  assert.equal(permissive.downgradeAllowed, false);
  assert.deepEqual(permissive.containedBoundaries, ["B02", "B04"]);

  const restrictiveHeld = evaluateRecoveryContainment({
    triggers: ["T05"],
    boundary: "B07",
    currentStage: "S03",
    fallbackPreservesMandatoryProtection: false,
  });
  assert.equal(restrictiveHeld.recoveryAction, "isolate_condition_retain_protection");
  assert.equal(restrictiveHeld.downgradeAllowed, false);

  const restrictiveAllowed = evaluateRecoveryContainment({
    triggers: ["T05"],
    boundary: "B07",
    currentStage: "S03",
    fallbackPreservesMandatoryProtection: true,
    rollbackEvaluatorVersion: 2,
    minimumSafeEvaluatorVersion: 2,
  });
  assert.equal(restrictiveAllowed.recoveryAction, "scoped_return_to_observe");
  assert.equal(restrictiveAllowed.downgradeAllowed, true);
  assert.equal(restrictiveAllowed.retainSafeguards, true);

  const rollbackBlocked = evaluateRecoveryContainment({
    triggers: ["T05"],
    boundary: "B07",
    fallbackPreservesMandatoryProtection: true,
    rollbackEvaluatorVersion: 1,
    minimumSafeEvaluatorVersion: 2,
    unrepresentableTransitions: ["tx_future_1"],
  });
  assert.equal(rollbackBlocked.downgradeAllowed, false);
  assert.equal(rollbackBlocked.holdUnsupportedTransitions, true);
  assert.deepEqual(rollbackBlocked.heldTransitions, ["tx_future_1"]);

  const migration = evaluateRecoveryContainment({ triggers: ["T04"], boundary: "B07" });
  assert.equal(migration.failureClass, "incompatible_migration");
  assert.equal(migration.recoveryAction, "hold_unsupported_transitions");

  const uncertain = evaluateRecoveryContainment({ triggers: ["T99"], signalsComplete: false });
  assert.equal(uncertain.failureClass, "uncertain");
  assert.equal(uncertain.recoveryAction, "contain_first_await_safe_configuration");
  assert.equal(uncertain.downgradeAllowed, false);

  for (const decision of [permissive, restrictiveHeld, restrictiveAllowed, rollbackBlocked, migration, uncertain]) {
    assert.equal(decision.stopNewAdmissions, true);
    assert.equal(decision.retainSafeguards, true);
    assert.equal(decision.preserveGrants, true);
    assert.equal(decision.preserveAcceptedDecisions, true);
    assert.equal(decision.preserveOutstandingDuties, true);
    assert.equal(decision.preserveReservationGenerations, true);
    assert.equal(decision.preserveUncommittedWorkAndAttribution, true);
    assert.equal(decision.reconcileUncertainSends, true);
    assert.equal(decision.freshCritiqueBudgetGranted, false);
    assert.equal(decision.eraseUnresolvedFindings, false);
    assert.equal(decision.markUnverifiedComplete, false);
    assert.equal(decision.enforcementEnabled, false);
  }
});

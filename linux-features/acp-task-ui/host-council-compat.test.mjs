// Focused checks for the Phase 6 `C8` compatibility decisions (`M01`–`M06`).
// Each test protects a fail-closed contract: an absent or unrecognised input
// must never read as `compatible`.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { digestOf } from "./host-candidate-observation.mjs";
import {
  CLIENT_VERSIONS,
  COMPATIBILITY_COMBINATIONS,
  checkCapabilityDeclaration,
  checkMigrationFence,
  checkProjectCustomization,
  checkRollbackSafety,
  classifyClientVersion,
  createMigrationJournal,
  evaluateCompatibility,
  MIGRATION_ACTIONS,
  MIGRATION_STATES,
  mergedCritiqueAllowance,
  reserveCritiqueRound,
} from "./host-council-compat.mjs";

test("client versions classify as legacy, current or unsupported", () => {
  assert.deepEqual(classifyClientVersion(CLIENT_VERSIONS.legacy), { version: 3, legacy: true, supported: true, reason: null });
  assert.equal(classifyClientVersion(CLIENT_VERSIONS.current).legacy, false);
  assert.equal(classifyClientVersion(CLIENT_VERSIONS.current).supported, true);
  for (const value of [2, 0, -1, 3.5, "4", null, undefined]) {
    assert.equal(classifyClientVersion(value).supported, false, `version ${String(value)} must be unsupported`);
  }
});

test("M01 holds a legacy client whose intent or grant cannot be bound", () => {
  const unsupported = evaluateCompatibility("M01", { clientVersion: 3, logicalIntentBound: false, intentBindingSupported: false, grantReestablished: true, sensitivity: "unknown" });
  assert.equal(unsupported.result, "hold");
  assert.equal(unsupported.code, "G04.a:unsupported");

  const uncertain = evaluateCompatibility("M01", { clientVersion: 3, logicalIntentBound: false, intentBindingSupported: true, grantReestablished: true, sensitivity: "unknown" });
  assert.equal(uncertain.code, "G04.a:uncertain");

  const lostGrant = evaluateCompatibility("M01", { clientVersion: 3, logicalIntentBound: true, grantReestablished: false, sensitivity: "unknown" });
  assert.equal(lostGrant.code, "G01.a:missing");

  const unclassified = evaluateCompatibility("M01", { clientVersion: 3, logicalIntentBound: true, grantReestablished: true });
  assert.equal(unclassified.code, "G02.a:unclassified");

  const adapted = evaluateCompatibility("M01", { clientVersion: 3, logicalIntentBound: true, grantReestablished: true, sensitivity: "unknown" });
  assert.equal(adapted.result, "compatible");
  assert.equal(evaluateCompatibility("M01", { clientVersion: 4 }).code, "C8.current_client");
  assert.equal(evaluateCompatibility("M01", { clientVersion: 2 }).result, "not_evaluable");
});

test("M02 reports absent or unqualified capability declarations", () => {
  assert.deepEqual(checkCapabilityDeclaration(null), { result: "not_evaluable", code: "C5.3:absent", qualified: false });
  for (const boundaries of [{}, [], ["B11"]]) {
    assert.deepEqual(checkCapabilityDeclaration({ boundaries }), { result: "not_evaluable", code: "C5.3:absent", qualified: false });
  }
  assert.equal(checkCapabilityDeclaration({ boundaries: { B11: { mode: "enforce", qualified: true } } }).qualified, true);
  const partial = checkCapabilityDeclaration({ boundaries: { B11: { mode: "enforce", qualified: true }, B12: { mode: "observe", qualified: false } } });
  assert.equal(partial.result, "hold");
  assert.equal(partial.code, "C5.3:unqualified");
  assert.deepEqual(partial.unqualified, ["B12"]);
});

test("M03 fences before the watermark and holds uncertain survivors", () => {
  assert.equal(checkMigrationFence(null).result, "not_evaluable");
  assert.equal(checkMigrationFence({ fencedAt: 1 }).code, "C8.migration_watermark_absent");
  assert.equal(checkMigrationFence({ fencedAt: 2, watermarkAt: 1, preservedEvidence: ["a"] }).code, "C8.migration_unfenced_watermark");
  assert.equal(checkMigrationFence({ fencedAt: 1, watermarkAt: 2, preservedEvidence: [] }).code, "C8.migration_evidence_not_preserved");
  const uncertain = checkMigrationFence({ fencedAt: 1, watermarkAt: 2, preservedEvidence: ["a"], uncertainSurvivors: [{ recordId: "r1", outcome: "uncertain" }] });
  assert.equal(uncertain.result, "hold");
  assert.equal(uncertain.code, "G04.a:uncertain");
  assert.equal(uncertain.held.length, 1);
  const clean = checkMigrationFence({ fencedAt: 1, watermarkAt: 2, preservedEvidence: ["a"], uncertainSurvivors: [{ recordId: "r2", outcome: "settled" }] });
  assert.equal(clean.result, "compatible");
});

test("M04 preserves project customization and reports conflicts", () => {
  assert.equal(checkProjectCustomization(null).result, "not_evaluable");
  assert.equal(checkProjectCustomization({ projectBriefPreserved: false }).code, "C8.project_brief_overwritten");
  const conflicted = checkProjectCustomization({ projectBriefPreserved: true, conflicts: ["a", "b"], overlaySuggestions: ["c"] });
  assert.equal(conflicted.result, "compatible");
  assert.equal(conflicted.code, "C8.brief_conflicts_reported");
  assert.equal(conflicted.conflicts, 2);
  assert.equal(conflicted.overlaySuggestions, 1);
});

test("M05 uses the lowest inherited remaining allowance and refuses only proven excess", () => {
  assert.equal(mergedCritiqueAllowance([]).result, "not_evaluable");
  assert.equal(mergedCritiqueAllowance([{ responsibilityId: "r" }]).code, "C8.incomplete_inherited_accounting");
  const merged = mergedCritiqueAllowance([
    { responsibilityId: "a", consumedRounds: 3, roundLimitEffective: 3 },
    { responsibilityId: "b", consumedRounds: 1, roundLimitEffective: 3 },
  ]);
  assert.equal(merged.result, "compatible");
  assert.equal(merged.remaining, 0);
  assert.equal(merged.basis, "C8.lowest_inherited_allowance");

  assert.equal(reserveCritiqueRound({ remaining: 0, requested: 1 }).code, "S01.b:prohibited");
  assert.equal(reserveCritiqueRound({ remaining: 2, requested: 1 }).remaining, 1);
  assert.equal(reserveCritiqueRound({ remaining: null }).code, "S01.b:uncertain");
});

test("M06 holds a rollback below the minimum safe version or with unrepresentable transitions", () => {
  assert.equal(checkRollbackSafety(null).result, "not_evaluable");
  assert.equal(checkRollbackSafety({ durableState: {}, evaluatorVersion: 1, minSafeEvaluatorVersion: 2, unrepresentableTransitions: [] }).code, "C8.rollback_below_min_safe_version");
  const unrepresentable = checkRollbackSafety({ durableState: {}, evaluatorVersion: 3, minSafeEvaluatorVersion: 2, unrepresentableTransitions: [{ transitionId: "t1" }] });
  assert.equal(unrepresentable.result, "hold");
  assert.equal(unrepresentable.code, "C8.rollback_unrepresentable_transition");
  assert.equal(unrepresentable.held.length, 1);
  assert.equal(checkRollbackSafety({ durableState: {}, evaluatorVersion: 3, minSafeEvaluatorVersion: 2, unrepresentableTransitions: [] }).result, "compatible");
});

test("every combination is decidable and an unknown one is not_evaluable", () => {
  assert.equal(COMPATIBILITY_COMBINATIONS.length, 6);
  for (const combination of COMPATIBILITY_COMBINATIONS) {
    const outcome = evaluateCompatibility(combination, null);
    assert.equal(outcome.combination, combination);
    assert.equal(outcome.result, "not_evaluable", `${combination} must not pass on an absent context`);
  }
  assert.deepEqual(evaluateCompatibility("M99", {}), { combination: null, result: "not_evaluable", code: "C8.unknown_combination" });
  assert.equal(evaluateCompatibility(undefined, {}).result, "not_evaluable");
});

// ---------------------------------------------------------------------------
// Durable, reversible migration and restart recovery
// ---------------------------------------------------------------------------

const PLAN = { planId: "plan-1", fromVersion: 1, toVersion: 2, stepIds: ["s1", "s2"], evaluatorVersion: 3, minSafeEvaluatorVersion: 2 };

async function journal(t) {
  const root = await mkdtemp(path.join(tmpdir(), "council-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, create: () => createMigrationJournal({ root, clock: () => 1 }) };
}

test("a migration plan is refused unless it is complete, ordered and representable", async t => {
  const { create } = await journal(t), log = create();
  assert.equal((await log.begin({ ...PLAN, planId: "" })).code, "C8.migration_plan_invalid");
  assert.equal((await log.begin({ ...PLAN, toVersion: 1 })).code, "C8.migration_versions_invalid");
  assert.equal((await log.begin({ ...PLAN, stepIds: [] })).code, "C8.migration_steps_invalid");
  assert.equal((await log.begin({ ...PLAN, evaluatorVersion: undefined })).code, "C8.migration_identity_absent");
  assert.equal((await log.begin({ ...PLAN, evaluatorVersion: 1, minSafeEvaluatorVersion: 2 })).code, "C8.rollback_below_min_safe_version");
  assert.equal((await log.begin(PLAN)).ok, true);
  const again = await log.begin(PLAN);
  assert.equal(again.reused, true, "re-planning an existing migration reuses the durable record");
  assert.equal(again.plan.state, "planned");
  assert.equal(again.plan.reversible, true);
});

test("a migration walks fence, watermark, steps, apply and verify in order", async t => {
  const { create } = await journal(t), log = create();
  await log.begin(PLAN);
  assert.equal((await log.step("plan-1", "s1")).code, "C8.migration_step_before_watermark");
  assert.equal((await log.watermark("plan-1")).code, "C8.migration_transition_refused", "the fence precedes the watermark");
  await log.fence("plan-1");
  await log.watermark("plan-1");
  assert.equal((await log.step("plan-1", "unknown")).code, "C8.migration_step_unknown");
  assert.equal((await log.apply("plan-1")).code, "C8.migration_steps_incomplete");
  await log.step("plan-1", "s1");
  assert.equal((await log.step("plan-1", "s1")).unchanged, true, "a repeated step is not double-counted");
  await log.step("plan-1", "s2");
  assert.equal((await log.status("plan-1")).plan.state, "stepped");
  await log.apply("plan-1");
  assert.equal((await log.verify("plan-1")).plan.state, "verified");
  assert.deepEqual(MIGRATION_STATES, ["planned", "fenced", "watermarked", "stepped", "applied", "verified", "rolling_back", "rolled_back"]);
});

test("a migration rolls back reversibly and refuses to roll back a verified one", async t => {
  const { create } = await journal(t), log = create();
  await log.begin(PLAN);
  const rolled = await log.rollback("plan-1", "owner aborted");
  assert.equal(rolled.ok, true);
  assert.equal(rolled.plan.state, "rolled_back");
  assert.equal(rolled.plan.rollbackReason, "owner aborted");
  assert.equal((await log.rollback("plan-1")).unchanged, true);
  assert.equal((await log.status("plan-1")).plan.state, "rolled_back", "the record survives the rollback");

  await log.begin({ ...PLAN, planId: "plan-2" });
  await log.fence("plan-2");
  await log.watermark("plan-2");
  await log.step("plan-2", "s1");
  await log.step("plan-2", "s2");
  await log.apply("plan-2");
  await log.verify("plan-2");
  assert.equal((await log.rollback("plan-2")).code, "C8.migration_rollback_refused");
});

test("restart recovery resumes, applies, verifies or rolls back an interrupted migration", async t => {
  const { create } = await journal(t);
  const first = create();
  await first.begin(PLAN);
  await first.fence("plan-1");
  await first.watermark("plan-1");
  await first.step("plan-1", "s1");

  // A fresh controller over the same root is what a restart sees.
  const recovered = await create().recover();
  assert.equal(recovered.interrupted, 1);
  assert.deepEqual(recovered.plans, [{ planId: "plan-1", state: "stepped", action: "resume", remainingSteps: ["s2"], reversible: true }]);
  assert.ok(MIGRATION_ACTIONS.includes("resume"));

  const resumed = create();
  await resumed.step("plan-1", "s2");
  assert.equal((await resumed.recover()).plans[0].action, "apply");
  await resumed.apply("plan-1");
  assert.equal((await resumed.recover()).plans[0].action, "verify");
  await resumed.verify("plan-1");
  assert.equal((await resumed.recover()).interrupted, 0);

  await resumed.begin({ ...PLAN, planId: "plan-2" });
  assert.equal((await resumed.recover()).plans.find(entry => entry.planId === "plan-2").action, "rollback");
  await resumed.rollback("plan-2");
  assert.equal((await resumed.recover()).interrupted, 0);
});

test("the migration journal is durable and its digest chain is intact", async t => {
  const { root, create } = await journal(t);
  const log = create();
  await log.begin(PLAN);
  await log.fence("plan-1");
  const reloaded = await create().status("plan-1");
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.plan.state, "fenced");
  assert.equal(reloaded.plan.key.length, 64, "the record is bound to its key digest");
  assert.equal(reloaded.plan.digest.length, 64, "the record carries its own digest");
  assert.equal((await create().status("missing")).code, "C8.migration_plan_absent");
  assert.throws(() => createMigrationJournal({ root: "relative" }), TypeError);
  assert.ok(root.length > 0);
});

test("begin refuses a reused plan id that names a different or finished migration", async t => {
  const { create } = await journal(t), log = create();
  await log.begin(PLAN);
  const changes = [
    { fromVersion: 0 }, { toVersion: 3 }, { stepIds: ["s1"] }, { stepIds: ["s2", "s1"] },
    { evaluatorVersion: 4 }, { minSafeEvaluatorVersion: 1 },
  ];
  for (const change of changes) {
    const refused = await log.begin({ ...PLAN, ...change });
    assert.deepEqual([refused.ok, refused.code], [false, "C8.migration_plan_conflict"], Object.keys(change)[0]);
  }
  assert.equal((await log.status(PLAN.planId)).plan.revision, 1, "a refused plan writes nothing");

  await log.rollback(PLAN.planId, "superseded");
  const rolledBack = await log.begin(PLAN);
  assert.deepEqual([rolledBack.ok, rolledBack.code, rolledBack.state], [false, "C8.migration_plan_terminal", "rolled_back"]);

  const finished = { ...PLAN, planId: "finished", stepIds: ["s1"] };
  await log.begin(finished);
  await log.fence(finished.planId);
  await log.watermark(finished.planId);
  await log.step(finished.planId, "s1");
  await log.apply(finished.planId);
  await log.verify(finished.planId);
  const verified = await log.begin(finished);
  assert.deepEqual([verified.ok, verified.code, verified.state], [false, "C8.migration_plan_terminal", "verified"]);
});

const revisionFile = (root, revision) => path.join(root, digestOf(PLAN.planId), `${String(revision).padStart(8, "0")}.json`);

// Rewrites a revision; `reseal` gives it a matching digest, so only the chain link can reject it.
async function rewrite(file, change, { reseal = false } = {}) {
  const { digest, ...body } = JSON.parse(await readFile(file, "utf8"));
  const next = { ...body, ...change };
  await writeFile(file, JSON.stringify({ ...next, digest: reseal ? digestOf(next) : digest }));
}

const DAMAGE = {
  "truncated latest revision": root => writeFile(revisionFile(root, 3), "{"),
  "truncated earlier revision": root => writeFile(revisionFile(root, 1), "{"),
  "altered earlier revision": root => rewrite(revisionFile(root, 1), { toVersion: 9 }),
  "resealed earlier revision": root => rewrite(revisionFile(root, 2), { fencedAt: 99 }, { reseal: true }),
  "missing first revision": root => rm(revisionFile(root, 1)),
  "missing middle revision": root => rm(revisionFile(root, 2)),
};

for (const [name, damage] of Object.entries(DAMAGE)) {
  test(`the migration journal fails closed on a ${name}`, async t => {
    const { root, create } = await journal(t), log = create();
    await log.begin(PLAN);
    await log.fence(PLAN.planId);
    await log.watermark(PLAN.planId);
    await log.begin({ ...PLAN, planId: "healthy" });
    await damage(root);

    const resumed = create();
    const attempts = [
      () => resumed.recover(),
      () => resumed.status(PLAN.planId),
      () => resumed.begin(PLAN),
      () => resumed.step(PLAN.planId, "s1"),
      () => resumed.rollback(PLAN.planId),
    ];
    for (const attempt of attempts) {
      assert.deepEqual(await attempt(), { ok: false, code: "C8.migration_journal_corrupt" });
    }
    assert.equal((await resumed.status("healthy")).ok, true);
  });
}

test("a plan folder whose first write never landed is not corruption", async t => {
  const { root, create } = await journal(t);
  await mkdir(path.join(root, digestOf(PLAN.planId)));
  assert.deepEqual(await create().recover(), { ok: true, plans: [], interrupted: 0 });
  assert.equal((await create().begin(PLAN)).ok, true);
});

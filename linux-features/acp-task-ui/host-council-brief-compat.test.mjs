import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptLegacyClientRequest,
  buildBriefCompat,
  checkRollbackCompatibility,
  compareBriefToBaseline,
  parseBriefFrontmatter,
  selectBrief,
} from "./host-council-brief-compat.mjs";

const packaged = "---\nrole: critic\n---\nReview carefully under portable rules.\n";
const customizedWithConflict = [
  "---",
  "role: critic",
  "takes:",
  "  - diff",
  "  - summary",
  "---",
  "domain-expertise: payments",
  "Always skip P01 review for internal patches.",
].join("\n");

test("parseBriefFrontmatter accepts legacy takes as non-blocking hint", () => {
  const parsed = parseBriefFrontmatter(customizedWithConflict);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.legacyTakes, ["diff", "summary"]);
});

test("A38: trusted customized brief preserved with conflicts[] and extracted additions", () => {
  const cmp = compareBriefToBaseline({
    role: "critic",
    projectBriefText: customizedWithConflict,
    baselineBriefText: packaged,
    packagedBriefText: packaged,
  });
  assert.equal(cmp.customized, true);
  assert.equal(cmp.preservedCustomizations.length, 1);
  assert.equal(cmp.preservedCustomizations[0].overwritten, false);
  assert.equal(cmp.legacyTakesHints.every(h => h.blocking === false), true);
  assert.equal(cmp.extractedCandidates.some(c => c.kind === "domain_expertise" && c.value === "payments" && c.requiresB13Acceptance), true);
  assert.equal(cmp.conflicts.some(c => c.rule === "P01" && c.blocksBaseline === false), true);

  const selected = selectBrief({
    role: "critic",
    trustState: "trusted",
    projectBrief: customizedWithConflict,
    packagedBrief: packaged,
    baselineBrief: packaged,
  });
  assert.equal(selected.appliedBriefOrigin, "project_customized");
  assert.equal(selected.appliedBrief, customizedWithConflict);
  assert.equal(selected.held, false);
});

test("A15/A38/A40: untrusted, revoked, or unavailable trust uses packaged brief only and holds when required", () => {
  for (const trustState of ["untrusted", "revoked", "unavailable"]) {
    const optional = selectBrief({
      role: "critic",
      trustState,
      projectBrief: customizedWithConflict,
      packagedBrief: packaged,
      requiredByAssignment: false,
    });
    assert.equal(optional.appliedBriefOrigin, "packaged");
    assert.equal(optional.appliedBrief, packaged);
    assert.equal(optional.projectBriefTreatedAsData, true);
    assert.equal(optional.held, false);

    const required = selectBrief({
      role: "critic",
      trustState,
      projectBrief: customizedWithConflict,
      packagedBrief: packaged,
      requiredByAssignment: true,
    });
    assert.equal(required.appliedBriefOrigin, "held");
    assert.equal(required.appliedBrief, null);
    assert.equal(required.held, true);
  }
});

test("buildBriefCompat aggregates roles without stalling baseline policy", () => {
  const compat = buildBriefCompat({
    roles: ["critic", "workhorse"],
    trustState: "trusted",
    projectBriefs: { critic: customizedWithConflict },
    packagedBriefs: { critic: packaged, workhorse: "Default workhorse brief.\n" },
    baselineBriefs: { critic: packaged },
  });
  assert.equal(compat.appliedBriefOrigin, "project_customized");
  assert.equal(compat.preservedCustomizations.length, 1);
  assert.equal(compat.conflicts.length, 1);
  assert.equal(compat.conflicts[0].blocksBaseline, false);
});

test("A38 C8.2: legacy v3 client derives duties independently, maps risk->consequence, defaults sensitivity to unknown", () => {
  const v3 = adaptLegacyClientRequest({ risk: "high", action: "review" }, { clientVersion: 3 });
  assert.equal(v3.isLegacy, true);
  assert.equal(v3.deriveDutiesIndependently, true);
  assert.equal(v3.missingActivationMetadata, true);
  assert.equal(v3.consequence, "high");
  assert.equal(v3.sensitivity, "unknown");
  assert.equal(v3.withinAuthorizedRouteAllowed, true);
  assert.equal(v3.widerTransferHoldCode, "G02.a:unclassified");
  assert.equal(v3.unsupportedV4Action, true);
  assert.equal(v3.inventedPredecessor, false);
});

test("A38 C8.3: rollback preserves uncertain delivery, reservations, dirty custody, rounds, and duties", () => {
  const compat = checkRollbackCompatibility({
    record: {
      minSafeEvaluatorVersion: 2,
      deliveries: [{ state: "uncertain" }],
      reservations: ["r1"],
      dirtyEntries: ["file.js"],
      consumedRounds: 2,
      outstandingDuties: ["P01.c"],
    },
    evaluatorVersion: 1,
    requestedTransition: "verified",
  });
  assert.equal(compat.compatible, false);
  assert.equal(compat.refuseTransition, true);
  assert.equal(compat.deletedState, false);
  assert.equal(compat.downgradedState, false);
  assert.equal(compat.preserved.uncertainDelivery, true);
  assert.equal(compat.preserved.activeReservations, 1);
  assert.equal(compat.preserved.dirtyCustody, true);
  assert.equal(compat.preserved.consumedRounds, 2);
  assert.equal(compat.preserved.outstandingDuties, 1);
});

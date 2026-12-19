import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  CONTRACT,
  CONTRACT_DIGEST,
  CONTRACT_SCHEMA_VERSION,
  CONTRACT_SUMMARY,
  computeContractDigest,
  getBlockingMarker,
  getBoundary,
  getDecision,
  getRule,
  getScenario,
  getSubObligation,
  loadContract,
  validateContract,
  validateDecisionRecordShape,
  validateReasonCode,
} from "./council-contract/index.mjs";

const PROTECTED_RULES = ["P01", "P02", "P03", "P04"];
const REVIEW_DUTIES = ["S01.b", "P01.c", "P02.c", "P03.c", "P04.b", "P05.b", "P06.a"];
const UNFAVORABLE_VERDICTS = ["revise", "reject", "changes-requested", "blocking"];
const CANDIDATE = "synthetic-candidate";

const at = (root, path) => path.reduce((node, key) => node[key], root);
const subIn = (contract, id) => contract.subObligations.find((s) => s.id === id);
const scenarioIn = (contract, id) => contract.scenarios.find((s) => s.id === id);

/**
 * Applies each mutation alone to a fresh copy and returns the labels the
 * validator still accepts. The canonical contract is valid, so a rejection is
 * attributable to that one change without depending on its error code.
 */
function acceptedMutations(mutations) {
  assert.ok(mutations.length > 0, "mutation list must not be empty");
  const accepted = [];
  for (const [label, mutate] of mutations) {
    const candidate = structuredClone(CONTRACT);
    mutate(candidate);
    assert.notEqual(computeContractDigest(candidate), CONTRACT_DIGEST, `no-op mutation: ${label}`);
    const result = validateContract(candidate);
    if (result.ok) accepted.push(label);
    else assert.ok(result.errors.length > 0, `rejection without a reason: ${label}`);
  }
  return accepted;
}

function assertAllRejected(mutations) {
  assert.deepEqual(acceptedMutations(mutations), []);
}

/**
 * One mutation per machine-readable decision below rootPath: flips booleans,
 * shifts numbers, substitutes tokens and resizes lists. Prose is skipped.
 */
function decisionMutations(rootPath, { booleansOnly = false } = {}) {
  const mutations = [];
  const visit = (value, path) => {
    const label = path.join(".");
    const replace = (next) => mutations.push([label, (c) => {
      at(c, path.slice(0, -1))[path.at(-1)] = next;
    }]);
    if (typeof value === "boolean") replace(!value);
    else if (value !== null && typeof value === "object") {
      if (Array.isArray(value) && !booleansOnly) {
        mutations.push([`${label}[resized]`, (c) => {
          const list = at(c, path);
          if (list.length > 0) list.pop();
          else list.push("consumed");
        }]);
      }
      for (const key of Object.keys(value)) visit(value[key], [...path, key]);
    } else if (booleansOnly) return;
    else if (typeof value === "number") replace(value + 1);
    else if (typeof value === "string" && !/\s/.test(value)) replace("substituted_value");
  };
  visit(at(CONTRACT, rootPath), rootPath);
  return mutations;
}

function adjacentSwaps(path) {
  return at(CONTRACT, path).slice(1).map((_, i) => [`${path.join(".")}[swap ${i},${i + 1}]`, (c) => {
    const list = at(c, path);
    [list[i], list[i + 1]] = [list[i + 1], list[i]];
  }]);
}

/** Flattens a value to "path=value" lines so a topic is found under any field name. */
function flatten(value, path = "") {
  if (value === null || typeof value !== "object") return [`${path}=${value}`];
  return [path, ...Object.entries(value).flatMap(([key, child]) => flatten(child, `${path}.${key}`))];
}

function missingTopics(value, topics) {
  const lines = flatten(value);
  return Object.keys(topics).filter((name) => !lines.some((line) => topics[name].test(line)));
}

function obligation(subObligationId, resolution, extra = {}) {
  return { subObligationId, triggerStatus: "established", resolution, ...extra };
}

function durableRecord(overrides = {}) {
  return { tier: "R2", objective: { outcome: "implement" }, taskState: "open", ...overrides };
}

/** S01.b accepted by a recorded owner decision, with open findings (C3.7). */
function ownerResolved(subObligationId = "S01.b") {
  return obligation(subObligationId, "owner_resolved", { ownerDecisionRef: "owner-decision:synthetic" });
}

/** A duty released by an exception that records every field its C2.5 contract requires. */
function excepted(subObligationId, codes = [getSubObligation(subObligationId).exceptionEligibility]) {
  const fields = codes.flatMap((code) => CONTRACT.exceptionContracts[code].requiredStructuredFields);
  const exceptionDecision = Object.fromEntries(fields.map((field) => [field, `recorded ${field}`]));
  exceptionDecision.exactCandidate = CANDIDATE;
  if (codes.includes("X1")) {
    exceptionDecision.matchedRule = getSubObligation(subObligationId).ruleId;
    exceptionDecision.subObligation = subObligationId;
  }
  return obligation(subObligationId, "excepted", { exceptionDecision });
}

function without(object, key) {
  const { [key]: _omitted, ...rest } = object;
  return rest;
}

/** Every duty satisfied, except the given replacements. */
function dutiesWith(...replacements) {
  const byId = new Map(replacements.map((ob) => [ob.subObligationId, ob]));
  return CONTRACT.subObligations.map((s) => byId.get(s.id) ?? obligation(s.id, "satisfied"));
}

/** A final-state record with the result group that C3.5 requires. */
function finalRecord(taskState, obligations, overrides = {}) {
  return durableRecord({
    taskState,
    obligations,
    result: {
      candidateIdentity: CANDIDATE,
      verification: "synthetic-verification",
      findingsAndDispositions: [],
      effectState: "settled",
    },
    ...overrides,
  });
}

function withResult(record, fields) {
  return { ...record, result: { ...record.result, ...fields } };
}

function notApplicable(subObligationId) {
  return { ...obligation(subObligationId, "not_applicable"), triggerStatus: "none_observed" };
}

/** A recorded judgment on the current candidate; it names a duty only when given one. */
function judgment(verdict, extra = {}) {
  return { subjectIdentity: CANDIDATE, lineage: "judge-1", verdict, ...extra };
}

const DELEGATION_BINDING = {
  candidate: CANDIDATE,
  operation: "synthetic-operation",
  destination: "synthetic-destination",
  consequence: "high",
  boundary: "B10",
};

/** A triggered P03.c whose one consequence is decided by the linked duty (C2.4). */
function delegatedP03c(dutyId, link = {}) {
  return obligation("P03.c", "not_applicable", {
    delegation: { dutyId, ...DELEGATION_BINDING, ...link },
  });
}

/** A duty that records the same five bindings as the P03.c link to it. */
function delegate(subObligationId, extra = {}) {
  return obligation(subObligationId, "satisfied", {
    dutyId: `${subObligationId}:v1`,
    ...DELEGATION_BINDING,
    ...extra,
  });
}

/** One valid record per completion state, for adding a single contradiction to. */
function completedRecords() {
  return [
    finalRecord("verified", dutiesWith()),
    finalRecord("owner_accepted", dutiesWith(ownerResolved()), {
      ownerAcceptedQualifiers: ["with_open_findings"],
    }),
  ];
}

/** The same facts while work is still in progress, which claims no completion. */
function inProgress(record) {
  return { ...without(record, "ownerAcceptedQualifiers"), taskState: "open" };
}

/** Checks the record with and without the optional contract argument. */
function recordErrors(record) {
  const withContract = validateDecisionRecordShape(record, CONTRACT);
  const standalone = validateDecisionRecordShape(record);
  assert.equal(withContract.ok, standalone.ok, "result must not depend on the optional contract");
  assert.equal(withContract.ok, withContract.errors.length === 0);
  return withContract.errors;
}

const assertRecordValid = (record) => assert.equal(recordErrors(record).length, 0);
const assertRecordRejected = (record, label) => assert.ok(recordErrors(record).length > 0, label);

/** The state itself must add a rejection, beyond any error the same duties raise while open. */
function assertStateRejected(record, label) {
  const whileOpen = new Set(recordErrors({ ...record, taskState: "open" }));
  assert.ok(recordErrors(record).some((e) => !whileOpen.has(e)), label);
}

describe("council-contract v1 canonical integrity", () => {
  it("loads, validates, computes deterministic digest, and deep-freezes", () => {
    const loaded = loadContract();
    assert.equal(loaded.contract.contractSchemaVersion, CONTRACT_SCHEMA_VERSION);
    assert.match(loaded.digest, /^[0-9a-f]{64}$/);
    assert.equal(loaded.digest, CONTRACT_DIGEST);
    assert.equal(loaded.digest, computeContractDigest(CONTRACT));
    assert.equal(validateContract(structuredClone(CONTRACT)).ok, true);
    assert.deepEqual(CONTRACT_SUMMARY, {
      schemaVersion: 1,
      decisions: 10,
      rules: 16,
      subObligations: 36,
      boundaries: 13,
      scenarios: 48,
      safeguards: 19,
      digest: CONTRACT_DIGEST,
    });
    assert.equal(Object.isFrozen(CONTRACT), true);
    assert.equal(Object.isFrozen(CONTRACT.scenarios[0].expectedDecision), true);
    assert.throws(() => {
      CONTRACT.status.enforcementActive = true;
    }, TypeError);
  });

  it("exposes canonical decisions, rules, boundaries, and lookup helpers", () => {
    assert.equal(getDecision("D05")?.name, "Model diversity");
    assert.equal(getDecision("D99"), null);
    assert.equal(getRule("P03")?.name, "Exposure");
    assert.equal(getRule("P99"), null);
    assert.equal(getBoundary("B10")?.labelUntilQualified, "unsupported_by_acp");
    assert.equal(getBlockingMarker("NOPE", "B10"), null);
  });

  it("preserves exception, owner-resolution, and delegation rights", () => {
    const having = (predicate) => CONTRACT.subObligations.filter(predicate).map((s) => s.id);
    assert.equal(getSubObligation("P01.c")?.exceptionEligibility, "X1");
    assert.equal(getSubObligation("P06.a")?.exceptionEligibility, "X2");
    assert.equal(getSubObligation("E01.a")?.exceptionEligibility, "advisory");
    assert.deepEqual(having((s) => s.exceptionEligibility !== "X0"), ["P01.c", "P06.a", "E01.a"]);
    assert.deepEqual(having((s) => s.ownerResolvedAllowed), ["S01.b"]);
    assert.deepEqual(having((s) => s.p03DelegationEligible), ["P01.c", "P02.c", "P04.b"]);
  });

  it("matches independently transcribed C2.3 authority and C4.2 blocking anchors", () => {
    // Anchors only: the mutation sweeps below protect every other cell.
    for (const [id, dispute, owner] of [
      ["G01.a", "DQ0", "OS0"],
      ["S01.b", "DQ2", "OS3"],
      ["P01.c", "DQ1", "OS4"],
      ["P04.a", "DQ3", "OS0"],
      ["P04.b", "DQ1", "OS1"],
      ["P05.c", "DQ2", "OS2"],
      ["E01.a", "DQ4", "OS0"],
    ]) {
      assert.equal(getSubObligation(id)?.disputeAuthority, dispute, id);
      assert.equal(getSubObligation(id)?.ownerScope, owner, id);
    }
    for (const [id, column, marker] of [
      ["G01.a", "B02_B06", "block"],
      ["G04.a", "B07", "block"],
      ["G06.b", "B08", "block"],
      ["S01.a", "B02_B06", "I"],
      ["S02.a", "B07", "block"],
      ["S02.c", "B02_B06", "recompute"],
      ["P02.c", "B09", "P"],
      ["P02.c", "B10", "block"],
      ["P05.a", "B10", "D"],
      ["V01.c", "B07", "R"],
      ["E01.a", "B11", "recompute"],
    ]) {
      assert.equal(getBlockingMarker(id, column), marker, `${id}:${column}`);
    }
  });

  it("preserves D05 selection, fallback, and disclosure decisions", () => {
    const { D05 } = CONTRACT.refinedContracts;
    assert.equal(D05.unknownCountsAsDistinctFamily, false);
    assert.deepEqual(D05.workedA41Reference.width3DistinctPoolResult, ["rank_1", "rank_3"]);
    assert.deepEqual(
      D05.workedA41Reference.bindingWidth2PoolResult,
      ["rank_1", "rank_2", "reduced_diversity_disclosed"],
    );
    const step = (pattern) => D05.selectionPrecedence.findIndex((s) => pattern.test(s));
    assert.ok(step(/width/) >= 0 && step(/width/) < step(/distinct_known_famil/));
    assert.ok(step(/distinct_known_famil/) < step(/ordinary_rank/));
    assert.deepEqual(missingTopics(D05, {
      authorizedFallback: /wait[\w -]*limit|owner[\w -]*fallback|fallback[\w -]*(condition|allowed|authoriz|permitted|case)/i,
      namedSeatNeverSubstituted: /named[\w -]*(substitut|hold|never|prohibit|cannot)|(substitut|fallback)[\w -]*named/i,
      selectionDisclosure: /selection[\w -]*record|disclosure/i,
    }), []);
  });

  it("preserves D07 round accounting and its release and delivery guards", () => {
    const { D07 } = CONTRACT.refinedContracts;
    assert.equal(D07.maxConsumedRounds, 3);
    assert.equal(D07.consumptionRefundable, false);
    for (const state of D07.terminalRoundStates) {
      assert.deepEqual(D07.allowedTransitions[state], [], state);
    }
    assert.deepEqual(missingTopics(D07, {
      partialReport: /partial/i,
      unresolvedDelivery: /uncertain|unresolved[\w -]*delivery/i,
      duplicateResult: /duplicate/i,
      lateResult: /late[\w -]*(result|report|assessment)/i,
      missingSeats: /missing[\w -]*seat|seat[\w -]*missing/i,
    }), []);
  });

  it("preserves D08 stop limits and ledger continuity", () => {
    const { D08 } = CONTRACT.refinedContracts;
    assert.equal(D08.maxFailedRepairsBeforeStop, 2);
    assert.equal(D08.renameResetsCount, false);
    assert.equal(D08.preR09AttemptsChargedToDurableLedger, true);
  });

  it("defines D10 targets, units, denominators, and evidence rules", () => {
    const { D10 } = CONTRACT.refinedContracts;
    assert.deepEqual(
      D10.measures.map((m) => [m.id, m.targetOperator, m.targetValue]),
      [["M1", "eq", 1], ["M2", "eq", 0], ["M3", "eq", 0], ["M4", "lte", 0.02], ["M5", "lte", 0.05]],
    );
    for (const measure of D10.measures) {
      for (const field of ["countedUnit", "denominator"]) {
        assert.equal(typeof measure[field], "string", `${measure.id}.${field}`);
        assert.notEqual(measure[field].trim(), "", `${measure.id}.${field}`);
      }
    }
    assert.equal(D10.observationAloneQualifiesEnforce, false);
    assert.equal(D10.m5JudgedFromDispatchTimeEvidenceOnly, true);
    // C12.2 evidence rules and C12.4 promotion blockers
    for (const field of ["scenario", "variant", "version", "inputs_digest", "entry_point"]) {
      assert.ok(D10.fixtureIdentityFields.includes(field), field);
    }
    assert.deepEqual(D10.adjudication.expectedResultSetFrom, ["authority", "evidence"]);
    assert.equal(D10.adjudication.independentOfEvaluatorOutput, true);
    assert.equal(D10.adjudication.cleanReviewOrDisprovedHypothesisProvesWaste, false);
    assert.deepEqual(D10.deduplication.unitKeys, ["logical_task", "obligation", "activation"]);
    assert.equal(D10.deduplication.secondAssignmentForSameResponsibilityIsSeparateUnit, true);
    assert.deepEqual(D10.recordMarkers, ["observation", "enforcement"]);
    assert.equal(D10.strata.length, 5);
    assert.deepEqual(D10.privacy.prohibited, ["prompts", "secrets", "private_evidence"]);
    assert.deepEqual(D10.exclusions.publishedWith, ["count", "reason"]);
    assert.equal(D10.exclusions.unresolvedClassificationExcludedOrCountedAsPass, false);
    assert.deepEqual(D10.observationNeverAdds, ["provider_calls", "sessions", "disclosure", "effects"]);
    assert.equal(D10.thresholdOrPopulationChangeRequires, "new_version_and_reevaluation");
    assert.equal(D10.ruleQualifiesForEnforceWhileParametersUnset, false);
    assert.deepEqual(D10.promotionBlockedByAny, [
      "inadequate_sample", "missing_entry_point", "failed_subgroup", "any_m2_event", "any_m3_event",
    ]);
    assert.equal(D10.m2OrM3EventRequiresContainment, true);
  });

  it("represents material-finding closure separately from assessment arrival", () => {
    const rules = CONTRACT.classificationAndVerification;
    assert.equal(rules.deferralClosesFinding, false);
    assert.equal(rules.majorityOverridesUnresolvedMaterialObjection, false);
    // The owning section is unspecified; exclude sections that only cite or describe C3.7.
    const {
      scenarios, openGates, decisions, rules: catalog, subObligations, status, refinedContracts, ...owners
    } = CONTRACT;
    assert.deepEqual(missingTopics(owners, {
      arrivalIsNotCoverage: /arriv|attendance/i,
      favorableJudgment: /(?<!un)favou?rable/i,
      independentConcurrence: /concurrence|(must|judge|independent)[\w -]*(?<!dis)agree/i,
      ownerDirectedReplacement: /owner[\w -]*direct/i,
    }), []);
  });

  it("keeps all 48 frozen scenarios contiguous and pending host proof", () => {
    assert.equal(CONTRACT.scenarios.length, 48);
    assert.equal(getScenario("A01")?.frozenByteOffset, 1498);
    const last = getScenario("A48");
    assert.equal(last.frozenByteOffset + last.frozenByteLength, 34120);
    for (const sc of CONTRACT.scenarios) {
      assert.equal(sc.currentHostProofStatus, "pending_verification");
      assert.match(sc.frozenSha256, /^[0-9a-f]{64}$/);
    }
  });
});

describe("council-contract fail-closed mutation checks", () => {
  it("rejects active enforcement, a non-off default, and hollow review notes", () => {
    const notes = ["openReviewNotes", "implementationCarryoverNotes"].flatMap((group) =>
      CONTRACT.status[group].flatMap((_, i) => [
        [`${group}[${i}] emptied`, (c) => { c.status[group][i] = {}; }],
        [`${group}[${i}] renamed`, (c) => { c.status[group][i].id = "unrelated-note"; }],
      ]));
    assertAllRejected([
      ["enforcement active", (c) => { c.status.enforcementActive = true; }],
      ["rollout default", (c) => { c.status.defaultRolloutMode = "enforce"; }],
      ["modes default", (c) => { c.modesAndVersionControls.defaultMode = "enforce"; }],
      ["open note assessed", (c) => { c.status.openReviewNotes[0].status = "accepted"; }],
      ...notes,
    ]);
  });

  it("rejects any substituted dispute authority or owner scope", () => {
    // Every replacement is a valid code, so membership checks alone cannot pass.
    const fields = ["disputeAuthority", "ownerScope"];
    assertAllRejected(fields.flatMap((field) => {
      const codes = [...new Set(CONTRACT.subObligations.map((s) => s[field]))];
      return CONTRACT.subObligations.flatMap((sub) => codes
        .filter((code) => code !== sub[field])
        .map((code) => [`${sub.id}.${field}->${code}`, (c) => { subIn(c, sub.id)[field] = code; }]));
    }));
  });

  it("rejects widened exception, owner-resolution, delegation, and personal-assessment rights", () => {
    assertAllRejected([
      ["P02.c exception", (c) => { subIn(c, "P02.c").exceptionEligibility = "X1"; }],
      ["P04.b exception", (c) => { subIn(c, "P04.b").exceptionEligibility = "X2"; }],
      ["P01.c owner resolved", (c) => { subIn(c, "P01.c").ownerResolvedAllowed = true; }],
      ["P06.a delegation flag", (c) => { subIn(c, "P06.a").p03DelegationEligible = true; }],
      ["P06.a delegates P03.c", (c) => { c.p03ReviewClarification.p06aNeverDelegatesP03c = false; }],
      ["personal assessment", (c) => {
        c.sharedDefaults.personalOwnerAssessmentSatisfiesPortableRule = true;
      }],
    ]);
  });

  it("rejects any weakened X1 or X2 exception contract", () => {
    const fields = ["X1", "X2"].flatMap((code) =>
      CONTRACT.exceptionContracts[code].requiredStructuredFields.map((field) => [
        `${code} without ${field}`,
        (c) => {
          const exception = c.exceptionContracts[code];
          exception.requiredStructuredFields =
            exception.requiredStructuredFields.filter((f) => f !== field);
        },
      ]));
    assertAllRejected([...fields, ...decisionMutations(["exceptionContracts"])]);
  });

  it("rejects any changed duty flag on a protected change", () => {
    assertAllRejected(CONTRACT.subObligations.flatMap((sub, i) => (
      PROTECTED_RULES.includes(sub.ruleId)
        ? decisionMutations(["subObligations", i], { booleansOnly: true })
        : []
    )));
  });

  it("rejects every changed blocking-map cell", () => {
    const { blockingMap } = CONTRACT.boundaries;
    const cells = Object.entries(blockingMap).flatMap(([id, row]) =>
      Object.entries(row).map(([column, marker]) => [
        `${id}:${column}`,
        (c) => { c.boundaries.blockingMap[id][column] = marker === "recompute" ? "block" : "recompute"; },
      ]));
    assert.equal(cells.length, 216);
    assertAllRejected([
      ...cells,
      ["conditional instead of block", (c) => { c.boundaries.blockingMap["P02.c"].B10 = "P"; }],
      ["wrong condition letter", (c) => { c.boundaries.blockingMap["P05.a"].B10 = "O"; }],
    ]);
  });

  it("rejects a broken blocking map without throwing", () => {
    assertAllRejected([
      ["missing map", (c) => { delete c.boundaries.blockingMap; }],
      ["null map", (c) => { c.boundaries.blockingMap = null; }],
      ["list map", (c) => { c.boundaries.blockingMap = []; }],
      ["missing row", (c) => { delete c.boundaries.blockingMap["G04.a"]; }],
      ["null row", (c) => { c.boundaries.blockingMap["G04.a"] = null; }],
      ["missing column", (c) => { delete c.boundaries.blockingMap["G04.a"].B07; }],
      ["unknown marker", (c) => { c.boundaries.blockingMap["G04.a"].B07 = "maybe"; }],
      ["unknown duty", (c) => {
        c.boundaries.blockingMap["Z99.a"] = { ...c.boundaries.blockingMap["G04.a"] };
      }],
    ]);
  });

  it("rejects switchable safeguards, baseline fallback, and premature custody claims", () => {
    assertAllRejected([
      ["safeguard switchable", (c) => {
        c.modesAndVersionControls.existingActiveSafeguards[0].modeSwitchable = true;
      }],
      ["coexistence as safeguard", (c) => {
        c.modesAndVersionControls.nonSafeguardCurrentBehaviors[0].isSafeguard = true;
      }],
      ["unreadable overlay fallback", (c) => {
        c.policyProvider.failClosedBehaviors.previouslyAcceptedOverlayUnreadable = "fallback_to_baseline_only";
      }],
      ["domain qualified", (c) => { c.custody.coordinationDomains[2].exclusionGuarantee = "qualified"; }],
      ["exclusive writes coexist", (c) => {
        c.custody.claimCompatibility.exclusive_write.exclusive_write = "allow";
      }],
    ]);
  });

  it("rejects every changed D05, D07, D08, or D10 decision", () => {
    assertAllRejected(["D05", "D07", "D08", "D10"].flatMap((id) =>
      decisionMutations(["refinedContracts", id])));
  });

  it("rejects reordered precedence, reopened rounds, and missing measure definitions", () => {
    const { D07, D10 } = CONTRACT.refinedContracts;
    assertAllRejected([
      ...adjacentSwaps(["refinedContracts", "D05", "selectionPrecedence"]),
      ...D07.terminalRoundStates.map((state) => [`${state} reopened`, (c) => {
        c.refinedContracts.D07.allowedTransitions[state] = ["consumed"];
      }]),
      ["consumed round released", (c) => {
        c.refinedContracts.D07.allowedTransitions.consumed.push("released");
      }],
      ...D10.measures.flatMap((measure, i) => ["countedUnit", "denominator"]
        .filter((field) => Object.hasOwn(measure, field))
        .map((field) => [`${measure.id} without ${field}`, (c) => {
          delete c.refinedContracts.D10.measures[i][field];
        }])),
    ]);
  });

  it("rejects weakened trigger classification, verification, and finding closure", () => {
    const root = ["classificationAndVerification"];
    assertAllRejected([
      ...decisionMutations(root, { booleansOnly: true }),
      ...adjacentSwaps([...root, "triggerPrecedenceOrder"]),
      ...CONTRACT.classificationAndVerification.verifiedStateRequirements.map((name, i) => [
        `verified without ${name}`,
        (c) => { c.classificationAndVerification.verifiedStateRequirements.splice(i, 1); },
      ]),
    ]);
  });

  it("rejects well-formed substitutes for every frozen scenario identity", () => {
    const substitute = (id) => createHash("sha256").update(`substitute:${id}`).digest("hex");
    assertAllRejected([
      ...CONTRACT.scenarios.map(({ id }) => [`${id} digest`, (c) => {
        scenarioIn(c, id).frozenSha256 = substitute(id);
      }]),
      ["digests exchanged", (c) => {
        const [a, b] = [scenarioIn(c, "A10"), scenarioIn(c, "A11")];
        [a.frozenSha256, b.frozenSha256] = [b.frozenSha256, a.frozenSha256];
      }],
      ["contiguous boundary shift", (c) => {
        scenarioIn(c, "A10").frozenByteLength += 1;
        scenarioIn(c, "A11").frozenByteOffset += 1;
        scenarioIn(c, "A11").frozenByteLength -= 1;
      }],
    ]);
  });

  it("rejects malformed scenarios, premature proof, and private paths", () => {
    assertAllRejected([
      ["malformed digest", (c) => { scenarioIn(c, "A11").frozenSha256 = "not-a-sha256"; }],
      ["offset gap", (c) => { scenarioIn(c, "A12").frozenByteOffset += 1; }],
      ["premature proof", (c) => { scenarioIn(c, "A13").currentHostProofStatus = "verified"; }],
      ["unknown reason", (c) => {
        scenarioIn(c, "A14").expectedDecision.primaryReasonCodes = ["P99.z:missing"];
      }],
      ["private path", (c) => {
        c.status.openReviewNotes[0].conservativeBehaviorUntilAssessed = "See /home/example/private/file.md";
      }],
    ]);
  });
});

describe("council-contract decision record shapes", () => {
  it("validates canonical reason codes", () => {
    for (const code of ["G01.a:missing", "S02.c:stale", "P01.c:unclassified"]) {
      assert.equal(validateReasonCode(code).ok, true, code);
    }
    for (const code of ["P99.a:missing", "P01.c:unknown_condition", "P01.c", "", null]) {
      assert.equal(validateReasonCode(code).ok, false, String(code));
    }
  });

  it("accepts well-formed R0, R1, and R2 records", () => {
    assertRecordValid({ tier: "R0" });
    assertRecordValid({ tier: "R1", owner: "main", target: "docs", boundary: "B01", proof: "citation" });
    assertRecordValid(durableRecord({
      objective: { outcome: "operate" },
      effect: { operation: "build_package", destination: "local_dist" },
      taskState: "held",
      obligations: [
        ownerResolved(),
        obligation("P03.a", "outstanding", { reasonCode: "P03.a:missing" }),
        obligation("P01.c", "superseded", { successorDutyId: "P01.c:v2" }),
      ],
    }));
  });

  it("rejects lightweight records that carry Council, operational, or protected work", () => {
    const direct = { tier: "R0" };
    const routing = { tier: "R1", owner: "main", target: "docs", boundary: "B01", proof: "citation" };
    assertRecordRejected(without(routing, "proof"), "R1 without proof");
    for (const base of [direct, routing]) {
      assertRecordRejected({ ...base, councilSessionId: "synthetic" }, `${base.tier} session`);
      assertRecordRejected({ ...base, objective: { outcome: "operate" } }, `${base.tier} operate`);
      assertRecordRejected({
        ...base,
        effect: { operation: "restart_service", destination: "local_host" },
      }, `${base.tier} effect`);
      for (const triggerStatus of ["possible", "established"]) {
        assertRecordRejected({
          ...base,
          obligations: [{ ...obligation("P02.a", "outstanding"), triggerStatus }],
        }, `${base.tier} protected trigger ${triggerStatus}`);
      }
    }
  });

  it("rejects an operational outcome without its named effect", () => {
    const operate = durableRecord({ objective: { outcome: "operate" } });
    assertRecordRejected(operate, "no effect");
    assertRecordRejected({ ...operate, effect: { operation: "build_package" } }, "no destination");
    assertRecordRejected({ ...operate, effect: { destination: "local_dist" } }, "no operation");
  });

  it("rejects malformed obligation collections and entries", () => {
    const duty = obligation("G01.a", "outstanding");
    assertRecordValid(durableRecord({ obligations: [duty] }));
    for (const obligations of [null, {}, "none", 0, { 0: duty, length: 1 }]) {
      assertRecordRejected(durableRecord({ obligations }), `collection ${typeof obligations}`);
    }
    for (const entry of [
      null,
      "G01.a",
      { ...duty, subObligationId: "Z99.a" },
      { ...duty, triggerStatus: "guessed" },
      without(duty, "resolution"),
      { ...duty, reasonCode: "BAD" },
    ]) {
      assertRecordRejected(durableRecord({ obligations: [duty, entry] }), "entry");
    }
  });

  it("rejects a reason code that belongs to another duty", () => {
    const withReason = (reasonCode) => durableRecord({
      obligations: [obligation("G01.a", "outstanding", { reasonCode })],
    });
    assertRecordValid(withReason("G01.a:missing"));
    assertRecordRejected(withReason("G01.b:missing"), "sibling duty");
    assertRecordRejected(withReason("P01.c:missing"), "unrelated duty");
  });

  it("limits owner resolution to S01.b with a recorded owner decision", () => {
    for (const { id } of CONTRACT.subObligations) {
      const record = durableRecord({ obligations: [ownerResolved(id)] });
      assert.equal(recordErrors(record).length === 0, id === "S01.b", id);
    }
    const unrecorded = without(ownerResolved(), "ownerDecisionRef");
    assertRecordRejected(durableRecord({ obligations: [unrecorded] }), "missing owner decision");
    for (const ownerDecisionRef of ["", "   ", null, 1, {}, []]) {
      assertRecordRejected(
        durableRecord({ obligations: [{ ...unrecorded, ownerDecisionRef }] }),
        `owner decision ${JSON.stringify(ownerDecisionRef)}`,
      );
    }
  });

  it("requires a successor of the same duty for supersession", () => {
    const superseded = (extra) => durableRecord({
      obligations: [obligation("P02.a", "superseded", extra)],
    });
    assertRecordValid(superseded({ successorDutyId: "P02.a:v2" }));
    assertRecordRejected(superseded({}), "missing successor");
    assertRecordRejected(superseded({ successorDutyId: "P02.b:v2" }), "another duty");
  });

  it("limits exceptions to P01.c and P06.a with a complete recorded decision", () => {
    const open = (ob, extra = {}) => durableRecord({ obligations: [ob], ...extra });
    for (const { id } of CONTRACT.subObligations) {
      if (["P01.c", "P06.a"].includes(id)) continue;
      // The decision is complete under both contracts, so only eligibility can reject it.
      assertRecordRejected(open(excepted(id, ["X1", "X2"])), `${id} must be ineligible`);
    }
    for (const [id, code, operationField] of [
      ["P01.c", "X1", "intendedOperation"],
      ["P06.a", "X2", "operation"],
    ]) {
      const duty = excepted(id);
      assertRecordValid(open(duty));
      assertRecordRejected(open(without(duty, "exceptionDecision")), `${id} without a decision`);
      for (const field of CONTRACT.exceptionContracts[code].requiredStructuredFields) {
        const exceptionDecision = without(duty.exceptionDecision, field);
        assertRecordRejected(open({ ...duty, exceptionDecision }), `${id} without ${field}`);
      }
      const effect = {
        operation: duty.exceptionDecision[operationField],
        destination: duty.exceptionDecision.destination,
        candidate: duty.exceptionDecision.exactCandidate,
      };
      assertRecordValid(open(duty, { effect }));
      for (const field of Object.keys(effect)) {
        assertRecordRejected(open(duty, { effect: { ...effect, [field]: "another" } }), `${id} other ${field}`);
      }
    }
  });

  it("accepts verified only when every required duty is satisfied or not applicable", () => {
    const verified = (...replacements) => finalRecord("verified", dutiesWith(...replacements));
    assertRecordValid(verified());
    assertRecordValid(verified(notApplicable("P02.c")));
    for (const gap of [
      obligation("G01.a", "outstanding"),
      obligation("G06.b", "outstanding"),
      notApplicable("G06.b"),
      ownerResolved(),
      excepted("P01.c"),
      excepted("P06.a"),
    ]) {
      assertStateRejected(verified(gap), `${gap.subObligationId} ${gap.resolution}`);
    }
    const uninspected = dutiesWith().filter((ob) => ob.subObligationId !== "G06.b");
    assertStateRejected(finalRecord("verified", uninspected), "inspection duty omitted");
    assertStateRejected(without(verified(), "result"), "result omitted");
    assertStateRejected(
      { ...verified(), execution: { deliveryState: "uncertain" } },
      "uncertain delivery",
    );
  });

  it("requires truthful qualifiers and no other gap for owner_accepted", () => {
    const accepted = (ownerAcceptedQualifiers, ...gaps) =>
      finalRecord("owner_accepted", dutiesWith(...gaps), { ownerAcceptedQualifiers });
    const cases = [
      [ownerResolved(), "with_open_findings", "with_recorded_local_exception"],
      [excepted("P01.c"), "without_independent_review", "with_open_findings"],
      [excepted("P06.a"), "with_recorded_local_exception", "with_open_findings"],
    ];
    for (const [gap, qualifier, untruthful] of cases) {
      const record = accepted([qualifier], gap);
      assertRecordValid(record);
      assertStateRejected(without(record, "ownerAcceptedQualifiers"), `${gap.subObligationId} unqualified`);
      for (const qualifiers of [null, [], ["unlisted_qualifier"], [untruthful]]) {
        assertStateRejected(
          accepted(qualifiers, gap),
          `${gap.subObligationId} qualifiers ${JSON.stringify(qualifiers)}`,
        );
      }
      assertStateRejected(without(record, "result"), `${gap.subObligationId} result omitted`);
      for (const id of ["G01.a", "G06.b"]) {
        assertStateRejected(
          accepted([qualifier], gap, obligation(id, "outstanding")),
          `${gap.subObligationId} with ${id} outstanding`,
        );
      }
    }
    assertRecordValid(accepted(cases.map(([, qualifier]) => qualifier), ...cases.map(([gap]) => gap)));
    assertRecordRejected(
      accepted(["with_open_findings"], without(ownerResolved(), "ownerDecisionRef")),
      "owner decision not recorded",
    );
  });

  it("rejects completion contradicted by an uncertain effect, delivery, or custody", () => {
    for (const record of completedRecords()) {
      const settled = {
        ...record,
        execution: [{ deliveryState: "delivered" }],
        resources: [{ claimMode: "exclusive_write", reservationState: "released" }],
      };
      assertRecordValid(settled);
      for (const [label, contradicted] of [
        ["effect", withResult(settled, { effectState: "uncertain" })],
        ["delivery", { ...settled, execution: [...settled.execution, { deliveryState: "uncertain" }] }],
        ["custody", { ...settled, resources: [...settled.resources, { reservationState: "uncertain" }] }],
        ["single custody entry", { ...settled, resources: { reservationState: "uncertain" } }],
      ]) {
        assertRecordRejected(contradicted, `${record.taskState} with uncertain ${label}`);
        assertRecordValid(inProgress(contradicted));
      }
    }
  });

  it("rejects completion contradicted by dirty attribution or inspection coverage", () => {
    for (const record of completedRecords()) {
      for (const dirtyAttribution of ["assignment", "owner_baseline"]) {
        assertRecordValid({ ...record, resources: [{ dirtyAttribution }] });
      }
      // C3.2 caps inspection at partial for these, and C3.5 needs complete inspection.
      for (const dirtyAttribution of ["mixed", "unattributed"]) {
        const contradicted = { ...record, resources: [{ dirtyAttribution: "assignment" }, { dirtyAttribution }] };
        assertRecordRejected(contradicted, `${record.taskState} with ${dirtyAttribution} work`);
        assertRecordValid(inProgress(contradicted));
      }
      const inspected = (inspectionCoverage) => ({
        ...record,
        obligations: record.obligations.map((ob) => (
          ob.subObligationId === "G06.b" ? { ...ob, inspectionCoverage } : ob
        )),
      });
      assertRecordValid(inspected("complete"));
      assertRecordValid(withResult(record, { inspectionCoverage: "complete" }));
      for (const inspectionCoverage of ["partial", "unavailable"]) {
        assertRecordRejected(inspected(inspectionCoverage), `${record.taskState} G06.b ${inspectionCoverage}`);
        const contradicted = withResult(record, { inspectionCoverage });
        assertRecordRejected(contradicted, `${record.taskState} result ${inspectionCoverage}`);
        assertRecordValid(inProgress(contradicted));
      }
    }
  });

  it("rejects unlisted custody, attribution, and inspection values in any state", () => {
    for (const field of ["claimMode", "dirtyAttribution", "reservationState"]) {
      assertRecordRejected(durableRecord({ resources: [{ [field]: "unlisted_value" }] }), field);
    }
    assertRecordRejected(
      durableRecord({ result: { inspectionCoverage: "unlisted_value" } }),
      "result inspection coverage",
    );
    assertRecordRejected(
      durableRecord({
        obligations: [obligation("G06.b", "outstanding", { inspectionCoverage: "unlisted_value" })],
      }),
      "duty inspection coverage",
    );
  });

  it("binds an exception-backed completion to the exact completed candidate", () => {
    const identity = { subject: "synthetic", contentDigest: "digest-a", governingBase: "base-a" };
    const reordered = { governingBase: "base-a", contentDigest: "digest-a", subject: "synthetic" };
    for (const [id, qualifier, operationField] of [
      ["P01.c", "without_independent_review", "intendedOperation"],
      ["P06.a", "with_recorded_local_exception", "operation"],
    ]) {
      const completed = (exactCandidate, candidateIdentity, extra = {}) => {
        const duty = excepted(id);
        duty.exceptionDecision.exactCandidate = exactCandidate;
        return withResult(finalRecord("owner_accepted", dutiesWith(duty), {
          ownerAcceptedQualifiers: [qualifier],
          ...extra,
        }), { candidateIdentity });
      };
      assertRecordValid(completed(CANDIDATE, CANDIDATE));
      assertRecordValid(completed(identity, reordered));
      assertRecordRejected(completed(CANDIDATE, "another-candidate"), `${id} other candidate`);
      assertRecordRejected(completed(identity, { ...identity, governingBase: "base-b" }), `${id} other base`);
      // An effect that agrees with the exception does not repair the result mismatch.
      const { exceptionDecision } = excepted(id);
      const effect = {
        operation: exceptionDecision[operationField],
        destination: exceptionDecision.destination,
        candidate: CANDIDATE,
      };
      assertRecordValid(completed(CANDIDATE, CANDIDATE, { effect }));
      assertRecordRejected(completed(CANDIDATE, "another-candidate", { effect }), `${id} effect present`);
    }
  });

  it("withholds the P01.c exception while its candidate has any unfavorable judgment", () => {
    const withJudgment = (entry) => durableRecord({
      obligations: [excepted("P01.c")],
      judgments: [entry],
    });
    assertRecordValid(withJudgment(judgment("approve", { responsibility: "P02.c" })));
    // C2.5 looks at the current candidate; an earlier version's verdict is not about it.
    assertRecordValid(withJudgment(
      judgment("changes-requested", { responsibility: "P02.c", subjectIdentity: "earlier-candidate" }),
    ));
    for (const verdict of UNFAVORABLE_VERDICTS) {
      assertRecordRejected(withJudgment(judgment(verdict)), `unlinked ${verdict}`);
      for (const id of ["P01.c", "P02.c", "P03.c", "P04.b", "P05.b"]) {
        assertRecordRejected(withJudgment(judgment(verdict, { responsibility: id })), `${id} ${verdict}`);
        assertRecordRejected(withJudgment(judgment(verdict, { coverage: [id] })), `${id} coverage ${verdict}`);
      }
    }
  });

  it("treats an undisposed or deferred material finding as open wherever it is recorded", () => {
    const bases = [
      ["P01.c exception", durableRecord({ obligations: [excepted("P01.c")] })],
      ["verified", finalRecord("verified", dutiesWith())],
    ];
    for (const [label, base] of bases) {
      for (const [place, record] of [
        ["judgment", (finding) => ({ ...base, judgments: [judgment("approve", { findings: [finding] })] })],
        ["result", (finding) => withResult(base, { findingsAndDispositions: [finding] })],
      ]) {
        assertRecordValid(record({ material: false }));
        assertRecordValid(record({ material: true, disposition: "accept" }));
        assertRecordRejected(record({ material: true }), `${label}: undisposed ${place} finding`);
        assertRecordRejected(
          record({ material: true, disposition: "defer" }),
          `${label}: deferred ${place} finding`,
        );
      }
    }
  });

  it("rejects verified over an unfavorable judgment, whatever the linked duty records", () => {
    const verified = (judgments, ...duties) =>
      finalRecord("verified", dutiesWith(...duties), { judgments });
    for (const id of REVIEW_DUTIES) {
      assertRecordValid(verified([judgment("approve", { responsibility: id })], notApplicable(id)));
      for (const verdict of UNFAVORABLE_VERDICTS) {
        const objection = [judgment(verdict, { responsibility: id })];
        assertRecordRejected(verified(objection), `${id} satisfied over ${verdict}`);
        assertRecordRejected(verified(objection, notApplicable(id)), `${id} not applicable over ${verdict}`);
      }
    }
    // C3.7: without any review duty the result may be qualified, but never verified.
    const unlinked = [judgment("changes-requested")];
    assertRecordRejected(verified(unlinked), "unlinked objection");
    assertRecordRejected(
      verified(unlinked, ...REVIEW_DUTIES.map(notApplicable)),
      "unlinked objection without a review duty",
    );
  });

  it("accepts only the same judge or a reassessed change as an answer to an objection", () => {
    const review = { responsibility: "P01.c" };
    const objection = judgment("changes-requested", review);
    const verified = (...judgments) => finalRecord("verified", dutiesWith(), { judgments });
    assertRecordValid(verified(
      objection,
      judgment("approve", { ...review, continuationRef: "judgment:1" }),
    ));
    assertRecordValid(verified(
      { ...objection, subjectIdentity: "earlier-candidate" },
      judgment("approve", review),
    ));
    assertRecordRejected(
      verified(objection, judgment("approve", { ...review, lineage: "judge-2" })),
      "another judge",
    );
  });

  it("limits owner routes over an objection to S01.b and a permitted local exception", () => {
    const accepted = (id, qualifiers, ...duties) => finalRecord("owner_accepted", dutiesWith(...duties), {
      ownerAcceptedQualifiers: qualifiers,
      judgments: [judgment("reject", { responsibility: id })],
    });
    assertRecordValid(accepted("S01.b", ["with_open_findings"], ownerResolved()));
    // C3.7 allows P06.a exactly what its overlay permits, recorded as an exception.
    assertRecordValid(accepted(
      "P06.a",
      ["with_recorded_local_exception", "without_independent_review"],
      excepted("P06.a"),
    ));
    for (const id of ["P01.c", "P02.c", "P03.c", "P04.b", "P05.b"]) {
      assertRecordRejected(
        accepted(id, ["with_open_findings"], ownerResolved(), notApplicable(id)),
        `${id} has no owner route`,
      );
    }
    assertRecordRejected(
      accepted("P01.c", ["without_independent_review"], excepted("P01.c")),
      "exception over an objection",
    );
  });

  it("rejects a denied verification value in every supported form", () => {
    const forms = [
      ["scalar", (value) => value],
      ["object status", (value) => ({ status: value })],
      ["object state", (value) => ({ state: value })],
      ["scalar list", (value) => [value]],
      ["object list status", (value) => [{ status: value }]],
      ["object list state", (value) => [{ state: value }]],
      ["later scalar", (value) => ["passed", value]],
      ["later object", (value) => [{ status: "passed" }, { status: value }]],
      ["mixed list", (value) => [{ status: "passed" }, value]],
    ];
    for (const record of completedRecords()) {
      for (const [form, verification] of forms) {
        assertRecordValid(withResult(record, { verification: verification("passed") }));
        for (const denied of ["failed", "not_verified", "pending_verification", "unknown", "missing", "stale"]) {
          assertRecordRejected(
            withResult(record, { verification: verification(denied) }),
            `${record.taskState} ${form} ${denied}`,
          );
        }
      }
    }
  });

  it("binds every verification entry to the completed candidate and complete inspection", () => {
    const entry = (fields) => ({ status: "passed", ...fields });
    const forms = [
      ["object", (fields) => entry(fields)],
      ["only entry", (fields) => [entry(fields)]],
      ["later entry", (fields) => [entry({ candidateIdentity: CANDIDATE }), entry(fields)]],
      ["after a scalar", (fields) => ["passed", entry(fields)]],
    ];
    for (const record of completedRecords()) {
      for (const [form, verification] of forms) {
        const completed = (fields) => withResult(record, { verification: verification(fields) });
        const label = `${record.taskState} ${form}`;
        assertRecordValid(completed({ candidateIdentity: CANDIDATE, inspectionCoverage: "complete" }));
        assertRecordRejected(completed({ candidateIdentity: "another-candidate" }), `${label} other candidate`);
        assertRecordRejected(completed({ inspectionCoverage: "partial" }), `${label} partial inspection`);
      }
    }
  });

  it("rejects unsupported verification list shapes", () => {
    for (const record of completedRecords()) {
      assertRecordValid(withResult(record, { verification: ["passed", { status: "passed" }] }));
      for (const verification of [[], [""], [null], [1], [true], [["passed"]], ["passed", null]]) {
        assertRecordRejected(
          withResult(record, { verification }),
          `${record.taskState} ${JSON.stringify(verification)}`,
        );
      }
    }
  });

  it("requires dismissal before a triggered protected duty can be not applicable", () => {
    const protectedDuties = CONTRACT.subObligations
      .filter((sub) => [...PROTECTED_RULES, "P06"].includes(sub.ruleId))
      .map((sub) => sub.id);
    assert.ok(protectedDuties.includes("P01.a") && protectedDuties.includes("P06.a"));
    for (const record of completedRecords()) {
      const withDuty = (id, triggerStatus, resolution) => ({
        ...record,
        obligations: record.obligations.map((ob) => (
          ob.subObligationId === id ? { ...ob, triggerStatus, resolution } : ob
        )),
      });
      for (const id of protectedDuties) {
        for (const triggerStatus of ["dismissed", "none_observed"]) {
          assertRecordValid(withDuty(id, triggerStatus, "not_applicable"));
        }
        for (const triggerStatus of ["established", "possible"]) {
          // The trigger itself is compatible with completion once the duty is met.
          assertRecordValid(withDuty(id, triggerStatus, "satisfied"));
          assertRecordRejected(
            withDuty(id, triggerStatus, "not_applicable"),
            `${record.taskState} ${id} ${triggerStatus} but not applicable`,
          );
        }
        // C3.3: resolving a duty does not clear an uninspected trigger.
        assertRecordRejected(
          withDuty(id, "unknown", "satisfied"),
          `${record.taskState} ${id} uninspected`,
        );
      }
    }
  });

  it("accepts a triggered P03.c as not applicable only through an exact delegation link", () => {
    const verified = (...duties) => finalRecord("verified", dutiesWith(...duties));
    for (const id of ["P01.c", "P02.c", "P04.b"]) {
      const link = delegatedP03c(`${id}:v1`);
      assertRecordValid(verified(link, delegate(id)));
      assertRecordValid(verified({ ...link, triggerStatus: "possible" }, delegate(id)));
      // While work is open, an unmet delegate still decides the consequence.
      assertRecordValid(durableRecord({ obligations: [link, delegate(id, { resolution: "outstanding" })] }));
      assertRecordRejected(verified({ ...link, triggerStatus: "unknown" }, delegate(id)), `${id} uninspected`);
      assertRecordRejected(verified(without(link, "delegation"), delegate(id)), `${id} recorded but unlinked`);

      for (const field of Object.keys(DELEGATION_BINDING)) {
        const label = `${id} ${field}`;
        const unbound = { ...link, delegation: without(link.delegation, field) };
        assertRecordRejected(verified(unbound, delegate(id)), `${label} missing from the link`);
        assertRecordRejected(verified(link, without(delegate(id), field)), `${label} missing from the duty`);
        assertRecordRejected(verified(link, delegate(id, { [field]: "different" })), `${label} differs`);
        for (const empty of ["", "  ", null]) {
          assertRecordRejected(
            verified(delegatedP03c(`${id}:v1`, { [field]: empty }), delegate(id, { [field]: empty })),
            `${label} empty on both sides`,
          );
        }
      }
    }
  });

  it("rejects a malformed or dangling P03.c delegation", () => {
    const verified = (...duties) => finalRecord("verified", dutiesWith(...duties));
    const link = delegatedP03c("P01.c:v1");
    assertRecordValid(verified(link, delegate("P01.c")));
    for (const delegation of [null, "P01.c:v1", [], {}, [link.delegation], without(link.delegation, "dutyId")]) {
      assertRecordRejected(verified({ ...link, delegation }, delegate("P01.c")), "malformed link");
    }
    assertRecordRejected(verified(delegatedP03c("P01.c:v2"), delegate("P01.c")), "no such duty");
    assertRecordRejected(verified(link, without(delegate("P01.c"), "dutyId")), "unidentified duty");
  });

  it("rejects P03.c delegation to an ineligible or inactive duty", () => {
    const verified = (...duties) => finalRecord("verified", dutiesWith(...duties));
    for (const id of ["P06.a", "P05.b", "P01.a", "P02.b", "P03.b", "P04.a", "G05.b", "S01.b"]) {
      assertRecordValid(verified(delegate(id)));
      assertRecordRejected(verified(delegatedP03c(`${id}:v1`), delegate(id)), `${id} is ineligible`);
    }
    assertRecordRejected(
      verified(
        delegatedP03c("P01.c:v1"),
        delegate("P01.c", { resolution: "not_applicable", triggerStatus: "none_observed" }),
      ),
      "duty that does not apply",
    );
    // A superseded duty decides nothing; the link must name its live successor.
    const superseded = delegate("P01.c", { resolution: "superseded", successorDutyId: "P01.c:v2" });
    const successor = delegate("P01.c", { dutyId: "P01.c:v2" });
    const replaced = (dutyId) => finalRecord("verified", [
      ...dutiesWith(delegatedP03c(dutyId), superseded),
      successor,
    ]);
    assertRecordValid(replaced("P01.c:v2"));
    assertRecordRejected(replaced("P01.c:v1"), "superseded duty");
  });

  it("does not release P03.c from an assessment, or another duty through a delegation", () => {
    const triggered = obligation("P03.c", "not_applicable");
    for (const consequence of ["low", "medium"]) {
      const assessed = (duty) => finalRecord("verified", dutiesWith(duty), { assessment: { consequence } });
      assertRecordValid(assessed(notApplicable("P03.c")));
      assertRecordValid(assessed({ ...triggered, triggerStatus: "dismissed" }));
      assertRecordRejected(assessed(triggered), `task-wide ${consequence} assessment`);
    }
    const { delegation } = delegatedP03c("P01.c:v1");
    for (const id of ["P02.c", "P03.a", "P03.b", "P04.b", "P06.a"]) {
      assertRecordRejected(
        finalRecord("verified", dutiesWith(obligation(id, "not_applicable", { delegation }), delegate("P01.c"))),
        `${id} cannot delegate`,
      );
    }
  });

  it("holds P03.c delegation to the completed candidate, effect, and a blocking boundary", () => {
    const bound = (binding, extra = {}) => finalRecord(
      "verified",
      dutiesWith(delegatedP03c("P01.c:v1", binding), delegate("P01.c", binding)),
      extra,
    );
    const { operation, destination } = DELEGATION_BINDING;
    const effect = { operation, destination, candidate: CANDIDATE };
    assertRecordValid(bound({}, { effect }));
    // Both sides agree in each case, but on something other than this exposure.
    assertRecordRejected(bound({ candidate: "another-candidate" }), "another candidate");
    assertRecordRejected(bound({ operation: "another-operation" }, { effect }), "another operation");
    assertRecordRejected(bound({ destination: "another-destination" }, { effect }), "another destination");
    // C4.2: P01.c is only recomputed at submission, so it cannot block there.
    assert.equal(getBlockingMarker("P01.c", "B08"), "recompute");
    assertRecordRejected(bound({ boundary: "B08" }), "non-blocking boundary");
    assertRecordRejected(bound({ boundary: "B99" }), "unknown boundary");
  });

  it("accepts a P01.c exception as the delegate only for the same operation and destination", () => {
    const accepted = (decision) => {
      const duty = excepted("P01.c");
      const { operation, destination } = DELEGATION_BINDING;
      Object.assign(duty.exceptionDecision, { intendedOperation: operation, destination }, decision);
      return finalRecord("owner_accepted", dutiesWith(
        delegatedP03c("P01.c:v1"),
        { ...duty, dutyId: "P01.c:v1", ...DELEGATION_BINDING },
      ), { ownerAcceptedQualifiers: ["without_independent_review"] });
    };
    assertRecordValid(accepted({}));
    assertRecordRejected(accepted({ intendedOperation: "another-operation" }), "another operation");
    assertRecordRejected(accepted({ destination: "another-destination" }), "another destination");
  });
});

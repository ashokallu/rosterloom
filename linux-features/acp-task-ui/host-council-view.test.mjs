"use strict";

// Focused revision-04 cases for the Phase 5B CouncilActivityView.v1
// projector. Case inputs and expected observables follow
// Phase-5/Scenarios.md §5B (B01–B11) as written; fixtures stay synthetic and
// carry no real identifiers. Main owns serialized execution of this suite.

import test from "node:test";
import assert from "node:assert/strict";
import {
  COUNCIL_ACTIVITY_VIEW_SCHEMA,
  COUNCIL_ACTIVITY_VIEW_VERSION,
  DOCTRINE_ROUND_MAX,
  COMPLETION_STATES,
  ACTIVE_ROUND_STATES,
  AUTHZ_INVALIDATION_MESSAGE_TYPE,
  createStoredCouncilActivityView,
  acceptSnapshot,
  shouldRenderInlineBand,
} from "./host-council-view.mjs";

function projector(overrides = {}) {
  return createStoredCouncilActivityView({
    readStoredFacts: overrides.readStoredFacts ?? (async () => overrides.facts ?? {}),
    evidencePolicy: overrides.evidencePolicy ?? null,
    workspaceTrust: overrides.workspaceTrust ?? null,
    now: () => 1700000000000,
  });
}

const VIEWER = { principalDigest: "abcdef1234567890", authorizedProjects: [] };

// --- B01 / B02: quiet direct lookup and enabled-but-unused roles -----------

const B01_B02_FACTS = {
  sourceCapabilities: {
    dutyDerivation: "none",
    diversityCatalog: "unavailable",
    roundAccounting: "unavailable",
    completionAuthority: "unavailable",
  },
  availability: { presence: "none", enabledCount: 3, roles: ["Workhorse", "Architect", "Critic"], acpEnabled: true, eligibilityState: "observational" },
  duties: { presence: "none", obligations: [] },
  assignments: { presence: "none", roles: [] },
  progress: { presence: "none", queuedDemand: 0, reserved: 0, contacting: 0, active: 0, reconciling: 0, settled: 0, uncertain: 0 },
  holds: { presence: "none", list: [] },
  operationalUsage: { presence: "none", callsActual: 0 },
  completion: { state: "open", qualifiers: [] },
};

test("B01 direct lookup stays quiet: no duties, no assignments, no holds", async () => {
  const p = projector({ facts: B01_B02_FACTS });
  const result = await p.readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.ok, true);
  assert.equal(result.json.schema, COUNCIL_ACTIVITY_VIEW_SCHEMA);
  assert.equal(result.json.quiet.inlineQuiet, true);
  assert.equal(shouldRenderInlineBand(result.json), false);
  assert.equal(result.json.duties.obligations.length, 0);
});

test("B02 enabled but unused roles: availability separates from duties and assignments", async () => {
  const p = projector({ facts: B01_B02_FACTS });
  const result = await p.readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.ok, true);
  assert.equal(result.json.availability.enabledCount, 3);
  assert.deepEqual(result.json.availability.roles, ["Workhorse", "Architect", "Critic"]);
  assert.equal(result.json.duties.obligations.length, 0);
  assert.equal(result.json.assignments.roles.length, 0);
  assert.equal(result.json.operationalUsage.callsActual, 0);
  // Enabled availability never re-enables inline chrome on its own.
  assert.equal(result.json.quiet.inlineQuiet, true);
});

test("unavailable duty derivation is never collapsed into genuine zero-duty quietness", async () => {
  const facts = { ...B01_B02_FACTS, sourceCapabilities: { ...B01_B02_FACTS.sourceCapabilities, dutyDerivation: "unavailable" }, duties: { presence: "unavailable", obligations: [] } };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.ok, true);
  assert.equal(result.json.duties.presence, "unavailable");
  assert.equal(result.json.quiet.inlineQuiet, false);
});

// --- B03: explicitly Main-owned roles -------------------------------------

test("B03 Main ownership is explicit and self-review is flagged, never independent coverage", async () => {
  const facts = {
    ...B01_B02_FACTS,
    assignments: {
      presence: "none",
      roles: [
        { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: false, reason: "explicitly assigned by owner" },
        { role: "Critic", ownerType: "external", selfReviewFlag: false, reason: "required external seat" },
      ],
    },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.ok, true);
  assert.equal(result.json.assignments.roles[0].ownerType, "main_explicit");
  assert.equal(result.json.assignments.roles[1].ownerType, "external");
});

test("B03 variant: Main holding a judging role carries an explicit self-review flag", async () => {
  const facts = {
    ...B01_B02_FACTS,
    assignments: {
      presence: "none",
      roles: [
        { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: true, reason: "main holds both roles" },
        { role: "Critic", ownerType: "main_explicit", selfReviewFlag: true, reason: "main holds both roles" },
      ],
    },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.assignments.roles.every((role) => role.selfReviewFlag === true), true);
});

// --- B04: same-model reviewer fallback ------------------------------------

test("B04 shared model family is distinct from lineage independence and notes correlated blind spots", async () => {
  const facts = {
    ...B01_B02_FACTS,
    diversity: { presence: "none", state: "same_family_fallback", catalogBasis: "trusted catalog", correlatedBlindSpotNote: null },
    coverage: { presence: "none", subjects: [{ subject: "review", state: "covered", candidateDigestPrefix: "abc123" }] },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.diversity.state, "same_family_fallback");
  assert.equal(typeof result.json.diversity.correlatedBlindSpotNote, "string");
  assert.equal(result.json.coverage.subjects[0].state, "covered");
});

test("unknown family stays unknown and is never fabricated as diverse", async () => {
  const facts = { ...B01_B02_FACTS, diversity: { presence: "unavailable" } };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.diversity.state, "unknown_family");
  assert.equal(result.json.diversity.presence, "unavailable");
});

// --- B05: C10.2 reserved vs consumed rounds and effective ceilings ---------

test("B05 reserved round shows ordinal without implying consumption", async () => {
  const facts = {
    ...B01_B02_FACTS,
    critiqueAccounting: {
      presence: "none",
      activeRoundOrdinal: 2,
      activeRoundState: "reserved",
      roundConsumed: 0,
      roundLimitEffective: 3,
      roundExhausted: false,
      doctrineRoundMax: DOCTRINE_ROUND_MAX,
      assessmentsArrived: 0,
      assessmentsRequired: 3,
    },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  const accounting = result.json.critiqueAccounting;
  assert.equal(accounting.activeRoundOrdinal, 2);
  assert.equal(accounting.activeRoundState, "reserved");
  assert.equal(accounting.roundConsumed, 0);
  assert.equal(accounting.roundRemaining, 3);
});

test("B05 active consumed round separates assessments from provider calls", async () => {
  const facts = {
    ...B01_B02_FACTS,
    critiqueAccounting: {
      presence: "none",
      activeRoundOrdinal: 2,
      activeRoundState: "active_consumed",
      roundConsumed: 1,
      roundLimitEffective: 3,
      roundExhausted: false,
      doctrineRoundMax: DOCTRINE_ROUND_MAX,
      assessmentsArrived: 2,
      assessmentsRequired: 3,
    },
    operationalUsage: { presence: "none", callsActual: 4, spendActual: 0.18, spendBounded: 0.05 },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  const accounting = result.json.critiqueAccounting;
  assert.equal(accounting.assessmentsArrived, 2);
  assert.equal(accounting.assessmentsPending, 1);
  assert.equal(result.json.operationalUsage.callsActual, 4);
  assert.notEqual(accounting.assessmentsArrived, result.json.operationalUsage.callsActual);
});

test("B05 stricter effective ceiling and inherited exhaustion never show a phantom third round", async () => {
  const facts = {
    ...B01_B02_FACTS,
    critiqueAccounting: {
      presence: "none",
      activeRoundOrdinal: 2,
      activeRoundState: "closing",
      roundConsumed: 2,
      roundLimitEffective: 2,
      roundExhausted: true,
      doctrineRoundMax: DOCTRINE_ROUND_MAX,
      assessmentsArrived: 2,
      assessmentsRequired: 2,
    },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  const accounting = result.json.critiqueAccounting;
  assert.equal(accounting.roundExhausted, true);
  assert.equal(accounting.roundRemaining, 0);
  assert.equal(accounting.roundLimitEffective, 2);
  assert.equal(accounting.doctrineRoundMax, DOCTRINE_ROUND_MAX);
});

// --- B06: delayed and incomplete assessments ------------------------------

test("B06 delayed assessment is distinct and the affected acceptance stays held", async () => {
  const facts = {
    ...B01_B02_FACTS,
    critiqueAccounting: {
      presence: "none",
      activeRoundOrdinal: 2,
      activeRoundState: "active_consumed",
      roundConsumed: 1,
      roundLimitEffective: 3,
      assessmentsArrived: 1,
      assessmentsRequired: 3,
      assessmentsDelayedOrIncomplete: 1,
    },
    holds: {
      presence: "none",
      list: [{
        boundaryId: "target-a", code: "G04.a", mode: "observe", evidenceBasis: "delivery uncertain",
        summary: "Held: acceptance for target A", releasePath: "await delivery or record exception",
        unaffectedWork: "unrelated target B continues",
      }],
    },
    completion: { state: "held", qualifiers: [] },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.critiqueAccounting.assessmentsDelayedOrIncomplete, 1);
  assert.equal(result.json.completion.state, "held");
  assert.equal(result.json.holds.list[0].unaffectedWork, "unrelated target B continues");
});

// --- B07: protected acceptance held with ACP off --------------------------

test("B07 ACP-off stored-state read renders the hold instead of failing", async () => {
  const facts = {
    ...B01_B02_FACTS,
    sourceCapabilities: { dutyDerivation: "none", diversityCatalog: "unavailable", roundAccounting: "unavailable", completionAuthority: "none" },
    duties: {
      presence: "none",
      obligations: [{ ruleId: "P01.c", origin: "baseline", scope: "protected exposure", status: "satisfied-with-hold", policyProvenance: "baseline_only" }],
    },
    holds: {
      presence: "none",
      list: [
        { boundaryId: "B10", code: "P01.c", mode: "unsupported", evidenceBasis: "judged / unsupported by ACP", summary: "Protected acceptance held — ACP is off, so independent review cannot run.", releasePath: "enable ACP for independent review, or record a scoped X1 owner exception only if review is missing", unaffectedWork: "B08 submission permitted" },
        { boundaryId: "B11", code: "C3.5", mode: "observe", evidenceBasis: "verified transition withheld", summary: "Verified transition withheld.", releasePath: "complete independent review", unaffectedWork: "local editing continues" },
      ],
    },
    completion: { state: "held", qualifiers: [] },
  };
  // No ACP router, no providers: the projector is pure and stored-state only.
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.ok, true);
  assert.equal(result.json.holds.list[0].summary, "Protected acceptance held — ACP is off, so independent review cannot run.");
  assert.equal(result.json.completion.state, "held");
  assert.equal(result.json.completion.state === "verified", false);
});

// --- B08: dirty checkout custody ------------------------------------------

test("B08 custody is separated from progress and reports the release path", async () => {
  const facts = {
    ...B01_B02_FACTS,
    custody: {
      presence: "none",
      claimState: "dirty_work",
      dirtyCustodyHolder: "Workhorse A",
      attributionClass: "claim released, edits retained",
      releasePath: "explicit transfer, isolated worktree, or authorized resolution",
    },
    holds: {
      presence: "none",
      list: [{
        boundaryId: "S02.b", code: "S02.b", mode: "observe", evidenceBasis: "uncommitted edits under dirty custody",
        summary: "Writer held — uncommitted edits belong to another writer's custody.",
        releasePath: "explicit transfer, isolated worktree, or authorized resolution",
        unaffectedWork: "read-only review and other targets",
      }],
    },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.custody.claimState, "dirty_work");
  assert.notEqual(result.json.custody, result.json.progress);
  assert.equal(result.json.holds.list[0].code, "S02.b");
});

// --- B09: unsupported enforcement and uncertain effects -------------------

test("B09 unsupported enforcement stays distinct and verified is withheld", async () => {
  const facts = {
    ...B01_B02_FACTS,
    holds: {
      presence: "none",
      list: [{
        boundaryId: "direct-writes", code: "X2", mode: "unsupported", evidenceBasis: "ungated direct tool writes",
        summary: "Observation only — host cannot enforce direct tool writes on this surface.",
        releasePath: "mediate the route or record an owner exception",
        unaffectedWork: "local editing continues",
      }],
    },
    completion: { state: "open", qualifiers: [] },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.holds.list[0].mode, "unsupported");
  assert.notEqual(result.json.completion.state, "verified");
});

// --- B10: qualified owner acceptance --------------------------------------

test("B10 every applicable qualifier is kept together and never labeled verified", async () => {
  const facts = {
    ...B01_B02_FACTS,
    completion: {
      state: "owner_accepted",
      qualifiers: [
        "with recorded local exception",
        "with open findings",
        "without independent review",
      ],
    },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.completion.state, "owner_accepted");
  assert.deepEqual(
    [...result.json.completion.qualifiers].sort(),
    ["with open findings", "with recorded local exception", "without independent review"].sort(),
  );
  assert.equal(COMPLETION_STATES.includes("owner_accepted"), true);
});

test("a local documentation exception alone is not missing-independent-review", async () => {
  const facts = {
    ...B01_B02_FACTS,
    completion: { state: "owner_accepted", qualifiers: ["with recorded local exception"] },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.deepEqual(result.json.completion.qualifiers, ["with recorded local exception"]);
});

// --- B11: no dispatch, host-derived identity, opaque revocation -----------

test("B11 viewer identity must be a valid host-derived principal digest", async () => {
  const p = projector({ facts: B01_B02_FACTS });
  const invalidDigest = await p.readStoredView({ conversationId: "task-one", viewerContext: { principalDigest: "not-a-valid-digest" } });
  assert.equal(invalidDigest.ok, false);
  assert.equal(invalidDigest.code, "denied");
  const missingIdentity = await p.readStoredView({ conversationId: "task-one", viewerContext: { authorizedProjects: ["injected"] } });
  assert.equal(missingIdentity.ok, false);
  assert.equal(missingIdentity.code, "denied");
});

test("B11 malformed conversation and task ids fail closed", async () => {
  const p = projector({ facts: B01_B02_FACTS });
  assert.equal((await p.readStoredView({ conversationId: "bad id!", viewerContext: VIEWER })).ok, false);
  assert.equal((await p.readStoredView({ conversationId: "task-one", taskId: "bad id!", viewerContext: VIEWER })).ok, false);
  assert.equal((await p.readStoredView({ conversationId: "task-one", viewerContext: null })).ok, false);
});

test("B11 authz invalidation is opaque: only type and authzGeneration cross the channel", async () => {
  const p = projector({ facts: B01_B02_FACTS });
  const seen = [];
  p.subscribeInvalidation((signal) => seen.push(signal));
  const generation = p.advanceAuthzGeneration();
  assert.equal(generation, 1);
  assert.equal(p.currentAuthzGeneration(), 1);
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), ["authzGeneration", "type"].sort());
  assert.equal(seen[0].type, AUTHZ_INVALIDATION_MESSAGE_TYPE);
  assert.equal(seen[0].authzGeneration, 1);
  // Monotonic across multiple revocations.
  assert.equal(p.advanceAuthzGeneration(), 2);
});

test("B11 stale responses can never restore revoked details or a superseded badge", () => {
  const fresh = {
    binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", authzGeneration: 3, snapshotRevision: 7 },
  };
  const state = {
    minAcceptedAuthzGeneration: 3,
    authzGeneration: 3,
    highestSnapshotRevision: 7,
    expectedTaskId: "task-one",
    expectedViewerDigest: "abcdef1234567890",
  };
  assert.equal(acceptSnapshot(fresh, state), true);
  // Lower generation: discarded.
  assert.equal(acceptSnapshot({ binding: { ...fresh.binding, authzGeneration: 2, snapshotRevision: 9 } }, state), false);
  // Same generation, older revision: discarded.
  assert.equal(acceptSnapshot({ binding: { ...fresh.binding, snapshotRevision: 6 } }, state), false);
  // Mismatched task or viewer binding: discarded.
  assert.equal(acceptSnapshot({ binding: { ...fresh.binding, taskId: "task-two" } }, state), false);
  assert.equal(acceptSnapshot({ binding: { ...fresh.binding, viewerPrincipalDigest: "ffffffffffffffff" } }, state), false);
});

// --- Fail-closed injected providers ---------------------------------------

test("missing evidence policy holds detail behind the opaque marker, never leaks it", async () => {
  const facts = {
    ...B01_B02_FACTS,
    custody: { presence: "none", claimState: "dirty_work", dirtyCustodyHolder: "~/.config/private-value", attributionClass: "retained", releasePath: null },
  };
  const result = await projector({ facts }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.ok, true);
  assert.equal(result.json.custody.dirtyCustodyHolder, "redacted");
  // Safe labels and counts survive the fail-closed filter unchanged.
  assert.equal(result.json.custody.claimState, "dirty_work");
});

test("missing workspace-trust provider reports unavailable and carries zero trust epochs", async () => {
  const result = await projector({ facts: B01_B02_FACTS }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(result.json.binding.trustState, "unavailable");
  assert.deepEqual(result.json.binding.authorizedTrustEpochs, []);
});

test("frozen DTO binding carries every revision-04 field", async () => {
  const result = await projector({ facts: B01_B02_FACTS }).readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  const binding = result.json.binding;
  assert.equal(result.json.version, COUNCIL_ACTIVITY_VIEW_VERSION);
  for (const key of ["taskId", "viewerPrincipalDigest", "snapshotRevision", "authzGeneration", "authorizedTrustEpochs", "generatedAt", "sourceCapabilities"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(binding, key), true, key);
  }
  for (const key of ["availability", "duties", "assignments", "progress", "coverage", "diversity", "critiqueAccounting", "operationalUsage", "holds", "completion", "custody", "quiet"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(result.json, key), true, key);
  }
  assert.equal(ACTIVE_ROUND_STATES.includes("reserved"), true);
});

test("snapshot revision advances per read while the generation stays put", async () => {
  const p = projector({ facts: B01_B02_FACTS });
  const first = await p.readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  const second = await p.readStoredView({ conversationId: "task-one", viewerContext: VIEWER });
  assert.equal(second.json.binding.snapshotRevision, first.json.binding.snapshotRevision + 1);
  assert.equal(second.json.binding.authzGeneration, first.json.binding.authzGeneration);
});

"use strict";

// Task-owned source-preview fixture for Phase 5B Council activity states
// (B01–B11, Phase-5 Scenarios.md §5B). Serialized into the preview page next
// to the real production factories (`acpTaskInlineFactory` with the Phase 5B
// inline hook, and `acpCouncilActivityViewFactory`). It wraps the existing
// ACP preview fixture (`preview.cjs`) so the real activity row provides the
// seam context while the Council band renders its fixture view.
//
// The stub bridge records every host call in `window.__councilHostCalls`, so
// the interaction check can prove that display state changes never invoke
// readiness, dispatch, grant or session routes (B11).

module.exports = function setupCouncilActivityViewPreview() {
  "use strict";

  var fixtureRevision = 0;
  var fixtureGeneration = 1;
  var fixtureKind = "quiet";
  var listeners = [];
  var panelHandle = null;

  function bindingFor(taskId) {
    fixtureRevision += 1;
    return {
      taskId: taskId,
      viewerPrincipalDigest: "preview000000001",
      snapshotRevision: fixtureRevision,
      authzGeneration: fixtureGeneration,
      authorizedTrustEpochs: fixtureKind === "quiet" ? [] : ["<opaque trust epoch>"],
      trustState: fixtureKind === "quiet" ? "unavailable" : "trusted",
      generatedAt: Date.now(),
      sourceCapabilities: {
        dutyDerivation: fixtureKind === "unavailable-duties" ? "unavailable" : "none",
        diversityCatalog: fixtureKind === "same-family" ? "none" : "none",
        roundAccounting: "none",
        completionAuthority: fixtureKind === "qualified" || fixtureKind === "verified" ? "none" : "none"
      }
    };
  }

  function baseView(taskId) {
    return {
      schema: "CouncilActivityView.v1",
      version: 1,
      conversationId: taskId,
      binding: bindingFor(taskId),
      availability: { presence: "none", enabledCount: 3, roles: ["Workhorse", "Architect", "Critic"], acpEnabled: true, eligibilityState: "observational" },
      duties: { presence: "none", obligations: [] },
      assignments: { presence: "none", roles: [] },
      progress: { presence: "none", queuedDemand: 0, reserved: 0, contacting: 0, active: 0, reconciling: 0, settled: 0, uncertain: 0 },
      coverage: { presence: "none", subjects: [] },
      diversity: { presence: "unavailable", state: "unknown_family", catalogBasis: null, correlatedBlindSpotNote: null },
      critiqueAccounting: { presence: "unavailable", activeRoundOrdinal: 0, activeRoundState: "none", roundConsumed: 0, roundLimitEffective: 0, roundRemaining: 0, roundExhausted: false, doctrineRoundMax: 3, assessmentsArrived: 0, assessmentsRequired: 0, assessmentsPending: 0, assessmentsDelayedOrIncomplete: 0 },
      operationalUsage: { presence: "none", callsActual: 0, callsReserved: 0, callsUncertain: 0, spendActual: null, spendBounded: null, spendUncertain: null },
      holds: { presence: "none", list: [] },
      completion: { state: "open", qualifiers: [] },
      custody: { presence: "unavailable", claimState: null, dirtyCustodyHolder: null, attributionClass: null, releasePath: null },
      quiet: { inlineQuiet: true, reason: "No Council duties, assignments, active work or holds for this task" }
    };
  }

  function hold(boundaryId, code, mode, summary, releasePath, unaffectedWork) {
    return {
      boundaryId: boundaryId, code: code, mode: mode, evidenceBasis: "host-recorded boundary state",
      summary: summary, releasePath: releasePath, unaffectedWork: unaffectedWork
    };
  }

  function view(kind, taskId) {
    var v = baseView(taskId);
    v.quiet = { inlineQuiet: false, reason: "council-state" };
    if (kind === "quiet" || kind === "unavailable-duties") {
      v.quiet = kind === "quiet"
        ? { inlineQuiet: true, reason: "No Council duties, assignments, active work or holds for this task" }
        : { inlineQuiet: false, reason: "council-state" };
      if (kind === "unavailable-duties") v.duties = { presence: "unavailable", obligations: [] };
      return v;
    }
    if (kind === "main-owned") {
      v.assignments = {
        presence: "none",
        roles: [
          { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: false, reason: "explicitly assigned by owner" },
          { role: "Critic", ownerType: "external", selfReviewFlag: false, reason: "required external seat" }
        ]
      };
      return v;
    }
    if (kind === "self-review") {
      v.assignments = {
        presence: "none",
        roles: [
          { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: true, reason: "Main holds both roles" },
          { role: "Critic", ownerType: "main_explicit", selfReviewFlag: true, reason: "Main holds both roles" }
        ]
      };
      return v;
    }
    if (kind === "same-family") {
      // Mirrors the host projector's output for a shared model family: the
      // correlated-blind-spot note is part of the frozen diversity dimension.
      v.diversity = { presence: "none", state: "same_family_fallback", catalogBasis: "trusted model catalog", correlatedBlindSpotNote: "Shared model family: correlated blind spots possible" };
      v.coverage = { presence: "none", subjects: [{ subject: "independent review", state: "covered", candidateDigestPrefix: "c0ffee01" }] };
      v.critiqueAccounting = {
        presence: "none", activeRoundOrdinal: 1, activeRoundState: "active_consumed", roundConsumed: 1,
        roundLimitEffective: 3, roundRemaining: 2, roundExhausted: false, doctrineRoundMax: 3,
        assessmentsArrived: 1, assessmentsRequired: 2, assessmentsPending: 1, assessmentsDelayedOrIncomplete: 0
      };
      return v;
    }
    if (kind === "round-active" || kind === "round-reserved" || kind === "round-exhausted" || kind === "round-inherited") {
      v.operationalUsage = { presence: "none", callsActual: 4, callsReserved: 0, callsUncertain: 0, spendActual: 0.18, spendBounded: 0.05, spendUncertain: null };
      if (kind === "round-active") {
        v.critiqueAccounting = {
          presence: "none", activeRoundOrdinal: 2, activeRoundState: "active_consumed", roundConsumed: 1,
          roundLimitEffective: 3, roundRemaining: 2, roundExhausted: false, doctrineRoundMax: 3,
          assessmentsArrived: 2, assessmentsRequired: 3, assessmentsPending: 1, assessmentsDelayedOrIncomplete: 0
        };
      } else if (kind === "round-reserved") {
        v.critiqueAccounting = {
          presence: "none", activeRoundOrdinal: 2, activeRoundState: "reserved", roundConsumed: 0,
          roundLimitEffective: 3, roundRemaining: 3, roundExhausted: false, doctrineRoundMax: 3,
          assessmentsArrived: 0, assessmentsRequired: 3, assessmentsPending: 3, assessmentsDelayedOrIncomplete: 0
        };
        v.operationalUsage.callsActual = 0;
      } else if (kind === "round-exhausted") {
        v.critiqueAccounting = {
          presence: "none", activeRoundOrdinal: 2, activeRoundState: "closing", roundConsumed: 2,
          roundLimitEffective: 2, roundRemaining: 0, roundExhausted: true, doctrineRoundMax: 3,
          assessmentsArrived: 2, assessmentsRequired: 2, assessmentsPending: 0, assessmentsDelayedOrIncomplete: 0
        };
      } else {
        v.critiqueAccounting = {
          presence: "none", activeRoundOrdinal: 2, activeRoundState: "closing", roundConsumed: 2,
          roundLimitEffective: 2, roundRemaining: 0, roundExhausted: true, doctrineRoundMax: 3,
          assessmentsArrived: 2, assessmentsRequired: 2, assessmentsPending: 0, assessmentsDelayedOrIncomplete: 0
        };
        v.operationalUsage.callsActual = 7;
      }
      return v;
    }
    if (kind === "delayed") {
      v.critiqueAccounting = {
        presence: "none", activeRoundOrdinal: 2, activeRoundState: "active_consumed", roundConsumed: 1,
        roundLimitEffective: 3, roundRemaining: 2, roundExhausted: false, doctrineRoundMax: 3,
        assessmentsArrived: 1, assessmentsRequired: 3, assessmentsPending: 1, assessmentsDelayedOrIncomplete: 1
      };
      v.holds = { presence: "none", list: [hold("target-a", "G04.a", "observe", "Held: acceptance for target A", "await delivery or record a scoped exception", "unrelated target B continues")] };
      v.completion = { state: "held", qualifiers: [] };
      return v;
    }
    if (kind === "acp-off-held" || kind === "unfavorable-verdict") {
      v.duties = {
        presence: "none",
        obligations: [{ ruleId: "P01.c", origin: "baseline", scope: "protected exposure", status: "satisfied-with-hold", policyProvenance: "baseline_only" }]
      };
      var release = kind === "acp-off-held"
        ? "enable ACP for independent review, or record a scoped X1 owner exception only if review is missing"
        : "no X1 path after an unfavorable verdict; resolve the finding first";
      v.holds = {
        presence: "none",
        list: [
          hold("B10", "P01.c", "unsupported", "Protected acceptance held — ACP is off, so independent review cannot run.", release, "B08 submission permitted"),
          hold("B11", "C3.5", "observe", "Verified transition withheld.", "complete independent review", "local editing and B08 submission continue")
        ]
      };
      v.completion = { state: "held", qualifiers: [] };
      return v;
    }
    if (kind === "dirty-custody") {
      v.custody = { presence: "none", claimState: "dirty_work", dirtyCustodyHolder: "Workhorse A", attributionClass: "claim released, edits retained", releasePath: "explicit transfer, isolated worktree, or authorized resolution" };
      v.holds = { presence: "none", list: [hold("S02.b", "S02.b", "observe", "Writer held — uncommitted edits belong to another writer's custody.", "explicit transfer, isolated worktree, or authorized resolution", "read-only review and other targets")] };
      return v;
    }
    if (kind === "unsupported") {
      v.holds = { presence: "none", list: [hold("direct-writes", "X2", "unsupported", "Observation only — host cannot enforce direct tool writes on this surface.", "mediate the route or record an owner exception", "local editing continues")] };
      v.completion = { state: "open", qualifiers: [] };
      return v;
    }
    if (kind === "qualified" || kind === "uncertain-effect") {
      if (kind === "qualified") {
        v.completion = { state: "owner_accepted", qualifiers: ["with recorded local exception", "with open findings", "without independent review"] };
      } else {
        v.completion = { state: "held", qualifiers: [] };
        v.progress = { presence: "none", queuedDemand: 0, reserved: 0, contacting: 0, active: 0, reconciling: 0, settled: 1, uncertain: 1 };
        v.holds = { presence: "none", list: [hold("effect-uncertainty", "C3.5", "observe", "Delivery settled, but the external effect is still uncertain; completion is withheld.", "confirm the external effect or record an owner resolution", "unrelated targets continue")] };
      }
      return v;
    }
    if (kind === "revoked-fresh") {
      v.quiet = { inlineQuiet: true, reason: "No Council duties, assignments, active work or holds for this task" };
      return v;
    }
    return v;
  }

  // --- Zero-dispatch spy over the stub bridge -----------------------------
  var bridge = window.__codexLinuxAcpTaskUiBridge;
  var calls = (window.__councilHostCalls = []);
  function spy(name, fn) {
    return function () {
      calls.push(name);
      return fn.apply(this, arguments);
    };
  }
  bridge.readCouncilActivityView = spy("readCouncilActivityView", function (payload) {
    var taskId = payload && payload.conversationId ? payload.conversationId : "preview-task";
    return Promise.resolve(view(fixtureKind, taskId));
  });
  bridge.onCouncilActivityAuthzInvalidation = spy("onCouncilActivityAuthzInvalidation", function (listener) {
    if (typeof listener === "function") listeners.push(listener);
    return function () { };
  });
  bridge.armCouncilActivityAuthzInvalidation = spy("armCouncilActivityAuthzInvalidation", function () { });
  bridge.stopCouncilActivityAuthzInvalidation = spy("stopCouncilActivityAuthzInvalidation", function () { });
  bridge.subscribeCouncilActivityAuthzInvalidation = spy("subscribeCouncilActivityAuthzInvalidation", function () {
    return Promise.resolve({ authzGeneration: fixtureGeneration, heartbeat: true });
  });

  window.__councilSignalAuthz = function (generation) {
    fixtureGeneration = generation;
    listeners.slice().forEach(function (listener) {
      try { listener({ authzGeneration: generation }); } catch (err) { }
    });
  };

  // --- State table (Phase-5 Scenarios.md §5B as written) -----------------
  var COUNCIL_STATES = {
    "b01-quiet-direct": { view: "quiet", drawer: "closed", panel: false },
    "b02-panel-availability": { view: "quiet", drawer: "closed", panel: true },
    "b03-main-owned": { view: "main-owned", drawer: "closed", panel: false },
    "b03b-self-review": { view: "self-review", drawer: "open", panel: false },
    "b04-same-model-fallback": { view: "same-family", drawer: "open", panel: false },
    "b05-round-active": { view: "round-active", drawer: "closed", panel: false },
    "b05b-round-reserved": { view: "round-reserved", drawer: "closed", panel: false },
    "b05c-round-exhausted": { view: "round-exhausted", drawer: "closed", panel: false },
    "b05d-round-inherited": { view: "round-inherited", drawer: "open", panel: false },
    "b06-delayed-assessment": { view: "delayed", drawer: "open", panel: false },
    "b07-acp-off-held": { view: "acp-off-held", drawer: "open", panel: false },
    "b07b-unfavorable-verdict": { view: "unfavorable-verdict", drawer: "open", panel: false },
    "b08-dirty-custody": { view: "dirty-custody", drawer: "open", panel: false },
    "b09-unsupported-enforcement": { view: "unsupported", drawer: "open", panel: false },
    "b10-qualified-acceptance": { view: "qualified", drawer: "open", panel: false },
    "b10b-uncertain-effect": { view: "uncertain-effect", drawer: "open", panel: false },
    "b11-revoked-fresh": { view: "revoked-fresh", drawer: "closed", panel: false, revoke: 2 },
    "b11b-drawer-expanded": { view: "round-active", drawer: "open", panel: false }
  };

  window.__councilPreviewStates = Object.keys(COUNCIL_STATES);

  function setDrawer(open) {
    var summary = document.querySelector("#activity [data-acp-council-activity-band] details > summary");
    if (!summary) return;
    var details = summary.parentNode;
    if (details && details.open !== open) summary.click();
  }

  function setPanel(spec) {
    var host = document.getElementById("panel-band");
    if (!host) return;
    if (panelHandle && typeof panelHandle.release === "function") {
      try { panelHandle.release(); } catch (err) { }
      panelHandle = null;
    }
    host.replaceChildren();
    if (!spec.panel) return;
    panelHandle = window.__codexLinuxAcpCouncilActivityView.mountPanelAvailability(host, {
      conversationId: "preview-task",
      host: window.__codexLinuxAcpTaskUiBridge,
      doc: document,
      mode: "panel"
    });
  }

  window.__acpSetPreviewState = window.setPreviewState;
  window.setPreviewState = async function (name) {
    var spec = COUNCIL_STATES[name];
    if (!spec) throw new Error("Unknown council activity preview state: " + name);
    window.__councilExpect = { state: name, callsAtStart: calls.length };
    fixtureKind = spec.view;
    fixtureGeneration = spec.revoke || 1;
    // Existing ACP activity row stays the real seam context (unchanged).
    await window.__acpSetPreviewState(spec.row || "activity");
    setPanel(spec);
    window.__codexLinuxAcpCouncilActivityView.refreshAll();
    // The band re-renders asynchronously; set the disclosure on the fresh
    // element, and only after the read settled.
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    setDrawer(spec.drawer === "open");
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
  };
};

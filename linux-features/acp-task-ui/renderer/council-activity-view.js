"use strict";

// The Phase 5B Council activity view surface. The factory is injected into the
// bundle as it is, so it carries no imports and stays self-contained (same
// contract as acpTaskUiFactory / acpTaskInlineFactory).
//
// It renders the concise default band and the accessible on-demand
// explanation drawer strictly inside the existing ACP seams. Display events
// only update local view state or invoke the stored-state read route
// (`readCouncilActivityView`) and the opaque invalidation subscription; this
// module never references `inspectWorkflowReadiness`, never dispatches work,
// and never restyles upstream DOM (B01, B02, B11).
//
// The copy for consequential states follows the accepted revision 04
// examples (Phase-5 Design-04 §4.3); the structural contract is
// CouncilActivityView.v1 (§4.1).

function acpCouncilActivityViewFactory() {
  "use strict";
  var SCHEMA = "CouncilActivityView.v1";
  var AUTHZ_EVENT = "codex-council-activity-authz-invalidated";
  var states = new Map();

  function safeText(value, fallback) {
    return typeof value === "string" && value.length > 0 ? value.slice(0, 400) : fallback;
  }

  function joinRoles(roles) {
    return roles.join(", ");
  }

  function plural(count, one, many) {
    return count === 1 ? one : many;
  }

  // Snapshot acceptance (mirrors host-council-view.mjs `acceptSnapshot`, the
  // frozen revision 04 rule; a focused test binds both copies together): a
  // delayed or out-of-order response must never restore revoked details or a
  // superseded completion badge.
  function acceptSnapshot(view, state) {
    if (!view || typeof view !== "object" || !view.binding || typeof view.binding !== "object") return false;
    if (!state || typeof state !== "object") return false;
    var generation = view.binding.authzGeneration;
    var revision = view.binding.snapshotRevision;
    if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(revision)) return false;
    if (generation < state.minAcceptedAuthzGeneration) return false;
    if (generation === state.authzGeneration && Number.isSafeInteger(state.highestSnapshotRevision) &&
      revision < state.highestSnapshotRevision) return false;
    if (state.expectedTaskId != null && view.binding.taskId !== state.expectedTaskId) return false;
    return true;
  }

  // Consequential-state copy. Priority: completion, delayed assessments,
  // holds, diversity, assignments, critique accounting, progress, quiet.
  function summaryFor(view) {
    var out = { chip: "Direct", glyph: "·", sentence: "", counters: [] };
    if (!view || typeof view !== "object") {
      out.chip = "Uncertain";
      out.glyph = "?";
      out.sentence = "Status unavailable — re-read required.";
      return out;
    }
    var completion = view.completion || {};
    var accounting = view.critiqueAccounting || {};
    var usage = view.operationalUsage || {};
    var diversity = view.diversity || {};
    var holds = (view.holds && Array.isArray(view.holds.list)) ? view.holds.list : [];
    var assignments = (view.assignments && Array.isArray(view.assignments.roles)) ? view.assignments.roles : [];
    var delayed = Number.isSafeInteger(accounting.assessmentsDelayedOrIncomplete) ? accounting.assessmentsDelayedOrIncomplete : 0;

    if (completion.state === "owner_accepted") {
      out.chip = "Owner accepted — qualified";
      out.glyph = "⚑";
      out.sentence = "Owner accepted (qualified) — not verified.";
    } else if (completion.state === "verified") {
      out.chip = "Verified";
      out.glyph = "✓";
      out.sentence = "Verified — independent review and inspection are complete.";
    } else if (delayed > 0) {
      out.chip = "Uncertain";
      out.glyph = "⏳";
      out.sentence = delayed + " " + plural(delayed, "assessment delayed", "assessments delayed") +
        "; acceptance waits while unaffected work continues.";
    } else if (holds.length > 0) {
      var unsupportedOnly = holds.every(function (hold) { return hold && hold.mode === "unsupported"; });
      out.chip = unsupportedOnly ? "Observation only" : "Held";
      out.glyph = unsupportedOnly ? "◌" : "■";
      out.sentence = safeText(holds[0] && holds[0].summary,
        unsupportedOnly ? "Observation only — this host cannot enforce the affected surface."
          : "A protected action is held.");
    } else if (diversity.state === "same_family_fallback") {
      out.chip = "Active";
      out.glyph = "▶";
      out.sentence = "Reduced reviewer diversity — selected reviewers share one model family.";
    } else if (assignments.length > 0) {
      out.chip = "Active";
      out.glyph = "▶";
      out.sentence = assignmentsSentence(assignments);
    } else if ((accounting.activeRoundState && accounting.activeRoundState !== "none") ||
      accounting.roundExhausted === true) {
      if (accounting.presence !== "unavailable") {
        out.chip = "Active";
        out.glyph = "▶";
        out.sentence = critiqueSentence(accounting);
      } else {
        out.sentence = quietSentence(view);
      }
    } else if ((view.progress && view.progress.uncertain > 0)) {
      out.chip = "Uncertain";
      out.glyph = "⏳";
      out.sentence = "Delivery is uncertain for part of this task; completion stays withheld.";
    } else {
      out.sentence = quietSentence(view);
    }

    if (accounting.activeRoundState && accounting.activeRoundState !== "none" &&
      accounting.presence !== "unavailable" && accounting.roundExhausted !== true) {
      out.counters.push(roundCounter(accounting));
    }
    if (Number.isSafeInteger(usage.callsActual) && usage.callsActual > 0) {
      out.counters.push("Usage: " + usage.callsActual + " " + plural(usage.callsActual, "call", "calls"));
    }
    out.counters = out.counters.slice(0, 2);
    return out;
  }

  function assignmentsSentence(assignments) {
    var mainRoles = [], externalRoles = [], other = [], selfReview = false;
    for (var i = 0; i < assignments.length; i++) {
      var entry = assignments[i] || {};
      if (entry.selfReviewFlag === true) selfReview = true;
      if (entry.ownerType === "main_explicit") mainRoles.push(safeText(entry.role, "a role"));
      else if (entry.ownerType === "external") externalRoles.push(safeText(entry.role, "a role"));
      else other.push(safeText(entry.role, "a role") + " " + safeText(entry.ownerType, "unassigned"));
    }
    var parts = [];
    if (mainRoles.length > 0) parts.push("Main owns " + joinRoles(mainRoles) + " (explicitly assigned)");
    if (externalRoles.length > 0) parts.push(joinRoles(externalRoles) + (externalRoles.length === 1 ? " remains" : " remain") + " external");
    for (var j = 0; j < other.length; j++) parts.push(other[j]);
    var sentence = parts.length > 0 ? parts.join("; ") + "." : "Assignments are recorded for this task.";
    if (selfReview) sentence += " · Self-review notice: Main cannot supply independent Critic coverage for its own edit";
    return sentence;
  }

  function critiqueSentence(accounting) {
    if (accounting.roundExhausted === true) {
      return "Critique allowance exhausted (" + accounting.roundConsumed + " of " +
        accounting.roundLimitEffective + " effective rounds used; doctrine cap " +
        accounting.doctrineRoundMax + ").";
    }
    if (accounting.activeRoundState === "reserved") {
      return "Critique round " + accounting.activeRoundOrdinal + " of " + accounting.roundLimitEffective +
        " (reserved, " + accounting.roundConsumed + " consumed yet) · " +
        accounting.assessmentsArrived + " of " + accounting.assessmentsRequired + " arrived.";
    }
    return "Critique round " + accounting.activeRoundOrdinal + " of " + accounting.roundLimitEffective +
      " · " + accounting.assessmentsArrived + " of " + accounting.assessmentsRequired +
      " assessments arrived, " + accounting.assessmentsPending + " pending.";
  }

  function roundCounter(accounting) {
    return "Round " + accounting.activeRoundOrdinal + " of " + accounting.roundLimitEffective +
      " · " + accounting.assessmentsArrived + "/" + accounting.assessmentsRequired + " arrived";
  }

  function quietSentence(view) {
    var availability = view.availability || {};
    var provenance = "Baseline only";
    var duties = (view.duties && Array.isArray(view.duties.obligations)) ? view.duties.obligations : [];
    for (var i = 0; i < duties.length; i++) {
      if (duties[i] && duties[i].policyProvenance === "overlay_applied") provenance = "Overlay applied";
    }
    return provenance + " · " + availability.enabledCount + " " +
      plural(availability.enabledCount, "role", "roles") + " enabled, none needed for this request.";
  }

  function node(doc, tag, attrs, text) {
    var el = doc.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        if (attrs[key] != null) el.setAttribute(key, attrs[key]);
      });
    }
    if (text != null) el.textContent = text;
    return el;
  }

  var BAND_STYLE = "[data-council-activity-view]{display:block;max-width:100%;margin:6px 0;font:inherit;line-height:1.45;" +
    "border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:10px;" +
    "padding:8px 12px;background:Canvas;color:CanvasText;color-scheme:light dark}" +
    "[data-council-chip]{display:inline-flex;align-items:center;gap:6px;font-weight:600;" +
    "border:1px solid color-mix(in srgb,CanvasText 30%,transparent);border-radius:999px;" +
    "padding:2px 10px;margin:0 8px 4px 0}" +
    "[data-council-summary]{margin:4px 0}" +
    "[data-council-counter]{display:inline-block;margin:2px 10px 2px 0;padding:1px 8px;" +
    "border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:6px;font-size:.92em}" +
    "[data-council-details]{margin-top:6px}" +
    "[data-council-details]>summary{cursor:pointer;padding:2px 0}" +
    "[data-council-section]{margin:8px 0;padding:6px 8px;border-left:3px solid " +
    "color-mix(in srgb,CanvasText 18%,transparent)}" +
    "[data-council-section] h4{margin:0 0 3px;font-size:.95em}" +
    "[data-council-section] p,[data-council-section] dl{margin:2px 0;font-size:.92em}" +
    "[data-council-live]{position:absolute;width:1px;height:1px;overflow:hidden;" +
    "clip:rect(0 0 0 0);white-space:nowrap}";

  // Ten separated dimensions plus custody (§4.1). Empty sections are omitted
  // from the drawer unless the section carries an explicit "none" contract
  // (availability, duties, assignments and usage always show).
  var SECTIONS = [
    { key: "availability", title: "Enabled role availability", always: true },
    { key: "duties", title: "Required duties", always: true },
    { key: "assignments", title: "Actual assignments", always: true },
    { key: "progress", title: "Execution progress" },
    { key: "coverage", title: "Independent coverage" },
    { key: "diversity", title: "Reviewer diversity" },
    { key: "critiqueAccounting", title: "Critique rounds and assessments" },
    { key: "operationalUsage", title: "Operational usage", always: true },
    { key: "holds", title: "Remaining holds" },
    { key: "completion", title: "Completion" },
    { key: "custody", title: "Custody" }
  ];

  function sectionBody(doc, key, view) {
    var frag = doc.createDocumentFragment();
    if (key === "availability") {
      var availability = view.availability || {};
      var roles = Array.isArray(availability.roles) ? availability.roles : [];
      frag.appendChild(node(doc, "p", null, roles.length > 0
        ? "Availability: " + joinRoles(roles) + " enabled"
        : "Availability: " + (availability.enabledCount || 0) + " enabled"));
      frag.appendChild(node(doc, "p", null, "Eligibility: " + safeText(availability.eligibilityState, "observational")));
      return frag;
    }
    if (key === "duties") {
      var duties = (view.duties && Array.isArray(view.duties.obligations)) ? view.duties.obligations : [];
      if (view.duties && (view.duties.presence === "unavailable" || view.duties.presence === "unsupported")) {
        frag.appendChild(node(doc, "p", null, "Required duties: " + safeText(view.duties.presence, "unavailable") +
          " (not a genuine zero-duty result)"));
        return frag;
      }
      frag.appendChild(node(doc, "p", null, "Required duties: " + (duties.length > 0 ? duties.length + " active" : "none")));
      duties.forEach(function (duty) {
        frag.appendChild(node(doc, "p", null,
          safeText(duty.ruleId, "rule") + " · " + safeText(duty.origin, "baseline") +
          " · " + safeText(duty.status, "status") + " · " + safeText(duty.policyProvenance, "baseline_only")));
      });
      return frag;
    }
    if (key === "assignments") {
      var roles = (view.assignments && Array.isArray(view.assignments.roles)) ? view.assignments.roles : [];
      frag.appendChild(node(doc, "p", null, "Active assignments: " + (roles.length > 0 ? roles.length + " recorded" : "none")));
      roles.forEach(function (entry) {
        frag.appendChild(node(doc, "p", null,
          safeText(entry.role, "role") + " = " + safeText(entry.ownerType, "unassigned") +
          (entry.selfReviewFlag === true ? " · self-review: not independent coverage" : "") +
          (entry.reason ? " · " + safeText(entry.reason, "") : "")));
      });
      return frag;
    }
    if (key === "progress") {
      var progress = view.progress || {};
      if (progress.presence === "unavailable") {
        frag.appendChild(node(doc, "p", null, "Execution progress: unavailable"));
        return frag;
      }
      frag.appendChild(node(doc, "p", null,
        "Queued " + (progress.queuedDemand || 0) + " · reserved " + (progress.reserved || 0) +
        " · contacting " + (progress.contacting || 0) + " · active " + (progress.active || 0) +
        " · reconciling " + (progress.reconciling || 0) + " · settled " + (progress.settled || 0) +
        " · uncertain " + (progress.uncertain || 0)));
      return frag;
    }
    if (key === "coverage") {
      var subjects = (view.coverage && Array.isArray(view.coverage.subjects)) ? view.coverage.subjects : [];
      subjects.forEach(function (subject) {
        frag.appendChild(node(doc, "p", null,
          safeText(subject.subject, "subject") + " · " + safeText(subject.state, "pending") +
          (subject.candidateDigestPrefix ? " · candidate " + subject.candidateDigestPrefix : "")));
      });
      return frag;
    }
    if (key === "diversity") {
      var diversity = view.diversity || {};
      frag.appendChild(node(doc, "p", null, "Diversity: " + safeText(diversity.state, "unknown_family") +
        (diversity.catalogBasis ? " · catalog " + safeText(diversity.catalogBasis, "") : "")));
      if (diversity.correlatedBlindSpotNote) {
        frag.appendChild(node(doc, "p", null, safeText(diversity.correlatedBlindSpotNote, "")));
      }
      return frag;
    }
    if (key === "critiqueAccounting") {
      var accounting = view.critiqueAccounting || {};
      if (accounting.presence === "unavailable") {
        frag.appendChild(node(doc, "p", null, "Critique accounting: unavailable"));
        return frag;
      }
      frag.appendChild(node(doc, "p", null,
        "Active round " + accounting.activeRoundOrdinal + " (" + safeText(accounting.activeRoundState, "none") +
        " per C10.2) · " + accounting.roundConsumed + " of " + accounting.roundLimitEffective +
        " effective" + (accounting.roundExhausted === true ? " — exhausted" : "") +
        " · doctrine cap " + accounting.doctrineRoundMax));
      frag.appendChild(node(doc, "p", null,
        accounting.assessmentsArrived + " arrived, " + accounting.assessmentsPending + " pending" +
        (accounting.assessmentsDelayedOrIncomplete > 0
          ? " · " + accounting.assessmentsDelayedOrIncomplete + " delayed or incomplete (delivery uncertain, G04.a)"
          : "")));
      return frag;
    }
    if (key === "operationalUsage") {
      var usage = view.operationalUsage || {};
      if (usage.presence === "unavailable") {
        frag.appendChild(node(doc, "p", null, "Usage: 0 calls (records unavailable)"));
        return frag;
      }
      frag.appendChild(node(doc, "p", null,
        "Usage: " + (usage.callsActual || 0) + " " + plural(usage.callsActual || 0, "call", "calls") +
        " actual, " + (usage.callsReserved || 0) + " reserved, " + (usage.callsUncertain || 0) + " uncertain"));
      frag.appendChild(node(doc, "p", null,
        "Spend: " + (usage.spendActual != null ? usage.spendActual : "—") + " actual, " +
        (usage.spendBounded != null ? usage.spendBounded : "—") + " bounded"));
      return frag;
    }
    if (key === "holds") {
      var holds = (view.holds && Array.isArray(view.holds.list)) ? view.holds.list : [];
      holds.forEach(function (hold) {
        frag.appendChild(node(doc, "p", null,
          safeText(hold.summary, "Held") + " · " + safeText(hold.code, "code") +
          " · mode " + safeText(hold.mode, "unsupported")));
        if (hold.releasePath) frag.appendChild(node(doc, "p", null, "Release path: " + safeText(hold.releasePath, "")));
        if (hold.unaffectedWork) frag.appendChild(node(doc, "p", null, "Unaffected: " + safeText(hold.unaffectedWork, "")));
      });
      return frag;
    }
    if (key === "completion") {
      var completion = view.completion || {};
      frag.appendChild(node(doc, "p", null, "Completion: " + safeText(completion.state, "open") +
        (completion.state === "owner_accepted" ? " (not verified)" : "")));
      var qualifiers = Array.isArray(completion.qualifiers) ? completion.qualifiers : [];
      qualifiers.forEach(function (qualifier) {
        frag.appendChild(node(doc, "p", null, "Qualifier: " + safeText(qualifier, "")));
      });
      return frag;
    }
    if (key === "custody") {
      var custody = view.custody || {};
      if (custody.presence === "unavailable") {
        frag.appendChild(node(doc, "p", null, "Custody: unavailable"));
        return frag;
      }
      frag.appendChild(node(doc, "p", null,
        "Custody: " + safeText(custody.claimState, "none") +
        (custody.dirtyCustodyHolder ? " held by " + safeText(custody.dirtyCustodyHolder, "") : "") +
        (custody.attributionClass ? " · " + safeText(custody.attributionClass, "") : "")));
      if (custody.releasePath) frag.appendChild(node(doc, "p", null, "Release path: " + safeText(custody.releasePath, "")));
      return frag;
    }
    return frag;
  }

  function sectionHasContent(key, view) {
    if (key === "availability" || key === "duties" || key === "assignments" || key === "operationalUsage") return true;
    if (key === "progress") return view.progress && view.progress.presence !== "unavailable";
    if (key === "coverage") return view.coverage && Array.isArray(view.coverage.subjects) && view.coverage.subjects.length > 0;
    if (key === "diversity") return view.diversity && view.diversity.presence !== "unavailable";
    if (key === "critiqueAccounting") return view.critiqueAccounting && view.critiqueAccounting.presence !== "unavailable";
    if (key === "holds") return view.holds && Array.isArray(view.holds.list) && view.holds.list.length > 0;
    if (key === "completion") return true;
    if (key === "custody") return view.custody && view.custody.presence !== "unavailable";
    return false;
  }

  function buildDrawer(doc, view, detailsId) {
    var body = node(doc, "div", { id: detailsId });
    for (var i = 0; i < SECTIONS.length; i++) {
      if (!sectionHasContent(SECTIONS[i].key, view)) continue;
      var section = node(doc, "section", { "data-council-section": SECTIONS[i].key, "aria-label": SECTIONS[i].title });
      section.appendChild(node(doc, "h4", null, SECTIONS[i].title));
      section.appendChild(sectionBody(doc, SECTIONS[i].key, view));
      body.appendChild(section);
    }
    return body;
  }

  function render(state) {
    var container = state.container;
    var doc = state.doc;
    if (!container || !doc) return;
    container.replaceChildren();
    if (state.error === true) {
      // Honest degradation: no synthetic verified badge, no dispatch (§5.2).
      container.appendChild(node(doc, "p", { "data-council-summary": "" }, "Status unavailable — re-read required."));
      return;
    }
    var view = state.view;
    if (!view) return;
    if (state.mode === "inline") {
      // B01 quiet rule: the ordinary inline thread surface renders nothing.
      if (view.quiet && view.quiet.inlineQuiet === true) return;
    }
    var style = node(doc, "style", null, BAND_STYLE);
    var band = node(doc, "div", {
      "data-council-activity-view": "v1",
      "data-council-state": view.completion ? safeText(view.completion.state, "open") : "open",
      role: "group",
      "aria-label": "Council activity"
    });
    var summary = summaryFor(view);
    band.appendChild(style);
    band.appendChild(node(doc, "span", { "data-council-chip": "" }, summary.glyph + " " + summary.chip));
    band.appendChild(node(doc, "p", { "data-council-summary": "" }, summary.sentence));
    for (var i = 0; i < summary.counters.length; i++) {
      band.appendChild(node(doc, "span", { "data-council-counter": "" }, summary.counters[i]));
    }
    var detailsId = "council-activity-details-" + (state.serial || 0);
    var details = node(doc, "details", { "data-council-details": "" });
    var disclosure = node(doc, "summary", { "aria-expanded": "false", "aria-controls": detailsId }, "Details");
    details.addEventListener("toggle", function () {
      disclosure.setAttribute("aria-expanded", details.open ? "true" : "false");
    });
    details.appendChild(disclosure);
    details.appendChild(buildDrawer(doc, view, detailsId));
    band.appendChild(details);
    band.appendChild(node(doc, "div", {
      "data-council-live": "", "aria-live": "polite", "aria-atomic": "true"
    }, ""));
    container.appendChild(band);

    // Announce consequential state changes only, never periodic refreshes.
    if (state.lastChip !== summary.chip || state.lastSentence !== summary.sentence) {
      state.lastChip = summary.chip;
      state.lastSentence = summary.sentence;
      var live = band.querySelector("[data-council-live]");
      if (live) live.textContent = summary.chip + ": " + summary.sentence;
    }
  }

  function refresh(state) {
    var host = state.host;
    if (!host || typeof host.readCouncilActivityView !== "function") {
      state.error = true;
      render(state);
      return;
    }
    var flight = { startedGeneration: state.minAcceptedAuthzGeneration, cancelled: false };
    state.flights.push(flight);
    host.readCouncilActivityView({ conversationId: state.conversationId }).then(function (view) {
      var index = state.flights.indexOf(flight);
      if (index >= 0) state.flights.splice(index, 1);
      // Stale or out-of-order responses are discarded and can never restore
      // revoked details or a superseded badge (B11).
      if (flight.cancelled || !acceptSnapshot(view, state)) return;
      state.error = false;
      state.view = view;
      state.authzGeneration = view.binding.authzGeneration;
      state.expectedTaskId = view.binding.taskId;
      state.highestSnapshotRevision = view.binding.snapshotRevision;
      state.minAcceptedAuthzGeneration = Math.max(state.minAcceptedAuthzGeneration, view.binding.authzGeneration);
      render(state);
    }, function () {
      var index = state.flights.indexOf(flight);
      if (index >= 0) state.flights.splice(index, 1);
      if (flight.cancelled) return;
      state.error = true;
      render(state);
    });
  }

  function onAuthzInvalidation(state, signal) {
    if (!signal || !Number.isSafeInteger(signal.authzGeneration)) return;
    // Raise the floor, invalidate in-flight responses started under the new
    // generation, purge the cache, then re-read under the new generation.
    state.minAcceptedAuthzGeneration = Math.max(state.minAcceptedAuthzGeneration, signal.authzGeneration);
    for (var i = 0; i < state.flights.length; i++) {
      if (state.flights[i].startedGeneration < signal.authzGeneration) state.flights[i].cancelled = true;
    }
    state.flights = state.flights.filter(function (flight) { return !flight.cancelled; });
    state.view = null;
    state.highestSnapshotRevision = 0;
    if (state.unmounted !== true) refresh(state);
  }

  function mount(container, options) {
    var mode = options && options.mode === "panel" ? "panel" : "inline";
    var host = (options && options.host) || globalThis.__codexLinuxAcpTaskUiBridge || null;
    var doc = (options && options.doc) || (typeof document !== "undefined" ? document : null);
    if (!container || !doc) return { release: function () {} };
    var serial = states.size + 1;
    var state = {
      container: container,
      doc: doc,
      host: host,
      mode: mode,
      conversationId: (options && options.conversationId) || null,
      expectedTaskId: (options && options.conversationId) || null,
      serial: serial,
      view: null,
      error: false,
      flights: [],
      minAcceptedAuthzGeneration: 0,
      authzGeneration: 0,
      highestSnapshotRevision: 0,
      lastChip: null,
      lastSentence: null,
      unmounted: false,
      unbind: null
    };
    states.set(serial, state);
    if (host && typeof host.onCouncilActivityAuthzInvalidation === "function") {
      state.unbind = host.onCouncilActivityAuthzInvalidation(function (signal) {
        onAuthzInvalidation(state, signal);
      });
    }
    if (host && typeof host.armCouncilActivityAuthzInvalidation === "function" && state.conversationId) {
      host.armCouncilActivityAuthzInvalidation(state.conversationId);
    }
    refresh(state);
    return {
      refresh: function () { if (state.unmounted !== true) refresh(state); },
      release: function () {
        if (state.unmounted) return;
        state.unmounted = true;
        for (var i = 0; i < state.flights.length; i++) state.flights[i].cancelled = true;
        state.flights = [];
        if (typeof state.unbind === "function") { try { state.unbind(); } catch (err) { } }
        if (host && typeof host.stopCouncilActivityAuthzInvalidation === "function" && state.conversationId) {
          try { host.stopCouncilActivityAuthzInvalidation(state.conversationId); } catch (err) { }
        }
        states.delete(serial);
        try { container.replaceChildren(); } catch (err) { }
      }
    };
  }

  return {
    version: 1,
    schema: SCHEMA,
    authzInvalidationEvent: AUTHZ_EVENT,
    acceptSnapshot: acceptSnapshot,
    summaryFor: summaryFor,
    // Re-read every mounted surface (used by the source-preview fixtures and
    // focused tests; a display-time refresh is still a stored-state read).
    refreshAll: function () {
      states.forEach(function (state) { if (state.unmounted !== true) refresh(state); });
    },
    // The concise default band inside the existing inline seam (B01/B02).
    mountInlineBand: function (container, options) {
      var opts = options || {};
      opts.mode = "inline";
      return mount(container, opts);
    },
    // The explicitly opened panel's separated availability band (B02).
    mountPanelAvailability: function (container, options) {
      var opts = options || {};
      opts.mode = "panel";
      return mount(container, opts);
    }
  };
}

module.exports = {
  acpCouncilActivityViewFactory,
};

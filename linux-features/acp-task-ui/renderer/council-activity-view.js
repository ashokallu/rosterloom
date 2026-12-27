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
  // holds, diversity, assignments, critique accounting, live delivery
  // uncertainty, live active/waiting sessions, duties, history, quiet.
  // Historical sessions or missing metadata alone never produce a scary
  // "Uncertain" badge, while genuine live uncertainty and unknown-vs-zero
  // stay explicitly preserved.
  function summaryFor(view, liveRows) {
    var out = { chip: "Direct", glyph: "·", tone: "neutral", sentence: "", counters: [], sessions: null };
    if (!view || typeof view !== "object") {
      out.chip = "Uncertain";
      out.glyph = "?";
      out.tone = "uncertain";
      out.sentence = "Status unavailable — re-read required.";
      return out;
    }
    var completion = view.completion || {};
    var accounting = view.critiqueAccounting || {};
    var usage = view.operationalUsage || {};
    var diversity = view.diversity || {};
    var holds = (view.holds && Array.isArray(view.holds.list)) ? view.holds.list : [];
    var assignments = currentRoles(view);
    var sessions = recordedSessionSummary(view, liveRows);
    out.sessions = sessions;
    var delayed = Number.isSafeInteger(accounting.assessmentsDelayedOrIncomplete) ? accounting.assessmentsDelayedOrIncomplete : 0;

    if (completion.state === "owner_accepted") {
      out.chip = "Owner accepted — qualified";
      out.glyph = "⚑";
      out.tone = "warning";
      out.sentence = "Owner accepted (qualified) — not verified.";
    } else if (completion.state === "verified") {
      out.chip = "Verified";
      out.glyph = "✓";
      out.tone = "ok";
      out.sentence = "Verified — independent review and inspection are complete.";
    } else if (delayed > 0) {
      out.chip = "Uncertain";
      out.glyph = "⏳";
      out.tone = "uncertain";
      out.sentence = delayed + " " + plural(delayed, "assessment delayed", "assessments delayed") +
        "; acceptance waits while unaffected work continues.";
    } else if (holds.length > 0) {
      var unsupportedOnly = holds.every(function (hold) { return hold && hold.mode === "unsupported"; });
      out.chip = unsupportedOnly ? "Observation only" : "Held";
      out.glyph = unsupportedOnly ? "◌" : "■";
      out.tone = unsupportedOnly ? "warning" : "danger";
      out.sentence = safeText(holds[0] && holds[0].summary,
        unsupportedOnly ? "Observation only — this host cannot enforce the affected surface."
          : "A protected action is held.");
    } else if (diversity.state === "same_family_fallback") {
      out.chip = "Active";
      out.glyph = "▶";
      out.tone = "active";
      out.sentence = "Reduced reviewer diversity — selected reviewers share one model family.";
    } else if (assignments.length > 0) {
      out.chip = "Assigned";
      out.glyph = "●";
      out.tone = "assigned";
      out.sentence = assignmentsSentence(assignments);
    } else if ((accounting.activeRoundState && accounting.activeRoundState !== "none") ||
      accounting.roundExhausted === true) {
      if (accounting.presence !== "unavailable") {
        out.chip = "Active";
        out.glyph = "▶";
        out.tone = "active";
        out.sentence = critiqueSentence(accounting);
      } else {
        quietSummary(out, view, sessions);
      }
    } else if (view.progress && view.progress.uncertain > 0) {
      out.chip = "Uncertain";
      out.glyph = "⏳";
      out.tone = "uncertain";
      out.sentence = "Delivery is uncertain for part of this task; completion stays withheld.";
    } else {
      quietSummary(out, view, sessions);
    }

    if (accounting.activeRoundState && accounting.activeRoundState !== "none" &&
      accounting.presence !== "unavailable" && accounting.roundExhausted !== true) {
      out.counters.push(roundCounter(accounting));
    }
    if (dimensionKnown(usage) && reportedCount(usage.callsActual) && usage.callsActual > 0) {
      out.counters.push("Usage: " + usage.callsActual + " " + plural(usage.callsActual, "call", "calls"));
    }
    out.counters = out.counters.slice(0, 2);
    return out;
  }

  function rolesFor(view) {
    return dimensionKnown(view.assignments) && Array.isArray(view.assignments.roles) ? view.assignments.roles : [];
  }
  function currentRoles(view) {
    return rolesFor(view).filter(function (entry) { return entry && !entry.recorded; });
  }
  function recordedRoles(view) {
    return rolesFor(view).filter(function (entry) { return entry && entry.recorded; });
  }

  function isWaitingStatus(status) {
    var raw = safeText(status, "").trim().toLowerCase();
    return raw === "waiting" || raw === "idle" || raw === "queued" || raw === "pending";
  }

  function liveRowBucket(entry) {
    if (!entry || entry.live !== true) return null;
    var raw = safeText(entry.status, "").trim().toLowerCase();
    if (raw === "running" || raw === "active" || raw === "working" || raw === "starting" ||
        raw === "streaming" || raw === "cancelling" || raw === "recovering") return "active";
    if (raw === "waiting" || raw === "idle" || raw === "queued" || raw === "pending" || raw === "stale") return "waiting";
    return null;
  }

  function readLiveRows(state) {
    if (!state || !state.liveRows) return [];
    try {
      var rows = typeof state.liveRows === "function" ? state.liveRows() : state.liveRows;
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      return [];
    }
  }

  function liveRowsSignature(rows) {
    var active = 0, waiting = 0;
    for (var i = 0; i < rows.length; i++) {
      var bucket = liveRowBucket(rows[i]);
      if (bucket === "active") active++;
      else if (bucket === "waiting") waiting++;
    }
    return active + ":" + waiting;
  }

  function recordedSessionSummary(view, liveRows) {
    var records = recordedRoles(view);
    var counts = { active: 0, waiting: 0, historical: 0, unconfirmed: 0 };
    var waitingFollowUp = 0;
    records.forEach(function (entry) {
      if (entry.displayState === "saved" || entry.displayState === "failed" ||
          (entry.reason !== "cancelling" && isSettledReason(entry.reason)) ||
          (entry.status !== "cancelling" && entry.status !== "reconciliation-required" && isSettledReason(entry.status))) {
        counts.historical++;
      } else if (isActiveHistoryRow(entry) || (entry.live === true && entry.displayState === "recovering")) {
        counts.active++;
      } else if (entry.displayState === "waiting-follow-up" || entry.displayState === "idle" ||
          (entry.live === true && entry.displayState === "stale") ||
          (!entry.displayState && entry.live === true && isWaitingStatus(entry.status))) {
        counts.waiting++;
        if (entry.displayState === "waiting-follow-up" || safeText(entry.status, "").trim().toLowerCase() === "waiting") {
          waitingFollowUp++;
        }
      } else {
        counts.unconfirmed++;
      }
    });
    var fromLive = false;
    if (counts.active === 0 && counts.waiting === 0 && Array.isArray(liveRows) && liveRows.length > 0) {
      var liveActive = 0, liveWaiting = 0;
      for (var i = 0; i < liveRows.length; i++) {
        var bucket = liveRowBucket(liveRows[i]);
        if (bucket === "active") liveActive++;
        else if (bucket === "waiting") liveWaiting++;
      }
      if (liveActive > 0 || liveWaiting > 0) {
        counts.active = liveActive;
        counts.waiting = liveWaiting;
        waitingFollowUp = liveWaiting;
        fromLive = true;
      }
    }
    var items = [];
    if (counts.active > 0) {
      items.push({ key: "active", count: counts.active, label: counts.active + " active", tone: "active" });
    }
    if (counts.waiting > 0) {
      items.push({
        key: "waiting",
        count: counts.waiting,
        label: counts.waiting + " waiting",
        tone: "waiting",
        title: waitingFollowUp > 0
          ? counts.waiting + " open " + plural(counts.waiting, "session", "sessions") + " waiting for follow-up"
          : counts.waiting + " open idle " + plural(counts.waiting, "session", "sessions")
      });
    }
    if (counts.historical > 0) {
      items.push({ key: "historical", count: counts.historical, label: counts.historical + " historical", tone: "neutral" });
    }
    if (counts.unconfirmed > 0) {
      items.push({
        key: "unconfirmed",
        count: counts.unconfirmed,
        label: counts.unconfirmed + " unconfirmed",
        tone: "muted",
        title: counts.unconfirmed + " stored " + plural(counts.unconfirmed, "session", "sessions") + " with unconfirmed status"
      });
    }
    if (!items.length) return null;
    return {
      active: counts.active,
      waiting: counts.waiting,
      idle: counts.waiting,
      historical: counts.historical,
      unconfirmed: counts.unconfirmed,
      fromLive: fromLive,
      items: items,
      sentence: "Council sessions: " + items.map(function (item) { return item.label; }).join(" · ") + "."
    };
  }
  // Bound both disclosures independently of the virtualized chat height.
  // History can render alone, without the activity band's stylesheet.
  function scrollRegion(doc, tag, label) {
    return node(doc, tag, {
      "data-council-scroll": "", tabindex: "0", "aria-label": label,
      style: "max-height:min(36vh,24rem);overflow:auto;overflow-wrap:anywhere;" +
        "overscroll-behavior:contain;scrollbar-gutter:stable;box-sizing:border-box;min-width:0"
    });
  }

  function restoreDisclosure(state, element, region, name, defaultOpen, summaryNode) {
    var prior = state.disclosures && state.disclosures[name];
    var sameScope = prior && prior.generation === state.authzGeneration &&
      prior.task === state.expectedTaskId;
    if (sameScope) {
      element.open = Boolean(prior.element.open);
    } else if (defaultOpen !== undefined) {
      element.open = Boolean(defaultOpen);
    }
    if (name === "details" || name === "overview") {
      var target = summaryNode || (typeof element.querySelector === "function" ? element.querySelector("summary") : null);
      if (target && typeof target.setAttribute === "function") {
        target.setAttribute("aria-expanded", element.open ? "true" : "false");
      }
    }
    state.nextDisclosures[name] = { element: element, region: region, generation: state.authzGeneration,
      task: state.expectedTaskId };
  }

  // --- Assignment history presentation -----------------------------------
  //
  // A stored row is raw host data: a lowercase role id, a model id and the
  // session state the host last recorded for that session. The surface shows
  // the same human readable role names the other council surfaces use, keeps
  // the model id readable, and moves the session state into its own aligned
  // column. Nothing here turns a stored session state into an assignment
  // outcome, and no prompt or free text is projected into the surface.

  var ROLE_LABELS = {
    investigator: "Investigator",
    planner: "Planner",
    architect: "Architect",
    workhorse: "Workhorse",
    critic: "Critic",
    "code-reviewer": "Code reviewer",
    unassigned: "Unassigned"
  };

  // Model ids are opaque strings. Only well known product tokens get a
  // branded spelling; every other token keeps the casing the host sent.
  var MODEL_TOKEN_LABELS = {
    gpt: "GPT", chatgpt: "ChatGPT", codex: "Codex", claude: "Claude",
    sonnet: "Sonnet", opus: "Opus", haiku: "Haiku", gemini: "Gemini",
    deepseek: "DeepSeek", minimax: "MiniMax", glm: "GLM", qwen: "Qwen",
    kimi: "Kimi", llama: "Llama", mistral: "Mistral", grok: "Grok",
    openai: "OpenAI", mcode: "MCode", mimo: "MiMo", gemma: "Gemma",
    phi: "Phi", granite: "Granite", hermes: "Hermes", nexus: "Nexus"
  };

  // Session states the host records for a stored session. The tone is
  // presentation only; a stored state never claims an assignment outcome.
  var SESSION_STATES = {
    // The lifecycle values the child task store writes.
    succeeded: { label: "Completed", tone: "ended" },
    cancelling: { label: "Cancelling", tone: "halted" },
    "reconciliation-required": { label: "Needs reconciliation", tone: "failed" },
    // The aliases older records may still carry.
    completed: { label: "Completed", tone: "ended" },
    done: { label: "Done", tone: "ended" },
    settled: { label: "Settled", tone: "ended" },
    closed: { label: "Closed", tone: "ended" },
    stopped: { label: "Stopped", tone: "halted" },
    cancelled: { label: "Cancelled", tone: "halted" },
    failed: { label: "Failed", tone: "failed" },
    recorded: { label: "Recorded", tone: "unknown" }
  };

  function roleLabel(value) {
    var raw = safeText(value, "Unassigned").trim();
    if (!raw) return "Unassigned";
    var key = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ROLE_LABELS, key)) return ROLE_LABELS[key];
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  // The role-name colours of the Council roles control panel: one
  // [light, dark] pair per role, chosen there for text contrast on each
  // theme. The history reuses the same pairs so a role reads the same colour
  // in both places. A role outside the six, and an unassigned row, carry no
  // attribute and keep the surrounding text colour.
  var ROLE_NAME_COLORS = {
    investigator: ["#00727d", "#55d9ed"], planner: ["#274eb5", "#87a9ff"],
    architect: ["#743ac2", "#c18aff"], workhorse: ["#176c3a", "#50e38a"],
    critic: ["#806300", "#f4d454"], "code-reviewer": ["#b4233c", "#ff6b7a"]
  };
  function roleNameKey(value) {
    var key = safeText(value, "").trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(ROLE_NAME_COLORS, key) ? key : null;
  }
  function roleNameColorStyle() {
    return Object.keys(ROLE_NAME_COLORS).map(function (key) {
      return "[data-council-history-role][data-acp-role-name=\"" + key + "\"]," +
        "[data-council-history-group-label][data-acp-role-name=\"" + key + "\"]" +
        "{color:light-dark(" + ROLE_NAME_COLORS[key].join(",") + ")}";
    }).join("");
  }

  function modelTokenLabel(token) {
    var key = token.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(MODEL_TOKEN_LABELS, key)) return MODEL_TOKEN_LABELS[key];
    // Version numbers keep their own spelling.
    if (/^\d+(\.\d+)*$/.test(token)) return token;
    // A token the host already spelled keeps its casing.
    if (token !== token.toLowerCase()) return token;
    return token.charAt(0).toUpperCase() + token.slice(1);
  }

  function modelLabel(value) {
    var raw = safeText(value, "").trim();
    var tokens = raw.split(/[-\/_]+/).filter(function (token) { return token.length > 0; });
    if (tokens.length === 0) return { label: "Model unavailable", missing: true };
    var parts = [];
    for (var i = 0; i < tokens.length; i++) {
      var token = tokens[i];
      var label = modelTokenLabel(token);
      if (parts.length > 0) {
        var previous = parts[parts.length - 1];
        // A vendor prefix that repeats the model name adds nothing.
        if (label.toLowerCase() === previous.toLowerCase()) continue;
        // A dotted version stays attached to the name it belongs to
        // ("gpt-6.3" reads as "GPT-6.3"); a plain number stays a separate
        // word ("gemini-4-neon" reads as "Gemini 4 Neon").
        if (/^\d+\.\d+$/.test(token)) {
          parts[parts.length - 1] = previous + "-" + label;
          continue;
        }
      }
      parts.push(label);
    }
    return { label: parts.join(" "), missing: false };
  }

  function sessionState(value) {
    var raw = safeText(value, "").trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SESSION_STATES, raw)) return SESSION_STATES[raw];
    // An unreported or filtered state stays neutral; it never becomes an
    // outcome claim about the assignment.
    return { label: "Recorded", tone: "unknown" };
  }

  // The history renders on its own: the inline quiet rule returns before the
  // activity band and its stylesheet exist, so the history carries its own
  // scoped stylesheet and never depends on the band.
  // One accent per role, carried by the role attribute.
  function roleGroupAccentStyle() {
    return Object.keys(ROLE_GROUP_ACCENTS).map(function (role) {
      return "[data-council-role-group][data-acp-role-accent=\"" + role + "\"]" +
        "{--acp-role-accent:" + ROLE_GROUP_ACCENTS[role] + "}";
    }).join("");
  }
  var ROLE_GROUP_STYLE = "[data-council-role-groups]{display:grid;gap:6px;min-width:0;margin:6px 0}" +
    "[data-council-role-groups-title]{margin:0;font-size:.92em;font-weight:600}" +
    "[data-council-role-group]{display:grid;gap:4px;min-width:0;padding:6px 9px;border-radius:9px;" +
    "border:1px solid color-mix(in srgb,var(--acp-role-accent,#94a3b8) 55%,transparent);" +
    "background:color-mix(in srgb,var(--acp-role-accent,#94a3b8) 8%,transparent)}" +
    "[data-council-role-group-head]{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0}" +
    "[data-council-role-group-role]{color:color-mix(in srgb,var(--acp-role-accent,#94a3b8) 78%,CanvasText)}" +
    "[data-council-role-group-count]{color:color-mix(in srgb,CanvasText 66%,Canvas);font-size:.85em}" +
    "[data-council-role-group-items]{display:grid;gap:3px;margin:0;padding:0;list-style:none}" +
    "[data-council-role-row]{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;" +
    "gap:2px 10px;min-width:0;font-size:.92em}" +
    "[data-council-role-row-model]{min-width:0;overflow-wrap:anywhere;color:light-dark(#0369a1,#7dd3fc)}" +
    "[data-council-role-row-model][data-missing]{font-style:italic;color:color-mix(in srgb,CanvasText 60%,Canvas)}" +
    "[data-council-role-row-status]{justify-self:end;white-space:nowrap;font-size:.82em;line-height:1.45;padding:1px 8px;" +
    "border-radius:999px;border:1px solid color-mix(in srgb,CanvasText 22%,transparent)}" +
    "[data-council-role-row-status][data-tone=running]{color:light-dark(#075985,#7dd3fc);" +
    "border-color:light-dark(#0284c7,#38bdf8);background:color-mix(in srgb,CanvasText 4%,Canvas)}" +
    "[data-council-role-row-status][data-tone=waiting]{color:light-dark(#92400e,#fcd34d);" +
    "border-color:light-dark(#d97706,#f59e0b);background:color-mix(in srgb,CanvasText 4%,Canvas)}" +
    "[data-council-role-row-status][data-tone=ended]{color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
    "[data-council-role-row-status][data-tone=halted]{color:light-dark(#92400e,#fcd34d);" +
    "border-color:light-dark(#d97706,#f59e0b)}" +
    "[data-council-role-row-status][data-tone=failed]{color:light-dark(#9f1239,#fda4af);" +
    "border-color:light-dark(#e11d48,#fb7185)}" +
    "[data-council-role-row-status][data-tone=unknown]{color:color-mix(in srgb,CanvasText 62%,Canvas);" +
    "border-style:dashed;background:transparent}" +
    "@container council-history (max-width:30rem){[data-council-role-row]{grid-template-columns:minmax(0,1fr)}}";
  // Assignment history and Council details are the same accordion as the ACP
  // activity Sessions section: one outline, the same ▸/▾ marker, heading type,
  // summary padding and radius, on the panel's own surface. Neither owns an
  // outer margin; the hosting panel owns the inset and the gap between them.
  var ACTIVITY_SURFACE = "var(--acp-activity-surface,var(--color-token-main-surface-primary," +
    "var(--app-color-background-surface,Canvas)))";
  function accordionStyle(card, summary) {
    return card + "{display:block;box-sizing:border-box;width:100%;min-width:0;margin:0;padding:0;overflow:hidden;" +
      "color:CanvasText;background:" + ACTIVITY_SURFACE + ";" +
      "border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px}" +
      summary + "{display:flex;align-items:center;gap:8px;margin:0;padding:11px 14px;cursor:pointer;list-style:none;font-size:13px;" +
      "color:CanvasText;background:transparent;border:0;overflow-wrap:anywhere}" +
      summary + "::-webkit-details-marker{display:none}" +
      summary + "::before{content:'▸';flex:none}" +
      card + "[open]>summary::before{content:'▾'}" +
      summary + ":focus-visible{outline:2px solid light-dark(#1d4ed8,#93c5fd);outline-offset:-2px;border-radius:11px}";
  }
  var HEADING_TYPE = "{font-size:14px;font-weight:700;line-height:1.4}";
  var HISTORY_STYLE = accordionStyle("[data-council-history]", "[data-council-history]>summary") +
    "[data-council-history]{font:inherit;line-height:1.4;container-type:inline-size;container-name:council-history;" +
    // The same fluid tracks for the column names and the rows. The role and
    // the model take the room they need, and the metrics share the rest,
    // so a wide card never leaves the metrics crammed on the right.
    "--acp-council-stat-columns:minmax(0,1.15fr) minmax(0,1.7fr) minmax(0,1.15fr)" +
    " minmax(0,.85fr) minmax(0,.85fr) minmax(0,1.55fr) minmax(0,1.15fr) minmax(0,.85fr)}" +
    "[data-council-history-title]" + HEADING_TYPE +
    "[data-council-history-count]{display:inline-block;padding:0 8px;border-radius:999px;" +
    "font-size:12px;font-weight:500;line-height:16px;color:color-mix(in srgb,CanvasText 70%,Canvas);" +
    "border:1px solid color-mix(in srgb,CanvasText 20%,transparent)}" +
    "[data-council-history-list]{margin:0;padding:0;list-style:none}" +
    // The stored row is a stat strip. Every measured field has its own
    // column, its own accent and its own name, so the row fills the width
    // instead of leaving a gap between the model and the metrics.
    "[data-council-history-head],[data-council-history-row]{display:grid;" +
    "grid-template-columns:var(--acp-council-stat-columns);align-items:center;gap:2px 10px;padding:4px 14px;font-size:.92em}" +
    "[data-council-history-head]{font-size:.7rem;letter-spacing:.05em;text-transform:uppercase;" +
    "color:color-mix(in srgb,CanvasText 58%,Canvas);padding-block:7px;" +
    "border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent)}" +
    "[data-council-history-head] span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    // A sortable column name is a real button: keyboard reachable, with a
    // visible focus ring and an arrow that names the direction.
    "[data-council-history-sort]{display:inline-flex;align-items:center;gap:.35em;min-width:0;max-width:100%;" +
    "margin:0;padding:2px 0;border:0;border-radius:3px;background:none;color:inherit;font:inherit;" +
    // The label and its arrow are one group centred over the column's values. The grid places the
    // button; in the narrow flex layout these two are inert.
    "letter-spacing:inherit;text-transform:inherit;text-align:center;justify-content:center;justify-self:center;" +
    "cursor:pointer;white-space:nowrap;overflow:hidden}" +
    "[data-council-history-sort]:hover,[data-council-history-sort][data-sort]:not([data-sort=none]){color:CanvasText}" +
    "[data-council-history-sort][data-sort]:not([data-sort=none]){font-weight:700}" +
    "[data-council-history-sort]:focus-visible{outline:2px solid Highlight;outline-offset:2px}" +
    "[data-council-history-sort-arrow]{flex:none;font-size:.9em;line-height:1}" +
    // An unsorted column shows a full-contrast up-and-down pair of triangles, drawn
    // by the two pseudo-elements. The glyph in the span is hidden (font-size:0), so
    // the pair is legible at any text colour and a sorted column keeps its single triangle.
    "[data-council-history-sort][data-sort=none] [data-council-history-sort-arrow]{opacity:1;color:CanvasText;" +
    "font-size:0;display:inline-grid;gap:2px;align-content:center;width:12px;height:16px}" +
    "[data-council-history-sort][data-sort=none] [data-council-history-sort-arrow]::before," +
    "[data-council-history-sort][data-sort=none] [data-council-history-sort-arrow]::after{content:\"\";" +
    "justify-self:center;border-left:5px solid transparent;border-right:5px solid transparent;" +
    "border-bottom:5px solid currentColor}" +
    "[data-council-history-sort][data-sort=none] [data-council-history-sort-arrow]::after{transform:rotate(180deg)}" +
    "[data-council-history-row]+[data-council-history-row]{border-top:1px solid color-mix(in srgb,CanvasText 8%,transparent)}" +
    "[data-council-history-role]{min-width:0;overflow-wrap:anywhere}" +
    // A value may carry the cache share or the live tag; they wrap under the
    // count instead of spilling into the next column.
    // Centred as one unit, so a count and its cache share (or live tag) stay together under the
    // header and wrap together when the column is narrow.
    "[data-council-history-metric]{min-width:0;font-variant-numeric:tabular-nums;text-align:center;" +
    "font-size:.88em;color:color-mix(in srgb,CanvasText 82%,Canvas)}" +
    "[data-council-history-share]{white-space:nowrap;color:color-mix(in srgb,#fbbf24 65%,CanvasText)}" +
    "[data-council-history-metric][data-accent=input]{color:light-dark(#6d28d9,#c4b5fd)}" +
    "[data-council-history-metric][data-accent=output]{color:light-dark(#15803d,#86efac)}" +
    "[data-council-history-metric][data-accent=cached]{color:light-dark(#b45309,#fcd34d)}" +
    "[data-council-history-metric][data-accent=speed]{color:light-dark(#c2410c,#fdba74)}" +
    "[data-council-history-metric][data-accent=requests]{color:light-dark(#475569,#cbd5e1)}" +
    "[data-council-history-metric][data-missing]{color:color-mix(in srgb,CanvasText 42%,Canvas);font-style:italic}" +
    // A value the host marked as live says so, next to the value itself.
    "[data-council-history-live]{margin-left:5px;padding:0 5px;border-radius:999px;font-size:.66em;letter-spacing:.04em;" +
    "text-transform:uppercase;vertical-align:1px;color:light-dark(#0f7a4d,#6ee7b7);" +
    "border:1px solid color-mix(in srgb,light-dark(#0f7a4d,#6ee7b7) 45%,transparent)}" +
    // A grouped history is a set of separate bordered accordions, inset from
    // the outer outline so no two borders touch.
    "[data-council-history-list][data-council-history-grouped]{display:flex;flex-direction:column;gap:8px;" +
    "padding:10px 14px 0;scrollbar-gutter:auto!important}" +
    // The scroll area ends inside the outline, so a clipped group card never
    // runs into the outer border.
    "[data-council-history][open]:has([data-council-history-grouped]){padding-bottom:12px}" +
    "[data-council-history-group-item]{flex:none;min-width:0}" +
    "[data-council-history-group-card]{margin:0;overflow:hidden;" +
    "border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:10px}" +
    "[data-council-history-group-card]>summary{display:flex;align-items:center;gap:8px;margin:0;padding:8px 12px;" +
    "cursor:pointer;list-style:none;font-weight:700;line-height:1.4;overflow-wrap:anywhere}" +
    "[data-council-history-group-card]>summary::-webkit-details-marker{display:none}" +
    "[data-council-history-group-card]>summary::before{content:'▸';flex:none;font-weight:400}" +
    "[data-council-history-group-card][open]>summary::before{content:'▾'}" +
    "[data-council-history-group-card]>summary:focus-visible{outline:2px solid light-dark(#1d4ed8,#93c5fd);outline-offset:-2px;" +
    "border-radius:9px}" +
    "[data-council-history-group-card][data-accent-role]>summary{color:var(--acp-council-group-accent,CanvasText)}" +
    "[data-council-history-group-count]{font-size:.85em;font-weight:400;color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
    "[data-council-history-group-list]{margin:0;padding:0;list-style:none}" +
    "[data-council-history-group-list]>[data-council-history-head]{padding-inline:12px;" +
    "border-top:1px solid color-mix(in srgb,CanvasText 12%,transparent)}" +
    "[data-council-history-group-list]>[data-council-history-row]{padding-inline:12px}" +
    // Group by, Status, Role and Model are each a labelled section: the name in
    // its own column, the choices wrapping beside it. Grouping and filtering
    // stay separate choices: the grouping groups the rows that pass.
    "[data-council-history-group-by],[data-council-history-filter],[data-council-history-sort-row]{display:grid;" +
    "grid-template-columns:5.5rem minmax(0,1fr);align-items:start;gap:4px 12px;padding:8px 14px;font-size:.85em;" +
    "border-top:1px solid color-mix(in srgb,CanvasText 10%,transparent)}" +
    "[data-council-history-group-by-label],[data-council-history-filter]>strong,[data-council-history-sort-row]>strong{font-weight:600;line-height:28px;" +
    "color:color-mix(in srgb,CanvasText 88%,Canvas)}" +
    "[data-council-history-options]{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}" +
    "[data-council-history-options] label{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;" +
    "max-width:100%;min-height:28px;padding:3px 10px 3px 8px;border-radius:7px;cursor:pointer;line-height:1.3;" +
    "border:1px solid color-mix(in srgb,CanvasText 18%,transparent)}" +
    "[data-council-history-options] label:hover{border-color:color-mix(in srgb,CanvasText 38%,transparent)}" +
    "[data-council-history-options] label:has(input:checked){border-color:light-dark(#1d4ed8,#93c5fd);" +
    "background:color-mix(in srgb,light-dark(#1d4ed8,#93c5fd) 12%,transparent)}" +
    "[data-council-history-options] label:has(input:focus-visible){outline:2px solid light-dark(#1d4ed8,#93c5fd);outline-offset:1px}" +
    "[data-council-history-options] input{flex:none;margin:0}" +
    "[data-council-history-options] label span{min-width:0;overflow-wrap:anywhere}" +
    "[data-council-history-filter-empty]{line-height:28px;font-style:italic;color:color-mix(in srgb,CanvasText 55%,Canvas)}" +
    "[data-council-history-filters]{border-bottom:1px solid color-mix(in srgb,CanvasText 10%,transparent)}" +
    "[data-council-history-actions]{display:grid;grid-template-columns:5.5rem minmax(0,1fr);gap:4px 12px;" +
    "padding:10px 14px;font-size:.85em;border-top:1px solid color-mix(in srgb,CanvasText 10%,transparent)}" +
    "[data-council-history-actions]>button{grid-column:2;justify-self:start}" +
    "[data-council-history-actions]>button,[data-council-history-empty] button{font:inherit;line-height:1.3;min-height:30px;" +
    "padding:4px 14px;border-radius:999px;color:CanvasText;cursor:pointer;" +
    "border:1px solid color-mix(in srgb,CanvasText 22%,transparent);background:color-mix(in srgb,CanvasText 6%,transparent)}" +
    "[data-council-history-actions]>button:disabled{opacity:.55;cursor:not-allowed}" +
    // The Sort row: a native select and the reset, drawn like the other history controls.
    "[data-council-history-sort-row] select,[data-council-history-sort-row] button{font:inherit;line-height:1.3;min-height:30px;" +
    "box-sizing:border-box;max-width:100%;padding:4px 12px;border-radius:8px;color:CanvasText;cursor:pointer;" +
    "border:1px solid color-mix(in srgb,CanvasText 22%,transparent);background:color-mix(in srgb,CanvasText 6%,transparent)}" +
    "[data-council-history-sort-row] button{border-radius:999px;padding-inline:14px}" +
    "[data-council-history-sort-row] button:disabled{opacity:.55;cursor:not-allowed}" +
    "[data-council-history-sort-row] :is(select,button):focus-visible{outline:2px solid light-dark(#1d4ed8,#93c5fd);outline-offset:1px}" +
    "[data-council-history-empty]{margin:0;padding:12px 14px;font-size:.88em;display:flex;align-items:center;gap:10px;flex-wrap:wrap;" +
    "color:color-mix(in srgb,CanvasText 72%,Canvas)}" +
    // A stored status is drawn with a dashed edge, so it never reads as the
    // live status of the same session.
    "[data-council-history-state][data-stored]{border-style:dashed}" +
    "[data-council-history-group-label]{color:color-mix(in srgb,CanvasText 88%,Canvas)}" +
    "[data-council-history-model]{min-width:0;overflow-wrap:anywhere;" +
    "color:light-dark(#0369a1,#7dd3fc)}" +
    "[data-council-history-model][data-missing]{font-style:italic}" +
    // Reads as the model label, underlined; the card's button chrome is undone.
    "[data-council-history] [data-council-history-model]>button[data-council-history-open]{" +
    "appearance:none;margin:0;padding:0;min-height:0;border:0;border-radius:2px;background:none;" +
    "font:inherit;color:inherit;text-align:start;overflow-wrap:anywhere;cursor:pointer;" +
    "text-decoration:underline;text-underline-offset:2px}" +
    "[data-council-history] [data-council-history-model]>button[data-council-history-open]:hover{" +
    "text-decoration-thickness:2px}" +
    "[data-council-history] [data-council-history-model]>button[data-council-history-open]:focus-visible{" +
    "outline:2px solid light-dark(#1d4ed8,#93c5fd);outline-offset:2px}" +
    // The badge starts on the same track edge as the Status heading.
    "[data-council-history-state]{justify-self:start;max-width:100%;box-sizing:border-box;font-size:.85em;line-height:1.45;" +
    "padding:1px 8px;border-radius:999px;border:1px solid color-mix(in srgb,CanvasText 22%,transparent)}" +
    "[data-council-history-state][data-tone=running]{color:light-dark(#075985,#7dd3fc);border-color:light-dark(#0284c7,#38bdf8)}" +
    "[data-council-history-state][data-tone=waiting]{color:light-dark(#92400e,#fcd34d);border-color:light-dark(#d97706,#f59e0b)}" +
    "[data-council-history-state][data-tone=ended]{border-color:color-mix(in srgb,CanvasText 34%,transparent)}" +
    "[data-council-history-state][data-tone=halted]{color:light-dark(#92400e,#fcd34d);" +
    "border-color:light-dark(#d97706,#f59e0b)}" +
    "[data-council-history-state][data-tone=failed]{color:light-dark(#9f1239,#fda4af);" +
    "border-color:light-dark(#e11d48,#fb7185)}" +
    "[data-council-history-state][data-tone=unknown]{color:color-mix(in srgb,CanvasText 68%,Canvas);" +
    "border-style:dashed}" +
    "[data-council-history-hint]{margin:0;padding:0 14px 10px;font-size:.85em;line-height:1.35;" +
    "color:color-mix(in srgb,CanvasText 66%,Canvas)}" +
    // The narrow case stacks the strip: the role and the status share the
    // first line, the model takes the second, and every metric keeps its
    // own name so a value is never read without it. Eight columns need
    // 46rem; below that the badges and headings collide.
    "@container council-history (max-width:46rem){" +
    // The column names fold away, but the five sortable ones stay reachable as
    // a wrapping row of buttons under a "Sort by" lead-in.
    "[data-council-history-head]{display:flex;flex-wrap:wrap;align-items:center;gap:2px 14px;text-transform:none;letter-spacing:0}" +
    "[data-council-history-head]::before{content:'Sort by';font-size:.9em;" +
    "color:color-mix(in srgb,CanvasText 55%,Canvas)}" +
    "[data-council-history-head]>span{display:none}" +
    "[data-council-history-row]{display:flex;flex-wrap:wrap;align-items:center;gap:3px 10px;padding-block:8px}" +
    "[data-council-history-role]{order:1}" +
    "[data-council-history-state]{order:2;margin-left:auto}" +
    "[data-council-history-model]{order:3;flex:1 1 100%}" +
    "[data-council-history-metric]{order:4;font-size:.82em}" +
    "[data-council-history-metric]::before{content:attr(data-label) ' ';" +
    "color:color-mix(in srgb,CanvasText 55%,Canvas)}}" +
    "@container council-history (max-width:30rem){" +
    "[data-council-history-group-by],[data-council-history-filter],[data-council-history-sort-row],[data-council-history-actions]{grid-template-columns:minmax(0,1fr)}" +
    "[data-council-history-group-by-label],[data-council-history-filter]>strong,[data-council-history-sort-row]>strong{line-height:1.4}" +
    "[data-council-history-actions]>button{grid-column:1}}";

  /**
   * The column names of the stored row. Every value below sits under its
   * own name, and the narrow case drops the row and names every value
   * instead.
   */
  function historyHead(doc, state, scope) {
    var head = node(doc, "li", { "data-council-history-head": "", role: "presentation" });
    ["Role", "Model", "Status"]
      .forEach(function (label) { head.appendChild(node(doc, "span", null, label)); });
    HISTORY_SORT_COLUMNS.forEach(function (column) {
      head.appendChild(historySortButton(doc, state, scope, column));
    });
    return head;
  }

  // --- Sorting the stored rows --------------------------------------------
  //
  // Five columns carry a number the host reported: the three token counts
  // (cached is the cache-read count, not its share), the average speed and the
  // request count. A header button sorts by the raw number, never by the
  // rounded or abbreviated text. The sort is a view of the same rows: it never
  // changes which rows pass the filters or which group a row belongs to, and
  // a row with no reported value stays below every row that has one, whichever
  // direction is chosen. Clicking cycles ascending, descending, then back to
  // Active first, which is also the default.
  var HISTORY_SORT_COLUMNS = [
    { key: "input", label: "Input" },
    { key: "output", label: "Output" },
    { key: "cached", label: "Cached" },
    { key: "speed", label: "Avg speed" },
    { key: "requests", label: "Requests" }
  ];

  function validHistorySort(value) {
    if (typeof value !== "string") return null;
    var at = value.indexOf(":");
    var key = value.slice(0, at), dir = value.slice(at + 1);
    var known = HISTORY_SORT_COLUMNS.some(function (column) { return column.key === key; });
    return known && (dir === "asc" || dir === "desc") ? { key: key, dir: dir } : null;
  }

  // The Sort control mirrors the Session filters: Active first (the default),
  // Recent activity and Last message. They order by the relative recency ranks
  // the host projected (1 is the most recent). The view holds no times: a row
  // without a rank stays below every row that has one, and equal ranks keep the
  // stored order. A column sort replaces the choice until it is cleared, and
  // clearing it, like Reset, returns to Active first.
  var HISTORY_ORDERS = [["active", "Active first"], ["activity", "Recent activity"], ["message", "Last message"]];

  /** "activity" or "message" for a stored order choice; null is Active first. */
  function validHistoryOrder(value) {
    return value === "order:activity" ? "activity" : value === "order:message" ? "message" : null;
  }

  function historyRank(record, field) {
    var value = record && record[field];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
  }

  /** A live session the host proved running or cancelling, as the Running filter reads it. */
  function isActiveHistoryRow(entry) {
    if (!entry || entry.live !== true) return false;
    var shown = historyStatusKey(entry);
    return shown === "running" || shown === "cancelling";
  }

  /** The raw number a record reported for a sort column, or null when it reported none. */
  function historySortValue(record, key) {
    var telemetry = telemetryOf(record);
    if (!telemetry) return null;
    var raw = key === "input" ? telemetry.inputTokens
      : key === "output" ? telemetry.outputTokens
      : key === "cached" ? telemetry.cacheReadTokens
      : key === "speed" ? telemetry.meanTokensPerSecond
      : telemetry.requestCount;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
    // The cells treat a negative count or rate as not reported; so does the sort.
    return key === "requests" || raw >= 0 ? raw : null;
  }

  function sortHistoryRows(rows, sort) {
    var parsed = validHistorySort(sort);
    if (!parsed) return sortHistoryByOrder(rows, validHistoryOrder(sort) || "active");
    var sign = parsed.dir === "asc" ? 1 : -1;
    return rows.map(function (row, index) {
      return { row: row, index: index, value: historySortValue(row, parsed.key) };
    }).sort(function (a, b) {
      // Missing last in both directions; equal values keep the stored order.
      if (a.value === null || b.value === null) {
        if (a.value === b.value) return a.index - b.index;
        return a.value === null ? 1 : -1;
      }
      return a.value === b.value ? a.index - b.index : (a.value < b.value ? -sign : sign);
    }).map(function (entry) { return entry.row; });
  }

  function sortHistoryByOrder(rows, order) {
    var field = order === "message" ? "messageRank" : "activityRank";
    return rows.map(function (row, index) {
      return { row: row, index: index, rank: historyRank(row, field),
        active: order === "active" && isActiveHistoryRow(row) };
    }).sort(function (a, b) {
      if (a.active !== b.active) return a.active ? -1 : 1;
      // A missing rank is last in every order; equal ranks keep the stored order.
      if (a.rank === null || b.rank === null) {
        if (a.rank === b.rank) return a.index - b.index;
        return a.rank === null ? 1 : -1;
      }
      return a.rank === b.rank ? a.index - b.index : a.rank - b.rank;
    }).map(function (entry) { return entry.row; });
  }

  function historySortButton(doc, state, scope, column) {
    var current = validHistorySort(state.historySort);
    var dir = current && current.key === column.key ? current.dir : "none";
    var button = node(doc, "button", {
      "data-council-history-sort": column.key, "data-council-history-sort-scope": scope || "", "data-sort": dir
    });
    button.type = "button";
    var next = dir === "none" ? "ascending" : dir === "asc" ? "descending" : "no sort";
    var sentence = "Sort by " + column.label + ", " +
      (dir === "none" ? "not sorted" : dir === "asc" ? "ascending" : "descending") +
      ". Activate for " + next + ".";
    button.setAttribute("aria-label", sentence);
    button.setAttribute("title", sentence);
    button.appendChild(node(doc, "span", null, column.label));
    // The arrow names the direction: one triangle when sorted, and an up-and-down pair
    // when not. The pair is drawn in CSS; the glyph here is only its hidden text.
    var arrow = node(doc, "span", { "data-council-history-sort-arrow": "", "aria-hidden": "true" },
      dir === "asc" ? "\u25B2" : dir === "desc" ? "\u25BC" : "\u21C5");
    button.appendChild(arrow);
    button.addEventListener("click", function () {
      var active = validHistorySort(state.historySort);
      var after = !active || active.key !== column.key ? column.key + ":asc"
        : active.dir === "asc" ? column.key + ":desc" : null;
      state.historySort = after;
      saveHistoryPrefs(state, { sort: after });
      render(state);
      // The repaint replaces the header, so the key that was pressed gets its
      // focus back and keyboard use continues from the same place.
      var pressed = Array.prototype.filter.call(
        state.container.querySelectorAll("[data-council-history-sort]"), function (entry) {
          return entry.getAttribute("data-council-history-sort") === column.key &&
            entry.getAttribute("data-council-history-sort-scope") === (scope || "");
        })[0];
      if (pressed && typeof pressed.focus === "function") pressed.focus();
    });
    return button;
  }

  /**
   * The Sort row: the same three choices and the same reset as the Session
   * filters. One state serves it and the column buttons, so while a column
   * sort is active the list shows it as a fourth, current choice instead of
   * claiming one of the three.
   */
  function historySortRow(doc, state) {
    var column = validHistorySort(state.historySort);
    var order = validHistoryOrder(state.historySort) || "active";
    var row = node(doc, "div", { "data-council-history-sort-row": "", role: "group",
      "aria-label": "Sort assignment history" });
    row.appendChild(node(doc, "strong", null, "Sort"));
    var controls = node(doc, "div", { "data-council-history-options": "" });
    row.appendChild(controls);
    var select = node(doc, "select", { "data-council-history-sort-select": "",
      "aria-label": "Sort assignment history by" });
    HISTORY_ORDERS.forEach(function (entry) {
      select.appendChild(node(doc, "option", { value: entry[0] }, entry[1]));
    });
    if (column) {
      var label = HISTORY_SORT_COLUMNS.filter(function (entry) { return entry.key === column.key; })[0];
      select.appendChild(node(doc, "option", { value: "column", "data-council-history-sort-column": "" },
        (label ? label.label : column.key) + (column.dir === "asc" ? " (ascending)" : " (descending)")));
    }
    select.value = column ? "column" : order;
    select.addEventListener("change", function () {
      // The column choice is only the current state; picking it again changes nothing.
      if (select.value === "column") return;
      var after = select.value === "active" ? null : "order:" + select.value;
      state.historySort = after;
      saveHistoryPrefs(state, { sort: after });
      render(state);
    });
    controls.appendChild(select);
    var reset = node(doc, "button", { "data-council-history-sort-reset": "" }, "Reset sort");
    reset.type = "button";
    reset.setAttribute("aria-label", "Reset assignment history sort to Active first");
    reset.disabled = !state.historySort;
    reset.addEventListener("click", function () {
      state.historySort = null;
      saveHistoryPrefs(state, { sort: null });
      render(state);
    });
    controls.appendChild(reset);
    return row;
  }

  function assignmentHistory(doc, records, state) {
    var history = node(doc, "details", { "data-council-history": "" });
    if (state.historyOpen) history.open = true;
    history.addEventListener("toggle", function () {
      if (isOnScreen(state, "[data-council-history]", history)) noteHistoryOpen(state, history.open === true);
    });
    var hintId = "council-history-hint-" + (state.serial || 0);
    var header = node(doc, "summary", {
      "data-council-history-summary": "", "aria-describedby": hintId
    });
    header.appendChild(node(doc, "span", { "data-council-history-title": "" }, "Assignment history "));
    // The filters narrow the stored rows, and the count in the header is the
    // count of the rows that pass them.
    var filters = historyFilters(state);
    var matching = filterHistoryRecords(records, filters);
    var openable = state.openSession ? uniqueSessionKeys(records) : null;
    header.appendChild(node(doc, "span", { "data-council-history-count": "" },
      filtersActive(filters) ? "(" + matching.length + " of " + records.length + ")" : "(" + records.length + ")"));
    history.appendChild(header);
    // The clarification sits directly under the header, so a reader meets the
    // meaning of the status column before the rows instead of after them.
    history.appendChild(node(doc, "p", { id: hintId, "data-council-history-hint": "" },
      "Statuses describe stored sessions and may differ from assignment outcomes. " +
      "Live status is shown in the activity overview."));
    // Group by. The stored rows are never reordered behind the owner's back:
    // the choice only decides how the same rows are grouped.
    var groupBy = node(doc, "div", {
      "data-council-history-group-by": "", "role": "radiogroup", "aria-label": "Group assignment history by"
    });
    var groupByLabel = node(doc, "strong", null, "Group by");
    groupByLabel.setAttribute("data-council-history-group-by-label", "");
    groupBy.appendChild(groupByLabel);
    var groupByOptions = node(doc, "div", { "data-council-history-options": "" });
    groupBy.appendChild(groupByOptions);
    [["none", "None"], ["role", "Role"], ["model", "Model"], ["status", "Status"]].forEach(function (option) {
      var label = node(doc, "label", { "data-council-history-group-option": option[0] });
      var input = node(doc, "input", { type: "radio",
        name: "council-history-group-by-" + (state.serial || 0), value: option[0] });
      input.checked = (state.historyGroupBy || "none") === option[0];
      input.setAttribute("aria-label", "Group by " + option[1].toLowerCase());
      input.addEventListener("change", function () {
        state.historyGroupBy = option[0];
        saveHistoryPrefs(state, { groupBy: option[0] });
        render(state);
      });
      label.appendChild(input);
      label.appendChild(node(doc, "span", null, option[1]));
      groupByOptions.appendChild(label);
    });
    history.appendChild(groupBy);
    // Filters. The status filter names the displayed status chip exactly,
    // except Running only which also requires the host's live proof and the
    // Cancelled option, which appears only when a stored row displays it. The
    // role and the model filters narrow the same rows, and grouping stays its
    // own choice: filtering never reorders and grouping never filters.
    var filterArea = node(doc, "div", { "data-council-history-filters": "" });
    var statusRow = node(doc, "div", { "data-council-history-filter": "status", role: "radiogroup",
      "aria-label": "Filter assignment history by status" });
    statusRow.appendChild(node(doc, "strong", null, "Status"));
    var statusChoices = node(doc, "div", { "data-council-history-options": "" });
    statusRow.appendChild(statusChoices);
    var statusOptions = [["all", "All statuses"], ["running", "Running only"], ["waiting", "Waiting"],
      ["completed", "Completed"], ["failed", "Failed"]];
    if (filters.status === "cancelled" ||
        records.some(function (entry) { return historyStatusKey(entry) === "cancelled"; }))
      statusOptions.push(["cancelled", "Cancelled"]);
    statusOptions.push(["recorded", "Recorded"]);
    statusOptions.forEach(function (option) {
      var label = node(doc, "label", { "data-council-history-filter-option": "status:" + option[0] });
      var input = node(doc, "input", { type: "radio",
        name: "council-history-status-" + (state.serial || 0), value: option[0] });
      input.checked = (filters.status || "all") === option[0];
      input.setAttribute("aria-label", option[1]);
      input.addEventListener("change", function () {
        filters.status = option[0];
        saveHistoryPrefs(state, { status: option[0] });
        render(state);
      });
      label.appendChild(input);
      label.appendChild(node(doc, "span", null, option[1]));
      statusChoices.appendChild(label);
    });
    filterArea.appendChild(statusRow);
    var roleValues = distinctValues(records.map(function (entry) { return roleLabel(entry && entry.role); })
      .concat(filters.role));
    var modelValues = distinctValues(records.map(function (entry) {
      var model = modelLabel(entry && entry.model);
      return model.missing ? null : model.label;
    }).concat(filters.model));
    [["role", "Role", roleValues], ["model", "Model", modelValues]].forEach(function (group) {
      var row = node(doc, "div", { "data-council-history-filter": group[0], role: "group",
        "aria-label": "Filter assignment history by " + group[0] });
      row.appendChild(node(doc, "strong", null, group[1]));
      if (!group[2].length) {
        var none = node(doc, "span", { "data-council-history-filter-empty": "" }, "None reported");
        row.appendChild(none);
        filterArea.appendChild(row);
        return;
      }
      var choices = node(doc, "div", { "data-council-history-options": "" });
      row.appendChild(choices);
      group[2].forEach(function (value) {
        var label = node(doc, "label", { "data-council-history-filter-option": group[0] + ":" + value });
        var input = node(doc, "input", { type: "checkbox", value: value });
        input.checked = filters[group[0]].indexOf(value) !== -1;
        input.setAttribute("aria-label", group[1] + " " + value);
        input.addEventListener("change", function () {
          var list = filters[group[0]];
          var index = list.indexOf(value);
          if (index === -1) list.push(value); else list.splice(index, 1);
          var patch = {};
          patch[group[0]] = list;
          saveHistoryPrefs(state, patch);
          render(state);
        });
        label.appendChild(input);
        label.appendChild(node(doc, "span", null, value));
        choices.appendChild(label);
      });
      filterArea.appendChild(row);
    });
    filterArea.appendChild(historySortRow(doc, state));
    var clear = node(doc, "button", null, "Clear filters");
    clear.type = "button";
    clear.setAttribute("data-acp-focus", "clear-history-filters");
    clear.disabled = !filtersActive(filters);
    clear.addEventListener("click", function () {
      clearHistoryFilters(state, filters);
    });
    var actions = node(doc, "div", { "data-council-history-actions": "" });
    actions.appendChild(clear);
    filterArea.appendChild(actions);
    history.appendChild(filterArea);
    if (!matching.length) {
      // Nothing matches. The card says so and offers the way back.
      var empty = node(doc, "p", { "data-council-history-empty": "", role: "status" },
        "No stored assignment matches these filters.");
      var emptyClear = node(doc, "button", null, "Clear filters");
      emptyClear.type = "button";
      emptyClear.setAttribute("data-acp-focus", "clear-history-filters-empty");
      emptyClear.addEventListener("click", function () {
        clearHistoryFilters(state, filters);
      });
      empty.appendChild(emptyClear);
      history.appendChild(empty);
      history.appendChild(node(doc, "style", null, HISTORY_STYLE));
      // The empty card has no list to scroll, so the disclosure keeps the
      // card itself as its scroll region.
      restoreDisclosure(state, history, history, "history");
      return history;
    }
    var list = scrollRegion(doc, "ul", "Assignment history");
    list.setAttribute("data-council-history-list", "");
    // list-style:none removes the list semantics in some screen readers.
    list.setAttribute("role", "list");
    var groups = groupAssignmentHistory(matching, state.historyGroupBy || "none");
    var grouped = (state.historyGroupBy || "none") !== "none";
    if (grouped) list.setAttribute("data-council-history-grouped", "");
    // The column names sit above the rows, so every value carries its name
    // in the same column.
    if (!grouped) list.appendChild(historyHead(doc, state, ""));
    // Which stored row sits at each place. A measurement-only refill reuses the
    // rows on screen, so it needs to know when a new value moves a row.
    var rowOrder = "";
    groups.forEach(function (group) {
      // Rows are ordered inside their group; the groups keep their own order.
      var stored = new Map();
      group.rows.forEach(function (entry, at) { stored.set(entry, at); });
      group.rows = sortHistoryRows(group.rows, state.historySort);
      rowOrder += group.key + ":" + group.rows.map(function (entry) { return stored.get(entry); }).join(",") + ";";
      var target = list;
      if (group.label) {
        // A group is a collapsible card with its own count. Its open state
        // survives the next render, so a re-read never folds a card the
        // owner opened. Without a grouping the rows stay flat.
        var item = node(doc, "li", { "data-council-history-group-item": "" });
        var card = node(doc, "details", { "data-council-history-group-card": group.key });
        var summary = node(doc, "summary", { "data-council-history-group-summary": "" });
        var label = node(doc, "span", { "data-council-history-group-label": "" }, group.label);
        var groupRoleName = state.historyGroupBy === "role" && group.rows.length ? roleNameKey(group.rows[0].role) : null;
        if (groupRoleName) label.setAttribute("data-acp-role-name", groupRoleName);
        summary.appendChild(label);
        summary.appendChild(node(doc, "span", { "data-council-history-group-count": "" },
          "(" + group.rows.length + ")"));
        card.appendChild(summary);
        var groupList = node(doc, "ul", { "data-council-history-group-list": "", role: "list" });
        // The column names sit inside the card, directly above the rows they
        // name, so a grouped row is never read against a header that belongs
        // to another group.
        groupList.appendChild(historyHead(doc, state, group.key));
        card.appendChild(groupList);
        item.appendChild(card);
        list.appendChild(item);
        card.open = state.historyGroupOpen[group.key] !== false;
        card.addEventListener("toggle", function () {
          if (isOnScreen(state, "[data-council-history-group-card]", card)) {
            noteGroupOpen(state, group.key, card.open === true);
          }
        });
        target = groupList;
      }
      group.rows.forEach(function (entry) {
        var role = roleLabel(entry && entry.role);
        var model = modelLabel(entry && entry.model);
        // One state chip for the row and for the grouping: a settled reason
        // wins over a stored status, so a finished session is never shown
        // as running.
        var stateChip = historyStateChip(entry);
        var telemetry = telemetryOf(entry);
        var tokens = telemetry ? telemetryTokens(telemetry) : null;
        var speed = telemetry ? telemetrySpeed(telemetry) : null;
        var row = node(doc, "li", { "data-council-history-row": "" });
        // The role carries its own accent, so a column of roles reads at a
        // glance and colour is never the only signal.
        row.style.setProperty("--acp-council-role-accent", roleAccent(entry && entry.role));
        row.appendChild(node(doc, "span", {
          "data-council-history-role": "", "data-acp-role-name": roleNameKey(entry && entry.role)
        }, role));
        var modelCell = node(doc, "span", {
          "data-council-history-model": "", "data-missing": model.missing ? "" : null
        });
        if (openable && !model.missing && openable.has(entry.sessionKey)) {
          var link = node(doc, "button", {
            "data-council-history-open": "", "aria-label": "Open session: " + model.label + ", " + role
          }, model.label);
          link.type = "button";
          // The opaque key stays out of the page; a repaint that swaps rows
          // finds the same session's button again through this map.
          historyOpenKeys.set(link, entry.sessionKey);
          link.addEventListener("click", function () {
            openHistorySession(state, entry.sessionKey, link);
          });
          modelCell.appendChild(link);
        } else {
          modelCell.textContent = model.label;
        }
        if (model.missing) modelCell.setAttribute("title", "The host reported no model");
        row.appendChild(modelCell);
        // The status is the one the host last recorded. It is marked as
        // stored, so a stored "running" is never read as a live claim.
        var stateCell = node(doc, "span", {
          "data-council-history-state": "", "data-tone": stateChip.tone, "data-stored": "true"
        }, stateChip.label);
        stateCell.setAttribute("title", "Stored status: " + stateChip.label +
          ". The host recorded it; the live status is in the activity overview.");
        row.appendChild(stateCell);
        // Only what the host reported. A missing value, a reported zero and a
        // partly reported row stay three different things. Every count keeps
        // its own name, its own accent and its own exact value.
        // The host reports the live measurement of a session on the row
        // itself, with a flag for the buckets that are live. The flag marks
        // the value; the row is never joined to another session by model or
        // by role.
        var tokensLive = telemetry && telemetry.tokensLive === true;
        var speedLive = telemetry && telemetry.speedLive === true;
        var metric = function (key, label, text, exact, accent, missing, live) {
          var cell = node(doc, "span", {
            "data-council-history-metric": "", "data-accent": accent, "data-label": label
          }, text);
          if (missing) cell.setAttribute("data-missing", "");
          // Unknown is omitted; a reported zero is shown.
          var share = key === "cached" && !missing ? cacheReadShare(telemetry) : null;
          var shareText = share === null ? null : share.toFixed(1) + "%";
          if (shareText) {
            cell.textContent = text + " ";
            cell.appendChild(node(doc, "span", { "data-council-history-share": "" }, "(" + shareText + ")"));
            exact += ", " + shareText + " cache read share";
          }
          if (live) {
            cell.setAttribute("data-live", "");
            cell.appendChild(node(doc, "span", { "data-council-history-live": "" }, "live"));
          }
          if (exact) cell.setAttribute("title", exact);
          cell.setAttribute("aria-label", label + ": " + (exact || "not reported") + (live ? ", live" : ""));
          row.appendChild(cell);
        };
        var partial = !!(tokens && tokens.partial);
        var tokenParts = tokens ? [tokens.input, tokens.output, tokens.cached] : [null, null, null];
        [["input", "Input"], ["output", "Output"], ["cached", "Cached"]].forEach(function (part, index) {
          var value = tokenParts[index];
          var missing = !value || value.missing;
          metric(part[0], part[1], missing ? "—" : value.compact,
            missing ? (partial ? "Not reported (partly reported row)" : "Not reported")
              : (tokensLive ? "Live " : "") + value.exact + " " + part[1].toLowerCase() + " tokens",
            part[0], missing, tokensLive);
        });
        var speedMissing = !speed || speed.missing;
        metric("speed", "Avg speed", speedMissing ? "—" : speed.compact,
          speedMissing ? "Speed not reported" : (speedLive ? "Live " : "") + speed.exact,
          "speed", speedMissing, speedLive);
        var requests = telemetry && typeof telemetry.requestCount === "number" && isFinite(telemetry.requestCount)
          ? telemetry.requestCount : null;
        metric("requests", "requests", requests === null ? "—" : String(requests),
          requests === null ? "Request count not reported"
            : requests + (requests === 1 ? " request" : " requests"),
          "requests", requests === null);
        target.appendChild(row);
      });
    });
    state.historyRowOrder = rowOrder;
    // Keep the role palette with the result rows, separate from the accordion.
    var results = node(doc, "div");
    results.appendChild(node(doc, "style", null, roleNameColorStyle()));
    results.appendChild(list);
    history.appendChild(results);
    history.appendChild(node(doc, "style", null, HISTORY_STYLE));
    restoreDisclosure(state, history, list, "history");
    return history;
  }

  // --- Active role groups -------------------------------------------------
  //
  // One compact box per role, stacked vertically, one row per recorded
  // session. The role, the model and the status each carry their own
  // accent, and the status is named, so colour is never the only signal.
  var ROLE_GROUP_ACCENTS = {
    investigator: "#22d3ee", planner: "#60a5fa", architect: "#c084fc",
    workhorse: "#4ade80", critic: "#fbbf24", "code-reviewer": "#fb7185"
  };

  // The stored session status the host projected. A status the host did not
  // report stays "Recorded" and never becomes a claim about the assignment.
  function statusPresentation(value) {
    var raw = safeText(value, "").trim().toLowerCase();
    if (raw === "running" || raw === "active" || raw === "working" || raw === "starting" || raw === "streaming")
      return { label: "Running", tone: "running" };
    if (raw === "waiting" || raw === "queued" || raw === "pending" || raw === "idle")
      return { label: "Waiting", tone: "waiting" };
    if (raw === "cancelling") return { label: "Cancelling", tone: "halted" };
    if (raw === "stale") return { label: "Open · status stale", tone: "waiting" };
    if (raw === "recovering") return { label: "Recovering", tone: "waiting" };
    if (raw === "completed" || raw === "settled" || raw === "done" || raw === "closed")
      return { label: "Completed", tone: "ended" };
    if (raw === "stopped") return { label: "Stopped", tone: "halted" };
    if (raw === "cancelled") return { label: "Cancelled", tone: "halted" };
    if (raw === "failed") return { label: "Failed", tone: "failed" };
    if (raw === "uncertain" || raw === "unknown") return { label: "Uncertain", tone: "unknown" };
    return { label: "Recorded", tone: "unknown" };
  }

  function roleAccent(role) {
    var key = safeText(role, "unassigned").trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ROLE_GROUP_ACCENTS, key)) return ROLE_GROUP_ACCENTS[key];
    return "#94a3b8";
  }

  /** A readable count: thousands separated, never rounded away. */
  function formatCount(value) {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  /**
   * The compact count the composer stats bar already uses, so a narrow
   * column reads the same way everywhere: k, M and B. The exact value never
   * disappears: the cell keeps it in its title.
   */
  function compactCount(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
    if (value >= 1000000000) return (value / 1000000000).toFixed(1).replace(/\.0$/, "") + "B";
    if (value >= 1000000) return (value / 1000000).toFixed(1) + "M";
    if (value >= 10000) return (value / 1000).toFixed(1) + "k";
    if (value >= 1000) return (value / 1000).toFixed(2) + "k";
    return String(Math.floor(value));
  }

  // The live status the host projected for a stored session.
  var OPEN_STATUSES = new Set(["running", "active", "working", "starting", "waiting", "queued", "pending", "idle"]);
  function isOpenStatus(status) {
    return OPEN_STATUSES.has(safeText(status, "").trim().toLowerCase());
  }
  /** A settled, stopped or failed record is history, never an active session. */
  function isSettledReason(reason) {
    var chip = sessionState(reason);
    return chip.tone === "ended" || chip.tone === "halted" || chip.tone === "failed";
  }
  /**
   * A record belongs in the active groups only when the host reported an open
   * status and the stored reason does not already say it settled. A record
   * without a status is never claimed to be open.
   */
  function isOpenAssignment(entry) {
    if (!entry) return false;
    if (isSettledReason(entry.reason)) return false;
    return isOpenStatus(entry.status);
  }

  /**
   * The state a history row shows. A settled stored reason wins over a live
   * status, so a contradiction never claims that a finished session runs.
   */
  function historyStateChip(entry) {
    var reason = sessionState(entry && entry.reason);
    var shown = entry && entry.displayState;
    // A retained failed turn outranks a settled record, as on the Sessions cards.
    if (shown === "failed") return sessionState("failed");
    if (isSettledReason(entry && entry.reason)) return reason;
    // The host's reading of the live session row outranks the stored status.
    if (shown === "waiting-follow-up") return { label: "Waiting for follow-up", tone: "waiting" };
    if (shown === "saved") return { label: "Saved", tone: "waiting" };
    if (shown === "stale" || shown === "recovering" || shown === "idle" || shown === "cancelling") {
      return statusPresentation(shown);
    }
    if (entry && entry.status) {
      var live = statusPresentation(entry.status);
      if (live.tone !== "unknown") return live;
    }
    return reason;
  }

  // A token count the host reported, a reported zero and a value the host
  // never reported are three different things and stay different.
  function tokenCell(value) {
    if (value === null || value === undefined) return { text: "—", missing: true, compact: null, exact: null };
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      return { text: "—", missing: true, compact: null, exact: null };
    return { text: formatCount(value), compact: compactCount(value), exact: formatCount(value), missing: false };
  }

  function telemetryOf(record) {
    var telemetry = record && record.telemetry && typeof record.telemetry === "object" ? record.telemetry : null;
    if (!telemetry || telemetry.presence === "unavailable") return null;
    return telemetry;
  }

  /**
   * The Cost breakdown's cache-read share (renderer/task-inline.js and
   * host-usage-tokens.mjs `cacheReadShare`): cache reads over the reported
   * input buckets, cache writes included when reported. A host that does not
   * project cache writes at all yields no share, never an inflated one.
   */
  function cacheReadShare(telemetry) {
    var read = telemetry.cacheReadTokens, input = telemetry.inputTokens, write = telemetry.cacheWriteTokens;
    var count = function (value) { return typeof value === "number" && isFinite(value) && value >= 0; };
    if (!count(read) || !count(input) || write === undefined) return null;
    var denominator = read + input + (count(write) ? write : 0);
    return denominator > 0 ? (read / denominator) * 100 : null;
  }

  /** The tokens a stored session really reported, and what it did not. */
  function telemetryTokens(telemetry) {
    var input = tokenCell(telemetry.inputTokens);
    var output = tokenCell(telemetry.outputTokens);
    var cached = tokenCell(telemetry.cacheReadTokens);
    var reported = [input, output, cached].filter(function (part) { return !part.missing; }).length;
    return { input: input, output: output, cached: cached, reported: reported,
      partial: reported > 0 && reported < 3 };
  }

  /**
   * The average speed, with the basis it was measured over. The host owns
   * the mean and the request count; the surface never recomputes it.
   */
  function telemetrySpeed(telemetry) {
    var mean = telemetry.meanTokensPerSecond;
    if (typeof mean !== "number" || !Number.isFinite(mean) || mean < 0)
      return { text: "—", missing: true, compact: null, exact: null };
    var rounded = Math.round(mean * 10) / 10;
    // The request count is its own column now, so the rate carries no basis.
    return { text: formatCount(rounded) + " tok/s", compact: formatCount(rounded) + " tok/s",
      exact: rounded + " tokens per second", missing: false };
  }

  /**
   * The canonical role id of a record or of a plain role string. The id keeps
   * its dashes, so the accent lookup finds "code-reviewer" and not
   * "code reviewer".
   */
  function roleGroupKey(value) {
    var role = value && typeof value === "object" ? value.role : value;
    var key = safeText(role, "unassigned").trim().toLowerCase();
    return key === "" ? "unassigned" : key;
  }

  /**
   * The filters the owner chose. They live with the surface, so a re-read
   * keeps the choice: the rows come again, the narrowing stays.
   */
  function historyFilters(state) {
    if (!state.historyFilters) state.historyFilters = { status: "all", role: [], model: [] };
    if (!Array.isArray(state.historyFilters.role)) state.historyFilters.role = [];
    if (!Array.isArray(state.historyFilters.model)) state.historyFilters.model = [];
    return state.historyFilters;
  }

  // --- Remembered history selections -------------------------------------
  //
  // Only the owner's own choices are stored, per conversation: whether the
  // history is open, its grouping, its filters and its folded groups. Never a
  // stored record, a count or a usage number.
  var HISTORY_PREFS_KEY = "codex-linux-acp-council-history-view-v1";
  var HISTORY_PREFS_CONVERSATIONS = 50;
  var HISTORY_PREFS_VALUES = 32;
  var HISTORY_PREFS_CHARS = 32768;

  function prefsList(value) {
    return (Array.isArray(value) ? value : []).filter(function (item) {
      return typeof item === "string" && item.length > 0 && item.length <= 128;
    }).slice(-HISTORY_PREFS_VALUES);
  }

  function normalizeHistoryPrefs(value) {
    var source = value && typeof value === "object" ? value : {};
    return {
      open: source.open === true,
      // The authorization generation the history was opened under.
      grant: Number.isSafeInteger(source.grant) ? source.grant : null,
      groupBy: ["role", "model", "status"].indexOf(source.groupBy) !== -1 ? source.groupBy : "none",
      status: ["running", "waiting", "completed", "failed", "cancelled", "recorded"]
        .indexOf(source.status) !== -1 ? source.status : "all",
      role: prefsList(source.role),
      model: prefsList(source.model),
      collapsed: prefsList(source.collapsed),
      // "input:asc" and the like, or "order:activity" and "order:message";
      // anything else is Active first.
      sort: validHistorySort(source.sort) || validHistoryOrder(source.sort) ? source.sort : null
    };
  }

  function readHistoryEntries() {
    try {
      var raw = globalThis.localStorage.getItem(HISTORY_PREFS_KEY);
      if (typeof raw !== "string" || raw.length > HISTORY_PREFS_CHARS) return [];
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(function (entry) {
        return Array.isArray(entry) && typeof entry[0] === "string";
      }) : [];
    } catch (err) { return []; }
  }

  // Only a panel carries the history, and a mount without a conversation
  // remembers nothing.
  function historyPrefsId(state) {
    var id = state.conversationId;
    return state.mode === "panel" && typeof id === "string" && id.length <= 256 ? id : null;
  }

  function storedHistoryPrefs(state) {
    var id = historyPrefsId(state);
    var found = id && readHistoryEntries().find(function (entry) { return entry[0] === id; });
    return normalizeHistoryPrefs(found && found[1]);
  }

  // Only the changed fields are merged into what is stored now, so a second
  // surface of the same conversation never writes older selections back.
  function saveHistoryPrefs(state, patch) {
    var id = historyPrefsId(state);
    if (!id || state.unmounted) return;
    var prefs = Object.assign(storedHistoryPrefs(state), patch);
    var entries = readHistoryEntries().filter(function (entry) { return entry[0] !== id; });
    entries.push([id, normalizeHistoryPrefs(prefs)]);
    entries = entries.slice(-HISTORY_PREFS_CONVERSATIONS);
    var raw = JSON.stringify(entries);
    while (raw.length > HISTORY_PREFS_CHARS && entries.length > 1) {
      entries.shift();
      raw = JSON.stringify(entries);
    }
    // Without storage the selections still hold for this mount.
    try { globalThis.localStorage.setItem(HISTORY_PREFS_KEY, raw); } catch (err) { }
  }

  function noteHistoryOpen(state, open) {
    if (state.historyOpen === open) return;
    state.historyOpen = open;
    saveHistoryPrefs(state, { open: open, grant: state.historyGrant });
  }

  // An open history belongs to one grant: under another it starts closed, as the
  // other disclosures do. The owner's filters and grouping stay.
  function closeRevokedHistory(state) {
    state.historyOpen = false;
    // The models the earlier grant showed are withheld until the new projection names them
    // again: a saved model choice or folded group would otherwise put a withheld model's text
    // back into the controls and their accessible names. The role choice and the status stay.
    if (state.historyFilters && typeof state.historyFilters === "object") state.historyFilters.model = [];
    state.historyGroupOpen = Object.create(null);
    saveHistoryPrefs(state, { model: [], collapsed: [] });
    state.revokedRepaint = true;
    var shown = state.container.querySelectorAll("[data-council-history]")[0];
    // Closed before the repaint, which would otherwise read it as still open.
    if (shown) shown.open = false;
  }

  function noteGroupOpen(state, key, open) {
    if ((state.historyGroupOpen[key] !== false) === open) return;
    state.historyGroupOpen[key] = open;
    var collapsed = storedHistoryPrefs(state).collapsed.filter(function (value) { return value !== key; });
    if (!open) collapsed.push(key);
    saveHistoryPrefs(state, { collapsed: collapsed });
  }

  // A replaced or unmounted card reports nothing the owner chose.
  function isOnScreen(state, selector, element) {
    return !state.unmounted && state.container.isConnected !== false &&
      Array.prototype.indexOf.call(state.container.querySelectorAll(selector), element) !== -1;
  }

  function clearHistoryFilters(state, filters) {
    filters.status = "all";
    filters.role = [];
    filters.model = [];
    saveHistoryPrefs(state, { status: "all", role: [], model: [] });
    render(state);
  }

  // The key names one stored session. The panel only hands it back; whoever
  // owns the cards resolves it, and an unresolved key opens nothing.
  function openHistorySession(state, sessionKey, button) {
    // A button that was repainted away, under another grant too, opens nothing.
    if (!isOnScreen(state, "[data-council-history-open]", button)) return;
    function failed() {
      if (!isOnScreen(state, "[data-council-history-open]", button)) return;
      button.setAttribute("title", "This session could not be opened");
      var live = state.container.querySelector("[data-council-live]");
      if (live) live.textContent = "This session could not be opened.";
    }
    var result;
    try {
      result = state.openSession(sessionKey, { conversationId: state.conversationId });
    } catch (err) {
      return failed();
    }
    Promise.resolve(result).then(function (opened) { if (opened !== true) failed(); }, failed);
  }

  /** The rows' session keys that name exactly one stored row. */
  function uniqueSessionKeys(records) {
    var counts = new Map();
    records.forEach(function (entry) {
      var key = entry && entry.sessionKey;
      if (typeof key === "string" && /^[0-9a-f]{64}$/.test(key)) counts.set(key, (counts.get(key) || 0) + 1);
    });
    return new Set(Array.from(counts.keys()).filter(function (key) { return counts.get(key) === 1; }));
  }

  function filtersActive(filters) {
    return filters.status !== "all" || filters.role.length > 0 || filters.model.length > 0;
  }

  /** The distinct values of a list, in the order they first appear. */
  function distinctValues(values) {
    var seen = new Set(), out = [];
    values.forEach(function (value) {
      if (value === null || value === undefined || value === "") return;
      if (seen.has(value)) return;
      seen.add(value);
      out.push(value);
    });
    return out;
  }

  /**
   * The stored status group a filter matches on: the exact category the row's
   * chip displays, so Cancelling, Recovering and Needs reconciliation keep
   * their own state names. Running only also requires the host's live proof in
   * filterHistoryRecords, so a stale stored run is never claimed live and a
   * recovering session is never counted as running.
   */
  function historyStatusKey(entry) {
    return String((historyStateChip(entry) || {}).label || "").toLowerCase();
  }

  /** The stored rows that pass every filter. Filtering never reorders. */
  function filterHistoryRecords(records, filters) {
    return records.filter(function (entry) {
      if (filters.status && filters.status !== "all") {
        if (filters.status === "running") {
          if (!entry || entry.live !== true || historyStatusKey(entry) !== "running") return false;
        } else if (filters.status === "waiting") {
          var shown = historyStatusKey(entry);
          if (shown !== "waiting" && shown !== "waiting for follow-up") return false;
        } else if (historyStatusKey(entry) !== filters.status) return false;
      }
      if (filters.role.length && filters.role.indexOf(roleLabel(entry && entry.role)) === -1) return false;
      if (filters.model.length) {
        var model = modelLabel(entry && entry.model);
        if (model.missing || filters.model.indexOf(model.label) === -1) return false;
      }
      return true;
    });
  }

  /**
   * The stored rows, grouped the way the owner asked for. The rows themselves
   * are never changed, only the headings between them.
   */
  function groupAssignmentHistory(records, mode) {
    if (mode === "none") return [{ key: "", label: "", rows: records }];
    var buckets = new Map();
    records.forEach(function (entry) {
      var key = mode === "role" ? roleGroupKey(entry)
        : mode === "model" ? modelLabel(entry && entry.model).label
        : historyStateChip(entry).label;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(entry);
    });
    var groups = [];
    buckets.forEach(function (rows, key) {
      // The heading names the role the way the other surfaces name it.
      var label = mode === "role" ? roleLabel(rows[0] && rows[0].role) : key;
      groups.push({ key: key, label: label, rows: rows });
    });
    return groups;
  }
  /**
   * The active role groups: one box per role, stacked, one row per session.
   * Only recorded sessions are shown, and the rows keep the stored order.
   */
  /**
   * The active role groups: one box per role, stacked, one row per session.
   *
   * Only a live session is active. A stored record is the last recorded
   * state, never live evidence, so it stays in the Assignment history.
   */
  function activeRoleGroups(doc, records) {
    var wrap = node(doc, "div", { "data-council-role-groups": "" });
    var title = node(doc, "h4", { "data-council-role-groups-title": "" }, "Active roles");
    wrap.appendChild(title);
    var byRole = new Map();
    (records || []).forEach(function (entry) {
      if (!entry || entry.live !== true) return;
      if (!isOpenStatus(entry.status)) return;
      var key = roleGroupKey(entry.role);
      if (!byRole.has(key)) byRole.set(key, []);
      byRole.get(key).push(entry);
    });
    // No open session means no active group: the heading alone would be noise.
    if (!byRole.size) return null;
    byRole.forEach(function (rows, key) {
      var role = rows.length ? roleLabel(rows[0].role) : "Unassigned";
      var box = node(doc, "section", { "data-council-role-group": "", "data-role": key });
      // The accent travels as an attribute, so the surface never depends on
      // inline style support.
      box.setAttribute("data-acp-role-accent", key);
      var head = node(doc, "div", { "data-council-role-group-head": "" });
      head.appendChild(node(doc, "strong", { "data-council-role-group-role": "" }, role));
      head.appendChild(node(doc, "span", { "data-council-role-group-count": "" },
        rows.length + (rows.length === 1 ? " session" : " sessions")));
      box.appendChild(head);
      var list = node(doc, "ul", { "data-council-role-group-items": "" });
      list.setAttribute("role", "list");
      rows.forEach(function (entry) {
        var model = modelLabel(entry && entry.model);
        var status = statusPresentation(entry && entry.status);
        var row = node(doc, "li", { "data-council-role-row": "" });
        row.appendChild(node(doc, "span", {
          "data-council-role-row-model": "", "data-missing": model.missing ? "" : null
        }, model.label));
        row.appendChild(node(doc, "span", {
          "data-council-role-row-status": "", "data-tone": status.tone
        }, status.label));
        list.appendChild(row);
      });
      box.appendChild(list);
      wrap.appendChild(box);
    });
    wrap.appendChild(node(doc, "style", null, ROLE_GROUP_STYLE + roleGroupAccentStyle()));
    return wrap;
  }
  function assignmentsSentence(assignments) {
    var mainRoles = [], externalRoles = [], other = [], selfReview = false;
    for (var i = 0; i < assignments.length; i++) {
      var entry = assignments[i] || {};
      if (entry.selfReviewFlag === true) selfReview = true;
      var label = entry.role ? roleLabel(entry.role) : "a role";
      if (entry.ownerType === "main_explicit") mainRoles.push(label);
      else if (entry.ownerType === "external") externalRoles.push(label);
      else other.push(label + " " + safeText(entry.ownerType, "unassigned"));
    }
    var parts = [];
    if (mainRoles.length > 0) parts.push("Main owns " + joinRoles(mainRoles) + " (explicitly assigned)");
    if (externalRoles.length > 0) parts.push(joinRoles(externalRoles) + (externalRoles.length === 1 ? " remains" : " remain") + " external");
    for (var j = 0; j < other.length; j++) parts.push(other[j]);
    var sentence = parts.length > 0 ? parts.join("; ") + "." : "Assignments are recorded for this task.";
    if (sentence.length > 240) {
      sentence = assignments.length + " current assignments. Main owns " + mainRoles.length +
        " explicitly. External agents have " + externalRoles.length + ". See Details for individual roles.";
    }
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

  // The host can supply placeholder values for an unavailable dimension.
  function dimensionKnown(dimension) {
    return Boolean(dimension) && typeof dimension === "object" &&
      dimension.presence !== "unavailable" && dimension.presence !== "unsupported" &&
      dimension.presence !== "not_applicable";
  }
  function unreportedDimensionLabel(dimension) {
    if (dimension && dimension.presence === "unsupported") return "Unsupported";
    if (dimension && dimension.presence === "not_applicable") return "Not applicable";
    return "Unavailable";
  }
  function reportedCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }
  function enabledRolesText(availability) {
    if (!dimensionKnown(availability)) return null;
    var count = availability.enabledCount;
    if (reportedCount(count)) return count + " " + plural(count, "role", "roles") + " enabled";
    var roles = availability.roles;
    return Array.isArray(roles) && roles.length > 0 ? joinRoles(roles.map(roleLabel)) + " enabled" : null;
  }
  function dutiesKnown(view) {
    return dimensionKnown(view.duties) && Array.isArray(view.duties.obligations);
  }

  // "Direct" says the council has nothing to do for this request. That is
  // only a claim the host's availability and duty facts can support, so
  // without them the chip never claims "Direct", and a reported required duty
  // with no assignment yet is a pending duty. Live active/waiting sessions
  // take precedence over missing metadata, and historical or missing metadata
  // alone stays calm ("History" / "Not reported") instead of scary "Uncertain".
  function quietSummary(out, view, sessions) {
    if (sessions && sessions.active > 0) {
      out.chip = "Active";
      out.glyph = "▶";
      out.tone = "active";
      out.sentence = sessions.active + " active " + plural(sessions.active, "session", "sessions") +
        (sessions.waiting > 0 ? ", " + sessions.waiting + " waiting for follow-up" : "") + ".";
      return;
    }
    if (sessions && sessions.waiting > 0) {
      out.chip = "Waiting";
      out.glyph = "◷";
      out.tone = "waiting";
      out.sentence = sessions.waiting + " open " + plural(sessions.waiting, "session", "sessions") + " waiting for follow-up.";
      return;
    }
    if (dutiesKnown(view) && view.duties.obligations.length > 0) {
      var counts = dutyCounts(view.duties.obligations);
      out.chip = counts.open ? "Duty pending" : counts.settled ? "Duties settled" : "Duties met";
      out.glyph = counts.open ? "◷" : "✓";
      out.tone = counts.open ? "waiting" : "ok";
      out.sentence = quietSentence(view);
      return;
    }
    if (sessions) {
      out.chip = "History";
      out.glyph = "·";
      out.tone = "muted";
      out.sentence = sessions.sentence;
      return;
    }
    out.sentence = quietSentence(view);
    if (!enabledRolesText(view.availability) || !dutiesKnown(view)) {
      out.chip = "Not reported";
      out.glyph = "◌";
      out.tone = "muted";
    } else {
      out.chip = "Direct";
      out.glyph = "·";
      out.tone = "neutral";
    }
  }

  function quietSentence(view) {
    var enabled = enabledRolesText(view.availability);
    var haveDuties = dutiesKnown(view);
    var duties = haveDuties ? view.duties.obligations : [];
    var counts = dutyCounts(duties);
    var dutySentence = !counts.total ? null
      : (counts.open && counts.open < counts.total ? counts.open + " of " : "") + counts.total +
        " required " + plural(counts.total, "duty", "duties") + " " +
        (counts.open ? "open." : counts.settled ? "settled." : "met.");
    // Only a fully reported pair of facts can say none is needed. A missing
    // half is named as such and the provenance is not claimed.
    if (!enabled && !haveDuties) return "Role availability and required duties are not reported.";
    if (!haveDuties) return enabled + " · required duties not reported.";
    if (!enabled) return "Role availability not reported · " + (dutySentence || "no required duties recorded.");
    var provenance = "Baseline only";
    for (var i = 0; i < duties.length; i++) {
      if (duties[i] && duties[i].policyProvenance === "overlay_applied") provenance = "Overlay applied";
    }
    return provenance + " · " + enabled + ", " +
      (dutySentence || "none needed for this request.");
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

  function rolePillColorStyle() {
    return Object.keys(ROLE_NAME_COLORS).map(function (key) {
      return "[data-council-role-pill][data-acp-role-name=\"" + key + "\"]" +
        "{color:light-dark(" + ROLE_NAME_COLORS[key].join(",") + ");" +
        "border-color:color-mix(in srgb,light-dark(" + ROLE_NAME_COLORS[key].join(",") + ") 36%,transparent);" +
        "background:color-mix(in srgb,light-dark(" + ROLE_NAME_COLORS[key].join(",") + ") 11%,transparent)}";
    }).join("");
  }

  function recapRoleColorStyle() {
    return Object.keys(ROLE_NAME_COLORS).map(function (key) {
      return "[data-council-recap-role][data-acp-role-name=\"" + key + "\"]" +
        "{color:light-dark(" + ROLE_NAME_COLORS[key].join(",") + ")}";
    }).join("");
  }

  var TONE_STYLE =
    "[data-tone=active]{color:light-dark(#166534,#86efac);border-color:light-dark(#2a7a4b,#4ea670);" +
    "background:color-mix(in srgb,light-dark(#16a34a,#4ade80) 12%,transparent)}" +
    "[data-tone=waiting]{color:light-dark(#92400e,#fcd34d);border-color:light-dark(#d97706,#f59e0b);" +
    "background:color-mix(in srgb,light-dark(#d97706,#f59e0b) 12%,transparent)}" +
    "[data-tone=assigned]{color:light-dark(#0369a1,#7dd3fc);border-color:light-dark(#0284c7,#38bdf8);" +
    "background:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 12%,transparent)}" +
    "[data-tone=info]{color:light-dark(#0e7490,#67e8f9);border-color:light-dark(#0891b2,#22d3ee);" +
    "background:color-mix(in srgb,light-dark(#0891b2,#22d3ee) 11%,transparent)}" +
    "[data-tone=ok]{color:light-dark(#166534,#86efac);border-color:light-dark(#16a34a,#34d399);" +
    "background:color-mix(in srgb,light-dark(#16a34a,#34d399) 12%,transparent)}" +
    "[data-tone=warning]{color:light-dark(#92400e,#fcd34d);border-color:light-dark(#d97706,#f59e0b);" +
    "background:color-mix(in srgb,light-dark(#d97706,#f59e0b) 12%,transparent)}" +
    "[data-tone=uncertain]{color:light-dark(#9a3412,#fdba74);border-color:light-dark(#ea580c,#fb923c);" +
    "background:color-mix(in srgb,light-dark(#ea580c,#fb923c) 12%,transparent)}" +
    "[data-tone=danger]{color:light-dark(#9f1239,#fda4af);border-color:light-dark(#e11d48,#fb7185);" +
    "background:color-mix(in srgb,light-dark(#e11d48,#fb7185) 12%,transparent)}" +
    "[data-tone=neutral]{color:color-mix(in srgb,CanvasText 80%,Canvas);border-color:color-mix(in srgb,CanvasText 22%,transparent);" +
    "background:color-mix(in srgb,CanvasText 5%,transparent)}" +
    "[data-tone=muted]{color:color-mix(in srgb,CanvasText 64%,Canvas);border-color:color-mix(in srgb,CanvasText 20%,transparent);" +
    "border-style:dashed;background:transparent}";

  var BAND_STYLE = "[data-council-activity-view]{display:grid;gap:8px;box-sizing:border-box;max-width:100%;margin:0;font:inherit;font-size:12.5px;line-height:1.45;" +
    "container-type:inline-size;container-name:council-band;" +
    "border:1px solid color-mix(in srgb,CanvasText 16%,transparent);border-radius:10px;" +
    "padding:9px 12px;background:" + ACTIVITY_SURFACE + ";color:CanvasText}" +
    "[data-council-chip],[data-council-overview]>summary [data-council-title],[data-council-details]>summary [data-council-title]{display:inline-flex;align-items:center;gap:5px;" +
    "font-size:12px;font-weight:600;line-height:1.45;white-space:nowrap;" +
    "border:1px solid color-mix(in srgb,CanvasText 26%,transparent);border-radius:999px;padding:1px 9px;margin:0}" +
    "[data-council-summary]{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin:0;min-width:0;" +
    "font-size:12.5px;font-weight:400;line-height:1.45;color:color-mix(in srgb,CanvasText 84%,Canvas);overflow-wrap:anywhere}" +
    "[data-council-counter]{display:inline-flex;align-items:center;margin:0;padding:1px 8px;" +
    "border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:999px;font-size:11.5px;font-weight:500;line-height:1.45;" +
    "color:color-mix(in srgb,CanvasText 78%,Canvas);background:color-mix(in srgb,CanvasText 4%,transparent)}" +
    "[data-council-facts]{display:grid;grid-template-columns:minmax(0,1fr);align-items:stretch;gap:8px;min-width:0}" +
    "[data-council-fact-card]{display:flex;flex-direction:column;gap:5px;min-width:0;padding:7px 10px;border-radius:9px;" +
    "border:1px solid color-mix(in srgb,var(--acp-council-group-accent,#94a3b8) 28%,color-mix(in srgb,CanvasText 14%,transparent));" +
    "background:color-mix(in srgb,var(--acp-council-group-accent,#94a3b8) 5%,transparent)}" +
    "[data-council-fact-card-title]{font-size:11px;font-weight:600;line-height:1.3;letter-spacing:.01em;" +
    "color:color-mix(in srgb,var(--acp-council-group-accent,#94a3b8) 66%,CanvasText)}" +
    "[data-council-fact-card-rows]{display:grid;gap:4px;min-width:0}" +
    "[data-council-fact]{display:grid;grid-template-columns:minmax(0,1fr);gap:3px;min-width:0}" +
    "[data-council-fact]+[data-council-fact]{padding-top:4px;border-top:1px dotted color-mix(in srgb,CanvasText 16%,transparent)}" +
    "[data-council-fact-label]{font-size:11px;font-weight:500;line-height:1.35;color:color-mix(in srgb,CanvasText 58%,Canvas);white-space:nowrap}" +
    "[data-council-fact-values]{display:flex;flex-wrap:wrap;align-items:center;gap:3px 4px;min-width:0}" +
    "[data-council-badge],[data-council-role-pill]{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;" +
    "border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:999px;font-size:11.5px;font-weight:600;line-height:1.4;white-space:nowrap}" +
    "[data-council-overview-body] [data-council-fact-values] :is([data-council-badge],[data-council-role-pill]){padding:0 6px;font-size:11px;line-height:1.45}" +
    "[data-council-badge][data-zero]{opacity:.68;font-weight:500}" +
    "[data-council-role-pill]{color:CanvasText;background:color-mix(in srgb,CanvasText 6%,transparent)}" +
    "[data-council-note]{font-size:11.5px;font-weight:400;line-height:1.4;color:color-mix(in srgb,CanvasText 60%,Canvas);overflow-wrap:anywhere}" +
    "[data-council-owner-label]{font-size:12px;font-weight:500;color:color-mix(in srgb,CanvasText 74%,Canvas)}" +
    "[data-council-sep]{color:color-mix(in srgb,CanvasText 42%,Canvas);user-select:none}" +
    TONE_STYLE + rolePillColorStyle() +
    // The band is only a wrapper when the overview or recap disclosure draws the one outline.
    "[data-council-activity-view][data-council-panel],[data-council-activity-view]:has(>[data-council-overview]){display:block;padding:0;border:0;border-radius:0;background:transparent}" +
    accordionStyle("[data-council-overview]", "[data-council-overview]>summary") +
    "[data-council-overview]>summary{flex-wrap:wrap;gap:4px 8px;min-width:0}" +
    "[data-council-overview][open]>summary{border-bottom:1px solid color-mix(in srgb,CanvasText 15%,transparent)}" +
    "[data-council-overview-title]" + HEADING_TYPE +
    "[data-council-overview]>summary [data-council-counter]{margin:0 0 0 auto;font-size:11.5px;line-height:1.45}" +
    "[data-council-overview-body]{container-type:inline-size;container-name:council-overview;display:grid;gap:8px;min-width:0;padding:10px 14px 12px}" +
    "[data-council-overview-lead]{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;min-width:0}" +
    "@container council-overview (min-width:30rem){[data-council-facts]{grid-template-columns:repeat(2,minmax(0,1fr))}}" +
    "@container council-overview (min-width:46rem){" +
    "[data-council-facts][data-group-count=\"3\"]{grid-template-columns:repeat(3,minmax(0,1fr))}}" +
    accordionStyle("[data-council-details]", "[data-council-details]>summary") +
    "[data-council-details]>summary{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px}" +
    "[data-council-overview-body]>[data-council-details]{border-radius:9px;border-color:color-mix(in srgb,CanvasText 14%,transparent);background:color-mix(in srgb,CanvasText 2%,transparent)}" +
    "[data-council-overview-body]>[data-council-details]>summary{padding:7px 10px;font-size:12px;font-weight:600;line-height:1.4}" +
    "[data-council-overview-body]>[data-council-details][open]>summary{border-bottom:1px solid color-mix(in srgb,CanvasText 14%,transparent)}" +
    "[data-council-details-title]{font-size:12px;font-weight:600;line-height:1.4;color:CanvasText}" +
    "[data-council-details-count]{margin:0 0 0 auto;font-size:11px;font-weight:500;line-height:1.4;color:color-mix(in srgb,CanvasText 60%,Canvas);white-space:nowrap}" +
    "[data-council-summary-head]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;flex:1 1 18rem;min-width:0}" +
    "[data-council-details]>summary [data-council-summary]{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:1.4}" +
    "[data-council-details]>summary [data-council-counter]{margin:0 0 0 auto;font-size:11.5px;line-height:1.45}" +
    "[data-council-details]>summary [data-council-facts]{flex:1 0 100%;padding-left:15px;padding-top:2px}" +
    "[data-council-details]{container-type:inline-size;container-name:council-details}" +
    "@container council-details (max-width:34rem){" +
    "[data-council-details]>summary [data-council-summary]{flex-basis:100%}" +
    "[data-council-details]>summary [data-council-counter]{margin-left:0}" +
    "[data-council-details]>summary [data-council-facts]{padding-left:0}}" +
    "@container council-band (max-width:30rem){" +
    "[data-council-overview]>summary [data-council-counter]{margin-left:0}" +
    "[data-council-facts]{gap:6px}" +
    "[data-council-kv-row]{grid-template-columns:minmax(0,1fr);gap:2px}}" +
    "[data-council-details]>[data-council-scroll]{display:flex;flex-direction:column;gap:8px;padding:8px 10px 10px;" +
    "scrollbar-gutter:auto!important}" +
    "[data-council-details][open]{padding-bottom:0}" +
    // Each section is a bordered card with its own accent, so the drawer
    // reads as a set of named parts instead of one long column. The title
    // stays, so colour is never the only signal.
    "[data-council-section]{flex:none;margin:0;padding:8px 10px;" +
    "border:1px solid color-mix(in srgb,CanvasText 14%,transparent);" +
    "border-left:3px solid var(--acp-council-section-accent,color-mix(in srgb,CanvasText 18%,transparent));" +
    "border-radius:10px}" +
    "[data-council-section] h4{margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:.01em;" +
    "color:color-mix(in srgb,var(--acp-council-section-accent,CanvasText) 62%,CanvasText)}" +
    "[data-council-kv]{display:grid;gap:5px;margin:0;min-width:0}" +
    "[data-council-kv-row]{display:grid;grid-template-columns:minmax(6.5rem,auto) minmax(0,1fr);align-items:baseline;gap:4px 10px;min-width:0}" +
    "[data-council-kv-label]{margin:0;font-size:11.5px;font-weight:500;line-height:1.4;color:color-mix(in srgb,CanvasText 58%,Canvas)}" +
    "[data-council-kv-value]{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin:0;min-width:0;font-size:12px;line-height:1.45;color:CanvasText;overflow-wrap:anywhere}" +
    // One shape at every width: title and ID, state at the end, explanation on its own line.
    "[data-council-kv-row=duty]{grid-template-columns:minmax(0,1fr) fit-content(45%);gap:1px 10px;padding-top:6px;" +
    "border-top:1px solid color-mix(in srgb,CanvasText 12%,Canvas)}" +
    "[data-council-kv-row=duty]>[data-council-kv-label]{font-size:12px;color:CanvasText;overflow-wrap:anywhere}" +
    "[data-council-kv-row=duty]>[data-council-kv-label]+[data-council-kv-value]{justify-content:flex-end}" +
    "[data-council-kv-row=duty]>[data-council-duty-about]{grid-column:1/-1}" +
    "[data-council-duty-id]{margin-left:6px;font-size:11px;font-weight:400;white-space:nowrap;color:color-mix(in srgb,CanvasText 58%,Canvas)}" +
    "[data-council-duty-intro]{flex:1 0 100%}" +
    "[data-council-section] p,[data-council-section] dl{margin:2px 0;font-size:12px}" +
    // History only: one line at every width. The role names give way to a
    // count first, then the call count goes; the hidden text keeps them all.
    "[data-council-activity-view][data-council-recap-band]:not([data-council-panel]){padding:7px 12px}" +
    "[data-council-details]>summary[data-council-recap-summary]{flex-wrap:nowrap;padding:7px 12px}" +
    "[data-council-recap]{position:relative;display:flex;flex:1 1 auto;flex-wrap:nowrap;align-items:center;gap:10px;min-width:0;" +
    "overflow:hidden;white-space:nowrap;font-size:12.5px;font-weight:400;line-height:1.45}" +
    "[data-council-recap]>*{flex:none}" +
    "[data-council-activity-view] [data-council-recap]>[data-council-recap-title]{display:block;flex:0 1 auto;min-width:0;" +
    "overflow:hidden;text-overflow:ellipsis;padding:0;border:0;border-radius:0;background:transparent;color:CanvasText;" +
    "font-size:inherit;font-weight:600;line-height:inherit}" +
    "[data-council-recap-fact],[data-council-recap-role-count]{color:color-mix(in srgb,CanvasText 72%,Canvas);" +
    "font-variant-numeric:tabular-nums}" +
    "[data-council-recap-roles]{display:inline-flex;gap:8px;font-weight:500}" +
    "[data-council-recap-role-count]{display:none}" +
    recapRoleColorStyle() +
    "@container council-band (max-width:40rem){" +
    "[data-council-recap-roles=many]{display:none}[data-council-recap-role-count=many]{display:inline}}" +
    "@container council-band (max-width:28rem){" +
    "[data-council-recap-roles]{display:none}[data-council-recap-role-count]{display:inline}}" +
    "@container council-band (max-width:20rem){[data-council-recap-fact=calls]{display:none}}" +
    // Unconfirmed sessions make the row longer, so roles and calls give way
    // sooner. The unconfirmed count itself never shrinks or hides.
    "[data-council-recap-fact=unconfirmed]{color:CanvasText;font-weight:600}" +
    "@container council-band (max-width:48rem){" +
    "[data-council-recap=mixed]>[data-council-recap-roles=many]{display:none}" +
    "[data-council-recap=mixed]>[data-council-recap-role-count=many]{display:inline}}" +
    "@container council-band (max-width:36rem){" +
    "[data-council-recap=mixed]>[data-council-recap-roles]{display:none}" +
    "[data-council-recap=mixed]>[data-council-recap-role-count]{display:inline}}" +
    "@container council-band (max-width:30rem){[data-council-recap=mixed]>[data-council-recap-fact=calls]{display:none}}" +
    "@container council-band (max-width:26rem){[data-council-recap=mixed]>[data-council-recap-role-count]{display:none}}" +
    "[data-council-live],[data-council-recap-text]{position:absolute;width:1px;height:1px;overflow:hidden;" +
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

  // One accent per section. The card keeps its title, so the colour only
  // separates the parts and never carries the meaning alone.
  var SECTION_ACCENTS = {
    availability: "#22d3ee", duties: "#a78bfa", assignments: "#4ade80", progress: "#60a5fa",
    coverage: "#fbbf24", diversity: "#f472b6", critiqueAccounting: "#38bdf8",
    operationalUsage: "#bef264", holds: "#fb7185", completion: "#34d399", custody: "#94a3b8"
  };

  function sectionAccent(key) {
    return Object.prototype.hasOwnProperty.call(SECTION_ACCENTS, key) ? SECTION_ACCENTS[key] : "#94a3b8";
  }

  function rolePill(doc, role) {
    var key = roleNameKey(role);
    return node(doc, "span", {
      "data-council-role-pill": "",
      "data-acp-role-name": key
    }, roleLabel(role));
  }

  function statusBadge(doc, text, tone, attrs) {
    var merged = { "data-council-badge": "", "data-tone": tone || "neutral" };
    if (attrs) {
      Object.keys(attrs).forEach(function (k) { merged[k] = attrs[k]; });
    }
    return node(doc, "span", merged, text);
  }

  function kvRow(doc, label, valueNodes, rowKey) {
    var row = node(doc, "div", { "data-council-kv-row": rowKey || "" });
    var dt = node(doc, "dt", { "data-council-kv-label": "" });
    if (typeof label === "string") dt.textContent = label;
    else if (label) dt.appendChild(label);
    var dd = node(doc, "dd", { "data-council-kv-value": "" });
    for (var i = 0; i < valueNodes.length; i++) {
      if (valueNodes[i]) dd.appendChild(valueNodes[i]);
    }
    row.appendChild(dt);
    row.appendChild(dd);
    return row;
  }

  function dutyRowElement(doc, row) {
    var title = node(doc, "span", null);
    title.appendChild(node(doc, "span", { "data-council-duty-name": "" }, row.text.name));
    title.appendChild(node(doc, "span", { "data-council-duty-id": "" }, row.text.id || "No ID reported"));
    var element = kvRow(doc, title, [
      statusBadge(doc, row.state.label + (row.count > 1 ? " ×" + row.count : ""), row.state.tone),
      row.overlay ? statusBadge(doc, "Project policy", "assigned") : null
    ], "duty");
    var about = node(doc, "dd", { "data-council-kv-value": "", "data-council-duty-about": "" });
    about.appendChild(node(doc, "span", { "data-council-note": "" }, row.text.about));
    element.appendChild(about);
    return element;
  }

  function factGroup(doc, key, label, valueNodes) {
    var wrap = node(doc, "span", { "data-council-fact": key });
    wrap.appendChild(node(doc, "span", { "data-council-fact-label": "" }, label));
    var values = node(doc, "span", { "data-council-fact-values": "" });
    for (var i = 0; i < valueNodes.length; i++) {
      if (valueNodes[i]) values.appendChild(valueNodes[i]);
    }
    wrap.appendChild(values);
    return wrap;
  }

  var HUMAN_TOKENS = {
    baseline: "Baseline",
    overlay: "Overlay",
    baseline_only: "Baseline only",
    overlay_applied: "Overlay applied",
    main_explicit: "Main (explicit)",
    external: "External",
    unassigned: "Unassigned",
    observational: "Observational",
    same_family_fallback: "Same-family fallback",
    diverse: "Diverse families",
    unknown_family: "Unknown family",
    active_consumed: "Active",
    reserved: "Reserved",
    none: "None",
    open: "Open",
    verified: "Verified",
    owner_accepted: "Owner accepted (not verified)",
    unsupported: "Observation only",
    enforced: "Enforced",
    due: "Due",
    pending: "Pending",
    satisfied: "Satisfied",
    waived: "Waived",
    unavailable: "Unavailable",
    not_applicable: "Not applicable"
  };

  // Plain-language names for the sub-obligations in contract.v1.json, whose
  // coverageAndOrdinaryRelease text is the authority. This copy only explains a
  // duty: it never decides whether one applies or is met. A regression compares
  // both, so a contract change forces a wording review here.
  var DUTY_TEXT = {
    "G01.a": ["Confirm authority to act", "Current authority must cover the agent, how it is reached, the target and the effect."],
    "G01.b": ["Recheck authority before acting", "Authority is checked again immediately before the operation."],
    "G02.a": ["Classify evidence sensitivity", "Evidence needs a known sensitivity level and audience."],
    "G02.b": ["Check that sharing is allowed", "The recipient, transport, storage and retention must all be permitted."],
    "G03.a": ["Confirm who owns the work", "The agent doing the work must be its assigned owner or have a recorded transfer."],
    "G03.b": ["Respect role assignments", "Roles that are off or kept by Main are not sent out or shown as unassigned."],
    "G04.a": ["Avoid sending work twice", "Each request to an agent is recorded first. Earlier attempts and their effects are checked before a retry or replacement."],
    "G05.a": ["Use an independent judge", "The judge must not have contributed to the work or inherited its author's context."],
    "G05.b": ["Use distinct reviewers", "Where another rule requires coverage, it must come from separate eligible reviewers."],
    "G06.a": ["Match evidence to this version", "Evidence and judgments must refer to the current version of the work."],
    "G06.b": ["Check the current version itself", "The work itself needs a sufficient, up-to-date check for this step."],
    "S01.a": ["Plan first when required", "Planning is completed first, or the reason for skipping it is recorded."],
    "S01.b": ["Get Critic acceptance", "Each proposal that needs Critic acceptance must have it for its current version."],
    "S01.c": ["Name the exact decision", "Each required decision must identify its exact subject and version."],
    "S02.a": ["Resolve conflicting claims", "Every conflicting claim is released, isolated, transferred or held by one owner."],
    "S02.b": ["Protect uncommitted work", "Existing changes are attributed, then preserved, transferred or separated."],
    "S02.c": ["Confirm state before changing it", "A change must start from the latest recorded version and a fresh check of anything outside it."],
    "P01.a": ["Test allowed and denied access", "Targeted allow and deny checks must pass on the exact version."],
    "P01.b": ["Check access recovery", "Recovery behavior must be analyzed and adequate."],
    "P01.c": ["Get independent access review", "A favorable independent judgment must cover the exact version."],
    "P02.a": ["Confirm irreversible action details", "The scope, destination and preconditions must be established."],
    "P02.b": ["Set recovery limits", "The limits of recovery and containment must be established."],
    "P02.c": ["Challenge irreversible action first", "An independent challenge must finish favorably before the action."],
    "P03.a": ["Confirm release authority", "Authority must name this operation, destination and version."],
    "P03.b": ["Verify before and after release", "Earlier verification must be current, and the follow-up check must be defined."],
    "P03.c": ["Review release consequences", "A favorable independent judgment must cover every consequence that was not delegated."],
    "P04.a": ["Use the previously accepted policy", "A policy change is judged under the policy accepted before it."],
    "P04.b": ["Review policy changes independently", "A favorable independent review must cover changes that weaken or alter how rules are enforced."],
    "P05.a": ["Establish missing facts", "Missing facts must be established by evidence."],
    "P05.b": ["Challenge key technical reasoning", "Where required, important reasoning must pass an independent challenge."],
    "P05.c": ["Confirm the owner's intent", "Owner intent must come from a current decision that applies, or a new one."],
    "P06.a": ["Meet the local safeguard", "The project's trusted safeguard must be satisfied or shown not to apply."],
    "V01.a": ["Support the claimed result", "Evidence must support the result claimed, with no significant open finding against it."],
    "V01.b": ["State limits and skipped checks", "Limitations and checks that were not performed must be stated."],
    "V01.c": ["Keep repairs within limits", "Repair work must stay within the Council's repair limits."],
    "E01.a": ["Justify optional assignments", "An optional assignment names its contribution, who uses it and how it joins, or is left out."]
  };

  // The host sends the evaluator's resolution. Only "satisfied" means met; an
  // exception or owner ruling settles a duty without claiming that it was met.
  var DUTY_STATES = {
    satisfied: ["Met", "ok", "met"],
    owner_resolved: ["Settled by owner decision", "neutral", "settled"],
    excepted: ["Exception applied", "neutral", "settled"],
    waived: ["Waived", "neutral", "settled"],
    not_applicable: ["Not needed", "neutral", "settled"],
    outstanding: ["Not yet met", "waiting", "open"],
    due: ["Not checked yet", "waiting", "open"],
    pending: ["Not checked yet", "waiting", "open"]
  };

  function dutyText(ruleId) {
    var id = safeText(ruleId, "");
    if (Object.prototype.hasOwnProperty.call(DUTY_TEXT, id)) return { id: id, name: DUTY_TEXT[id][0], about: DUTY_TEXT[id][1] };
    return { id: id, name: "Unrecognized Council check", about: "This view has no description for this check." };
  }

  // An unfamiliar state keeps its own words and counts as open, never as met.
  function dutyState(duty) {
    var key = safeText(duty && duty.status, "due").toLowerCase();
    if (Object.prototype.hasOwnProperty.call(DUTY_STATES, key)) {
      return { label: DUTY_STATES[key][0], tone: DUTY_STATES[key][1], group: DUTY_STATES[key][2] };
    }
    return { label: humanToken(key, "Not checked yet"), tone: "waiting", group: "open" };
  }

  function dutyCounts(duties) {
    var counts = { total: duties.length, open: 0, met: 0, settled: 0 };
    duties.forEach(function (duty) { counts[dutyState(duty).group] += 1; });
    return counts;
  }

  function dutyCountBadges(doc, duties) {
    var counts = dutyCounts(duties), badges = [];
    if (!counts.total) return [statusBadge(doc, "None", "neutral", { "data-zero": "" })];
    if (counts.open) badges.push(statusBadge(doc, counts.open + " open", "waiting"));
    if (counts.met) badges.push(statusBadge(doc, counts.met + " met", "ok"));
    if (counts.settled) badges.push(statusBadge(doc, counts.settled + " settled", "neutral"));
    return badges;
  }

  function dutyFromOverlay(duty) {
    return Boolean(duty) && (duty.origin === "overlay" || duty.policyProvenance === "overlay_applied");
  }

  // Said once for the list; only a duty added by project policy is marked again.
  function dutySourceText(duties) {
    var overlay = duties.filter(dutyFromOverlay).length;
    if (!overlay) return "Standard Council rules";
    if (overlay === duties.length) return "Project policy";
    return "Standard Council rules, plus " + overlay + " from project policy";
  }

  // Open duties first, otherwise in host order. Rows that would read the same
  // become one row with a count, so the totals above still add up.
  function dutyRows(duties) {
    var rows = [], seen = new Map();
    duties.forEach(function (duty) {
      var text = dutyText(duty && duty.ruleId), state = dutyState(duty), overlay = dutyFromOverlay(duty);
      var key = JSON.stringify([text.id, state.label, overlay]);
      if (seen.has(key)) { seen.get(key).count += 1; return; }
      var row = { text: text, state: state, overlay: overlay, count: 1 };
      seen.set(key, row); rows.push(row);
    });
    return rows.filter(function (row) { return row.state.group === "open"; })
      .concat(rows.filter(function (row) { return row.state.group !== "open"; }));
  }

  function humanToken(value, fallback) {
    var raw = safeText(value, fallback || "");
    if (!raw) return fallback || "";
    var key = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HUMAN_TOKENS, key)) return HUMAN_TOKENS[key];
    return raw.replace(/_/g, " ").replace(/^\w/, function (c) { return c.toUpperCase(); });
  }

  function formatMoney(value) {
    if (typeof value === "number" && Number.isFinite(value)) return "$" + value.toFixed(2);
    return safeText(value, "—");
  }

  function appendSessionBadges(doc, target, sessions) {
    if (!sessions || !Array.isArray(sessions.items)) return;
    sessions.items.forEach(function (item) {
      target.push(statusBadge(doc, item.label, item.tone, item.title ? { title: item.title } : null));
    });
  }

  function appendProgressBadges(doc, target, progress, includeZeroes) {
    var stages = [
      ["active", "Active", "active"],
      ["uncertain", "Uncertain", "uncertain"],
      ["queuedDemand", "Queued", "waiting"],
      ["reserved", "Reserved", "waiting"],
      ["contacting", "Contacting", "waiting"],
      ["reconciling", "Reconciling", "waiting"],
      ["settled", "Settled", "neutral"]
    ];
    var reported = stages.filter(function (stage) { return reportedCount(progress[stage[0]]); });
    if (!reported.length) return 0;
    var nonZero = reported.filter(function (stage) { return progress[stage[0]] > 0; });
    var chosen = includeZeroes ? reported : (nonZero.length > 0 ? nonZero : reported.slice(0, 3));
    chosen.forEach(function (stage) {
      var val = progress[stage[0]];
      var isZero = val === 0;
      target.push(statusBadge(doc, stage[1] + " " + val, isZero ? "neutral" : stage[2], isZero ? { "data-zero": "" } : null));
    });
    return chosen.length;
  }

  function buildSummaryElement(doc, tag, view, summary) {
    var el = node(doc, tag, { "data-council-summary": "" });
    var assignments = currentRoles(view);
    if (summary.chip === "Assigned" && assignments.length > 0 && assignments.length <= 4 && summary.sentence.length <= 240) {
      var mainRoles = [], externalRoles = [], other = [], selfReview = false;
      for (var i = 0; i < assignments.length; i++) {
        var entry = assignments[i] || {};
        if (entry.selfReviewFlag === true) selfReview = true;
        if (entry.ownerType === "main_explicit") mainRoles.push(entry.role || "Unassigned");
        else if (entry.ownerType === "external") externalRoles.push(entry.role || "Unassigned");
        else other.push(entry);
      }
      var hasPrior = false;
      if (mainRoles.length > 0) {
        el.appendChild(node(doc, "span", { "data-council-owner-label": "" }, "Main owns"));
        mainRoles.forEach(function (r) { el.appendChild(rolePill(doc, r)); });
        el.appendChild(node(doc, "span", { "data-council-note": "" }, "explicit"));
        hasPrior = true;
      }
      if (externalRoles.length > 0) {
        if (hasPrior) el.appendChild(node(doc, "span", { "data-council-sep": "" }, "·"));
        externalRoles.forEach(function (r) { el.appendChild(rolePill(doc, r)); });
        el.appendChild(statusBadge(doc, externalRoles.length === 1 ? "External" : "External seats", "assigned"));
        hasPrior = true;
      }
      other.forEach(function (item) {
        if (hasPrior) el.appendChild(node(doc, "span", { "data-council-sep": "" }, "·"));
        el.appendChild(rolePill(doc, item.role));
        el.appendChild(statusBadge(doc, humanToken(item.ownerType, "Unassigned"), "muted"));
        hasPrior = true;
      });
      if (selfReview) {
        el.appendChild(statusBadge(doc, "Self-review — not independent", "danger"));
      }
      return el;
    }
    if (summary.chip === "History") {
      el.textContent = "Recorded session history.";
      return el;
    }
    if (summary.chip === "Not reported") {
      var hasRoles = Boolean(enabledRolesText(view.availability));
      var hasDuties = dutiesKnown(view);
      el.textContent = !hasRoles && !hasDuties
        ? "Role availability and duties not reported."
        : (!hasDuties ? "Required duties not reported." : "Role availability not reported.");
      return el;
    }
    el.textContent = summary.sentence;
    return el;
  }

  // Recorded history folds to one line, which names any unconfirmed sessions.
  // An unsettled call or any unfinished progress keeps the full summary.
  function historyOnly(view, summary) {
    var sessions = summary.sessions;
    if (summary.chip !== "History" || !sessions) return false;
    if (summary.counters.some(function (text) { return text.indexOf("Usage:") !== 0; })) return false;
    var pending = function (dimension, keys) {
      return dimensionKnown(dimension) && keys.some(function (key) { return dimension[key] > 0; });
    };
    return !pending(view.operationalUsage, ["callsReserved", "callsUncertain"]) &&
      !pending(view.progress, ["active", "uncertain", "queuedDemand", "reserved", "contacting", "reconciling"]);
  }

  function buildHistoryRecap(doc, view, summary, titleAttribute) {
    var historical = summary.sessions.historical;
    var unconfirmed = summary.sessions.unconfirmed;
    var counts = [];
    if (!unconfirmed) counts.push(["sessions", historical + " " + plural(historical, "session", "sessions")]);
    else {
      if (historical > 0) counts.push(["historical", historical + " historical"]);
      counts.push(["unconfirmed", unconfirmed + " unconfirmed"]);
    }
    // The same enabled roles the Roles fact lists in the full summary.
    var roles = dimensionKnown(view.availability) && Array.isArray(view.availability.roles) ? view.availability.roles : [];
    var usage = view.operationalUsage;
    var callsText = dimensionKnown(usage) && reportedCount(usage.callsActual)
      ? usage.callsActual + " " + plural(usage.callsActual, "call", "calls") : "";
    var spoken = ["Council history"].concat(counts.map(function (count) {
      return count[0] === "sessions" ? count[1] : count[1] + " " + plural(count[0] === "historical" ? historical : unconfirmed, "session", "sessions");
    }));
    if (roles.length) spoken.push("enabled roles: " + roles.map(roleLabel).join(", "));
    if (callsText) spoken.push(callsText);

    var row = node(doc, "span", { "data-council-recap": unconfirmed ? "mixed" : "", title: spoken.join(" · ") });
    row.appendChild(node(doc, "span", { "data-council-recap-text": "" }, spoken.join("; ") + "."));
    var titleAttributes = { "data-council-recap-title": "", "data-tone": summary.tone, "aria-hidden": "true" };
    titleAttributes[titleAttribute] = "";
    row.appendChild(node(doc, "span", titleAttributes, "Council history"));
    counts.forEach(function (count) {
      row.appendChild(node(doc, "span", { "data-council-recap-fact": count[0], "aria-hidden": "true" }, count[1]));
    });
    if (roles.length) {
      var size = roles.length > 2 ? "many" : "few";
      var names = node(doc, "span", { "data-council-recap-roles": size, "aria-hidden": "true" });
      roles.slice(0, 4).forEach(function (role) {
        names.appendChild(node(doc, "span", {
          "data-council-recap-role": "", "data-acp-role-name": roleNameKey(role)
        }, roleLabel(role)));
      });
      if (roles.length > 4) names.appendChild(node(doc, "span", null, "+" + (roles.length - 4)));
      row.appendChild(names);
      row.appendChild(node(doc, "span", { "data-council-recap-role-count": size, "aria-hidden": "true" },
        roles.length + " " + plural(roles.length, "role", "roles")));
    }
    if (callsText) row.appendChild(node(doc, "span", { "data-council-recap-fact": "calls", "aria-hidden": "true" }, callsText));
    return row;
  }

  function factCard(doc, key, title, accent, rows) {
    var kept = [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i]) kept.push(rows[i]);
    }
    if (!kept.length) return null;
    var card = node(doc, "section", { "data-council-fact-card": key, "aria-label": title });
    card.style.setProperty("--acp-council-group-accent", accent);
    card.appendChild(node(doc, "span", { "data-council-fact-card-title": "" }, title));
    var body = node(doc, "div", { "data-council-fact-card-rows": "" });
    for (var j = 0; j < kept.length; j++) body.appendChild(kept[j]);
    card.appendChild(body);
    return card;
  }

  function buildFactsStrip(doc, view, summary) {
    var strip = node(doc, "div", { "data-council-facts": "" });
    var sessionsFact = null;
    var sessions = summary.sessions;
    if (sessions) {
      var sessionNodes = [];
      appendSessionBadges(doc, sessionNodes, sessions);
      if (sessionNodes.length) sessionsFact = factGroup(doc, "sessions", "Sessions", sessionNodes);
    }

    var assignmentsFact = null;
    var current = currentRoles(view);
    if (current.length > 0) {
      var extCount = 0, mainCount = 0;
      current.forEach(function (entry) {
        if (entry.ownerType === "external") extCount++;
        else if (entry.ownerType === "main_explicit") mainCount++;
      });
      var assignNodes = [];
      if (extCount > 0) assignNodes.push(statusBadge(doc, extCount + " external", "assigned"));
      if (mainCount > 0) assignNodes.push(statusBadge(doc, mainCount + " main", "neutral"));
      if (!assignNodes.length) assignNodes.push(statusBadge(doc, current.length + " recorded", "assigned"));
      assignmentsFact = factGroup(doc, "assignments", "Assignments", assignNodes);
    } else if (view.assignments && !dimensionKnown(view.assignments)) {
      assignmentsFact = factGroup(doc, "assignments", "Assignments", [
        statusBadge(doc, unreportedDimensionLabel(view.assignments), "muted", {
          title: "Current assignments not reported — distinct from zero assignments"
        })
      ]);
    }

    var availability = view.availability || {};
    var roleNodes = [];
    if (dimensionKnown(view.availability)) {
      var availRoles = Array.isArray(availability.roles) ? availability.roles : [];
      if (availRoles.length > 0) {
        availRoles.slice(0, 4).forEach(function (r) { roleNodes.push(rolePill(doc, r)); });
        if (availRoles.length > 4) {
          roleNodes.push(statusBadge(doc, "+" + (availRoles.length - 4), "neutral"));
        }
      } else if (reportedCount(availability.enabledCount)) {
        roleNodes.push(statusBadge(doc, availability.enabledCount + " enabled", "neutral",
          availability.enabledCount === 0 ? { "data-zero": "" } : null));
      } else {
        roleNodes.push(statusBadge(doc, "Not reported", "muted", {
          title: "Role availability not reported — distinct from 0 enabled"
        }));
      }
    } else {
      roleNodes.push(statusBadge(doc, "Not reported", "muted", {
        title: "Role availability not reported — distinct from 0 enabled"
      }));
    }
    var rolesFact = factGroup(doc, "roles", "Roles", roleNodes);

    var dutyNodes = [];
    if (dutiesKnown(view)) {
      dutyNodes = dutyCountBadges(doc, view.duties.obligations);
    } else {
      dutyNodes.push(statusBadge(doc, unreportedDimensionLabel(view.duties), "muted", {
        title: "Required duties not reported — distinct from zero duties"
      }));
    }
    var dutiesFact = factGroup(doc, "duties", "Duties", dutyNodes);

    var progressFact = null;
    if (dimensionKnown(view.progress)) {
      var progressNodes = [];
      if (appendProgressBadges(doc, progressNodes, view.progress, false) > 0) {
        progressFact = factGroup(doc, "progress", "Progress", progressNodes);
      }
    }

    var usageFact = null;
    var usage = view.operationalUsage || {};
    if (dimensionKnown(view.operationalUsage)) {
      var usageNodes = [];
      if (reportedCount(usage.callsActual)) {
        usageNodes.push(statusBadge(doc,
          usage.callsActual + " " + plural(usage.callsActual, "call", "calls"),
          usage.callsActual > 0 ? "info" : "neutral",
          usage.callsActual === 0 ? { "data-zero": "" } : null));
      }
      if (reportedCount(usage.callsReserved) && usage.callsReserved > 0) {
        usageNodes.push(statusBadge(doc, usage.callsReserved + " reserved", "waiting"));
      }
      if (reportedCount(usage.callsUncertain) && usage.callsUncertain > 0) {
        usageNodes.push(statusBadge(doc, usage.callsUncertain + " uncertain", "uncertain"));
      }
      if (!reportedCount(usage.callsActual) && usageNodes.length > 0) {
        usageNodes.push(statusBadge(doc, "Actual unavailable", "muted"));
      }
      if (usageNodes.length > 0) usageFact = factGroup(doc, "usage", "Usage", usageNodes);
      else usageFact = factGroup(doc, "usage", "Usage", [
        statusBadge(doc, "Unavailable", "muted", { title: "Call count not reported — not confirmed as zero" })
      ]);
    } else if (view.operationalUsage) {
      usageFact = factGroup(doc, "usage", "Usage", [
        statusBadge(doc, unreportedDimensionLabel(view.operationalUsage), "muted", {
          title: "Operational usage not reported — not confirmed as zero"
        })
      ]);
    }

    var cards = [
      factCard(doc, "sessions-progress", "Sessions & progress", sectionAccent("progress"), [sessionsFact, progressFact]),
      factCard(doc, "assignments-roles", "Assignments & roles", sectionAccent("assignments"), [assignmentsFact, rolesFact]),
      factCard(doc, "duties-usage", "Duties & usage", sectionAccent("duties"), [dutiesFact, usageFact])
    ].filter(Boolean);
    strip.setAttribute("data-group-count", String(cards.length));
    for (var c = 0; c < cards.length; c++) strip.appendChild(cards[c]);
    return strip;
  }

  function sectionBody(doc, key, view, summary) {
    var list = node(doc, "dl", { "data-council-kv": "" });
    if (key === "availability") {
      var availability = view.availability || {};
      if (!dimensionKnown(view.availability)) {
        list.appendChild(kvRow(doc, "Roles", [
          statusBadge(doc, "Not reported", "muted"),
          node(doc, "span", { "data-council-note": "" }, "Not confirmed as zero")
        ], "roles"));
        return list;
      }
      var roles = Array.isArray(availability.roles) ? availability.roles : [];
      var roleVals = [];
      if (roles.length > 0) {
        roles.forEach(function (r) { roleVals.push(rolePill(doc, r)); });
        var count = reportedCount(availability.enabledCount) ? availability.enabledCount : roles.length;
        roleVals.push(node(doc, "span", { "data-council-note": "" }, count + " enabled"));
      } else if (reportedCount(availability.enabledCount)) {
        roleVals.push(statusBadge(doc, availability.enabledCount + " enabled", "neutral",
          availability.enabledCount === 0 ? { "data-zero": "" } : null));
      } else {
        roleVals.push(statusBadge(doc, "Not reported", "muted"));
        roleVals.push(node(doc, "span", { "data-council-note": "" }, "Not confirmed as zero"));
      }
      list.appendChild(kvRow(doc, "Roles", roleVals, "roles"));
      list.appendChild(kvRow(doc, "Eligibility", [
        statusBadge(doc, humanToken(availability.eligibilityState, "Observational"), "neutral")
      ], "eligibility"));
      return list;
    }
    if (key === "duties") {
      var duties = (view.duties && Array.isArray(view.duties.obligations)) ? view.duties.obligations : [];
      if (!dutiesKnown(view)) {
        list.appendChild(kvRow(doc, "Status", [
          statusBadge(doc, unreportedDimensionLabel(view.duties), "muted"),
          node(doc, "span", { "data-council-note": "" }, "Not confirmed as zero")
        ], "status"));
        return list;
      }
      var statusNodes = dutyCountBadges(doc, duties);
      if (dutyCounts(duties).open) {
        statusNodes.push(node(doc, "span", { "data-council-note": "", "data-council-duty-intro": "" },
          "The Council checks these automatically. Open checks still need evidence."));
      }
      list.appendChild(kvRow(doc, "Status", statusNodes, "status"));
      if (!duties.length) return list;
      var checkpoints = Array.from(new Set(duties.map(function (duty) { return safeText(duty && duty.scope, ""); })))
        .filter(function (scope) { return /^B\d{2}$/.test(scope); });
      list.appendChild(kvRow(doc, "Source", [
        node(doc, "span", null, dutySourceText(duties)),
        checkpoints.length ? node(doc, "span", { "data-council-note": "" }, "Checkpoint " + checkpoints.join(", ")) : null
      ], "source"));
      dutyRows(duties).forEach(function (row) {
        list.appendChild(dutyRowElement(doc, row));
      });
      return list;
    }
    if (key === "assignments") {
      var current = currentRoles(view);
      var sessions = summary && summary.sessions ? summary.sessions : recordedSessionSummary(view);
      if (!dimensionKnown(view.assignments) || !Array.isArray(view.assignments.roles)) {
        list.appendChild(kvRow(doc, "Current", [
          statusBadge(doc, unreportedDimensionLabel(view.assignments), "muted"),
          node(doc, "span", { "data-council-note": "" }, "Not confirmed as zero")
        ], "current"));
      } else {
        var currentSummary = [];
        if (current.length > 0) {
          var ext = current.filter(function (e) { return e && e.ownerType === "external"; }).length;
          var main = current.filter(function (e) { return e && e.ownerType === "main_explicit"; }).length;
          if (ext > 0) currentSummary.push(statusBadge(doc, ext + " external", "assigned"));
          if (main > 0) currentSummary.push(statusBadge(doc, main + " main", "neutral"));
          if (!currentSummary.length) currentSummary.push(statusBadge(doc, current.length + " recorded", "assigned"));
        } else {
          currentSummary.push(statusBadge(doc, "None", "neutral", { "data-zero": "" }));
        }
        list.appendChild(kvRow(doc, "Current", currentSummary, "current"));
        current.forEach(function (entry) {
          var rowVals = [
            statusBadge(doc, humanToken(entry.ownerType, "Unassigned"),
              entry.ownerType === "external" ? "assigned" : (entry.ownerType === "main_explicit" ? "neutral" : "muted"))
          ];
          if (entry.selfReviewFlag === true) {
            rowVals.push(statusBadge(doc, "Self-review — not independent", "danger"));
          }
          if (entry.reason) {
            rowVals.push(node(doc, "span", { "data-council-note": "" }, safeText(entry.reason, "")));
          }
          list.appendChild(kvRow(doc, rolePill(doc, entry.role), rowVals, "assignment"));
        });
      }
      if (sessions) {
        var sessionBadges = [];
        appendSessionBadges(doc, sessionBadges, sessions);
        list.appendChild(kvRow(doc, "Sessions", sessionBadges, "sessions"));
      }
      return list;
    }
    if (key === "progress") {
      var progress = dimensionKnown(view.progress) ? view.progress : {};
      var progressBadges = [];
      if (appendProgressBadges(doc, progressBadges, progress, true) > 0) {
        list.appendChild(kvRow(doc, "Stages", progressBadges, "stages"));
      } else {
        list.appendChild(kvRow(doc, "Status", [statusBadge(doc, "Unavailable", "muted")], "status"));
      }
      return list;
    }
    if (key === "coverage") {
      var subjects = (view.coverage && Array.isArray(view.coverage.subjects)) ? view.coverage.subjects : [];
      subjects.forEach(function (subject) {
        var vals = [
          statusBadge(doc, humanToken(subject.state, "Pending"),
            subject.state === "covered" || subject.state === "verified" ? "ok" : "waiting")
        ];
        if (subject.candidateDigestPrefix) {
          vals.push(node(doc, "span", { "data-council-note": "" }, "Candidate " + subject.candidateDigestPrefix));
        }
        list.appendChild(kvRow(doc, safeText(subject.subject, "Subject"), vals, "subject"));
      });
      return list;
    }
    if (key === "diversity") {
      var diversity = view.diversity || {};
      var divTone = diversity.state === "same_family_fallback" ? "warning"
        : (diversity.state === "diverse" ? "ok" : "muted");
      list.appendChild(kvRow(doc, "Status", [
        statusBadge(doc, humanToken(diversity.state, "Unknown family"), divTone)
      ], "status"));
      if (diversity.catalogBasis) {
        list.appendChild(kvRow(doc, "Catalog", [
          node(doc, "span", { "data-council-note": "" }, safeText(diversity.catalogBasis, ""))
        ], "catalog"));
      }
      if (diversity.correlatedBlindSpotNote) {
        list.appendChild(kvRow(doc, "Note", [
          node(doc, "span", { "data-council-note": "" }, safeText(diversity.correlatedBlindSpotNote, ""))
        ], "note"));
      }
      return list;
    }
    if (key === "critiqueAccounting") {
      var accounting = view.critiqueAccounting || {};
      if (accounting.presence === "unavailable") {
        list.appendChild(kvRow(doc, "Status", [statusBadge(doc, "Unavailable", "muted")], "status"));
        return list;
      }
      var roundTone = accounting.roundExhausted === true ? "warning"
        : (accounting.activeRoundState === "reserved" ? "waiting" : "active");
      list.appendChild(kvRow(doc, "Round", [
        statusBadge(doc, "Round " + accounting.activeRoundOrdinal + " of " + accounting.roundLimitEffective, roundTone),
        statusBadge(doc, accounting.roundExhausted === true ? "Exhausted" : humanToken(accounting.activeRoundState, "None"), roundTone),
        node(doc, "span", { "data-council-note": "" },
          accounting.roundConsumed + " of " + accounting.roundLimitEffective + " used · cap " + accounting.doctrineRoundMax)
      ], "round"));
      var assessVals = [
        statusBadge(doc, accounting.assessmentsArrived + " arrived",
          accounting.assessmentsArrived > 0 ? "ok" : "neutral",
          accounting.assessmentsArrived === 0 ? { "data-zero": "" } : null),
        statusBadge(doc, accounting.assessmentsPending + " pending",
          accounting.assessmentsPending > 0 ? "waiting" : "neutral",
          accounting.assessmentsPending === 0 ? { "data-zero": "" } : null)
      ];
      if (accounting.assessmentsDelayedOrIncomplete > 0) {
        assessVals.push(statusBadge(doc,
          accounting.assessmentsDelayedOrIncomplete + " delayed — delivery uncertain", "uncertain"));
      }
      list.appendChild(kvRow(doc, "Assessments", assessVals, "assessments"));
      return list;
    }
    if (key === "operationalUsage") {
      var usage = view.operationalUsage || {};
      var haveUsage = dimensionKnown(view.operationalUsage);
      var haveActualCalls = haveUsage && reportedCount(usage.callsActual);
      var callNodes = [];
      if (haveUsage) {
        if (haveActualCalls) {
          callNodes.push(statusBadge(doc,
            usage.callsActual + " " + plural(usage.callsActual, "call", "calls") + " actual",
            usage.callsActual > 0 ? "info" : "neutral",
            usage.callsActual === 0 ? { "data-zero": "" } : null));
        }
        if (reportedCount(usage.callsReserved)) {
          callNodes.push(statusBadge(doc, usage.callsReserved + " reserved",
            usage.callsReserved > 0 ? "waiting" : "neutral",
            usage.callsReserved === 0 ? { "data-zero": "" } : null));
        }
        if (reportedCount(usage.callsUncertain)) {
          callNodes.push(statusBadge(doc, usage.callsUncertain + " uncertain",
            usage.callsUncertain > 0 ? "uncertain" : "neutral",
            usage.callsUncertain === 0 ? { "data-zero": "" } : null));
        }
      }
      if (!haveActualCalls) {
        callNodes.push(statusBadge(doc, "Call count unavailable", "muted"));
      }
      list.appendChild(kvRow(doc, "Calls", callNodes, "calls"));
      if (haveUsage && (usage.spendActual != null || usage.spendBounded != null)) {
        var spendNodes = [];
        spendNodes.push(statusBadge(doc, formatMoney(usage.spendActual) + " actual",
          usage.spendActual != null ? "info" : "muted"));
        spendNodes.push(statusBadge(doc, formatMoney(usage.spendBounded) + " bounded",
          usage.spendBounded != null ? "neutral" : "muted"));
        list.appendChild(kvRow(doc, "Spend", spendNodes, "spend"));
      }
      return list;
    }
    if (key === "holds") {
      var holds = (view.holds && Array.isArray(view.holds.list)) ? view.holds.list : [];
      holds.forEach(function (hold) {
        var holdTone = hold.mode === "unsupported" ? "warning" : "danger";
        list.appendChild(kvRow(doc, "Hold", [
          statusBadge(doc, humanToken(hold.mode, "Observation only"), holdTone),
          statusBadge(doc, safeText(hold.code, "held"), "neutral"),
          node(doc, "span", null, safeText(hold.summary, "Held"))
        ], "hold"));
        if (hold.releasePath) {
          list.appendChild(kvRow(doc, "Release path", [
            node(doc, "span", { "data-council-note": "" }, safeText(hold.releasePath, ""))
          ], "release-path"));
        }
        if (hold.unaffectedWork) {
          list.appendChild(kvRow(doc, "Unaffected", [
            node(doc, "span", { "data-council-note": "" }, safeText(hold.unaffectedWork, ""))
          ], "unaffected"));
        }
      });
      return list;
    }
    if (key === "completion") {
      var completion = view.completion || {};
      var compTone = completion.state === "verified" ? "ok"
        : (completion.state === "owner_accepted" ? "warning" : "neutral");
      list.appendChild(kvRow(doc, "Status", [
        statusBadge(doc, humanToken(completion.state, "Open"), compTone)
      ], "status"));
      var qualifiers = Array.isArray(completion.qualifiers) ? completion.qualifiers : [];
      qualifiers.forEach(function (qualifier) {
        list.appendChild(kvRow(doc, "Qualifier", [
          node(doc, "span", { "data-council-note": "" }, safeText(qualifier, ""))
        ], "qualifier"));
      });
      return list;
    }
    if (key === "custody") {
      var custody = view.custody || {};
      if (custody.presence === "unavailable") {
        list.appendChild(kvRow(doc, "Status", [statusBadge(doc, "Unavailable", "muted")], "status"));
        return list;
      }
      var custodyVals = [statusBadge(doc, humanToken(custody.claimState, "None"), "neutral")];
      if (custody.dirtyCustodyHolder) {
        custodyVals.push(node(doc, "span", { "data-council-note": "" }, "Held by " + safeText(custody.dirtyCustodyHolder, "")));
      }
      if (custody.attributionClass) {
        custodyVals.push(statusBadge(doc, humanToken(custody.attributionClass, ""), "muted"));
      }
      list.appendChild(kvRow(doc, "Claim", custodyVals, "claim"));
      if (custody.releasePath) {
        list.appendChild(kvRow(doc, "Release path", [
          node(doc, "span", { "data-council-note": "" }, safeText(custody.releasePath, ""))
        ], "release-path"));
      }
      return list;
    }
    return list;
  }

  function sectionHasContent(key, view) {
    if (key === "availability" || key === "duties" || key === "assignments" || key === "operationalUsage") return true;
    if (key === "progress") return dimensionKnown(view.progress);
    if (key === "coverage") return view.coverage && Array.isArray(view.coverage.subjects) && view.coverage.subjects.length > 0;
    if (key === "diversity") return view.diversity && view.diversity.presence !== "unavailable";
    if (key === "critiqueAccounting") return view.critiqueAccounting && view.critiqueAccounting.presence !== "unavailable";
    if (key === "holds") return view.holds && Array.isArray(view.holds.list) && view.holds.list.length > 0;
    if (key === "completion") return true;
    if (key === "custody") return view.custody && view.custody.presence !== "unavailable";
    return false;
  }

  function buildDrawer(doc, view, detailsId, summary) {
    var body = scrollRegion(doc, "div", "Council details");
    body.setAttribute("id", detailsId);
    for (var i = 0; i < SECTIONS.length; i++) {
      if (!sectionHasContent(SECTIONS[i].key, view)) continue;
      var section = node(doc, "section", { "data-council-section": SECTIONS[i].key, "aria-label": SECTIONS[i].title });
      section.style.setProperty("--acp-council-section-accent", sectionAccent(SECTIONS[i].key));
      section.appendChild(node(doc, "h4", null, SECTIONS[i].title));
      section.appendChild(sectionBody(doc, SECTIONS[i].key, view, summary));
      body.appendChild(section);
    }
    return body;
  }

  // A repaint replaces every control, so the one that held keyboard focus gets
  // it back on its equivalent. A sort key is matched by column and scope, a
  // session button by the opaque key it opens; neither goes into the page.
  var historyOpenKeys = new WeakMap();
  function focusedHistoryControl(container, doc, previous, state, revoked) {
    var focused = doc.activeElement;
    if (!focused || typeof focused.getAttribute !== "function" ||
        typeof container.contains !== "function" || !container.contains(focused)) return null;
    if (focused.getAttribute("data-council-history-sort-select") !== null) return { control: "data-council-history-sort-select" };
    if (focused.getAttribute("data-council-history-sort-reset") !== null) return { control: "data-council-history-sort-reset" };
    var sortKey = focused.getAttribute("data-council-history-sort");
    if (sortKey) return { sort: sortKey, scope: focused.getAttribute("data-council-history-sort-scope") || "" };
    var openKey = historyOpenKeys.get(focused);
    if (openKey) return { open: openKey };
    if (revoked || !state || state.error === true || !state.view) return null;
    var summaryAttr = null;
    var owner = null;
    if (focused.getAttribute("data-council-overview-summary") !== null) {
      summaryAttr = "data-council-overview-summary";
      owner = previous && previous.overview;
    } else if (focused.getAttribute("data-council-details-summary") !== null) {
      summaryAttr = "data-council-details-summary";
      owner = previous && previous.details;
    } else if (focused.getAttribute("data-council-recap-summary") !== null) {
      summaryAttr = "data-council-recap-summary";
      owner = previous && previous.details;
    }
    if (!summaryAttr || !owner || owner.generation !== state.authzGeneration ||
        owner.task !== state.expectedTaskId) return null;
    return { summary: summaryAttr };
  }
  function restoreHistoryFocus(container, target, next) {
    if (!target) return;
    var found = null;
    if (target.control) {
      found = container.querySelectorAll("[" + target.control + "]")[0];
      // A disabled Reset cannot hold focus, so the list takes it instead.
      if (found && found.disabled) found = container.querySelectorAll("[data-council-history-sort-select]")[0];
    } else if (target.sort) {
      found = Array.prototype.filter.call(container.querySelectorAll("[data-council-history-sort]"), function (entry) {
        return entry.getAttribute("data-council-history-sort") === target.sort &&
          (entry.getAttribute("data-council-history-sort-scope") || "") === target.scope;
      })[0];
    } else if (target.summary) {
      // A nested Details summary inside a collapsed Overview is hidden and must not receive focus.
      if (target.summary === "data-council-details-summary" &&
          next && next.overview && next.overview.element && !next.overview.element.open) {
        return;
      }
      found = container.querySelectorAll("[" + target.summary + "]")[0];
      if (found && (found.hidden || (typeof found.closest === "function" && found.closest("[hidden]")))) return;
    } else {
      found = Array.prototype.filter.call(container.querySelectorAll("[data-council-history-open]"), function (entry) {
        return historyOpenKeys.get(entry) === target.open;
      })[0];
    }
    if (found && typeof found.focus === "function") found.focus();
  }
  function render(state) {
    var container = state.container;
    var doc = state.doc;
    if (!container || !doc) return;
    // Commit one replacement. Never detach a tall open drawer and measure
    // the chat at its collapsed height between refreshes.
    var previous = state.disclosures || {};
    var next = state.nextDisclosures = {};
    var positions = {};
    Object.keys(previous).forEach(function (name) {
      positions[name] = previous[name].region.scrollTop;
    });
    var fragment = doc.createDocumentFragment();
    renderContents(state, fragment, doc);
    // The history and its group cards keep their open state across the next
    // render, so a re-read never folds a card the owner opened.
    var shown = container.querySelectorAll("[data-council-history]")[0];
    if (shown) noteHistoryOpen(state, shown.open === true);
    // The cards still on screen belong to the grant that was just revoked. Their folds were
    // withheld with it, so the repaint must not write them back.
    var revoked = state.revokedRepaint === true;
    state.revokedRepaint = false;
    var cards = revoked ? [] : container.querySelectorAll("[data-council-history-group-card]");
    for (var card = 0; card < cards.length; card++) {
      noteGroupOpen(state, cards[card].getAttribute("data-council-history-group-card"), cards[card].open === true);
    }
    var focusTarget = focusedHistoryControl(container, doc, previous, state, revoked);
    container.replaceChildren(...fragment.children);
    restoreHistoryFocus(container, focusTarget, next);
    state.disclosures = next;
    Object.keys(next).forEach(function (name) {
      if (next[name].element.open && positions[name]) next[name].region.scrollTop = positions[name];
    });
  }

  function renderContents(state, container, doc) {
    if (state.error === true) {
      // Honest degradation: no synthetic verified badge, no dispatch (§5.2).
      container.appendChild(node(doc, "p", { "data-council-summary": "" }, "Status unavailable — re-read required."));
      return;
    }
    var view = state.view;
    if (!view) return;
    var records = recordedRoles(view);
    // The Assignment history is a Workbench surface. The inline seam never
    // carries it, and the compact expansion in the inline renderer owns the
    // role groups there.
    if (records.length && state.mode !== "inline") {
      // The live role groups belong to the compact expansion of the ACP
      // activity surface, which draws the same sessions from the same
      // list. Drawing them here as well showed the owner the same role
      // twice, so this surface keeps the stored history only.
      container.appendChild(assignmentHistory(doc, records, state));
    }
    var live = readLiveRows(state);
    state.lastLiveRowsSig = liveRowsSignature(live);
    var summary = summaryFor(view, live);
    var hasOpenSessions = Boolean(summary.sessions && (summary.sessions.active > 0 || summary.sessions.waiting > 0));
    var recap = historyOnly(view, summary);
    if (state.mode === "inline") {
      // B01 quiet rule: the ordinary inline thread surface renders nothing
      // unless there are live open sessions or recorded history to display.
      // The host's quiet flag does not count recorded sessions.
      var hasHistory = summary.chip === "History";
      if (view.quiet && view.quiet.inlineQuiet === true && !hasOpenSessions && !hasHistory) return;
      // The enclosing ACP activity disclosure owns live status and costs.
      // Keep safety holds, live delivery uncertainty, and live open sessions visible.
      if (view.availability && view.availability.acpEnabled === false &&
          !(view.holds && view.holds.list && view.holds.list.length) &&
          !(view.progress && view.progress.uncertain) &&
          !hasOpenSessions && !hasHistory) return;
    }
    var style = node(doc, "style", null, BAND_STYLE);
    var band = node(doc, "div", {
      "data-council-activity-view": "v1",
      "data-council-panel": state.mode === "inline" ? null : "",
      "data-council-recap-band": recap ? "" : null,
      "data-council-state": view.completion ? safeText(view.completion.state, "open") : "open",
      role: "group",
      "aria-label": "Council activity"
    });
    band.appendChild(style);
    if (state.mode === "inline" && recap) {
      band.appendChild(buildHistoryRecap(doc, view, summary, "data-council-chip"));
      band.appendChild(node(doc, "div", {
        "data-council-live": "", "aria-live": "polite", "aria-atomic": "true"
      }, ""));
      container.appendChild(band);
      return;
    }
    if (state.mode === "panel" && recap) {
      // History-only recap stays a single-line accordion directly in the band.
      var recapDetailsId = "council-activity-details-" + (state.serial || 0);
      var recapDetails = node(doc, "details", { "data-council-details": "" });
      var recapDisclosure = node(doc, "summary", {
        "aria-expanded": "false", "aria-controls": recapDetailsId, "data-council-recap-summary": ""
      });
      recapDisclosure.appendChild(buildHistoryRecap(doc, view, summary, "data-council-title"));
      recapDetails.addEventListener("toggle", function () {
        recapDisclosure.setAttribute("aria-expanded", recapDetails.open ? "true" : "false");
      });
      recapDetails.appendChild(recapDisclosure);
      var recapDrawer = buildDrawer(doc, view, recapDetailsId, summary);
      recapDetails.appendChild(recapDrawer);
      restoreDisclosure(state, recapDetails, recapDrawer, "details", undefined, recapDisclosure);
      band.appendChild(recapDetails);
    } else {
      // Both Preview (inline) and Workbench (panel) render the named Council
      // overview box matching Sessions by role: header, disclosure, open-only
      // divider, lead summary, and compact responsive grouped boxes.
      var isInline = state.mode === "inline";
      var overviewBodyId = "council-overview-body-" + (state.serial || 0);
      var overview = node(doc, "details", { "data-council-overview": "" });
      var overviewSummary = node(doc, "summary", {
        "data-council-overview-summary": "", "aria-expanded": "true", "aria-controls": overviewBodyId
      });
      overviewSummary.appendChild(node(doc, "span", { "data-council-overview-title": "" }, "Council overview"));
      var statusAttrs = { "data-tone": summary.tone };
      statusAttrs[isInline ? "data-council-chip" : "data-council-title"] = "";
      overviewSummary.appendChild(node(doc, "span", statusAttrs, summary.glyph + " " + summary.chip));
      var visibleCounters = summary.counters.filter(function (c) { return c.indexOf("Usage:") !== 0; });
      for (var j = 0; j < visibleCounters.length; j++) {
        overviewSummary.appendChild(node(doc, "span", { "data-council-counter": "" }, visibleCounters[j]));
      }
      overview.addEventListener("toggle", function () {
        overviewSummary.setAttribute("aria-expanded", overview.open ? "true" : "false");
      });
      var overviewBody = node(doc, "div", { "id": overviewBodyId, "data-council-overview-body": "" });
      var overviewLead = node(doc, "div", { "data-council-overview-lead": "" });
      overviewLead.appendChild(buildSummaryElement(doc, isInline ? "p" : "span", view, summary));
      overviewBody.appendChild(overviewLead);
      overviewBody.appendChild(buildFactsStrip(doc, view, summary));
      if (!isInline) {
        var detailsId = "council-activity-details-" + (state.serial || 0);
        var details = node(doc, "details", { "data-council-details": "" });
        var disclosure = node(doc, "summary", {
          "data-council-details-summary": "", "aria-expanded": "false", "aria-controls": detailsId
        });
        var drawer = buildDrawer(doc, view, detailsId, summary);
        var sectionCount = drawer.children ? drawer.children.length : 0;
        disclosure.appendChild(node(doc, "span", { "data-council-details-title": "" }, "Council details"));
        if (sectionCount > 0) {
          disclosure.appendChild(node(doc, "span", { "data-council-details-count": "" },
            sectionCount + " " + plural(sectionCount, "section", "sections")));
        }
        details.addEventListener("toggle", function () {
          disclosure.setAttribute("aria-expanded", details.open ? "true" : "false");
        });
        details.appendChild(disclosure);
        details.appendChild(drawer);
        restoreDisclosure(state, details, drawer, "details", undefined, disclosure);
        overviewBody.appendChild(details);
      }
      overview.appendChild(overviewSummary);
      overview.appendChild(overviewBody);
      restoreDisclosure(state, overview, overviewBody, "overview", true, overviewSummary);
      band.appendChild(overview);
    }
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

  // A shown status is only true while it is re-read: an idle session starts its
  // next turn without any authorization event. Reads recur only while the panel
  // history is on screen and a session can still change.
  var STATUS_POLL_MS = 10000;
  var IDLE_STATUS_POLL_MS = 60000;
  // Everything but the measurements. A change here needs a repaint.
  function statusSignature(view) {
    return JSON.stringify(view, function (key, value) {
      return key === "binding" || key === "generatedAt" || key === "telemetry" ? undefined : value;
    });
  }
  // Actively working sessions keep the 10s status cadence; open sessions that
  // are idle or waiting for follow-up still poll on a slower 60s cadence so a
  // follow-up transition is observed without hammering readCouncilActivityView
  // -> host.list every 10 seconds while idle.
  var ACTIVE_POLL_STATUSES = new Set(["running", "active", "working", "starting", "queued", "pending"]);
  var IDLE_POLL_DISPLAY_STATES = new Set(["waiting-follow-up", "idle", "stale", "saved"]);
  function hasLiveRecord(view) {
    var rows = view && view.assignments && view.assignments.roles;
    return Array.isArray(rows) && rows.some(function (entry) {
      return !!entry && entry.recorded === true && isOpenStatus(entry.status) && !isSettledReason(entry.reason) &&
        entry.displayState !== "saved" && (entry.displayState !== "failed" || entry.live === true);
    });
  }
  function hasBusyLiveRecord(view) {
    var rows = view && view.assignments && view.assignments.roles;
    return Array.isArray(rows) && rows.some(function (entry) {
      if (!entry || entry.recorded !== true || isSettledReason(entry.reason)) return false;
      var status = safeText(entry.status, "").trim().toLowerCase();
      if (!ACTIVE_POLL_STATUSES.has(status)) return false;
      var displayState = safeText(entry.displayState, "").trim().toLowerCase();
      if (IDLE_POLL_DISPLAY_STATES.has(displayState)) return false;
      return displayState !== "failed" || entry.live === true;
    });
  }
  function hasHiddenClass(element, computed) {
    if (computed && computed.display && computed.display !== "none") return false;
    if (element.classList && typeof element.classList.contains === "function" &&
        element.classList.contains("hidden")) return true;
    return typeof element.className === "string" && /(?:^|\s)hidden(?:\s|$)/.test(element.className);
  }
  function isContainerVisible(state) {
    var element = state.container;
    if (state.unmounted === true || state.doc.visibilityState === "hidden" ||
        element.isConnected === false) return false;
    var checkedCssVisibility = false;
    if (typeof element.checkVisibility === "function") {
      try {
        if (!element.checkVisibility({ visibilityProperty: true })) return false;
        checkedCssVisibility = true;
      } catch (err) { }
    }
    var view = state.doc && state.doc.defaultView;
    var child = null;
    for (; element && element !== state.doc; child = element, element = element.parentNode) {
      if (element.hidden === true || element.inert === true) return false;
      if (typeof element.hasAttribute === "function" &&
          (element.hasAttribute("hidden") || element.hasAttribute("inert"))) return false;
      if (typeof element.getAttribute === "function" &&
          element.getAttribute("aria-hidden") === "true") return false;
      if (String(element.tagName || "").toUpperCase() === "DETAILS" && !element.open &&
          (!child || String(child.tagName || "").toUpperCase() !== "SUMMARY")) return false;
      var style = element.style;
      if (style && (style.display === "none" || style.visibility === "hidden" ||
          style.contentVisibility === "hidden" ||
          (!style.display && typeof style.cssText === "string" &&
            /(?:^|;)\s*display\s*:\s*none\b/i.test(style.cssText)))) return false;
      var computed = null;
      var mayHaveHiddenClass = hasHiddenClass(element, null);
      if ((!checkedCssVisibility || mayHaveHiddenClass) && view && typeof view.getComputedStyle === "function") {
        try { computed = view.getComputedStyle(element); } catch (err) { computed = null; }
        if (computed && (computed.display === "none" || computed.visibility === "hidden" ||
            computed.contentVisibility === "hidden")) return false;
      }
      if (mayHaveHiddenClass && hasHiddenClass(element, computed)) return false;
    }
    return true;
  }
  function isShowing(state) {
    if (state.mode === "inline" || !isContainerVisible(state)) return false;
    var history = state.container.querySelector("[data-council-history]");
    if (history && !history.open) return false;
    return true;
  }
  function cancelPoll(state) {
    if (state.poll) state.poll.view.clearTimeout(state.poll.id);
    state.poll = null;
  }
  function schedulePoll(state) {
    cancelPoll(state);
    state.showing = isShowing(state);
    var view = state.doc && state.doc.defaultView;
    if (!state.showing || !state.pollWanted || state.flights.length ||
        !view || typeof view.setTimeout !== "function") return;
    var delay = state.pollBusy ? STATUS_POLL_MS : IDLE_STATUS_POLL_MS;
    state.poll = { view: view, id: view.setTimeout(function () {
      state.poll = null;
      state.showing = isShowing(state);
      if (state.showing && !state.flights.length) refresh(state, true);
    }, delay) };
  }
  // Opening or reopening reads at once. Any other toggle changes nothing.
  function syncShowing(state) {
    var visible = isContainerVisible(state);
    if (visible && state.liveRowsPending && state.view) {
      state.liveRowsPending = false;
      var sig = liveRowsSignature(readLiveRows(state));
      if (sig !== state.lastLiveRowsSig) {
        state.lastLiveRowsSig = sig;
        render(state);
      }
    }
    var showing = isShowing(state);
    var opened = showing && state.showing === false;
    state.showing = showing;
    if (!showing) cancelPoll(state);
    else if (opened && !state.flights.length) refresh(state, true);
  }
  // Only measurements changed: refill the rows already on screen, so focus,
  // scroll position and disclosures are left alone.
  function patchMetrics(state) {
    var history = state.container.querySelector("[data-council-history]");
    if (!history) return;
    var disclosures = state.nextDisclosures, chip = state.lastChip, sentence = state.lastSentence;
    var order = state.historyRowOrder;
    // The detached copy must not take over the record of what is on screen.
    state.nextDisclosures = {};
    var fragment = state.doc.createDocumentFragment();
    renderContents(state, fragment, state.doc);
    var reordered = state.historyRowOrder !== order;
    state.nextDisclosures = disclosures;
    state.lastChip = chip;
    state.lastSentence = sentence;
    state.historyRowOrder = order;
    // A new value moved a row under the active sort: the rows on screen would
    // keep their model buttons while the numbers changed places, so repaint.
    if (reordered) return render(state);
    var shown = history.querySelectorAll("[data-council-history-row]");
    var fresh = fragment.querySelectorAll("[data-council-history-row]");
    if (shown.length !== fresh.length) return render(state);
    // Only the usage cells after role, model and status are swapped, so a
    // focused model button stays where it is.
    for (var i = 0; i < shown.length; i++) {
      var row = shown[i];
      Array.from(row.children).slice(3).forEach(function (cell) { row.removeChild(cell); });
      Array.from(fresh[i].children).slice(3).forEach(function (cell) { row.appendChild(cell); });
    }
  }

  function refresh(state, polled) {
    cancelPoll(state);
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
      if (flight.cancelled) return;
      // A denied or unusable read is not a snapshot: the last rendered view is
      // stale for this caller and must not survive it. A read that was still
      // in flight when the denial landed is unauthorized too, so it must
      // never restore the view either.
      if (view && typeof view === "object" && typeof view.error === "string" && view.error.length > 0) {
        for (var d = 0; d < state.flights.length; d++) state.flights[d].cancelled = true;
        state.flights = [];
        state.view = null;
        state.highestSnapshotRevision = 0;
        state.error = true;
        state.pollWanted = false;
        closeRevokedHistory(state);
        render(state);
        return;
      }
      // Stale or out-of-order responses are discarded and can never restore
      // revoked details or a superseded badge (B11).
      if (!acceptSnapshot(view, state)) {
        schedulePoll(state);
        return;
      }
      var signature = statusSignature(view);
      // A new grant always repaints, even over identical rows.
      var unchanged = polled === true && !state.error && !!state.view && signature === state.statusSignature &&
        view.binding.authzGeneration === state.authzGeneration;
      state.statusSignature = signature;
      state.pollWanted = hasLiveRecord(view);
      state.pollBusy = hasBusyLiveRecord(view);
      state.error = false;
      state.view = view;
      if (view.binding.authzGeneration !== state.historyGrant) closeRevokedHistory(state);
      state.historyGrant = view.binding.authzGeneration;
      state.authzGeneration = view.binding.authzGeneration;
      state.expectedTaskId = view.binding.taskId;
      state.highestSnapshotRevision = view.binding.snapshotRevision;
      state.minAcceptedAuthzGeneration = Math.max(state.minAcceptedAuthzGeneration, view.binding.authzGeneration);
      if (unchanged) patchMetrics(state);
      else render(state);
      schedulePoll(state);
    }, function () {
      var index = state.flights.indexOf(flight);
      if (index >= 0) state.flights.splice(index, 1);
      if (flight.cancelled) return;
      // The transport failed: the last snapshot is not confirmed any more, so
      // it must not survive the failure.
      state.view = null;
      state.highestSnapshotRevision = 0;
      state.error = true;
      render(state);
      // A transport failure is often brief, so a live session is read again.
      schedulePoll(state);
    });
  }

  function onAuthzInvalidation(state, signal) {
    if (!signal || !Number.isSafeInteger(signal.authzGeneration)) return;
    // A scoped purge belongs to one conversation: another task's view must
    // not be cleared by it.
    if (signal.conversationId != null && signal.conversationId !== state.conversationId) return;
    if (signal.purge === true) {
      // This caller lost authority for this task. Every read still in flight
      // is unauthorized now, so none of them may restore a view the host no
      // longer serves to it.
      for (var p = 0; p < state.flights.length; p++) state.flights[p].cancelled = true;
      state.flights = [];
    } else {
      // Raise the floor, invalidate in-flight responses started under the new
      // generation, purge the cache, then re-read under the new generation.
      state.minAcceptedAuthzGeneration = Math.max(state.minAcceptedAuthzGeneration, signal.authzGeneration);
      for (var i = 0; i < state.flights.length; i++) {
        if (state.flights[i].startedGeneration < signal.authzGeneration) state.flights[i].cancelled = true;
      }
      state.flights = state.flights.filter(function (flight) { return !flight.cancelled; });
    }
    state.view = null;
    state.highestSnapshotRevision = 0;
    // Repaint at once: the cleared view must leave the surface before the
    // re-read lands, so a revoked detail is never left on screen.
    if (state.unmounted !== true) {
      if (signal.purge === true || signal.authzGeneration !== state.historyGrant) closeRevokedHistory(state);
      render(state);
      refresh(state);
    }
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
      // Opens one session card by its opaque key. Panel surfaces only.
      openSession: mode === "panel" && options && options.conversationId &&
        typeof options.openSession === "function" ? options.openSession : null,
      conversationId: (options && options.conversationId) || null,
      // The live sessions the caller observed. They are the only active
      // evidence; the stored records below are history.
      liveRows: options && typeof options.liveRows === "function" ? options.liveRows
        : (Array.isArray(options && options.liveRows) ? options.liveRows.slice() : []),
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
      lastLiveRowsSig: null,
      // The open group cards, by group key.
      historyGroupOpen: Object.create(null),
      unmounted: false,
      liveRowsPending: false,
      visibilityObserver: null,
      resizeObserver: null,
      unbind: null
    };
    // Restored before the first read, so the first paint already carries them.
    var prefs = storedHistoryPrefs(state);
    state.historyOpen = prefs.open;
    state.historyGrant = prefs.grant;
    state.historyGroupBy = prefs.groupBy;
    state.historySort = prefs.sort;
    state.historyFilters = { status: prefs.status, role: prefs.role, model: prefs.model };
    prefs.collapsed.forEach(function (key) { state.historyGroupOpen[key] = false; });
    states.set(serial, state);
    if (host && typeof host.onCouncilActivityAuthzInvalidation === "function") {
      state.unbind = host.onCouncilActivityAuthzInvalidation(function (signal) {
        onAuthzInvalidation(state, signal);
      });
    }
    if (host && typeof host.armCouncilActivityAuthzInvalidation === "function" && state.conversationId) {
      host.armCouncilActivityAuthzInvalidation(state.conversationId);
    }
    if (mode === "panel" && typeof doc.addEventListener === "function" &&
        typeof doc.removeEventListener === "function") {
      state.onShowing = function () { syncShowing(state); };
      // toggle does not bubble, so it is observed during capture.
      doc.addEventListener("toggle", state.onShowing, true);
      doc.addEventListener("visibilitychange", state.onShowing);
    }
    if (mode === "panel") {
      var view = doc && doc.defaultView;
      var MutationObserverCtor = (view && view.MutationObserver) ||
        (typeof MutationObserver === "function" ? MutationObserver : null);
      if (typeof MutationObserverCtor === "function") {
        try {
          var mo = new MutationObserverCtor(function () {
            if (state.unmounted !== true) syncShowing(state);
          });
          for (var node = container; node && node !== doc; node = node.parentNode) {
            mo.observe(node, {
              attributes: true,
              attributeFilter: ["style", "class", "hidden", "inert", "aria-hidden"]
            });
          }
          state.visibilityObserver = mo;
        } catch (err) { state.visibilityObserver = null; }
      }
      var ResizeObserverCtor = (view && view.ResizeObserver) ||
        (typeof ResizeObserver === "function" ? ResizeObserver : null);
      if (typeof ResizeObserverCtor === "function") {
        try {
          var ro = new ResizeObserverCtor(function () {
            if (state.unmounted !== true) syncShowing(state);
          });
          ro.observe(container);
          state.resizeObserver = ro;
        } catch (err) { state.resizeObserver = null; }
      }
    }
    state.showing = isShowing(state);
    refresh(state);
    return {
      refresh: function () { if (state.unmounted !== true) refresh(state); },
      syncVisibility: function () { if (state.unmounted !== true) syncShowing(state); },
      syncLiveRows: function () {
        if (state.unmounted === true || !state.view) return;
        if (!isContainerVisible(state)) {
          state.showing = false;
          state.liveRowsPending = true;
          cancelPoll(state);
          return;
        }
        state.liveRowsPending = false;
        var sig = liveRowsSignature(readLiveRows(state));
        if (sig === state.lastLiveRowsSig) return;
        state.lastLiveRowsSig = sig;
        render(state);
      },
      release: function () {
        if (state.unmounted) return;
        state.unmounted = true;
        cancelPoll(state);
        if (state.visibilityObserver) {
          try { state.visibilityObserver.disconnect(); } catch (err) { }
          state.visibilityObserver = null;
        }
        if (state.resizeObserver) {
          try { state.resizeObserver.disconnect(); } catch (err) { }
          state.resizeObserver = null;
        }
        if (state.onShowing) {
          doc.removeEventListener("toggle", state.onShowing, true);
          doc.removeEventListener("visibilitychange", state.onShowing);
        }
        for (var i = 0; i < state.flights.length; i++) state.flights[i].cancelled = true;
        state.flights = [];
        if (typeof state.unbind === "function") { try { state.unbind(); } catch (err) { } }
        if (host && typeof host.stopCouncilActivityAuthzInvalidation === "function" && state.conversationId) {
          try { host.stopCouncilActivityAuthzInvalidation(state.conversationId); } catch (err) { }
        }
        states.delete(serial);
        state.disclosures = state.nextDisclosures = null;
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

"use strict";

// The persistent ACP activity row the conversation thread renders below the
// latest turn. The factory is injected into the bundle as it is, so it
// carries no imports and stays self-contained.

function acpTaskInlineFactory() {
  "use strict";
  var mounts = new WeakMap();
  var expandedTasks = new Map();
  // A chat's conversation and Workbench each keep their Activity filters.
  var activityFilters = new Map();
  var activityViewPreferences = new Map();
  var lastActivityGroupSequence = 0;
  // The Last activity filter compares the latest recorded semantic timestamp
  // a session has. Observation and detail metadata are never activity.
  var LAST_ACTIVITY_LABELS = { any: "Any time", "6h": "Last 6 hours", "12h": "Last 12 hours",
    "24h": "Last 24 hours", older: "Older than 1 day" };
  var LAST_ACTIVITY_WINDOW_MS = { "6h": 6 * 60 * 60 * 1000, "12h": 12 * 60 * 60 * 1000,
    "24h": 24 * 60 * 60 * 1000 };
  // The session list is paginated so a busy task does not render hundreds of
  // session cards at once. Ten cards per page keeps the list scannable, and
  // the older/newer controls move between pages without losing filters.
  var ACTIVITY_PAGE_SIZE = 15;
  // The cost breakdown lists the sessions of the conversation, and one
  // session card is a few hundred nodes. A long conversation holds hundreds
  // of them, so only the first ones of a group are built; the rest wait
  // behind the group's "show more" control until the reader asks for them.
  var COST_SESSION_PAGE_SIZE = 25;
  // An expanded conversation opens on the two newest messages. Older pages
  // stay reachable through "Load 2 earlier messages" and "Load entire
  // conversation", so nothing becomes unreadable.
  var CONVERSATION_VISIBLE_MESSAGES = 2;
  function rememberExpanded(taskId, expanded) {
    expandedTasks.delete(taskId);
    expandedTasks.set(taskId, expanded);
    if (expandedTasks.size > 16) expandedTasks.delete(expandedTasks.keys().next().value);
  }
  function rememberCurrentTurnFilter(state) {
    if (state.revealExceptionId) {
      var revealedCard = state.cards && state.cards.get(state.revealExceptionId);
      if (revealedCard) revealedCard.element.open = false;
      state.revealExceptionId = null;
    }
    var filters = { checked: state.currentTurnFilter.checked, lastTurn: state.lastTurnFilter.checked,
      recentTurn: state.recentTurnFilter.checked,
      panelOrigin: state.panelOriginFilter.checked,
      resumed: state.resumedFilter.checked,
      resumedTurn: state.resumedTurnFilter.checked,
      retainedTurnId: state.filterRetainedTurnId || null,
      showClosed: state.showClosed, onlyProblems: state.onlyProblems,
      onlyFailed: state.onlyFailed, onlyCancelled: state.onlyCancelled, onlyClosed: state.onlyClosed,
      onlyOpen: state.onlyOpen, onlyIdle: state.onlyIdle, onlyWaiting: state.onlyWaiting,
      onlyFailedTurns: state.onlyFailedTurns,
      onlyActive: state.activeFilter.checked, onlyTeam: state.teamFilter.checked,
      roles: selectedRoles(state), agents: selectedAgents(state),
      allAgents: state.allAgents ? state.allAgents.checked : true,
      lastActivity: state.lastActivityPreference };
    activityViewPreferences.delete(state.preferenceKey);
    activityViewPreferences.set(state.preferenceKey, {
      groupRole: state.groupRole.checked, groupAgent: state.groupAgent.checked,
      groupStatus: Boolean(state.groupStatus && state.groupStatus.checked),
      sort: state.sort.value });
    if (activityViewPreferences.size > 16) activityViewPreferences.delete(activityViewPreferences.keys().next().value);
    state.filterPreferences = filters;
    var key = state.preferenceKey;
    if (JSON.stringify(activityFilters.get(key)) === JSON.stringify(filters)) return;
    activityFilters.delete(key);
    activityFilters.set(key, filters);
    if (activityFilters.size > 16) activityFilters.delete(activityFilters.keys().next().value);
    pollers.forEach(function (peer) {
      if (peer === state || peer.preferenceKey !== key || !active(peer)) return;
      peer.resumeAutoView = null;
      applyCurrentTurnFilter(peer, filters);
      peer.page = 0;
      renderPage(peer);
    });
  }
  // The scope and status filters share one control shape: a toggle button
  // whose pressed state mirrors the filter's checked flag. The flag stays the
  // single source of truth, so persistence, restoration and reveal keep
  // working without a second copy of the filter state.
  function makeFilterToggle(text, options) {
    var holder = { checked: options && options.checked === true, disabled: false };
    var button = node("button", text);
    button.type = "button";
    button.setAttribute("aria-pressed", String(holder.checked));
    if (options && options.scope) button.setAttribute("data-acp-scope-filter", options.scope);
    if (options && options.marker) button.setAttribute(options.marker, "");
    if (options && options.label) button.setAttribute("aria-label", options.label);
    button.addEventListener("click", function () {
      if (holder.disabled) return;
      holder.checked = !holder.checked;
      if (options && options.onToggle) options.onToggle(holder);
    });
    return { holder: holder, button: button };
  }
  function syncFilterToggles(state) {
    [[state.currentTurnFilter, state.currentTurnButton],
      [state.lastTurnFilter, state.lastTurnButton],
      [state.recentTurnFilter, state.recentTurnButton],
      [state.teamFilter, state.teamButton],
      [state.panelOriginFilter, state.panelOriginButton],
      [state.resumedFilter, state.resumedButton],
      [state.resumedTurnFilter, state.resumedTurnButton],
      [state.activeFilter, state.activeButton]].forEach(function (pair) {
      var holder = pair[0], button = pair[1];
      if (!holder || !button) return;
      setAttr(button, "aria-pressed", String(holder.checked === true));
      setFlag(button, "disabled", holder.disabled === true);
      if (button === state.activeButton) {
        // The active control carries a state label. Rewriting it on every poll
        // replaced two nodes for nothing, so it is only rebuilt when the
        // label actually moved.
        var activeState = holder.checked ? "On" : "Off";
        var indicator = button.children.length === 2 ? button.children[1] : null;
        if (!indicator || indicator.getAttribute("data-acp-active-state") === null ||
            indicator.textContent !== activeState) {
          var label = node("span", "Active now");
          indicator = node("span", activeState);
          indicator.setAttribute("data-acp-active-state", "");
          button.replaceChildren(label, indicator);
        }
      }
    });
  }
  function node(tag, value) {
    var result = document.createElement(tag);
    if (value !== undefined) result.textContent = String(value);
    return result;
  }
  // Set the text of an element only when the text changed.
  //
  // The panel polls every few seconds, and the overview and the resume
  // controls report numbers that rarely move. Replacing a text node that
  // reads exactly the same is churn the reader never sees, and every replaced
  // node costs style recalc and a paint.
  function setText(element, text) {
    if (!element) return;
    var value = String(text);
    if (element.textContent === value) return;
    element.textContent = value;
  }
  // A poll re-renders the panel every few seconds. Writing a value that has
  // not changed still costs a mutation, a style recalc and a layout pass, and
  // on a guest without accelerated compositing each of those passes makes the
  // compositor repaint the whole window. A render therefore writes only what
  // actually moved.
  function setText(target, value) {
    if (!target) return;
    var next = value === undefined || value === null ? "" : String(value);
    if (target.textContent !== next) target.textContent = next;
  }
  function setAttr(target, name, value) {
    if (!target) return;
    var next = value === undefined || value === null ? "" : String(value);
    if (target.getAttribute(name) !== next) target.setAttribute(name, next);
  }
  function setFlag(target, name, value) {
    if (!target) return;
    var next = value === true;
    if (!!target[name] !== next) target[name] = next;
  }
  // Some values are written as DOM properties rather than attributes, so they
  // are compared as properties. A property write and an attribute write are
  // not interchangeable in every environment the panel is exercised in.
  function setProp(target, name, value) {
    if (!target) return;
    var next = value === undefined || value === null ? "" : String(value);
    if (target[name] !== next) target[name] = next;
  }
  // Child lists are derived again on every poll. Replacing them with identical
  // nodes dirties layout for the whole chat document, which the visibility
  // check after the render then has to flush. Nodes that did not change stay,
  // with the handlers they were built with, so those handlers must read live
  // state, and whatever tells two nodes apart must be in their markup.
  function syncChildren(parent, next) {
    var current = Array.from(parent.childNodes || parent.children);
    var changed = current.length !== next.length;
    var nodes = next.map(function (fresh, index) {
      var old = current[index];
      if (old === fresh || (old && typeof old.isEqualNode === "function" && old.isEqualNode(fresh))) return old;
      changed = true;
      return fresh;
    });
    if (changed) parent.replaceChildren.apply(parent, nodes);
  }
  function validResumeTurnId(value){return typeof value==="string"&&value!=="unknown"&&/^[A-Za-z0-9:._-]{1,256}$/.test(value)?value:null;}
  function bridge() {
    try { return globalThis.__codexLinuxAcpTaskUiBridge || null; }
    catch (error) { return null; }
  }
  // generation advances with each confirmed list from the picker, so a read
  // that started earlier cannot replace it.
  var modelWaitState = { host: null, loaded: false, pending: false, refreshAfter: false, promise: null, models: [], error: null, generation: 0 };
  function adoptModelWaitHost(host) {
    if (modelWaitState.host === host) return;
    modelWaitState.host = host;
    modelWaitState.loaded = false;
    modelWaitState.pending = false;
    modelWaitState.refreshAfter = false;
    modelWaitState.promise = null;
    modelWaitState.models = [];
    modelWaitState.error = null;
  }
  function validModelWaitList(models) {
    return Array.isArray(models) && models.length <= 256 && models.every(function (item) {
      return item && typeof item.kind === "string" && item.kind && typeof item.modelId === "string" && item.modelId;
    });
  }
  function refreshMountedSurfacesForModelWait() {
    pollers.forEach(function (mounted) {
      if (active(mounted)) renderPage(mounted, undefined, undefined, { quiet: true });
    });
  }
  function loadModelWaitPreferences(force) {
    var host = bridge();
    adoptModelWaitHost(host);
    if (!host || typeof host.readModelWaitPreferences !== "function") return Promise.resolve();
    if (modelWaitState.pending) {
      if (force) modelWaitState.refreshAfter = true;
      return modelWaitState.promise || Promise.resolve();
    }
    modelWaitState.pending = true;
    var generation = modelWaitState.generation;
    modelWaitState.promise = Promise.resolve().then(function () {
      return host.readModelWaitPreferences();
    }).then(function (result) {
      if (modelWaitState.host !== host || modelWaitState.generation !== generation) return;
      if (!result || !validModelWaitList(result.models)) throw new Error("Unavailable");
      var next = result.models.map(function (item) {
        return { kind: item.kind, modelId: item.modelId };
      });
      var changed = !modelWaitState.loaded || !!modelWaitState.error ||
        JSON.stringify(modelWaitState.models) !== JSON.stringify(next);
      modelWaitState.models = next;
      modelWaitState.error = null;
      modelWaitState.loaded = true;
      if (changed) refreshMountedSurfacesForModelWait();
    }).catch(function () {
      if (modelWaitState.host !== host || modelWaitState.generation !== generation) return;
      var hadActive = modelWaitState.loaded && !modelWaitState.error && modelWaitState.models.length > 0;
      modelWaitState.error = "Slow-model preferences are unavailable.";
      if (hadActive) refreshMountedSurfacesForModelWait();
    }).finally(function () {
      if (modelWaitState.host !== host) return;
      modelWaitState.pending = false;
      modelWaitState.promise = null;
      if (modelWaitState.refreshAfter && !modelWaitState.error) {
        modelWaitState.refreshAfter = false;
        loadModelWaitPreferences(false);
      } else {
        modelWaitState.refreshAfter = false;
      }
    });
    return modelWaitState.promise;
  }
  function sessionFastMode(item, card) {
    if (!item) return false;
    var detail = card && card.detail && card.detail.childId === item.childId ? card.detail : null;
    if (detail && typeof detail.fastMode === "boolean") return detail.fastMode === true;
    return item.fastMode === true;
  }
  // Slow is a current preference the host reads while a session is open. It is
  // not recorded on the session, so a closed one cannot claim it.
  function sessionSlowMode(item) {
    if (!item || !openSession(item) || typeof item.agentKind !== "string" || typeof item.modelId !== "string" || !item.modelId) return false;
    var host = bridge();
    if (!host || typeof host.readModelWaitPreferences !== "function") return false;
    if (modelWaitState.host !== host || !modelWaitState.loaded || modelWaitState.error) return false;
    // The host applies a preference by exact kind and model, so an alias that
    // it would not match must not earn a badge.
    return modelWaitState.models.some(function (entry) {
      return entry && entry.kind === item.agentKind && entry.modelId === item.modelId;
    });
  }
  function appendSessionModeBadges(container, item, card, forCostCard) {
    if (sessionFastMode(item, card)) {
      var fastBadge = node("span", "Fast Mode");
      fastBadge.setAttribute(forCostCard ? "data-acp-cost-card-fast" : "data-acp-session-fast", "");
      fastBadge.title = "Fast mode selected for this session";
      container.appendChild(fastBadge);
    }
    if (sessionSlowMode(item)) {
      var slowBadge = node("span", "Extended wait");
      slowBadge.setAttribute(forCostCard ? "data-acp-cost-card-slow" : "data-acp-session-slow", "");
      slowBadge.title = "Extended wait preference for this agent and model. It allows more time for responses and can affect live sessions.";
      container.appendChild(slowBadge);
    }
  }
  // Per-task availability: an on ceiling does not revive a chat switched
  // off, and one chat's off does not hide another's live activity. Settings
  // for tasks without a bridge keep the legacy global behavior.
  function taskAcpOn(taskId) {
    var host = bridge();
    if (!host) return true;
    if (typeof taskId === "string" && typeof host.acpEnabledForChat === "function")
      return host.acpEnabledForChat(taskId) !== false;
    return host.acpEnabled !== false;
  }
  function markdown() {
    try {
      var renderer = globalThis.__codexLinuxAcpMarkdown;
      return renderer && typeof renderer.render === "function" ? renderer : null;
    } catch (error) { return null; }
  }
  // A linked replacement starts a new ACP session, so the agent must be
  // admitted now. Only an explicit host refusal is a known refusal; a missing,
  // loading or still-discovering inventory is unknown, and the host repeats
  // its own readiness check before any prompt is sent.
  var REPLACEMENT_UNKNOWN_STATUSES = ["startup-pending", "model-discovery-required",
    "readiness-check-timed-out", "readiness-check-failed", "pending"];
  function replacementAgentReadiness(card) {
    var host = bridge();
    var agents = host && Array.isArray(host.agents) ? host.agents : null;
    var agent = agents && agents.find(function (item) { return item && item.kind === card.data.agentKind; });
    var label = agent && typeof agent.label === "string" && agent.label ? agent.label : card.data.agentKind || "This agent";
    var refresh = "Use Refresh agent selection in the ACP picker to check again.";
    if (!agents) return { state: "unknown",
      reason: "Agent availability has not loaded yet. Wait for the agent check to finish, or " + refresh.charAt(0).toLowerCase() + refresh.slice(1) };
    if (!agent) return { state: "unknown", reason: label + " is not in the loaded agent list. " + refresh };
    if (agent.eligible === true) return { state: "ready", reason: null };
    if (agent.eligible !== false || REPLACEMENT_UNKNOWN_STATUSES.includes(agent.status)) return { state: "unknown",
      reason: agent.status === "startup-pending" ? label + " is still being checked. Wait for the check to finish before starting a linked replacement." :
        agent.status === "model-discovery-required" ? label + " has not loaded its live model choices yet. Use Refresh models in the ACP picker, then try again." :
        label + " availability is not confirmed yet" + (typeof agent.status === "string" && agent.status ? " (" + agent.status + ")" : "") + ". " + refresh };
    var detail = typeof agent.reason === "string" && agent.reason.trim() ? agent.reason.replace(/\s+/g, " ").trim()
      : agent.status === "ready" ? "its model or reasoning choices are unavailable"
      : typeof agent.status === "string" && agent.status ? "status " + agent.status : "the host reported it unavailable";
    if (detail.length > 240) detail = detail.slice(0, 239) + "…";
    return { state: "refused", reason: label + " cannot start a new session: " + detail.replace(/[.\s]+$/, "") +
      ". Fix its setup (install, sign in, or update the CLI), then " + refresh.charAt(0).toLowerCase() + refresh.slice(1) + " Your draft is kept." };
  }
  // The retained tuple includes the contact target mode (read-only is the
  // implicit ceiling). Omitting it on Resume orphans validation: the host
  // must read a writable child as read-only and refuses the tuple.
  function childConfig(card) {
    var detail = card.detail;
    if (!detail || detail.childId !== card.data.childId) return null;
    var fields = ["modelId", "effortId", "catalogRevision", "runtimeRevision"];
    if (fields.some(function (field) { return typeof detail[field] !== "string" || !detail[field]; })) return null;
    return { modelId: detail.modelId, effortId: detail.effortId,
      catalogRevision: detail.catalogRevision, runtimeRevision: detail.runtimeRevision,
      ...(card.data.targetMode === "isolated-worktree" || card.data.targetMode === "current-branch"
        ? { targetMode: card.data.targetMode } : {}),
      ...(detail.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
      ...(detail.deepSeekTeamwork === true ? { deepSeekTeamwork: true } : {}),
      ...(detail.fastMode === true ? { fastMode: true } : {}) };
  }
  function currentChildConfig(card) {
    var host = bridge();
    var agents = host && Array.isArray(host.agents) ? host.agents : [];
    var agent = agents.find(function (item) { return item && item.kind === card.data.agentKind; });
    if (!agent || agent.eligible === false || typeof agent.catalogRevision !== "string" || typeof agent.runtimeRevision !== "string") return null;
    var model = Array.isArray(agent.modelOptions) && agent.modelOptions.find(function (item) {
      return item && item.id === card.data.modelId && Array.isArray(item.effortOptions) &&
        item.effortOptions.some(function (effort) { return effort && effort.id === card.data.effortId; });
    });
    var detail = card.detail && card.detail.childId === card.data.childId ? card.detail : null;
    var toolNetworkDisabled = detail && typeof detail.toolNetworkDisabled === "boolean"
      ? detail.toolNetworkDisabled : card.data.toolNetworkDisabled === true;
    var deepSeekTeamwork = detail && typeof detail.deepSeekTeamwork === "boolean"
      ? detail.deepSeekTeamwork : card.data.deepSeekTeamwork === true;
    var fastMode = detail && typeof detail.fastMode === "boolean"
      ? detail.fastMode : card.data.fastMode === true;
    return model ? { modelId: card.data.modelId, effortId: card.data.effortId,
      catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision,
      ...(card.data.targetMode === "isolated-worktree" || card.data.targetMode === "current-branch"
        ? { targetMode: card.data.targetMode } : {}),
      ...(toolNetworkDisabled ? { toolNetworkDisabled: true } : {}),
      ...(deepSeekTeamwork ? { deepSeekTeamwork: true } : {}),
      ...(fastMode ? { fastMode: true } : {}) } : null;
  }
  function currentChildAgentIneligible(card) {
    var host = bridge();
    var agents = host && Array.isArray(host.agents) ? host.agents : [];
    var agent = agents.find(function (item) { return item && item.kind === card.data.agentKind; });
    return !!agent && agent.eligible === false;
  }
  function itemModelUnavailable(item) {
    if (!item) return false;
    var host = bridge();
    var agents = host && Array.isArray(host.agents) ? host.agents : [];
    var agent = agents.find(function (entry) { return entry && entry.kind === item.agentKind; });
    // A missing or incomplete catalog is unknown, not proof that the saved
    // session is unsupported. Let the host perform its normal discovery.
    if (!agent || agent.eligible !== true || agent.modelDiscoveryRequired === true ||
        typeof agent.catalogRevision !== "string" || !agent.catalogRevision ||
        typeof agent.runtimeRevision !== "string" || !agent.runtimeRevision ||
        !Array.isArray(agent.modelOptions) || !agent.modelOptions.length ||
        !item.modelId || !item.effortId) return false;
    var model = agent.modelOptions.find(function (entry) { return entry && entry.id === item.modelId; });
    if (!model) return true;
    if (!Array.isArray(model.effortOptions)) return false;
    return !model.effortOptions.some(function (effort) { return effort && effort.id === item.effortId; });
  }
  function currentChildModelUnavailable(card) {
    return itemModelUnavailable(card && card.data);
  }
  function openCardInventorySignature(state) {
    var host = bridge();
    var agents = host && host.agents;
    if (!Array.isArray(agents)) return null;
    var kinds = new Set();
    state.cards.forEach(function (card) { if (card.element.open) kinds.add(card.data.agentKind); });
    return JSON.stringify(Array.from(kinds).sort().map(function (kind) {
      var agent = agents.find(function (item) { return item && item.kind === kind; });
      return [kind, agent && agent.eligible, agent && agent.status,
        agent && agent.catalogRevision, agent && agent.runtimeRevision];
    }));
  }
  function copyText(value, status) {
    if (typeof value !== "string" || !value) {
      status.setAttribute("data-acp-copy-state", "error");
      status.textContent = "No verified value is available to copy.";
      return;
    }
    function done(copied) {
      status.setAttribute("data-acp-copy-state", copied ? "success" : "error");
      status.textContent = copied ? "Copied to clipboard." : "Clipboard access failed; nothing was copied.";
    }
    function fallback() {
      var focused = document.activeElement;
      var input = node("textarea");
      input.value = value;
      input.style.cssText = "position:fixed;left:-10000px;top:-10000px";
      document.body.appendChild(input);
      input.select();
      var copied = false;
      try { copied = document.execCommand("copy") === true; } catch (error) { }
      input.remove();
      try { if (focused && focused.isConnected && focused.focus) focused.focus(); } catch (error) { }
      done(copied);
    }
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      fallback();
      return;
    }
    try {
      navigator.clipboard.writeText(value).then(function () {
        done(true);
      }, fallback);
    } catch (error) { fallback(); }
  }
  function stage(value, evidence) {
    if (value === "failed-unconfirmed" && evidence && evidence.prelaunchInterrupted === true)
      return "Interrupted before provider contact; prompt not dispatched";
    if (value === "recorded") return "Prompt recorded locally; delivery unconfirmed";
    if (value === "adapter-invoked") return "Adapter invoked; transport write and receipt unconfirmed";
    if (value === "local-write-complete") return "Local ACP stdin write completed; agent receipt unconfirmed";
    if (value === "local-write-unconfirmed") return "Local write callback unconfirmed; no proof of failed send";
    if (value === "response-observed") return "Agent response observed";
    if (value === "complete") return "Adapter operation settled";
    if (value === "failed-after-response") return "Response observed; later operation failed";
    if (value === "failed-unconfirmed") return "Failed; delivery unconfirmed";
    return "Stage not reported";
  }
  // Normalized token usage for one child task, as the session card shows it.
  //
  // The agent-reported pair comes from the ACP `usage_update` notification,
  // whose meaning is agent-defined: Claude Code reports the turn total, Codex
  // ACP reports the last request total, AGY reports a context delta. The
  // bucket fields come from the agent's own session artifact and are
  // normalized across agents.
  //
  // A bucket the agent never reported stays absent and is never rendered as
  // zero. This factory is serialized into the source preview, so its helpers
  // live inside it.
  function compactTokens(value) {
    if (typeof value !== "number" || !isFinite(value) || value < 0) return null;
    if (value < 1000) return String(value);
    // The unit is chosen after rounding so a value never renders as 1000k or
    // 1000M at the boundary.
    if (value < 9950) return (value / 1000).toFixed(1) + "k";
    if (value < 999500) return Math.round(value / 1000) + "k";
    if (value < 9950000) return (value / 1000000).toFixed(1) + "M";
    if (value < 999500000) return Math.round(value / 1000000) + "M";
    return (value / 1000000000).toFixed(1) + "B";
  }

  // One accent per token metric.
  //
  // The panel already tints its own accents with
  // `color-mix(in srgb,<accent> 65%,CanvasText)`, so these stay legible in
  // both themes instead of hard-coding one theme's colour. Each metric keeps
  // its own accent so the numbers stay separable at a glance.
  function tokenMetricColors() {
    return {
      input: "color-mix(in srgb,#60a5fa 65%,CanvasText)",
      output: "color-mix(in srgb,#4ade80 65%,CanvasText)",
      reasoning: "color-mix(in srgb,#c084fc 65%,CanvasText)",
      cacheRead: "color-mix(in srgb,#22d3ee 65%,CanvasText)",
      cacheWrite: "color-mix(in srgb,#2dd4bf 65%,CanvasText)",
      cacheShare: "color-mix(in srgb,#fbbf24 65%,CanvasText)",
      speed: "color-mix(in srgb,#f472b6 65%,CanvasText)",
      // The request duration and the context window are their own metrics,
      // not token buckets, so each keeps an accent of its own.
      requestTime: "color-mix(in srgb,#fb923c 65%,CanvasText)",
      context: "color-mix(in srgb,#818cf8 65%,CanvasText)"
    };
  }

  // The request-rate summary keeps one accent of its own: it measures the
  // child's own requests and is not one of the token buckets.
  var SPEED_COLOR = tokenMetricColors().speed;

  // Cache-read share of the reported prompt.
  //
  // The canonical definition lives in host-usage-tokens.mjs (`cacheReadShare`):
  // cache-read tokens over the reported input buckets, including cache writes. It is
  // repeated here because this factory is serialized into the preview page and
  // cannot import a module.
  //
  // The share stays absent when the uncached input or the cache read was never
  // reported, and when the denominator is zero.
  function cacheReadShare(value) {
    if (!value || typeof value !== "object") return null;
    // A group row may pass a separately pooled share base, because the
    // displayed bucket sums can mix children that reported only one side.
    // The share is then computed only over children that reported both.
    var cacheRead = value.shareCacheReadTokens !== undefined ? value.shareCacheReadTokens : value.cacheReadTokens;
    var input = value.shareInputTokens !== undefined ? value.shareInputTokens : value.inputTokens;
    if (typeof cacheRead !== "number" || !isFinite(cacheRead) || cacheRead < 0) return null;
    if (typeof input !== "number" || !isFinite(input) || input < 0) return null;
    var cacheWrite = value.shareCacheWriteTokens !== undefined ? value.shareCacheWriteTokens : value.cacheWriteTokens;
    var denominator = cacheRead + input +
      (typeof cacheWrite === "number" && isFinite(cacheWrite) && cacheWrite >= 0 ? cacheWrite : 0);
    if (denominator <= 0) return null;
    return (cacheRead / denominator) * 100;
  }

  // Compact one-line summary for the session card identity row and the
  // per-agent cost table.
  //
  // The summary is a list of groups. A group is one metric with its own
  // accent, and groups are joined with the panel's " · " separator. The cache
  // group carries the share in parentheses so a percentage always reads as the
  // cache-read share and never as a cache-write count.
  function tokenUsageGroups(value, totalInput) {
    if (!value) return [];
    var colors = tokenMetricColors();
    var groups = [];
    var completeInput = totalInput && [value.inputTokens, value.cacheReadTokens, value.cacheWriteTokens].every(function (count) {
      return typeof count === "number" && isFinite(count) && count >= 0;
    });
    var input = compactTokens(completeInput
      ? value.inputTokens + value.cacheReadTokens + value.cacheWriteTokens : value.inputTokens);
    var output = compactTokens(value.outputTokens);
    var reasoning = compactTokens(value.reasoningTokens);
    var cacheRead = compactTokens(value.cacheReadTokens);
    var cacheWrite = compactTokens(value.cacheWriteTokens);
    if (input !== null) groups.push([{ text: completeInput ? "Input total " : "Uncached input ", color: null }, { text: input, color: colors.input }]);
    if (output !== null) groups.push([{ text: "Output ", color: null }, { text: output, color: colors.output }]);
    if (reasoning !== null) groups.push([{ text: "Reasoning ", color: null }, { text: reasoning, color: colors.reasoning }]);
    if (cacheRead !== null) {
      var cachePieces = [{ text: "Cached ", color: null }, { text: cacheRead, color: colors.cacheRead }];
      var share = cacheReadShare(value);
      if (share !== null) cachePieces.push({ text: " (" + share.toFixed(1) + "%)", color: colors.cacheShare });
      groups.push(cachePieces);
    }
    // A cache write reported as zero carries no information on a summary
    // line. The expanded detail rows still report it.
    if (cacheWrite !== null && value.cacheWriteTokens > 0) {
      groups.push([{ text: "Cache write ", color: null }, { text: cacheWrite, color: colors.cacheWrite }]);
    }
    if (groups.length) return groups;
    // Keep a zero-only artifact distinguishable from absent usage.
    if (cacheWrite !== null) return [[{ text: "Cache write ", color: null }, { text: cacheWrite, color: colors.cacheWrite }]];
    var reported = compactTokens(value.agentReportedTokens);
    if (reported === null) return [];
    return [[{ text: reported + " reported", color: null }]];
  }

  // Render the compact summary as coloured metric groups.
  function groupedNode(groups, emptyText) {
    var wrap = node("span");
    if (!groups || !groups.length) {
      wrap.textContent = emptyText;
      return wrap;
    }
    wrap.setAttribute("data-acp-usage-values", "");
    for (var i = 0; i < groups.length; i++) {
      if (i) wrap.appendChild(document.createTextNode(" "));
      var groupNode = node("span");
      groupNode.setAttribute("data-acp-usage-value", "");
      for (var j = 0; j < groups[i].length; j++) {
        var piece = node("span", groups[i][j].text);
        if (groups[i][j].color) piece.style.color = groups[i][j].color;
        groupNode.appendChild(piece);
      }
      wrap.appendChild(groupNode);
    }
    return wrap;
  }

  function tokenUsageNode(value, totalInput) {
    return groupedNode(tokenUsageGroups(value, totalInput), "not reported");
  }

  // The measurement the card shows for one child.
  //
  // A running turn publishes an in-progress measurement beside the settled
  // one. The in-progress measurement is current only while it is newer than
  // the settled observation; once the turn settles, the settled measurement
  // is the newer observation and takes its place. A partial measurement
  // therefore never replaces a settled one that observed the same moment.
  function currentUsage(item) {
    var settledTokens = item && item.usageTokens ? item.usageTokens : null;
    var settledSpeed = item && item.usageSpeed ? item.usageSpeed : null;
    var live = item && item.usageLive ? item.usageLive : null;
    function newer(partial, settled) {
      if (!partial) return false;
      var partialAt = partial.observedAt || (live && live.observedAt);
      var partialTime = partialAt ? Date.parse(partialAt) : NaN;
      var settledTime = settled && settled.observedAt ? Date.parse(settled.observedAt) : NaN;
      return isFinite(partialTime) && (!isFinite(settledTime) || partialTime > settledTime);
    }
    var tokensLive = !!live && newer(live.tokens, settledTokens);
    var speedLive = !!live && newer(live.speed, settledSpeed);
    return { tokens: tokensLive ? live.tokens : settledTokens, speed: speedLive ? live.speed : settledSpeed,
      tokensLive: tokensLive, speedLive: speedLive, live: tokensLive || speedLive };
  }


  function displayedTokens(item) {
    var value = item && currentUsage(item).tokens;
    if (value && item.agentKind === "mcode" && value.method !== "mcode-request-sum-v1" &&
        typeof value.source === "string" && value.source.includes("agent-artifact")) {
      // Older MiniMax snapshots undercounted cached input and treated an
      // unavailable reasoning count as zero; keep their other measured fields.
      return Object.assign({}, value, { cacheReadTokens: null, reasoningTokens: null });
    }
    if (!value || item.agentKind !== "claude-code" || value.method === "claude-request-ref-v1" ||
        typeof value.source !== "string" || !value.source.includes("agent-artifact")) return value;
    // Older Claude snapshots counted each response block as a separate call.
    // Preserve the independently reported context figure, but not those totals.
    return { agentReportedTokens: value.agentReportedTokens,
      agentReportedWindowTokens: value.agentReportedWindowTokens };
  }

  function displayedSpeed(item) {
    var value = item && currentUsage(item).speed;
    // MiniMax Code has two measurements of the provider request: the broker
    // measures it from the host on a confined route, and the CLI's own record
    // of the same request is the measurement on a trusted-host route.
    return item && value && (item.agentKind === "claude-code" && value.method !== "claude-request-ref-v1" ||
      item.agentKind === "mcode" && value.method !== "mcode-broker-v1" && value.method !== "mcode-request-duration-v1" ||
      item.agentKind === "qwen-code" && value.method !== "qwen-broker-v1" ||
      item.agentKind === "pi" && value.method !== "pi-request-duration-v1" ||
      item.agentKind === "agy" && value.method !== "agy-step-generation-window-v1" ||
      item.agentKind === "codex-acp" && value.method !== "codex-request-window-v1" ||
      item.agentKind === "vibe" && value.method !== "vibe-turn-window-v1") ? null : value;
  }

  // The request-rate summary of one child task.
  //
  // The mean and the median are both reported: the mean describes the
  // average request, the median describes the typical one and resists the
  // tail of slow requests. The request count travels with them, because a
  // rate over one request is not a distribution.
  //
  // This is a request rate, not a decode rate. The measured window includes
  // time to first token, provider queueing and any tool time between the
  // recorded events.
  function speedGroups(value) {
    if (!value || typeof value !== "object") return [];
    var mean = formatSpeed(value.meanTokensPerSecond);
    var median = formatSpeed(value.medianTokensPerSecond);
    if (mean === null && median === null) return [];
    var groups = [];
    // The heading identifies these rates as including reasoning. Keep the
    // separate non-reasoning measurements in the underlying evidence, but
    // omit them from these compact summaries.
    if (mean !== null) groups.push([{ text: "Average ", color: null }, { text: mean, color: SPEED_COLOR }]);
    if (median !== null) groups.push([{ text: "Median ", color: null }, { text: median, color: SPEED_COLOR }]);
    if (Number.isSafeInteger(value.requestCount) && value.requestCount > 0) {
      var countLabel = value.method === "agy-step-generation-window-v1" ? " step" : value.method === "vibe-turn-window-v1" ? " turn" : " request";
      groups.push([{ text: String(value.requestCount), color: SPEED_COLOR },
        { text: countLabel + (value.requestCount === 1 ? "" : "s"), color: null }]);
    }
    return groups;
  }

  function speedNode(value) {
    return groupedNode(speedGroups(value), "not reported");
  }

  // The duration of one request.
  //
  // The duration is a stored-timestamp measurement: it runs from the prompt
  // the host indexed to the reply the agent returned, so it includes the
  // provider's own queueing and the agent's tool work. It is not pure
  // model-generation time.
  function formatDuration(ms) {
    if (typeof ms !== "number" || !isFinite(ms) || ms < 0) return null;
    var tenths = Math.round(ms / 100) / 10;
    var seconds = tenths % 60;
    var minutes = Math.floor(tenths / 60) % 60;
    var hours = Math.floor(tenths / 3600);
    if (hours > 0) return hours + "h " + ("0" + minutes).slice(-2) + "m " + seconds.toFixed(1) + "s";
    if (minutes > 0) return minutes + "m " + seconds.toFixed(1) + "s";
    return seconds.toFixed(1) + "s";
  }

  // An absolute timestamp for a measurement.
  //
  // A measurement needs a moment that can be compared with another moment, so
  // it is rendered in a sortable form with the zone offset rather than in the
  // viewer's locale.
  function absoluteTime(value) {
    var date = new Date(value);
    if (!value || !Number.isFinite(date.getTime())) return null;
    function pad(part) { return ("0" + part).slice(-2); }
    var offset = -date.getTimezoneOffset();
    var sign = offset < 0 ? "-" : "+";
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " +
      pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds()) +
      " " + sign + pad(Math.floor(Math.abs(offset) / 60)) + ":" + pad(Math.abs(offset) % 60);
  }

  // The request time of one child, as the lines the panel shows.
  //
  // A request that is still running is reported while it runs, so the wait the
  // owner is experiencing is visible before the reply arrives. A settled
  // request keeps its own duration and the two moments that bound it: the
  // prompt the host sent and the reply the agent returned.
  //
  // Every line is one measurement. The lines are stacked, so a long split
  // never reads as a wrapped run of inline text.
  function requestTimeParts(item, messageTiming, evidence) {
    var current = [], previous = [];
    var colors = tokenMetricColors(), accent = colors.requestTime;
    // A turn that is working right now runs from the prompt the host indexed.
    var started = item && item.activityState === "working" ? runningSince(item, messageTiming) : null;
    if (started) {
      var elapsed = formatDuration(evidence?.running?.totalMs ?? Math.max(0, Date.now() - timeValue(started)));
      if (elapsed !== null) current.push([{ text: "Running ", color: null }, { text: elapsed, color: accent }]);
      var wait = formatDuration(evidence?.running?.waitMs);
      var agent = formatDuration(evidence?.running?.agentMs);
      if (wait !== null) current.push([{ text: wait, color: colors.cacheShare }, { text: " host wait", color: null }]);
      if (agent !== null) current.push([{ text: agent, color: colors.output }, { text: " agent active", color: null }]);
      var runningStart = absoluteTime(started);
      if (runningStart !== null) current.push([{ text: "Started ", color: null }, { text: runningStart, color: colors.input }]);
    }
    var timing = item && item.requestTiming;
    if (timing && Number.isSafeInteger(timing.requestCount) && timing.requestCount > 0) {
      var total = formatDuration(timing.lastTotalMs);
      if (total === null) {
        // Older records may retain only aggregates. Label the mean as such;
        // it is not an individual request duration or an exact session sum.
        var mean = formatDuration(timing.meanTotalMs);
        if (mean !== null) {
          previous.push([{ text: "Previous request not reported", color: null }]);
          previous.push([{ text: "Mean (" + timing.requestCount + (timing.requestCount === 1 ? " request) " : " requests) "), color: null },
            { text: mean, color: accent }]);
          var meanWait = formatDuration(timing.meanQueueWaitMs);
          if (meanWait !== null && Number.isSafeInteger(timing.queueWaitCount) && timing.queueWaitCount > 0)
            previous.push([{ text: "Mean host wait ", color: null }, { text: meanWait, color: colors.cacheShare }]);
        }
      } else {
        previous.push([{ text: total, color: accent }]);
        var queueWait = formatDuration(timing.lastQueueWaitMs);
        var agentTime = formatDuration(timing.lastSolveMs);
        if (queueWait !== null) previous.push([{ text: queueWait, color: colors.cacheShare }, { text: " host wait", color: null }]);
        if (agentTime !== null) previous.push([{ text: agentTime, color: colors.output }, { text: " agent time", color: null }]);
        if (typeof timing.lastStartedAt === "string") {
          var requestStart = absoluteTime(timing.lastStartedAt);
          if (requestStart !== null) previous.push([{ text: "Started ", color: null }, { text: requestStart, color: colors.input }]);
        }
        if (typeof timing.lastEndedAt === "string") {
          var requestEnd = absoluteTime(timing.lastEndedAt);
          if (requestEnd !== null) previous.push([{ text: "Ended ", color: null }, { text: requestEnd, color: colors.cacheRead }]);
        }
      }
    }
    return { current: current, previous: previous };
  }

  // The request time as coloured lines. Each measurement retains its label
  // and a theme-aware accent, including the start and end timestamps.
  function isFirstRequest(item, card) {
    var detail = card && !card.detailStale && card.detail;
    if (!item || item.activityState !== "working" ||
        item.reopenedFromChildId || (detail && detail.reopenedFromChildId) ||
        item.resumedFromChildId || (detail && detail.resumedFromChildId) ||
        (item.requestTiming && item.requestTiming.requestCount > 0)) return false;
    if (Number.isSafeInteger(item.totalMessages)) {
      var timing = item.messageTiming;
      return item.totalMessages === 1 && timing && !timing.lastReplyAt &&
        (timing.lastMessageActor === "codex" || timing.lastMessageActor === "user");
    }
    if (!detail || detail.historyTruncated || detail.totalMessages !== 1 ||
        !Array.isArray(detail.messages) || detail.messages.length !== 1) return false;
    return detail.messages[0].actor === "codex" || detail.messages[0].actor === "user";
  }

  function requestTimeNode(item, messageTiming, card) {
    var evidence = deriveExactTimingEvidence(item, card);
    var parts = requestTimeParts(item, messageTiming, evidence);
    var total = sessionActiveTimeParts(item, card, evidence);
    var grid = node("span");
    grid.setAttribute("data-acp-request-timing-grid", "");
    [["Current request", parts.current, item && item.activityState === "working" ? "Start not reported" : "Not running"],
      ["Previous request", parts.previous, isFirstRequest(item, card) ? "No previous requests" : "Not reported"],
      ["Session total", null, "Not reported"]].forEach(function (entry) {
      var cell = node("span");
      cell.setAttribute("data-acp-request-timing-cell", entry[0]);
      cell.append(node("strong", entry[0]), entry[0] === "Session total"
        ? sessionActiveTimeNode(total, entry[2])
        : entry[1].length ? groupedNode(entry[1], entry[2]) : node("span", entry[2]));
      grid.appendChild(cell);
    });
    return grid;
  }

  function deriveExactTimingEvidence(item, card) {
    var observedHead = card && typeof card.journalHead === "string" ? card.journalHead : null;
    var exactTiming = [card?.timingHistory, card?.timingHistoryComplete, item?.timingHistory].find(function (history) {
      return timingMatchesHead(history, observedHead);
    });
    var entries = [];
    if (exactTiming) {
      entries = exactTiming.entries;
    } else if (card && card.timingHistory && Array.isArray(card.timingHistory.entries)) {
      entries = card.timingHistory.entries.slice();
      if (card.allHistoryEntries && card.allHistoryEntries.length) entries = entries.concat(card.allHistoryEntries);
    } else if (card && card.allHistoryEntries && card.allHistoryEntries.length) {
      entries = card.allHistoryEntries;
    } else if (card && card.detail && card.detail.history && Array.isArray(card.detail.history.entries)) {
      entries = card.detail.history.entries;
    } else if (item && item.timingHistory && Array.isArray(item.timingHistory.entries)) {
      entries = item.timingHistory.entries;
    } else if (item && item.history && Array.isArray(item.history.entries)) {
      entries = item.history.entries;
    }

    var messages = [];
    var activity = [];
    var finalMap = new Map();
    var failureMap = new Map();
    var leaseMap = new Map();
    var hasIncompleteMetadata = false;

    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry) continue;
      var body = entry.body || entry;
      var kind = body.kind || entry.kind;
      if (entry.metadataIncomplete === true || body.metadataIncomplete === true) {
        hasIncompleteMetadata = true;
      }
      if (kind === "record") {
        if (Array.isArray(body.messages)) {
          for (var mi = 0; mi < body.messages.length; mi++) messages.push(body.messages[mi]);
        }
        if (Array.isArray(body.activity)) {
          for (var ai = 0; ai < body.activity.length; ai++) activity.push(body.activity[ai]);
        }
      } else if (kind === "migration-activity") {
        // Legacy activity migrated from a v1 record is real history and is
        // part of the exact timing evidence.
        if (Array.isArray(body.activity)) {
          for (var lai = 0; lai < body.activity.length; lai++) activity.push(body.activity[lai]);
        }
      } else if (kind === "turn-final") {
        if (body.promptMessageId) {
          finalMap.set(body.promptMessageId, { complete: body.complete === true, finalMessageId: body.finalMessageId });
        }
      } else if (kind === "turn-failure") {
        if (body.promptMessageId) {
          failureMap.set(body.promptMessageId, true);
        }
      } else if (kind === "lease") {
        if (body.promptMessageId && body.issuedAt) {
          leaseMap.set(body.promptMessageId, body.issuedAt);
        }
      }
    }

    var detail = (card && card.detail) || item;
    if (detail && Array.isArray(detail.messages)) {
      for (var dmi = 0; dmi < detail.messages.length; dmi++) messages.push(detail.messages[dmi]);
    }
    if (detail && Array.isArray(detail.activity)) {
      for (var dai = 0; dai < detail.activity.length; dai++) activity.push(detail.activity[dai]);
    }

    var messageMap = new Map();
    for (var mIdx = 0; mIdx < messages.length; mIdx++) {
      var m = messages[mIdx];
      if (m && typeof m.messageId === "string" && !messageMap.has(m.messageId)) {
        messageMap.set(m.messageId, m);
      }
    }

    var dispatchByMessage = new Map();
    var replyObservedByMessage = new Map();
    var failureByMessage = new Map();
    var prelaunchNotDispatched = new Set();

    for (var actIdx = 0; actIdx < activity.length; actIdx++) {
      var a = activity[actIdx];
      if (!a || typeof a.messageId !== "string" || typeof a.stage !== "string") continue;
      var at = timeValue(a.at);
      if (!at) continue;
      if (a.stage === "local-write-complete" || a.stage === "adapter-invoked") {
        var prevDisp = dispatchByMessage.get(a.messageId);
        if (prevDisp === undefined || (a.stage === "local-write-complete" && prevDisp.stage !== "local-write-complete")) {
          dispatchByMessage.set(a.messageId, { stage: a.stage, at: at });
        }
      } else if (a.stage === "response-observed") {
        replyObservedByMessage.set(a.messageId, at);
      } else if (a.stage.startsWith("failed") || a.stage === "write-denied") {
        failureByMessage.set(a.messageId, a.stage);
        if (a.stage === "failed-unconfirmed" && a.prelaunchInterrupted === true)
          prelaunchNotDispatched.add(a.messageId);
      }
    }

    var allUniqueMessages = Array.from(messageMap.values());
    allUniqueMessages.sort(function (a, b) {
      return (timeValue(a.createdAt) || 0) - (timeValue(b.createdAt) || 0);
    });

    var openPrompts = [];
    var consumedPrompts = new Set();
    var exactTurns = [];
    var hadFailedTurn = false;
    var inferredBinding = false;
    var inFlightPrompt = null;

    for (var uIdx = 0; uIdx < allUniqueMessages.length; uIdx++) {
      var msg = allUniqueMessages[uIdx];
      var mTime = timeValue(msg.createdAt);
      if (msg.actor !== "agent") {
        var pId = msg.messageId;
        if (prelaunchNotDispatched.has(pId)) continue;
        var pAt = mTime || (leaseMap.has(pId) ? timeValue(leaseMap.get(pId)) : null);
        if (pAt) {
          openPrompts.push({
            messageId: pId,
            at: pAt,
            dispatch: dispatchByMessage.get(pId),
            observed: replyObservedByMessage.get(pId),
            failed: failureMap.has(pId) || failureByMessage.has(pId)
          });
        } else hasIncompleteMetadata = true;
      } else {
        var rTime = mTime;
        if (!rTime) { hasIncompleteMetadata = true; continue; }
        var prompt = null;
        for (var opIdx = 0; opIdx < openPrompts.length; opIdx++) {
          var cand = openPrompts[opIdx];
          if (consumedPrompts.has(cand.messageId)) continue;
          var fEntry = finalMap.get(cand.messageId);
          if (fEntry && fEntry.finalMessageId && fEntry.finalMessageId !== msg.messageId) continue;
          if (fEntry && fEntry.finalMessageId === msg.messageId) {
            if (!fEntry.complete) inferredBinding = true;
            prompt = cand;
            break;
          }
          if (cand.observed && Math.abs(cand.observed - rTime) < 5000) {
            inferredBinding = true;
            prompt = cand;
            break;
          }
        }
        if (!prompt) {
          for (var opIdx2 = 0; opIdx2 < openPrompts.length; opIdx2++) {
            var cand2 = openPrompts[opIdx2];
            var knownFinal = finalMap.get(cand2.messageId);
            if (!consumedPrompts.has(cand2.messageId) && !knownFinal && cand2.at <= rTime) {
              inferredBinding = true;
              prompt = cand2;
              break;
            }
          }
        }
        if (prompt) {
          if (prompt.failed) hadFailedTurn = true;
          consumedPrompts.add(prompt.messageId);
          var total = rTime - prompt.at;
          if (Number.isSafeInteger(total) && total >= 0) {
            var wait = null, solve = null;
            if (prompt.dispatch) {
              var w = prompt.dispatch.at - prompt.at;
              var s = rTime - prompt.dispatch.at;
              if (w >= 0 && s >= 0) { wait = w; solve = s; }
            }
            exactTurns.push({ total: total, wait: wait, solve: solve });
          } else hasIncompleteMetadata = true;
        } else hasIncompleteMetadata = true;
      }
    }

    for (var rIdx = 0; rIdx < openPrompts.length; rIdx++) {
      var op = openPrompts[rIdx];
      if (consumedPrompts.has(op.messageId)) continue;
      if (op.failed) {
        hadFailedTurn = true;
      } else if (item && item.activityState === "working") {
        inFlightPrompt = op;
      } else {
        hadFailedTurn = true;
      }
    }

    if (exactTurns.length === 0 && !inFlightPrompt) {
      return null;
    }

    var exactTotalMs = exactTurns.reduce(function (sum, t) { return sum + t.total; }, 0);
    var waits = exactTurns.filter(function (t) { return t.wait !== null; });
    var exactWaitMs = waits.length === exactTurns.length ? waits.reduce(function (sum, t) { return sum + t.wait; }, 0) : null;
    var solves = exactTurns.filter(function (t) { return t.solve !== null; });
    var exactSolveMs = solves.length === exactTurns.length ? solves.reduce(function (sum, t) { return sum + t.solve; }, 0) : null;

    var now = Date.now();
    var running = null;
    if (inFlightPrompt) {
      var dispatchAt = inFlightPrompt.dispatch && inFlightPrompt.dispatch.at;
      var dispatched = Number.isFinite(dispatchAt) && dispatchAt >= inFlightPrompt.at && dispatchAt <= now;
      running = {
        totalMs: Math.max(0, now - inFlightPrompt.at),
        waitMs: dispatched ? dispatchAt - inFlightPrompt.at : null,
        agentMs: dispatched ? now - dispatchAt : null,
      };
    }
    var runningMs = running?.totalMs ?? 0;
    var isWorking = Boolean(item && item.activityState === "working");

    var isPartial = false;
    if (isWorking || runningMs > 0) isPartial = true;
    // Message coverage does not establish that the journal's timing frames
    // were read. A complete timing walk is usable only at the observed head.
    if (hadFailedTurn || hasIncompleteMetadata || inferredBinding || !exactTiming) isPartial = true;
    if (item) {
      if (["failed", "cancelled", "interrupted", "reconciliation-required"].includes(item.status)) isPartial = true;
      if (item.lastFailure || (item.progress && ["failed", "cancelled", "interrupted"].includes(item.progress.status))) isPartial = true;
    }
    return {
      totalMs: exactTotalMs + runningMs,
      waitMs: exactWaitMs === null || (running && running.waitMs === null) ? null : exactWaitMs + (running?.waitMs ?? 0),
      agentMs: exactSolveMs === null || (running && running.agentMs === null) ? null : exactSolveMs + (running?.agentMs ?? 0),
      running: running,
      completedCount: exactTurns.length,
      isPartial: isPartial,
      isExact: true
    };
  }

  function sessionActiveTimeParts(item, card, exact) {
    var colors = tokenMetricColors(), accent = colors.requestTime;
    var isWorking = item && item.activityState === "working";
    var messageTiming = (item && item.messageTiming) || (card && card.derivedMessageTiming);
    var started = isWorking ? runningSince(item, messageTiming) : null;
    var liveRunningMs = exact?.running?.totalMs ?? (started ? Math.max(0, Date.now() - timeValue(started)) : 0);
    var reqTiming = (item && item.requestTiming) || (card && card.detail && card.detail.requestTiming);
    // A bounded journal page can contain only the in-flight request. Compare
    // it with the retained settled aggregate before using it as a session total.
    if (exact !== null && exact.completedCount >= (reqTiming?.requestCount ?? 0)) {
      var lines = [];
      var totalMs = exact.totalMs + (exact.running === null ? liveRunningMs : 0);
      var totalFormatted = formatDuration(totalMs);
      var totalLine = [{ text: totalFormatted, color: accent }];
      if (exact.isPartial) {
        totalLine.push({ text: " (partial)", color: colors.cacheShare });
      }
      lines.push(totalLine);
      // The total includes the live request when the exact page did not carry
      // its split. Do not show settled-only wait/active lines beside it.
      var splitUnknown = exact.running === null && liveRunningMs > 0;
      if (!splitUnknown && exact.waitMs !== null) {
        var waitFormatted = formatDuration(exact.waitMs);
        if (waitFormatted !== null) {
          lines.push([{ text: waitFormatted, color: colors.cacheShare }, { text: " host wait", color: null }]);
        }
      }
      if (!splitUnknown && exact.agentMs !== null) {
        var agentFormatted = formatDuration(exact.agentMs);
        if (agentFormatted !== null) {
          lines.push([{ text: agentFormatted, color: colors.output }, { text: " agent active", color: null }]);
        }
      }
      return { lines: lines, isPartial: exact.isPartial, totalMs: totalMs };
    }

    // Fallback: estimate from requestTiming (never claimed exact or complete)
    var settledTotalMs = null;
    var settledWaitMs = null;
    var settledAgentMs = null;

    if (reqTiming && typeof reqTiming === "object") {
      var count = Number.isSafeInteger(reqTiming.requestCount) ? reqTiming.requestCount : 0;
      if (typeof reqTiming.totalMs === "number" && isFinite(reqTiming.totalMs) && reqTiming.totalMs >= 0) {
        settledTotalMs = reqTiming.totalMs;
      } else if (count > 0 && typeof reqTiming.meanTotalMs === "number" && isFinite(reqTiming.meanTotalMs) && reqTiming.meanTotalMs >= 0) {
        settledTotalMs = Math.round(reqTiming.meanTotalMs * count);
      } else if (count === 1 && typeof reqTiming.lastTotalMs === "number" && isFinite(reqTiming.lastTotalMs) && reqTiming.lastTotalMs >= 0) {
        settledTotalMs = reqTiming.lastTotalMs;
      }

      if (typeof reqTiming.totalQueueWaitMs === "number" && isFinite(reqTiming.totalQueueWaitMs) && reqTiming.totalQueueWaitMs >= 0) {
        settledWaitMs = reqTiming.totalQueueWaitMs;
      } else if (typeof reqTiming.meanQueueWaitMs === "number" && isFinite(reqTiming.meanQueueWaitMs) &&
                 Number.isSafeInteger(reqTiming.queueWaitCount) && reqTiming.queueWaitCount > 0) {
        settledWaitMs = Math.round(reqTiming.meanQueueWaitMs * reqTiming.queueWaitCount);
      } else if (count === 1 && typeof reqTiming.lastQueueWaitMs === "number" && isFinite(reqTiming.lastQueueWaitMs) && reqTiming.lastQueueWaitMs >= 0) {
        settledWaitMs = reqTiming.lastQueueWaitMs;
      }

      if (typeof reqTiming.totalSolveMs === "number" && isFinite(reqTiming.totalSolveMs) && reqTiming.totalSolveMs >= 0) {
        settledAgentMs = reqTiming.totalSolveMs;
      } else if (settledTotalMs !== null && settledWaitMs !== null) {
        settledAgentMs = Math.max(0, settledTotalMs - settledWaitMs);
      } else if (count === 1 && typeof reqTiming.lastSolveMs === "number" && isFinite(reqTiming.lastSolveMs) && reqTiming.lastSolveMs >= 0) {
        settledAgentMs = reqTiming.lastSolveMs;
      }
    }

    if (settledTotalMs === null && !liveRunningMs) {
      return null;
    }

    var totalActiveMs = (settledTotalMs || 0) + liveRunningMs;
    // The fallback total includes the running request. If its split is not
    // known, omit both split lines instead of silently adding zero.
    var liveSplitKnown = liveRunningMs === 0 ||
      (exact?.running?.waitMs != null && exact?.running?.agentMs != null);
    var totalWaitMs = !liveSplitKnown || settledWaitMs === null ? null :
      settledWaitMs + (exact?.running?.waitMs ?? 0);
    var totalAgentMs = !liveSplitKnown || settledAgentMs === null ? null :
      settledAgentMs + (exact?.running?.agentMs ?? 0);

    // Bounded projection estimate is inherently incomplete/partial
    var isPartial = true;

    var estLines = [];
    var estTotalFormatted = formatDuration(totalActiveMs);
    var estTotalLine = [{ text: estTotalFormatted, color: accent }, { text: " (partial) (estimated)", color: colors.cacheShare }];
    estLines.push(estTotalLine);

    if (totalWaitMs !== null) {
      var estWaitFormatted = formatDuration(totalWaitMs);
      if (estWaitFormatted !== null) {
        estLines.push([{ text: estWaitFormatted, color: colors.cacheShare }, { text: " host wait", color: null }]);
      }
    }
    if (totalAgentMs !== null) {
      var estAgentFormatted = formatDuration(totalAgentMs);
      if (estAgentFormatted !== null) {
        estLines.push([{ text: estAgentFormatted, color: colors.output }, { text: " agent active", color: null }]);
      }
    }

    return { lines: estLines, isPartial: isPartial, totalMs: totalActiveMs };
  }

  function sessionActiveTimeNode(result, emptyText) {
    var fallback = emptyText || "No timing evidence";
    if (result === null) {
      var unavail = node("span", fallback);
      unavail.setAttribute("data-acp-active-time-status", "unavailable");
      return unavail;
    }
    var wrapped = groupedNode(result.lines, fallback);
    wrapped.setAttribute("data-acp-session-active-time", "");
    wrapped.setAttribute("data-acp-active-time-status", result.isPartial ? "partial" : "complete");
    return wrapped;
  }

  function sessionCopyableIdNode(idValue, isProvider, stacked) {
    var wrap = node("span");
    wrap.style.cssText = stacked ? "display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-width:0" :
      "display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap";
    var labelText = isProvider ? "Provider session ID" : "ACP Session ID";
    var dataAttr = isProvider ? "data-acp-provider-session-id" : "data-acp-session-id";
    var copyAttr = isProvider ? "data-acp-copy-provider-session-id" : "data-acp-copy-session-id";
    if (!idValue || typeof idValue !== "string") {
      var unavail = node("span", "Unavailable");
      unavail.setAttribute(dataAttr, "");
      unavail.setAttribute("data-acp-id-state", "unavailable");
      wrap.appendChild(unavail);
      return wrap;
    }
    var idSpan = node("code", idValue);
    idSpan.setAttribute(dataAttr, idValue);
    idSpan.style.cssText = "font-size:.85em;padding:1px 4px;border-radius:4px;background:color-mix(in srgb,CanvasText 8%,Canvas)";
    var copyBtn = node("button", "Copy");
    copyBtn.type = "button";
    copyBtn.setAttribute("aria-label", "Copy " + labelText);
    copyBtn.setAttribute(copyAttr, idValue);
    copyBtn.style.cssText = "font-size:.75em;padding:1px 6px;cursor:pointer";
    var status = node("span");
    status.setAttribute("data-acp-copy-status", "");
    status.setAttribute("aria-live", "polite");
    status.style.cssText = "font-size:.75em;margin-left:4px";
    copyBtn.addEventListener("click", function () {
      copyText(idValue, status);
    });
    wrap.append(idSpan, copyBtn, status);
    return wrap;
  }

  function formatSpeed(value) {
    if (typeof value !== "number" || !isFinite(value) || value <= 0) return null;
    if (value < 10) return value.toFixed(2) + " tok/s";
    if (value < 100) return value.toFixed(1) + " tok/s";
    return Math.round(value) + " tok/s";
  }

  // The meaning of a route's agent-reported value.
  //
  // The agent reports two numbers of its own: the tokens it is holding and the
  // window it holds them in. The first number means something different on
  // every route — a turn total, a last request total, a context delta, a
  // session token count — so it is shown with that meaning rather than as a
  // share of the window. A share is shown only when the route's value is
  // known to be an occupancy, and no route's reported value is.
  var REPORTED_USAGE_MEANING = {
    "turn-total": "turn total",
    "last-request-total": "last request total",
    "context-delta": "context delta",
    "session-token-count": "session token count",
    "context-occupancy": "context occupancy",
    "agent-defined": "agent-defined"
  };

  // Deterministic occupancy percentage foundation for future compaction.
  // Reusable numeric calculation: valid current occupancy / same
  // session/model capacity *100. Provider-verified occupancy is used where
  // present (context-occupancy meaning or verified ratio); the host's
  // last-measured request estimate is the fallback and is explicitly
  // labelled. Context delta, cumulative totals, and total generated tokens
  // are not occupancy and never inferred. No percentage is inferred when
  // either number, reliable semantics, or finiteness is missing, stale from
  // another model, or non-finite.
  function contextOccupancyPercent(context) {
    if (!context || typeof context !== "object") return null;
    var capacity = null;
    var cw = context.reportedWindowTokens;
    var ml = context.modelLimitTokens;
    if (typeof cw === "number" && isFinite(cw) && Number.isSafeInteger(cw) && cw > 0) capacity = cw;
    else if (typeof ml === "number" && isFinite(ml) && Number.isSafeInteger(ml) && ml > 0) capacity = ml;
    else return null;
    var numerator = null;
    var estimated = false;
    var meaning = context.reportedMeaning;
    // Provider-verified occupancy: only context-occupancy means the reported
    // count is current context; deltas, totals etc are not occupancy.
    if (meaning === "context-occupancy" && typeof context.reportedTokens === "number" && isFinite(context.reportedTokens) && Number.isSafeInteger(context.reportedTokens) && context.reportedTokens >= 0) {
      numerator = context.reportedTokens;
      estimated = false;
    }
    if (numerator === null && context.occupancyKnown === true && typeof context.ratio === "number" && isFinite(context.ratio) && context.ratio >= 0) {
      var pct = context.ratio * 100;
      if (!isFinite(pct)) return null;
      return { percent: pct, estimated: false };
    }
    if (numerator === null) {
      var est = context.estimatedTokens;
      if (typeof est === "number" && isFinite(est) && Number.isSafeInteger(est) && est >= 0) {
        numerator = est;
        estimated = true;
      } else return null;
    }
    if (!Number.isFinite(numerator)) return null;
    var percent = (numerator / capacity) * 100;
    if (!isFinite(percent)) return null;
    return { percent: percent, estimated: estimated };
  }

  // The parts of one context report: the reported value, the meaning its route
  // gives it, and the window the agent names for the model it is running.
  function contextWindowParts(context) {
    if (!context || typeof context !== "object") return null;
    var reported = typeof context.reportedTokens === "number" && isFinite(context.reportedTokens) && context.reportedTokens >= 0
      ? compactTokens(context.reportedTokens) : null;
    var limit = typeof context.reportedWindowTokens === "number" && isFinite(context.reportedWindowTokens) && context.reportedWindowTokens > 0
      ? compactTokens(context.reportedWindowTokens) : null;
    var meaning = REPORTED_USAGE_MEANING[context.reportedMeaning] || "agent-defined";
    var share = null;
    if (context.occupancyKnown === true && typeof context.ratio === "number" && isFinite(context.ratio) && context.ratio >= 0) {
      share = (context.ratio * 100).toFixed(1) + "%";
    }
    // The selected model's own advertised limit, where the route names one.
    var modelLimit = typeof context.modelLimitTokens === "number" && isFinite(context.modelLimitTokens) && context.modelLimitTokens > 0
      ? compactTokens(context.modelLimitTokens) : null;
    // The host's own reconstruction of the last measured request's size. It
    // is an estimate: a request's prompt and output are not the agent's
    // current context after a compaction or a run of tool calls.
    var estimate = typeof context.estimatedTokens === "number" && isFinite(context.estimatedTokens) && context.estimatedTokens >= 0 && Number.isSafeInteger(context.estimatedTokens)
      ? compactTokens(context.estimatedTokens) : null;
    // Deterministic occupancy percentage (display foundation only).
    var occ = contextOccupancyPercent(context);
    // A route that reports no pair of its own still has the model's
    // advertised limit, and the host's own reconstruction may stand alone.
    if (reported === null && limit === null && modelLimit === null && estimate === null && occ === null) return null;
    return { reported: reported, limit: limit, meaning: meaning, share: share, modelLimit: modelLimit, estimate: estimate,
      occupancyPct: occ ? occ.percent : null, occupancyEstimated: occ ? occ.estimated : false };
  }

  // The context report as coloured pieces. The reported value and the window
  // wear the context accent, because they are the agent's own numbers. The
  // meaning stays neutral: it qualifies the value rather than measuring
  // something of its own.
  function contextWindowGroups(parts) {
    var accent = tokenMetricColors().context;
    var groups = [];
    if (parts.reported !== null) {
      groups.push([{ text: parts.meaning + " ", color: null }, { text: parts.reported, color: accent }]);
    }
    if (parts.limit !== null) {
      groups.push([{ text: "reported window ", color: null }, { text: parts.limit, color: accent }]);
    } else if (parts.modelLimit !== null) {
      groups.push([{ text: "model limit ", color: null }, { text: parts.modelLimit, color: accent }]);
    }
    if (parts.estimate !== null) {
      groups.push([{ text: "last measured request estimate ", color: null }, { text: parts.estimate, color: accent }]);
    }
    // Deterministic occupancy percentage: provider-verified `occupancy X.X%`
    // or explicitly labelled `estimated occupancy X.X% (last measured request
    // estimate)`. Delta/total/rate are never occupancy.
    if (typeof parts.occupancyPct === "number" && isFinite(parts.occupancyPct)) {
      var pctText = parts.occupancyPct.toFixed(1) + "%";
      if (parts.occupancyEstimated) {
        groups.push([{ text: "estimated occupancy ", color: null }, { text: pctText + " (last measured request estimate)", color: accent }]);
      } else {
        groups.push([{ text: "occupancy ", color: null }, { text: pctText, color: accent }]);
      }
    } else if (parts.share !== null) {
      groups.push([{ text: "occupancy ", color: null }, { text: parts.share, color: accent }]);
    }
    return groups;
  }

  function contextWindowNode(context) {
    var parts = contextWindowParts(context);
    return parts === null ? null : groupedNode(contextWindowGroups(parts), "Not reported");
  }

  function cost(value, source) {
    return typeof value === "number" && isFinite(value) && value >= 0 &&
      (source === "provider-reported" || source === "estimated")
      ? (value > 0 && value < 0.0001 ? "<$0.0001" : "$" + value.toFixed(4)) + " (" + source + ")" : "not reported";
  }

  // The context of one session, drawn from the freshest available evidence
  // between the session item, the active card data, and any loaded card detail.
  function currentSessionContext(item, card) {
    // An explicit empty value in the latest list is authoritative. An older
    // open-card detail must not restore a withdrawn context measurement.
    if (item && Object.prototype.hasOwnProperty.call(item, "contextWindow") && item.contextWindow == null) return null;
    var candidates = [];
    if (item && item.contextWindow) {
      candidates.push(item.contextWindow);
    }
    if (card && card.data && card.data.contextWindow) {
      candidates.push(card.data.contextWindow);
    }
    if (card && card.detail && (!item || card.detail.childId === item.childId) && card.detail.contextWindow) {
      candidates.push(card.detail.contextWindow);
    }
    if (!candidates.length) return null;
    var best = candidates[0];
    for (var i = 1; i < candidates.length; i++) {
      var curr = candidates[i];
      var bestAt = typeof best.observedAt === "string" ? Date.parse(best.observedAt) : NaN;
      var currAt = typeof curr.observedAt === "string" ? Date.parse(curr.observedAt) : NaN;
      if (Number.isFinite(bestAt) && Number.isFinite(currAt) && currAt > bestAt) {
        best = curr;
      }
    }
    return best;
  }

  // The native DeepSeek broker records token counts, not a billed dollar
  // amount. Show an estimate from the published model rates, never as
  // provider-reported cost. Search/fetch and account discounts are excluded.
  // Rates verified 2026-11-06: https://api-docs.deepseek.com/quick_start/pricing/
  function deepseekCostEstimate(item) {
    var tokens = item && item.usageTokens;
    if (!item || item.agentKind !== "deepseek" ||
        !tokens || typeof tokens.source !== "string" || !tokens.source.includes("agent-artifact") ||
        ![tokens.inputTokens, tokens.outputTokens, tokens.cacheReadTokens].every(function (n) { return Number.isSafeInteger(n) && n >= 0; }) ||
        tokens.cacheWriteTokens != null && tokens.cacheWriteTokens !== 0) return null;
    var rates = ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"].includes(item.modelId)
      ? { input: 0.15, cache: 0.003, output: 0.60, since: "2026-09-10T04:00:00Z" }
      : item.modelId === "deepseek-v4-pro"
        ? { input: 0.66, cache: 0.022, output: 1.98, since: "2026-11-05T00:00:00Z" } : null;
    if (!rates) return null;
    var low = (tokens.inputTokens * rates.input + tokens.cacheReadTokens * rates.cache + tokens.outputTokens * rates.output) / 1000000;
    var begin = Date.parse(item.createdAt), end = Date.parse(tokens.observedAt);
    if (Number.isFinite(begin) && begin < Date.parse(rates.since)) return null;
    var uncertain = !Number.isFinite(begin) || !Number.isFinite(end) || end < begin || end - begin > 7 * 86400000;
    if (!uncertain) {
      for (var day = Math.floor(begin / 86400000) * 86400000; day <= end; day += 86400000) {
        var weekday = new Date(day).getUTCDay();
        if (weekday === 0 || weekday === 6) continue;
        if ((begin < day + 4 * 3600000 && end >= day + 3600000) ||
            (begin < day + 10 * 3600000 && end >= day + 6 * 3600000)) { uncertain = true; break; }
      }
    }
    return { low: low, high: uncertain ? low * 2 : low };
  }

  function displayCost(item) {
    var reported = cost(item.usageUsd, item.usageSource);
    if (reported !== "not reported") return reported;
    var estimate = deepseekCostEstimate(item);
    if (!estimate) return reported;
    var dollars = function (value) { return value > 0 && value < 0.0001 ? "<$0.0001" : "$" + value.toFixed(4); };
    return dollars(estimate.low) + (estimate.high === estimate.low ? "" : "–" + dollars(estimate.high)) + " estimated";
  }

  // The name of one session.
  //
  // A council session is labelled with the role that ran it and the purpose
  // it ran for. The purpose is the session's own name, so it is what the
  // panel shows. Host-generated council labels always put the purpose text
  // after the marker: host-council-continuity's purpose grammar requires
  // whitespace plus text, and the host's transfer producer emits
  // "[<role>] Transferred <objective>". So [role:<role>], [task:<role>] and a
  // bare [<role>] followed by text are host markers and are stripped wherever
  // they end the string or prefix the label. A marker-only label such as
  // "[critic]" cannot be host-generated, so it is owner-authored text and is
  // kept; the record itself still supplies the role badge, which reads the
  // stored role rather than this display string.
  var ROLE_MARKER = "(?:investigator|planner|critic|architect|workhorse|code-reviewer)";
  function visibleSessionPurpose(value) {
    if (typeof value !== "string") return "";
    var text = value.trim()
      .replace(new RegExp("^\\[role:" + ROLE_MARKER + "\\](?:\\s+|$)"), "")
      .replace(new RegExp("^\\[task:" + ROLE_MARKER + "\\](?:\\s+|$)"), "")
      .replace(new RegExp("^\\[" + ROLE_MARKER + "\\]\\s+(?=\\S)"), "");
    return text.trim();
  }
  function sessionTitle(item) {
    return visibleSessionPurpose(item.currentPurpose) || visibleSessionPurpose(item.label) || "Unlabelled ACP session";
  }

  // The measurements one session contributes to the cost breakdown.
  //
  // The session card of an agent with several sessions and the combined card
  // of an agent with a single session carry the same fields in the same
  // order, so the two can never disagree about one session.
  function sessionModeText(item) {
    // The durable store records trusted full host explicitly and omits the
    // access field for sandboxed sessions.
    var trusted = item.accessMode === "trusted-full-host";
    var access = trusted ? "Trusted full host" : "Sandboxed";
    // Only a branch the host retained establishes a Git checkout. A project
    // folder alone may not be one, so it keeps the picker's project wording.
    var projectCheckout = !!(item.branch || item.readOnlyBranch);
    var readOnly = trusted ? (item.projectRoot === null ? "Private starting folder" : "Project folder as working directory") :
      item.projectRoot === null ? "Review or discuss" : projectCheckout ? "Current checkout · Read-only" : "Project files · Read-only";
    var target = {
      "read-only": readOnly,
      "current-branch": trusted ? "Request edits in the current checkout" : "Edit current checkout",
      "isolated-worktree": trusted ? "Request edits in an isolated worktree" :
        item.projectRoot === null ? "Create files in a private workspace" : "Edit in an isolated worktree"
    }[item.targetMode] || "Workspace target not saved";
    if (item.assignedWorkspace) target = "Existing folder" + (trusted ? "" : item.assignedWorkspace.access === "read-write"
      ? " · Read and write" : " · Read-only (investigate)");
    return access + " · " + target + (item.deepSeekTeamwork === true ? " · Agent teamwork" : "");
  }
  function sessionModeColor(item) {
    return item.accessMode === "trusted-full-host" || item.targetMode !== "read-only"
      ? "color-mix(in srgb,#f59e0b 65%,CanvasText)" : "color-mix(in srgb,#22c55e 65%,CanvasText)";
  }
  var ESTIMATED_SPEED_METHODS = [
    "claude-request-ref-v1", "mcode-broker-v1", "qwen-broker-v1", "pi-request-duration-v1",
    "agy-step-generation-window-v1", "muse-request-duration-v1", "mimo-request-duration-v1",
    "codex-request-window-v1", "vibe-turn-window-v1", "deepseek-step-generation-window-v1",
    "mcode-request-duration-v1"
  ];
  function isEstimatedSpeedMethod(method) {
    return typeof method === "string" && ESTIMATED_SPEED_METHODS.includes(method);
  }
  // The collapsed summary names the effort the provider confirmed for the
  // newest prompt when the host has it, and the requested one otherwise.
  function requestedModelEffortText(item) {
    var model = item && typeof item.modelId === "string" && item.modelId ? item.modelId : null;
    var effort = item && typeof item.currentEffortId === "string" && item.currentEffortId ? item.currentEffortId :
      item && typeof item.effortId === "string" ? item.effortId : null;
    if (effort) return (model || "Model not saved") + " / " + effort;
    if (effort === "") return model || "Model not saved";
    return (model || "Model not saved") + " / Effort not saved";
  }
  function modelEffortTitle(item) {
    return item && item.currentEffortId ? "Model / current verified thinking effort" :
      "Requested model / thinking effort";
  }
  function effortLabel(effortId) {
    return effortId.charAt(0).toUpperCase() + effortId.slice(1);
  }
  // Sent prompts, counted by the effort each ran with. The host keeps the
  // counts, so paging messages out cannot shrink them. Counts recovered from
  // an older session whose delivery history was pruned are a lower bound and
  // say so. Without counts the effort history is unknown, and the caller keeps
  // the plain requested setting.
  function requestedEffortNode(item) {
    var counts = item && item.effortCounts;
    if (!counts || typeof counts !== "object" || Array.isArray(counts)) return null;
    var lowerBound = item.effortCountsLowerBound === true;
    var groups = Object.keys(counts).filter(function (id) {
      return id && Number.isSafeInteger(counts[id]) && counts[id] > 0;
    }).map(function (id) {
      return [{ text: effortLabel(id) + " (" + (lowerBound ? "at least " : "") + counts[id] + ")", color: null }];
    });
    if (!groups.length) return null;
    groups.unshift([{ text: item.modelId || "Model not saved", color: null }]);
    var wrap = groupedNode(groups, "");
    if (lowerBound) {
      wrap.setAttribute("data-acp-effort-counts-lower-bound", "");
      wrap.title = "Older delivery history was pruned, so these counts are a lower bound.";
    }
    return wrap;
  }
  // A request's effort comes from its own dispatch rows, or from the reply
  // that names it. The card remembers what it has seen, so a trimmed activity
  // page does not unlabel a message. Nothing is inferred from the session.
  function rememberPromptEfforts(card) {
    var known = card.promptEfforts || (card.promptEfforts = new Map());
    function keep(messageId, row) {
      if (typeof messageId !== "string" || typeof row.effortId !== "string" || !row.effortId) return;
      known.set(messageId, { effortId: row.effortId, effortSource: row.effortSource });
    }
    function activityRows(rows) {
      if (Array.isArray(rows)) rows.forEach(function (row) {
        if (row && row.effortDelivered === true) keep(row.messageId, row);
      });
    }
    activityRows(card.detail && card.detail.activity);
    (card.allHistoryEntries || []).forEach(function (entry) {
      var body = entry && (entry.body || entry);
      if (body) activityRows(body.activity);
    });
    (card.allMessages || []).forEach(function (message) {
      if (message && message.actor === "agent") keep(message.replyToMessageId, message);
    });
    return known;
  }
  function messageEffortText(message, promptEfforts) {
    var effort = message.actor === "agent" ? message : promptEfforts.get(message.messageId);
    if (!effort || typeof effort.effortId !== "string" || !effort.effortId) return null;
    return effortLabel(effort.effortId) + (effort.effortSource === "confirmed" ? "" : " (requested)");
  }
  function collapsedSessionTpsNode(item, forCostCard) {
    var spd = displayedSpeed(item);
    var rate = spd && formatSpeed(spd.meanTokensPerSecond);
    if (!rate) return null;
    var liveSpeed = currentUsage(item).speedLive;
    var estimatedSpeed = isEstimatedSpeedMethod(spd.method);
    var tpsState = liveSpeed ? "live" : estimatedSpeed ? "estimated" : "measured";
    var tpsMeta = {
      live: { suffix: " (live)", label: "Live mean output rate" },
      estimated: { suffix: " (est.)", label: "Estimated mean output rate" },
      measured: { suffix: "", label: "Measured mean output rate" }
    }[tpsState];
    var badge = node("span", rate + tpsMeta.suffix);
    badge.setAttribute(forCostCard ? "data-acp-cost-card-tps" : "data-acp-session-tps", "");
    badge.setAttribute("data-acp-tps-state", tpsState);
    badge.title = Number.isSafeInteger(spd.requestCount) && spd.requestCount > 0
      ? tpsMeta.label + " across " + spd.requestCount + (spd.requestCount === 1 ? " request" : " requests")
      : tpsMeta.label;
    return badge;
  }
  function costSessionFields(child, state) {
    var card = state && state.cards && state.cards.get(child.childId);
    // The list row is current even when its Activity card is off-page and
    // retained for an unsent draft. Such a card can hold older data.
    var sessionItem = child;
    var current = currentUsage(sessionItem);
    var shownTokens = displayedTokens(sessionItem);
    var shownSpeed = displayedSpeed(sessionItem);
    // A running turn that has published nothing yet says so, rather than
    // showing nothing that reads as an absent measurement.
    var turnRunning = sessionItem.activityState === "working";
    var awaitingUsage = turnRunning && !current.live && !shownTokens && !shownSpeed;
    var fields = [];
    var sessionField = infoField("Session", "");
    var title = node("span", sessionTitle(sessionItem));
    title.setAttribute("data-acp-cost-session-title", "");
    sessionField.children[1].appendChild(title);
    var status = node("span", " · " + sessionCardStatusLabel(sessionItem, state,
      sessionBindingEvidence(sessionItem, state.cards.get(sessionItem.childId))));
    status.setAttribute("data-acp-cost-session-status", "");
    sessionField.children[1].appendChild(status);
    fields.push(sessionField);
    var effortRows = requestedEffortNode(sessionItem);
    var modelField = infoField("Requested", effortRows || (sessionItem.modelId || "Model not saved") +
      (sessionItem.effortId ? " / " + sessionItem.effortId : ""));
    if (sessionItem.modelId) (effortRows ? effortRows.children[0] : modelField.children[1])
      .setAttribute("data-acp-cost-model-name", "");
    fields.push(modelField);
    var costText = displayCost(sessionItem);
    var costLabel = "Known cost";
    if (costText !== "not reported") {
      // The source belongs in the label, not in the amount, so the card
      // reads like the aggregate above it.
      costText = costText.replace(" (provider-reported)", "");
      if (costText.indexOf("estimated") >= 0) costLabel = "Cost incl. estimates";
    }
    var costField = infoField(costLabel, costText === "not reported" ? "Not reported" : costText);
    if (costText !== "not reported") costField.children[1].setAttribute("data-acp-known-cost-value", "");
    fields.push(costField);
    fields.push(infoField(current.tokensLive ? "Tokens (live)" :
      (turnRunning && !current.tokensLive && shownTokens ? "Tokens (last measurement)" : "Tokens"),
      awaitingUsage ? "Awaiting usage" : tokenUsageNode(shownTokens, true)));
    fields.push(infoField(current.speedLive ? "Speed (incl. reasoning) (Live)" :
      (shownSpeed && isEstimatedSpeedMethod(shownSpeed.method)
        ? "Speed (incl. reasoning) (estimated)" : "Speed (incl. reasoning)"), speedNode(shownSpeed)));
    // The time this session's requests took, from the prompt the host sent to
    // the reply the agent returned. It is measured by the host for every
    // route, so it exists even where a broker measures no rate.
    var last = sessionItem.messageTiming || (card && card.derivedMessageTiming);
    fields.push(infoField("Request time", requestTimeNode(sessionItem, last, card)));
    // The context this session's agent reported, with the meaning its route
    // gives it. The panel never turns that pair into a share of the window,
    // because the reported value is not an occupancy.
    var contextNode = contextWindowNode(currentSessionContext(sessionItem, card));
    fields.push(infoField("Context", contextNode === null ? "Not reported" : contextNode));
    fields.push(infoField("ACP Session ID", sessionCopyableIdNode(sessionItem.childId, false, true)));
    var provId = sessionItem.providerSessionId || (sessionItem.binding && sessionItem.binding.sessionId) ||
      (card && card.detail && (card.detail.providerSessionId || (card.detail.binding && card.detail.binding.sessionId))) || null;
    fields.push(infoField("Provider session ID", sessionCopyableIdNode(provId, true, true)));
    fields.push(infoField("Mode", sessionModeText(sessionItem), sessionModeColor(sessionItem)));
    return fields;
  }

  // One session's own card in the cost breakdown.
  //
  // It shows what this session alone reported: the model it ran, what it
  // cost, and what it consumed. The agent's aggregate above it keeps the
  // pooled numbers, so nothing is lost by showing the sessions one by one.
  //
  // The session shows its own measurement, including a resumed session's,
  // because the card is about one session rather than about a sum. The
  // aggregate is where a resumed measurement is left out, so that nothing is
  // counted twice.
  function costCardSessionHeaderBody(child, agentKind, includeKindAttr, state) {
    var body = node("span");
    body.setAttribute("data-acp-cost-card-body", "");
    var currentRole = roleId(child);
    var roleText = roleNames[currentRole] ? "Role: " + roleNames[currentRole] : sessionRole(child);
    var roleBadge = node("span", roleText);
    roleBadge.setAttribute("data-acp-role", currentRole);
    roleBadge.setAttribute("data-acp-cost-card-role", "");
    var title = costCardPart("data-acp-cost-card-title", sessionTitle(child));
    title.setAttribute("data-acp-cost-card-task", "");
    var identityRow = node("span");
    identityRow.setAttribute("data-acp-cost-card-row", "identity");
    identityRow.append(roleBadge, title);

    var statusRow = node("span");
    statusRow.setAttribute("data-acp-cost-card-row", "status");
    statusRow.appendChild(costCardStatus(child, state));

    var harnessRow = node("span");
    harnessRow.setAttribute("data-acp-cost-card-row", "harness");
    // Avoid duplicating [data-acp-agent-kind] inside multi-session or agent-scoped groups;
    // the group aggregate row already owns the canonical agent marker there.
    var agentBadge = includeKindAttr
      ? agentNameNode(agentKind)
      : costCardPart("data-acp-cost-card-agent", agentLabel(agentKind));
    var modelBadge = costCardPart("data-acp-cost-card-model", requestedModelEffortText(child));
    modelBadge.setAttribute("data-acp-cost-model-name", "");
    modelBadge.title = modelEffortTitle(child);
    var tpsBadge = collapsedSessionTpsNode(child, true);
    harnessRow.append(agentBadge, modelBadge);
    if (tpsBadge) harnessRow.appendChild(tpsBadge);
    appendSessionModeBadges(harnessRow, child, state && state.cards ? state.cards.get(child.childId) : null, true);

    var costRowHeader = node("span");
    costRowHeader.setAttribute("data-acp-cost-card-row", "cost");
    costRowHeader.appendChild(sessionCostHeader(child));

    body.append(identityRow, statusRow, harnessRow, costRowHeader);
    return [body];
  }

  // One session's cost card.
  //
  // The card keeps the DOM it already has while the session's cost, tokens,
  // speed, context and identity are unchanged. The live elapsed counter of a
  // working session moves on its own, so it is patched into the card in place
  // rather than being part of the card's fingerprint.
  function costSessionCard(state, child) {
    var key = "session:" + (child.childId || "");
    var signature = costSessionSignature(child, state.cards.get(child.childId), state);
    var card = costCardFor(state, "session", key);
    card.child = child;
    if (!card.buildSummary) {
      card.buildSummary = function () {
        return costCardSessionHeaderBody(card.child, canonicalAgentKind(card.child.agentKind), false, state);
      };
      card.buildBody = function () {
        var row = node("div");
        row.setAttribute("data-acp-cost-session-row", "");
        row.setAttribute("data-acp-cost-session-id", card.child.childId || "");
        costSessionFields(card.child, state).forEach(function (field) { row.appendChild(field); });
        return [row];
      };
    }
    if (card.signature !== signature) {
      // A card whose content changed is rebuilt as a new node, so the panel
      // never shows a new summary or body under the card the reader saw
      // before. A poll that reports the same cost keeps the very same node.
      // The reader's open state lives in the task's store, so the rebuilt
      // card opens the way it did.
      card.signature = signature;
      card.dirty = true;
      card.element = null;
      card.summary = null;
      card.bodyNodes = null;
      card.bodyBuilt = false;
    }
    costCardElement(state, card);
    if (card.dirty) {
      costCardApplySummary(card, card.buildSummary());
      costCardApplyBody(card, card.buildBody());
      card.grid = card.bodyNodes[0];
    }
    state.costCards.push(card);
    costCardRefreshTiming(state, card);
    return card;
  }

  // Each cost card is a disclosure. Its summary names the agent or session
  // and shows what it cost, so a collapsed card still says what it counts; the
  // card's own grid of measurements sits beneath the summary, unchanged.
  //
  // Open state lives in the task's store, not in the DOM, because the panel
  // rebuilds these cards on every poll. A card's key is its session for a
  // session or combined card, and its agent for an aggregate.
  var costCardSequence = 0;
  var activityGroupSequence = 0;
  var costCardStores = new Map();
  var COST_COPY_ATTRIBUTES = ["data-acp-copy-session-id", "data-acp-copy-provider-session-id"];
  // Lazy expansion owns this store: a fresh store defaults every group and
  // card to collapsed, and every outer Cost breakdown open collapses all
  // nested cards again. Within an open instance only an explicit group/card
  // summary toggle (remembered below) or the Expand all / Collapse all
  // buttons may open cards; polling renders preserve those choices through
  // this store.
  function costCardStoreFor(taskId) {
    var store = costCardStores.get(taskId);
    if (store) {
      costCardStores.delete(taskId);
      if (!store.more) store.more = new Map();
    } else store = { defaultOpen: false, open: new Map(), more: new Map(), excludedModels: new Set() };
    costCardStores.set(taskId, store);
    while (costCardStores.size > 16) costCardStores.delete(costCardStores.keys().next().value);
    return store;
  }
  function rememberCostCard(state, key, open) {
    var store = state.costStore;
    store.open.delete(key);
    store.open.set(key, open === true);
    while (store.open.size > 512) store.open.delete(store.open.keys().next().value);
  }
  function costCardOpen(state, key) {
    return state.costStore.open.has(key) ? state.costStore.open.get(key) === true : state.costStore.defaultOpen;
  }
  // Whether the reader asked for every session of a group. The breakdown
  // builds the sessions of a group in pages, and this keeps that choice
  // across the polls that follow.
  function costGroupExpanded(state, key) {
    return state.costStore.more.get(key) === true;
  }
  function rememberCostGroupExpanded(state, key, expanded) {
    var store = state.costStore;
    store.more.delete(key);
    store.more.set(key, expanded === true);
    while (store.more.size > 512) store.more.delete(store.more.keys().next().value);
  }
  // A deterministic text form of a value, used to fingerprint what the cost
  // breakdown shows. Every kind of value is named, so a Map or a Set never
  // collapses into an empty object and hides a change behind it. A value that
  // refers back to itself is marked rather than followed, and a DOM node is
  // named rather than walked.
  function stableText(value, seen) {
    seen = seen || [];
    if (value === null || value === undefined) return String(value);
    var type = typeof value;
    if (type === "number") return Number.isFinite(value) ? String(value) : "number:" + String(value);
    if (type === "boolean" || type === "string") return type + ":" + String(value);
    if (type === "function") return "function:" + (value.name || "");
    if (type !== "object") return type + ":" + String(value);
    if (typeof value.nodeType === "number") return "dom:" + (value.nodeName || String(value.nodeType));
    for (var seenIndex = 0; seenIndex < seen.length; seenIndex++) {
      if (seen[seenIndex] === value) return "cycle";
    }
    seen.push(value);
    try {
      if (Array.isArray(value)) return "[" + value.map(function (entry) {
        return stableText(entry, seen);
      }).join(",") + "]";
      if (value instanceof Map) return "map{" + Array.from(value.entries()).map(function (entry) {
        return stableText(entry[0], seen) + ":" + stableText(entry[1], seen);
      }).sort().join(",") + "}";
      if (value instanceof Set) return "set{" + Array.from(value.values()).map(function (entry) {
        return stableText(entry, seen);
      }).sort().join(",") + "}";
      var keys = Object.keys(value).sort();
      return "{" + keys.map(function (key) {
        return key + ":" + stableText(value[key], seen);
      }).join(",") + "}";
    } finally {
      seen.pop();
    }
  }
  // The fingerprint of one session's cost row.
  //
  // It is built from the values the row renders rather than from a list of
  // the fields behind them, so a value the row shows cannot be missed: the
  // same helpers the render calls produce the values the fingerprint names,
  // and each one is named by what it renders. That covers the state the row
  // reads as well, because the status label is one of those values.
  //
  // The live elapsed counter of a working session moves on its own, so it is
  // not part of the fingerprint. It is patched into the card in place
  // instead, so a working session neither rebuilds its own card nor
  // invalidates the rest of the breakdown.
  function costSessionSignature(child, card, state) {
    var evidence = sessionBindingEvidence(child, card);
    var last = child.messageTiming || (card && card.derivedMessageTiming);
    var timing = deriveExactTimingEvidence(child, card);
    var providerId = child.providerSessionId || (child.binding && child.binding.sessionId) ||
      (card && card.detail && (card.detail.providerSessionId ||
        (card.detail.binding && card.detail.binding.sessionId))) || null;
    // A working session's request timing carries the running counter, which
    // moves every second. Its settled parts still matter, so the timing of a
    // working session is left out of the fingerprint and patched in place.
    var working = child.activityState === "working";
    return [
      child.childId || "",
      canonicalAgentKind(child.agentKind),
      child.modelId || "", child.effortId || "", child.currentEffortId || "", stableText(child.effortCounts),
      child.effortCountsLowerBound === true ? "lower-bound" : "",
      roleId(child), sessionRole(child), sessionTitle(child),
      String(child.usageUsd), String(child.usageSource),
      stableText(child.usageTokens),
      sessionCardStatusLabel(child, state, evidence),
      evidence,
      displayCost(child),
      sessionModeText(child), sessionModeColor(child),
      sessionFastMode(child, card) ? "F1" : "F0",
      sessionSlowMode(child) ? "S1" : "S0",
      String(providerId || ""),
      stableText(displayedTokens(child)),
      stableText(displayedSpeed(child)),
      currentUsage(child).tokensLive ? "TL1" : "TL0",
      currentUsage(child).speedLive ? "SL1" : "SL0",
      stableText(currentSessionContext(child, card)),
      stableText(last),
      working ? "live" : stableText(requestTimeParts(child, last, timing)),
      working ? "live" : stableText(sessionActiveTimeParts(child, card, timing)),
      isFirstRequest(child, card) ? "first" : "not-first"
    ].join("~");
  }
  // Replace the cells of a request-timing grid that changed, and leave the
  // settled cells alone.
  //
  // The grid holds three cells: the running request, the previous request and
  // the session total. While a session works only the first one moves, so
  // replacing the whole grid rebuilt the two settled cells on every poll for
  // nothing. The grid keeps its cells, and a cell whose measurement moved is
  // swapped for the new one.
  function requestTimingGridPatch(grid, next) {
    if (!grid || !next || !next.children) return;
    // The cells of the new grid are read as a list first: moving one of them
    // into the old grid takes it out of the new grid, and a grid that is
    // walked while it loses children would compare the wrong cells.
    var replacements = Array.prototype.slice.call(next.children);
    var cells = grid.children;
    for (var index = 0; index < replacements.length; index++) {
      var fresh = replacements[index];
      var existing = cells[index];
      if (!existing) { grid.appendChild(fresh); continue; }
      if (existing.getAttribute("data-acp-request-timing-cell") !==
          fresh.getAttribute("data-acp-request-timing-cell")) {
        // The grid does not hold the same cells any more, so it is replaced.
        grid.replaceChildren(...replacements);
        return;
      }
      if (existing.textContent === fresh.textContent) continue;
      grid.insertBefore(fresh, existing);
      grid.removeChild(existing);
    }
  }
  // The live elapsed counter of a working session, patched into the card it
  // belongs to. The counter moves every second, so it is not part of the
  // card's fingerprint; the card keeps the DOM it has and only the cell that
  // moved is replaced.
  function costCardRefreshTiming(state, card) {
    var child = card.child;
    if (!child || child.activityState !== "working") return;
    if (!card.bodyBuilt || !card.grid || typeof card.grid.querySelector !== "function") return;
    var grid = card.grid.querySelector("[data-acp-request-timing-grid]");
    if (!grid) return;
    var sessionCard = state.cards.get(child.childId);
    var last = child.messageTiming || (sessionCard && sessionCard.derivedMessageTiming);
    requestTimingGridPatch(grid, requestTimeNode(child, last, sessionCard));
  }
  function costCardPart(attribute, text) {
    var part = node("span", text);
    part.setAttribute(attribute, "");
    return part;
  }
  function costCardStatus(child, state) {
    var status = sessionCardStatusLabel(child, state, sessionBindingEvidence(child, state.cards.get(child.childId)));
    var unverified = savedConnectionUnverified(child, state) || state.snapshotFailed;
    var tone = unverified ? "neutral" : retainedFailedTurn(child) || ["failed", "reconciliation-required"].includes(child.status)
      ? "failed" : recoveryInProgress(child) || child.status === "cancelling"
        ? "waiting" : activeNow(child, state) ? "active" : child.status === "succeeded" ? "complete" : "neutral";
    var part = costCardPart("data-acp-cost-card-status", status);
    part.setAttribute("data-acp-status-tone", tone);
    part.setAttribute("aria-label", "Status: " + status);
    return part;
  }
  // The cost in a card header, worded as the card's own Known cost field, so
  // the header keeps the same provenance label and the same value.
  function costCardCost(label, value, reported) {
    var part = node("span");
    part.setAttribute("data-acp-cost-card-cost", reported ? "known" : "unreported");
    var name = node("span", label + " ");
    name.setAttribute("data-acp-cost-card-cost-label", "");
    var amount = node("span", value);
    amount.setAttribute("data-acp-cost-card-cost-value", "");
    part.append(name, amount);
    return part;
  }
  function sessionCostHeader(child) {
    var text = displayCost(child);
    var reported = text !== "not reported";
    if (reported) text = text.replace(" (provider-reported)", "");
    return costCardCost(reported && text.indexOf("estimated") >= 0 ? "Cost incl. estimates" : "Known cost",
      reported ? text : "Not reported", reported);
  }
  function aggregateCostText(group) {
    return group.known ? "$" + group.usd.toFixed(4) +
      (group.highUsd > group.usd ? "–$" + group.highUsd.toFixed(4) : "") +
      (group.estimated ? " estimated" : "") : "Not reported";
  }
  function costModelIdentity(child) {
    var kind = canonicalAgentKind(child.agentKind);
    var model = typeof child.modelId === "string" ? child.modelId.trim() : "";
    return { key: JSON.stringify([kind, model]), agentKind: kind, modelId: model, label: model || "Model not saved" };
  }
  function costSummaryModels(sessions) {
    var modelsByAgent = new Map();
    sessions.forEach(function (child) {
      var identity = costModelIdentity(child);
      if (!modelsByAgent.has(identity.agentKind)) modelsByAgent.set(identity.agentKind, new Set());
      modelsByAgent.get(identity.agentKind).add(identity.label);
    });
    var list = node("div");
    list.setAttribute("data-acp-cost-summary-models", "");
    modelsByAgent.forEach(function (models, agentKind) {
      var group = node("div");
      group.appendChild(agentNameNode(agentKind));
      var names = node("ul");
      models.forEach(function (model) {
        var name = node("li", model);
        name.setAttribute("data-acp-cost-summary-model", "");
        name.setAttribute("data-acp-cost-model-name", "");
        names.appendChild(name);
      });
      group.appendChild(names);
      list.appendChild(group);
    });
    return list;
  }
  function costModelShare(value, total) {
    return total > 0 ? (value / total * 100).toFixed(1) + "%" : null;
  }
  function renderCostModels(state, identities, aggregates, selectedCount) {
    state.costModelsSummary.textContent = "Models · " + selectedCount + " of " + identities.size + " selected";
    if (!state.costModels.open) return;
    var content = state.costModelRows;
    var focused = costFind(content, function (element) {
      return element.hasAttribute?.("data-acp-cost-model-choice") && costHasFocus(element);
    })?.getAttribute("data-acp-cost-model-choice");
    content.replaceChildren();
    if (identities.size === 0) {
      content.appendChild(node("p", "No models in the current session scope."));
      return;
    }
    var excluded = state.costStore.excludedModels;
    var groups = Array.from(aggregates.values());
    var reportedUsd = groups.reduce(function (total, group) { return total + group.reportedUsd; }, 0);
    var outputTokens = groups.reduce(function (total, group) { return total + group.outputTokens; }, 0);
    var picker = function (key, label, checked, change) {
      var field = node("label");
      var checkbox = node("input");
      checkbox.type = "checkbox";
      checkbox.checked = checked;
      checkbox.setAttribute("data-acp-cost-model-choice", key);
      checkbox.addEventListener("change", function () {
        change(checkbox.checked);
        renderPage(state);
      });
      field.append(checkbox, node("span", label));
      return { field: field, checkbox: checkbox };
    };
    var all = picker("all", "All models", selectedCount === identities.size, function (checked) {
      identities.forEach(function (model) {
        if (checked) excluded.delete(model.key);
        else excluded.add(model.key);
      });
    });
    all.checkbox.indeterminate = selectedCount > 0 && selectedCount < identities.size;
    content.append(all.field, node("small", "Shares use the current session scope. Cost shares use reported charges only."));
    groups.sort(function (left, right) {
      return right.reportedUsd - left.reportedUsd || right.sessions.length - left.sessions.length ||
        left.describe.label.localeCompare(right.describe.label);
    }).forEach(function (group) {
      var model = group.describe;
      var row = node("div");
      row.setAttribute("data-acp-cost-model-row", "");
      var choice = picker(model.key, model.label, !excluded.has(model.key), function (checked) {
        if (checked) excluded.delete(model.key);
        else excluded.add(model.key);
      });
      row.setAttribute("data-acp-cost-model-selected", choice.checkbox.checked ? "true" : "false");
      var modelNameNode = choice.field.querySelector("span");
      if (modelNameNode) modelNameNode.setAttribute("data-acp-cost-model-name", "");
      var identity = node("div");
      identity.append(choice.field, agentNameNode(model.agentKind));
      var reported = group.known - group.estimated;
      var costShare = reported > 0 ? costModelShare(group.reportedUsd, reportedUsd) : null;
      var outputShare = group.hasOutput ? costModelShare(group.outputTokens, outputTokens) : null;
      var metrics = node("div");
      metrics.setAttribute("data-acp-cost-model-metrics", "");
      var costLabel = group.known ? aggregateCostText(group) + " · " + reported + " of " +
        group.sessions.length + " costs reported" : "Cost not reported";
      var sessionsNode = node("span", group.sessions.length + (group.sessions.length === 1 ? " session" : " sessions"));
      sessionsNode.setAttribute("data-acp-cost-model-sessions", "");
      var costNode = node("span", costLabel);
      costNode.setAttribute("data-acp-cost-model-cost", "");
      costNode.setAttribute("data-acp-cost-model-reported", group.known ? "true" : "false");
      metrics.append(sessionsNode, costNode);
      if (costShare !== null) {
        var costShareNode = node("span", costShare + " of reported cost");
        costShareNode.setAttribute("data-acp-cost-model-share", "cost");
        metrics.appendChild(costShareNode);
      }
      if (outputShare !== null) {
        var outputShareNode = node("span", outputShare + " of measured output tokens");
        outputShareNode.setAttribute("data-acp-cost-model-share", "output");
        metrics.appendChild(outputShareNode);
      }
      row.append(identity, metrics);
      content.appendChild(row);
    });
    if (focused !== undefined && focused !== null) {
      var next = costFind(content, function (element) {
        return element.getAttribute?.("data-acp-cost-model-choice") === focused;
      });
      next?.focus?.({ preventScroll: true });
    }
  }
  function costGroupHeading(name, sessions) {
    var heading = node("span");
    heading.setAttribute("data-acp-cost-group-heading", "");
    name.setAttribute("data-acp-cost-group-name", "");
    heading.append(name, costCardPart("data-acp-cost-card-detail", sessions + (sessions === 1 ? " session" : " sessions")));
    return heading;
  }
  function costAggregateHeader(group, nameNode) {
    return [costGroupHeading(nameNode || agentNameNode(group.agentKind), group.sessions.length),
      costCardCost(group.estimated ? "Cost incl. estimates" : "Known cost", aggregateCostText(group), !!group.known)];
  }
  // Wraps one card's grid in a disclosure. The grid keeps its attributes and
  // its fields as direct children, so every measurement still belongs to its
  // own card.
  // A cost card is persistent.
  //
  // The panel polls every few seconds, and a conversation can hold hundreds
  // of sessions, so rebuilding every card's DOM replaced a few thousand nodes
  // and laid the whole subtree out again while the numbers it showed stayed
  // exactly the same. A card keeps the DOM it already has when what it shows
  // has not changed: its fingerprint is built from the values the card
  // renders, so a card whose content changed is rebuilt and a card whose
  // content did not is left alone.
  function costCardFor(state, kind, key) {
    var card = state.costCardIndex.get(key);
    if (!card) {
      card = { key: key, kind: kind, element: null, summary: null, bodyNodes: null,
        signature: null, aggregateSignature: null, childSignature: null,
        child: null, buildSummary: null, buildBody: null, bodyBuilt: false, dirty: false };
      state.costCardIndex.set(key, card);
    }
    return card;
  }
  // The card's element and its summary. Both are made once and then kept, so
  // the reader's open state and the keyboard focus inside the card survive a
  // poll that changed nothing.
  function costCardElement(state, card) {
    if (card.element) return card.element;
    var disclosure = node("details");
    disclosure.setAttribute("data-acp-cost-card", "");
    disclosure.setAttribute("data-acp-cost-kind", card.kind);
    disclosure.setAttribute("data-acp-cost-key", card.key);
    var summary = node("summary");
    summary.setAttribute("data-acp-cost-card-summary", "");
    disclosure.append(summary);
    card.element = disclosure;
    card.summary = summary;
    disclosure.open = costCardOpen(state, card.key);
    disclosure.addEventListener("toggle", function () {
      rememberCostCard(state, card.key, disclosure.open);
      // A collapsed card shows only its summary, so its body is built when
      // the reader opens it.
      if (disclosure.open) costCardBuildBody(state, card);
      updateCostBreakdownToolbar(state);
    });
    return disclosure;
  }
  // The card's summary content, replaced in place.
  function costCardApplySummary(card, parts) {
    card.summary.replaceChildren();
    parts.forEach(function (part, index) {
      // A space between parts keeps the summary's accessible name readable.
      if (index) card.summary.appendChild(document.createTextNode(" "));
      card.summary.appendChild(part);
    });
  }
  // The card's body. It sits under the summary and is replaced in place, so
  // the card element itself is never thrown away.
  function costCardApplyBody(card, parts) {
    var previous = card.bodyNodes || [];
    var parent = card.summary.parentNode;
    previous.forEach(function (old) { if (old.parentNode === parent) parent.removeChild(old); });
    parts.forEach(function (next) { parent.appendChild(next); });
    card.bodyNodes = parts;
    card.bodyBuilt = true;
    card.dirty = false;
  }
  function costCardBuildBody(state, card) {
    if (!card.buildBody) return;
    if (card.bodyBuilt && !card.dirty) return;
    costCardApplyBody(card, card.buildBody());
  }
  // Put the given children in the parent, and only touch the ones that
  // changed. A child that kept its element is not moved, so a poll that
  // changed one session does not disturb the others.
  function reconcileChildren(parent, elements) {
    // The children that are gone.
    for (var index = parent.children.length - 1; index >= elements.length; index--) {
      parent.removeChild(parent.children[index]);
    }
    // The wanted children, in order. Only the ones that are not already in
    // place are moved, so a child that kept its element is not disturbed.
    for (var position = 0; position < elements.length; position++) {
      var want = elements[position];
      var at = parent.children[position];
      if (at === want) continue;
      if (at) {
        parent.insertBefore(want, at);
        parent.removeChild(at);
      } else {
        parent.appendChild(want);
      }
    }
  }
  // Expand all and Collapse all act on every cost card the breakdown holds,
  // including each session card behind a multi-session agent. They also set
  // the default for a card that appears later, so a new card follows them.
  function costBreakdownToolbar(state) {
    var toolbar = node("div");
    toolbar.setAttribute("data-acp-cost-toolbar", "");
    var expand = node("button", "Expand all");
    var collapse = node("button", "Collapse all");
    expand.setAttribute("data-acp-bulk-action", "expand");
    collapse.setAttribute("data-acp-bulk-action", "collapse");
    [expand, collapse].forEach(function (button) {
      button.type = "button";
      button.setAttribute("aria-controls", state.agentCostLines.id);
    });
    expand.addEventListener("click", function () { setCostCardsOpen(state, true); });
    collapse.addEventListener("click", function () { setCostCardsOpen(state, false); });
    var status = node("span");
    status.setAttribute("data-acp-cost-status", "");
    status.setAttribute("role", "status");
    toolbar.append(expand, collapse, status);
    state.costExpandAll = expand;
    state.costCollapseAll = collapse;
    state.costStatus = status;
    return toolbar;
  }
  function setCostCardsOpen(state, open) {
    state.costStore.defaultOpen = open;
    state.costStore.open.clear();
    // Every card the panel holds is set, not only the ones of the last
    // render. A refresh that ran while the panel was closed leaves the
    // cards that were built before it out of that list, and they would keep
    // the open state they had, so the panel would reopen with the cards
    // expanded although every outer open starts collapsed.
    state.costCardIndex.forEach(function (card) {
      if (card.element) card.element.open = open;
    });
    state.costCards.forEach(function (card) { card.element.open = open; });
    updateCostBreakdownToolbar(state);
  }
  function updateCostBreakdownToolbar(state) {
    var total = state.costCards.length;
    var expanded = state.costCards.filter(function (card) { return card.element.open === true; }).length;
    state.costExpandAll.disabled = total === 0;
    state.costCollapseAll.disabled = total === 0;
    setText(state.costStatus, total ? expanded + " of " + total + " cost cards expanded" : "No cost cards");
  }
  // Cards are rebuilt on every poll, so keyboard focus is remembered as a card
  // and a control within it, then returned to the rebuilt control.
  //
  // A focused element is looked up in the element's own tree, so a control
  // inside a shadow root is found as well as one in the document.
  function costHasFocus(element) {
    var tree = typeof element.getRootNode === "function" ? element.getRootNode() : null;
    if (tree && tree.activeElement !== undefined) return tree.activeElement === element;
    return typeof document !== "undefined" && document.activeElement === element;
  }
  function costCopyAttribute(element) {
    if (typeof element.getAttribute !== "function") return null;
    for (var i = 0; i < COST_COPY_ATTRIBUTES.length; i++) {
      if (element.getAttribute(COST_COPY_ATTRIBUTES[i]) !== null) return COST_COPY_ATTRIBUTES[i];
    }
    return null;
  }
  function costFind(root, predicate) {
    var children = Array.from(root.children || []);
    for (var i = 0; i < children.length; i++) {
      if (predicate(children[i])) return children[i];
      var found = costFind(children[i], predicate);
      if (found) return found;
    }
    return null;
  }
  function costFocusTarget(state) {
    var target = null;
    state.costCards.some(function (card) {
      if (costHasFocus(card.summary)) { target = { key: card.key, attribute: null, value: null }; return true; }
      // A collapsed card shows nothing, so nothing inside it can hold the
      // focus. Only an open card's grid is searched, which keeps this walk
      // off the thousands of nodes a collapsed card holds.
      if (!card.element || card.element.open !== true || !card.grid) return false;
      var copy = costFind(card.grid, function (element) { return costCopyAttribute(element) !== null && costHasFocus(element); });
      if (!copy) return false;
      var attribute = costCopyAttribute(copy);
      target = { key: card.key, attribute: attribute, value: copy.getAttribute(attribute) };
      return true;
    });
    return target;
  }
  function costRestoreFocus(state, target) {
    if (!target) return;
    var card = state.costCards.find(function (candidate) { return candidate.key === target.key; });
    if (!card) return;
    var element = target.attribute === null ? card.summary : (card.grid ? costFind(card.grid, function (candidate) {
      return typeof candidate.getAttribute === "function" && candidate.getAttribute(target.attribute) === target.value;
    }) : null);
    if (element && typeof element.focus === "function") element.focus({ preventScroll: true });
  }
  function validChild(item, taskId) {
    return item && typeof item === "object" && item.parentTaskId === taskId &&
      typeof item.childId === "string" && item.childId !== "" &&
      typeof item.agentKind === "string" && item.agentKind !== "" &&
      typeof item.status === "string" && item.status !== "" &&
      ["read-only", "isolated-worktree", "current-branch"].includes(item.targetMode);
  }
  function validActivity(item) {
    return item && typeof item === "object" && item.method === "session/prompt" &&
      (item.actor === "codex" || item.actor === "user") &&
      typeof item.messageId === "string" && item.messageId !== "" &&
      typeof item.at === "string" && item.at !== "";
  }
  function sessionComparator(state, sort, priorities) {
    // Keep the clock-dependent priority local to this sort.
    var keys = new Map();
    function key(item) {
      if (!keys.has(item)) keys.set(item, {
        priority: sort === "active" ? Number(priorities ? priorities.get(item) : activeNow(item, state)) : 0,
        stamp: sort === "message" ? timeValue(item.messageTiming && item.messageTiming.lastMessageAt) : activityTime(item)
      });
      return keys.get(item);
    }
    return function (left, right) {
      var a = key(left), b = key(right);
      return b.priority - a.priority || b.stamp - a.stamp || left.childId.localeCompare(right.childId);
    };
  }
  function sortActivitySessions(state, items, sort, cacheName) {
    // Cache the permutation, never the rows, so a payload change unrelated
    // to ordering still reaches the card and every action gate.
    var priorities = sort === "active" ? new Map() : null;
    var key = JSON.stringify([sort, items.map(function (item) {
      var priority = priorities ? filterOpenSession(item) && activeNow(item, state) : false;
      if (priorities) priorities.set(item, priority);
      return sort === "message" ? [item.childId, item.messageTiming?.lastMessageAt]
        : [item.childId, priority, item.lastActivity?.at, item.progress?.observedAt,
          item.messageTiming?.lastMessageAt, item.createdAt];
    })]);
    var previous = state[cacheName];
    if (!previous || previous.key !== key) {
      var compare = sessionComparator(state, sort, priorities);
      var order = items.map(function (item, index) { return index; });
      order.sort(function (left, right) { return compare(items[left], items[right]); });
      previous = state[cacheName] = { key: key, order: order };
    }
    return previous.order.map(function (index) { return items[index]; });
  }
  function activitySourceRows(state) {
    // A poll replaces the list. Between polls the display order can differ
    // from that list, but it must not replace the inputs to the caches.
    if (state.children !== state.displayedActivityRows) state.activitySourceRows = state.children;
    return state.activitySourceRows;
  }
  function orderActivityPage(state, sourceRows, keepOrder) {
    if (keepOrder) {
      var previousOrder = new Map((state.sessionOrder || []).map(function (id, index) { return [id, index]; }));
      var compare = sessionComparator(state, state.sort.value);
      state.children = state.children.slice().sort(function (left, right) {
        var leftIndex = previousOrder.get(left.childId), rightIndex = previousOrder.get(right.childId);
        if (leftIndex !== undefined && rightIndex !== undefined) return leftIndex - rightIndex;
        if (leftIndex !== undefined) return -1;
        if (rightIndex !== undefined) return 1;
        return compare(left, right);
      });
    } else {
      state.children = sortActivitySessions(state, sourceRows, state.sort.value, "sessionOrderCache");
    }
    state.displayedActivityRows = state.children;
  }
  function sessionSortControl(label) {
    var select = node("select");
    select.setAttribute("aria-label", label);
    [["active", "Active first"], ["activity", "Recent activity"], ["message", "Last message"]].forEach(function (row) {
      var option = node("option", row[1]); option.value = row[0]; select.appendChild(option);
    });
    select.value = "active";
    return select;
  }
  function activityTime(item) {
    return Math.max(0, timeValue(item.lastActivity && item.lastActivity.at),
      timeValue(item.progress && item.progress.observedAt), timeValue(item.messageTiming && item.messageTiming.lastMessageAt),
      timeValue(item.createdAt));
  }
  function timeValue(value) {
    var ms = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : 0;
  }
  // The timestamp the Last activity filter compares. It is the latest recorded
  // semantic time: a journal activity/terminal event, then a stored message
  // time, then the session creation time. Poll observations
  // (activityObservedAt), progress snapshots and detail-read metadata are
  // deliberately excluded so a poll cannot make an old session look new.
  function semanticActivityAt(item) {
    if (!item || typeof item !== "object") return 0;
    var latest = 0;
    var add = function (value) {
      var ms = timeValue(value);
      if (ms > latest) latest = ms;
    };
    if (item.lastActivity && typeof item.lastActivity === "object") add(item.lastActivity.at);
    if (item.messageTiming && typeof item.messageTiming === "object") {
      add(item.messageTiming.lastReplyAt);
      add(item.messageTiming.lastPromptAt);
      add(item.messageTiming.lastMessageAt);
    }
    add(item.createdAt);
    return latest;
  }
  function lastActivityFilterValue(state) {
    var value = state && state.lastActivityFilter && state.lastActivityFilter.value;
    return value && LAST_ACTIVITY_LABELS[value] ? value : "any";
  }
  function lastActivityMatches(state, item, filter) {
    filter = filter || lastActivityFilterValue(state);
    if (filter === "any") return true;
    var at = semanticActivityAt(item);
    if (!at) return false; // Unknown timestamps only match Any time.
    var age = Date.now() - at;
    if (age < 0) return false;
    if (filter === "older") return age > LAST_ACTIVITY_WINDOW_MS["24h"];
    return age <= LAST_ACTIVITY_WINDOW_MS[filter];
  }
  var LIVE_ACTIVITY_MS = 45000;
  var LAST_KNOWN_ACTIVITY_MS = 60000;
  function recentActivityTime(at, maxAge) {
    var now = Date.now();
    return at > 0 && now >= at && now - at <= maxAge;
  }
  function freshSnapshot(state) {
    return !state.snapshotFailed && recentActivityTime(state.snapshotAt, LIVE_ACTIVITY_MS);
  }
  function liveActivitySnapshot(state) {
    return !state.storedOnly && freshSnapshot(state);
  }
  function busyDisplaySnapshot(state, storedOnly) {
    return state.snapshotBusy === true && state.snapshotFailed === true && (storedOnly || !state.storedOnly) &&
      recentActivityTime(state.snapshotAt, LIVE_ACTIVITY_MS);
  }
  function liveActivityCard(state, card) {
    return liveActivitySnapshot(state) && card.data.savedFallback !== true;
  }
  // Display may keep recent evidence while a list is slow or the store is
  // busy. Reads and actions still use the strictly fresh snapshot gates.
  function activityDisplayFreshness(state) {
    if (state.storedOnly || !taskAcpOn(state.taskId)) return "unavailable";
    if (freshSnapshot(state)) return "live";
    if ((state.snapshotBusy || state.snapshotRestored || state.loading && !state.snapshotFailed) &&
        recentActivityTime(state.snapshotAt, LAST_KNOWN_ACTIVITY_MS)) return "last-known";
    return "unavailable";
  }
  function displayedActivity(item, state, freshness) {
    freshness = freshness || activityDisplayFreshness(state);
    if (freshness !== "last-known") return freshness === "live" && freshActivity(item, state);
    var observed = timeValue(item.activityObservedAt);
    return !savedConnectionUnverified(item, state) && observed <= state.snapshotAt &&
      state.snapshotAt - observed <= LIVE_ACTIVITY_MS && recentActivityTime(observed, LAST_KNOWN_ACTIVITY_MS);
  }
  function nextActivityExpiry(state, freshness, items) {
    if (freshness === "unavailable") return 0;
    var maxAge = freshness === "live" ? LIVE_ACTIVITY_MS : LAST_KNOWN_ACTIVITY_MS;
    var next = 0;
    items.forEach(function (item) {
      var expiry = timeValue(item.activityObservedAt) + maxAge;
      if ((!next || expiry < next) && displayedActivity(item, state, freshness)) next = expiry;
    });
    return next;
  }
  function activeNow(item, state, display) {
    return (display ? displayedActivity(item, state) : freshActivity(item, state)) &&
      filterOpenSession(item) && ["starting", "working", "cancelling"].includes(item.activityState);
  }
  function idleNow(item, state, display) {
    return (display ? displayedActivity(item, state) : freshActivity(item, state)) &&
      filterOpenSession(item) && item.activityState === "idle";
  }
  function freshActivity(item, state) {
    return !savedConnectionUnverified(item, state) && freshSnapshot(state) &&
      recentActivityTime(timeValue(item.activityObservedAt), LIVE_ACTIVITY_MS);
  }
  function teamMember(item, turnId) {
    return !!turnId && item.council && item.council.version === 1 && Array.isArray(item.council.assignments) &&
      item.council.assignments.some(function (row) { return row && row.turnId === turnId &&
        row.current === true && !!roleNames[row.role]; });
  }
  function roleId(item) {
    var history = item.continuity && Array.isArray(item.continuity.history) ? item.continuity.history : [];
    var assignment = item.council && Array.isArray(item.council.assignments) &&
      item.council.assignments.find(function (row) { return row && row.current === true && roleNames[row.role]; });
    var match = /^\[(investigator|planner|critic|architect|workhorse|code-reviewer)\]\s+/.exec(item.label || "");
    var role = assignment ? assignment.role : history.length ? history[history.length - 1].role : match && match[1];
    return roleNames[role] ? role : "unspecified";
  }
  function selectedRoles(state) {
    return Object.keys(state.roleInputs).filter(function (role) { return state.roleInputs[role].checked; });
  }
  function selectedAgents(state) {
    return Object.keys(state.agentInputs || {}).filter(function (kind) { return state.agentInputs[kind].checked; });
  }
  function observedAgentKinds(state) {
    var observed = Object.create(null);
    var host = bridge();
    [host && host.agents, host && host.eligibleAgents].forEach(function (rows) {
      if (!Array.isArray(rows)) return;
      rows.forEach(function (row) {
        if (row && typeof row.kind === "string" && row.kind) observed[row.kind] = true;
      });
    });
    if (Array.isArray(state.children)) {
      state.children.forEach(function (item) {
        if (item && typeof item.agentKind === "string" && item.agentKind) observed[item.agentKind] = true;
      });
    }
    return observed;
  }
  // Internal filter identity is always canonical. The data attribute is the
  // integration identifier the host/older tooling knows: canonical when the
  // canonical kind is observed, the legacy short name when only old records or
  // an older inventory use it, and canonical again once the adapter is visible.
  // This keeps one visible choice per family without changing stored records.
  function agentFilterIdentifier(observed, canonicalKind) {
    var alias = LEGACY_ALIAS_FOR_CANONICAL[canonicalKind];
    if (!alias) return canonicalKind;
    return observed[canonicalKind] === true || observed[alias] !== true ? canonicalKind : alias;
  }
  function ensureAgentInputs(state, filters = state) {
    if (!filters.agentFields || !filters.agentInputs) return;
    var known = ["agy", "claude-code", "codex-acp", "cursor", "deepseek", "grok-build",
      "mcode", "mimo", "muse", "opencode", "pi", "qwen-code"];
    var observed = observedAgentKinds(state);
    Object.keys(observed).forEach(function (kind) {
      var canonical = canonicalAgentKind(kind);
      if (!known.includes(canonical)) known.push(canonical);
    });
    var previous = filters === state ? state.filterPreferences : null;
    var identifierAttribute = filters === state ? "data-acp-agent-filter" : "data-acp-resume-agent-filter";
    var hadAllSelected = filters.allAgents ? filters.allAgents.checked : (!previous || previous.allAgents !== false);
    known.forEach(function (kind) {
      var representative = agentFilterIdentifier(observed, kind);
      var existing = filters.agentInputs[kind];
      if (existing) {
        if (existing.getAttribute(identifierAttribute) !== representative)
          existing.setAttribute(identifierAttribute, representative);
        return;
      }
      var input = node("input"), label = node("label"), text = node("span");
      input.type = "checkbox";
      if (previous && previous.agents && previous.agents.includes(kind)) {
        input.checked = true;
      } else if (previous && previous.allAgents === false) {
        input.checked = false;
      } else {
        input.checked = hadAllSelected;
      }
      input.setAttribute("aria-label", "Include " + agentLabel(kind) + (filters === state ? " sessions" : " in Resume sessions"));
      input.setAttribute(identifierAttribute, representative);
      label.setAttribute("data-acp-filter-chip", "agent");
      filters.agentInputs[kind] = input;
      filters.agentCounts[kind] = text;
      text.setAttribute("data-acp-agent-kind", kind);
      label.append(input, text);
      filters.agentFields.appendChild(label);
      input.addEventListener("change", filters.onFacetChange);
    });
  }
  function createSessionFacets(state, filters, resume, onChange) {
    filters.onFacetChange = onChange;
    filters.roleFilters = node("details");
    filters.roleFilters.setAttribute(resume ? "data-acp-resume-role-filters" : "data-acp-role-filters", "");
    filters.roleFilters.setAttribute("data-acp-facet-filters", "");
    filters.roleSummary = node("summary", "All roles");
    var roleFields = node("fieldset");
    roleFields.setAttribute("aria-label", resume ? "Resume session roles" : "ACP session roles");
    filters.roleInputs = Object.create(null);
    filters.roleCounts = Object.create(null);
    filters.allRoles = node("input");
    filters.allRoles.type = "checkbox";
    filters.allRoles.checked = true;
    var allRolesLabel = node("label");
    allRolesLabel.setAttribute("data-acp-filter-chip", "role");
    allRolesLabel.append(filters.allRoles, document.createTextNode("All roles"));
    roleFields.appendChild(allRolesLabel);
    Object.keys(roleNames).concat("unspecified").forEach(function (role) {
      var input = node("input"), label = node("label"), text = node("span");
      input.type = "checkbox"; input.checked = true;
      label.setAttribute("data-acp-filter-chip", "role");
      input.setAttribute("aria-label", "Include " + (roleNames[role] || "unspecified role") +
        (resume ? " in Resume sessions" : " sessions"));
      filters.roleInputs[role] = input; filters.roleCounts[role] = text;
      text.setAttribute("data-acp-role", role);
      label.append(input, text); roleFields.appendChild(label);
      input.addEventListener("change", onChange);
    });
    filters.allRoles.addEventListener("change", function () {
      Object.values(filters.roleInputs).forEach(function (input) { input.checked = filters.allRoles.checked; });
      onChange();
    });
    filters.roleFilters.append(filters.roleSummary, roleFields);
    filters.agentFilters = node("details");
    filters.agentFilters.setAttribute(resume ? "data-acp-resume-agent-filters" : "data-acp-agent-filters", "");
    filters.agentFilters.setAttribute("data-acp-facet-filters", "");
    filters.agentSummary = node("summary", "All agents");
    filters.agentFields = node("fieldset");
    filters.agentFields.setAttribute("aria-label", resume ? "Resume session agents" : "ACP session agents");
    filters.agentInputs = Object.create(null);
    filters.agentCounts = Object.create(null);
    filters.allAgents = node("input");
    filters.allAgents.type = "checkbox";
    filters.allAgents.checked = true;
    var allAgentsLabel = node("label");
    allAgentsLabel.setAttribute("data-acp-filter-chip", "agent");
    allAgentsLabel.append(filters.allAgents, document.createTextNode("All agents"));
    filters.agentFields.appendChild(allAgentsLabel);
    ensureAgentInputs(state, filters);
    filters.allAgents.addEventListener("change", function () {
      Object.values(filters.agentInputs).forEach(function (input) { input.checked = filters.allAgents.checked; });
      onChange();
    });
    filters.agentFilters.append(filters.agentSummary, filters.agentFields);
  }
  function syncSessionFacets(state, scoped, roles, agents) {
    var allRolesChecked = roles.length === Object.keys(state.roleInputs).length;
    setFlag(state.allRoles, "checked", allRolesChecked);
    setFlag(state.allRoles, "indeterminate", roles.length > 0 && !allRolesChecked);
    setText(state.roleSummary, allRolesChecked ? "All roles" : roles.length + " selected");
    var allAgentsChecked = agents.length === Object.keys(state.agentInputs).length;
    setFlag(state.allAgents, "checked", allAgentsChecked);
    setFlag(state.allAgents, "indeterminate", agents.length > 0 && !allAgentsChecked);
    setText(state.agentSummary, allAgentsChecked ? "All agents" : agents.length ? agents.length + " selected" : "None selected");
    var roleCounts = new Map(), agentCounts = new Map();
    scoped.forEach(function (item) {
      var role = roleId(item);
      var kind = item.agentKind;
      if (agents.some(function (agent) { return agentKindMatches(agent, kind); }))
        roleCounts.set(role, (roleCounts.get(role) || 0) + 1);
      if (roles.includes(role)) agentCounts.set(kind, (agentCounts.get(kind) || 0) + 1);
    });
    Object.keys(state.roleInputs).forEach(function (role) {
      setText(state.roleCounts[role], " " + (roleNames[role] || "Unspecified") + " (" +
        (roleCounts.get(role) || 0) + ")");
    });
    Object.keys(state.agentInputs).forEach(function (kind) {
      var count = 0;
      agentCounts.forEach(function (total, observed) { if (agentKindMatches(kind, observed)) count += total; });
      setText(state.agentCounts[kind], " " + agentLabel(kind) + " (" + count + ")");
    });
  }
  function agentKindSelected(state, itemAgentKind) {
    var agents = selectedAgents(state);
    for (var i = 0; i < agents.length; i++) {
      if (agentKindMatches(agents[i], itemAgentKind)) return true;
    }
    return false;
  }
  function durationSince(at) {
    var elapsed = Math.max(0, Date.now() - timeValue(at));
    if (elapsed < 60000) return "<1m";
    var minutes = Math.floor(elapsed / 60000);
    return minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
  }
  function savedActivityLabel(state) {
    var host = bridge();
    if (host && taskAcpOn(state.taskId) === true)
      return state.snapshotFailed ? "Live activity unavailable" : "Checking live activity…";
    return "Saved · ACP off";
  }
  function savedActivityHint(state) {
    var host = bridge();
    if (host && taskAcpOn(state.taskId) === true)
      return state.snapshotFailed ? "Live activity is unavailable; this is the saved status." : "Checking live activity.";
    return "Showing saved status. Enable ACP to check live activity.";
  }
  function idleEvidence(item) {
    if (!item) return null;
    var explicitNonIdle = ["working", "starting", "cancelling"].includes(item.activityState);
    if (explicitNonIdle) return null;
    var progressSince = item.progress && item.progress.status === "idle" && item.progress.observedAt;
    if (timeValue(progressSince)) {
      return { kind: "since", at: progressSince };
    }
    if (item.activityState === "idle" && timeValue(item.activityObservedAt)) {
      return { kind: "observed", at: item.activityObservedAt };
    }
    if (item.activityState === "idle" || (item.progress && item.progress.status === "idle")) {
      return { kind: "none" };
    }
    return null;
  }
  function formatIdleActivity(evidence, isStale) {
    if (!evidence) return null;
    if (evidence.kind === "since") {
      var at = evidence.at;
      return (isStale ? "Activity status stale · idle since " : "Idle since ") +
        readableTime(at) + " (" + durationSince(at) + ")";
    }
    if (evidence.kind === "observed") {
      var at = evidence.at;
      return (isStale ? "Activity status stale · last observed idle at " : "Last observed idle at ") +
        readableTime(at) + " (" + durationSince(at) + ")";
    }
    return isStale ? "Activity status stale · idle; start time not saved" : "Idle; start time not saved";
  }
  function sessionBindingEvidence(item, card) {
    if (!item || typeof item !== "object") return "unknown";
    if (item.hasSessionBinding === true || item.resumeHomeVerified === true ||
        !!item.providerSessionId || !!(item.binding && item.binding.sessionId)) {
      return "confirmed";
    }
    var detail = card && card.detail && card.detail.childId === item.childId &&
      !card.detailStale && !card.detailStoredOnly ? card.detail : null;
    if (detail) {
      if (detail.providerSessionId || (detail.binding && detail.binding.sessionId)) return "confirmed";
      if (item.hasSessionBinding !== true && item.resumeHomeVerified !== true) return "none";
    }
    if (item.hasSessionBinding === false || (item.lastActivity && item.lastActivity.prelaunchInterrupted === true)) {
      return "none";
    }
    return "unknown";
  }
  function claudeUsageLimitTitle(item) {
    var title = item && item.progress && item.progress.title;
    return item && item.agentKind === "claude-code" && typeof title === "string" && /^You['’]ve hit your /.test(title)
      ? title : "";
  }
  function activityLabel(item, state, messageTiming, card) {
    if (state.storedOnly) return savedActivityLabel(state);
    if (item.recoveryPending) return "Check eligibility in Resume sessions";
    var emptyLabel = emptyResultActivityLabel(item, state);
    if (emptyLabel !== null) return emptyLabel;
    if (recoveryInProgress(item)) return "Recovering session";
    if (retainedFailedTurn(item)) return claudeUsageLimitTitle(item) || "Last turn failed; session retained";
    var bindingState = sessionBindingEvidence(item, card || (state && state.cards && state.cards.get(item.childId)));
    if (!openSession(item)) return item.status === "cancelled"
      ? (bindingState === "none" ? "Cancelled before ACP session created" :
         bindingState === "confirmed" ? "Cancelled; connection closed" :
         "Cancelled; connection status not stored") :
      item.status === "succeeded" ? "Completed" : item.status === "failed" ? "Failed" : "Connection unavailable; needs reconciliation";
    var evidence = idleEvidence(item);
    var isStale = !freshSnapshot(state) || !freshActivity(item, state);
    if (isStale) {
      if (evidence) {
        return formatIdleActivity(evidence, true);
      }
      if (!freshSnapshot(state)) return "Activity status stale";
      if (!timeValue(item.activityObservedAt)) return "Waiting for host activity snapshot";
      return "Activity status stale";
    }
    if (!timeValue(item.activityObservedAt)) return "Waiting for host activity snapshot";
    // A working turn reports how long it has been running, the same way an
    // idle one reports how long it has been idle. The prompt starts the turn,
    // so the age of the prompt is the age of the work.
    if (item.activityState === "working") {
      if (item.agentKind === "opencode" && item.openCodeRetry) {
        var remaining = Math.ceil((timeValue(item.openCodeRetry.nextRetryAt) - Date.now()) / 1000);
        if (remaining <= 0) return "Agent retrying";
        var delay = remaining < 60 ? remaining + "s" : Math.floor(remaining / 60) + "m " + remaining % 60 + "s";
        return "Agent retrying (in " + delay + ")";
      }
      var running = runningSince(item, messageTiming);
      return running ? "Active now (" + durationSince(running) + ")" : "Active now";
    }
    if (item.activityState === "starting") {
      if (item.status === "starting") {
        return bindingState === "confirmed" ? "Starting ACP session turn" :
          bindingState === "none" ? "Starting launch before ACP session" : "Starting ACP session";
      }
      return "Starting turn";
    }
    if (item.activityState === "cancelling") {
      return bindingState === "none" ? "Cancelling before ACP session created" : "Cancelling now";
    }
    if (evidence) {
      return formatIdleActivity(evidence, false);
    }
    return "No current activity signal";
  }
  // When the current turn started, when the host indexed its prompt. A turn
  // with no indexed prompt has no age to report.
  function runningSince(item, messageTiming) {
    var timing = messageTiming || (item && item.messageTiming);
    if (!timing || !timeValue(timing.lastPromptAt)) return null;
    return timing.lastPromptAt;
  }
  function currentTurnId(taskId) {
    var turns = globalThis.__codexLinuxAcpLatestComposerTurn;
    var value = turns instanceof Map ? turns.get(taskId) : null;
    return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null;
  }
  // The official list entries carry the live turn object. A submitted turn ID
  // is not a lifecycle signal: use only the upstream inProgress status.
  function syncTurn(state, entries) {
    var prevTurnId = state.turnId;
    var prevPreviousTurnId = state.previousTurnId;
    var prevActiveTurnId = state.activeTurnId;
    var prevPastLen = Array.isArray(state.pastTurnIds) ? state.pastTurnIds.length : 0;
    var prevPastHead = prevPastLen ? state.pastTurnIds[0] : null;
    var prevHistoryHead = state.historyObservedHead;
    if (entries !== undefined) state.entries = Array.isArray(entries) ? entries : [];
    entries = state.entries;
    var orderedTurns = [], seenTurns = new Set();
    if (Array.isArray(entries)) for (var i = entries.length - 1; i >= 0; i--) {
      var turn = entries[i] && entries[i].turn;
      if (turn && typeof turn.turnId === "string" && turn.turnId.length > 0 && turn.turnId.length <= 256 &&
          !seenTurns.has(turn.turnId)) {
        seenTurns.add(turn.turnId);
        orderedTurns.push(turn);
      }
    }
    var loadedLatest = orderedTurns[0] || null;
    var loadedHead = loadedLatest ? loadedLatest.turnId : currentTurnId(state.taskId);
    if (state.historyObservedHead !== undefined && state.historyObservedHead !== loadedHead) {
      resetTurnHistory(state);
    }
    state.historyObservedHead = loadedHead;
    if (Array.isArray(state.historyTurns) && state.historyTurns.length) {
      var observed = state.historyTurns.slice();
      if (loadedLatest && observed[0].turnId === loadedLatest.turnId &&
          ["inProgress", "completed", "failed", "interrupted", "cancelled"].includes(loadedLatest.status)) observed[0] = loadedLatest;
      else if (loadedLatest && loadedLatest.status === "inProgress" &&
          !observed.some(function (turn) { return turn.turnId === loadedLatest.turnId; })) {
        observed.unshift(loadedLatest);
      }
      orderedTurns = observed;
    }
    var latest = orderedTurns[0] || null;
    var previousTurnId = orderedTurns[1] ? orderedTurns[1].turnId : null;
    var activeTurnId = latest && latest.status === "inProgress" ? latest.turnId : null;
    // When a turn is active, the last turn is the preceding distinct turn.
    // On an idle or restarted chat, the latest completed turn itself is last.
    var settledTurn = latest && ["completed", "failed", "interrupted", "cancelled"].includes(latest.status);
    var lastTurnId = activeTurnId ? previousTurnId : settledTurn ? latest.turnId : previousTurnId;
    state.turnId = latest ? latest.turnId : currentTurnId(state.taskId);
    state.previousTurnId = lastTurnId;
    // A completed latest turn is itself in the past. An active or unknown
    // latest turn is not; never infer an older turn from session timestamps.
    state.pastTurnIds = orderedTurns.slice(settledTurn ? 0 : 1).map(function (turn) { return turn.turnId; });
    if (state.activeTurnId !== activeTurnId) state.activeTurnChangedAt = Date.now();
    state.activeTurnId = activeTurnId;
    if (latest) {
      var lifecycles = globalThis.__codexLinuxAcpTurnLifecycle;
      if (!(lifecycles instanceof Map)) lifecycles = globalThis.__codexLinuxAcpTurnLifecycle = new Map();
      var prior = lifecycles.get(state.taskId);
      var changed = !prior || prior.turnId !== latest.turnId || prior.active !== (activeTurnId !== null);
      if (changed) {
        lifecycles.delete(state.taskId);
        lifecycles.set(state.taskId, { turnId: latest.turnId, active: activeTurnId !== null,
          submittedAtObservation: !prior || currentTurnId(state.taskId) === latest.turnId
            ? currentTurnId(state.taskId) : prior.submittedAtObservation });
        while (lifecycles.size > 16) lifecycles.delete(lifecycles.keys().next().value);
        try {
          var turnEvent = typeof CustomEvent === "function"
            ? new CustomEvent("codex-acp-turn-change", { detail: { taskId: state.taskId } })
            : { type: "codex-acp-turn-change", detail: { taskId: state.taskId } };
          document.dispatchEvent(turnEvent);
        } catch (err) { }
      }
    }
    applyCurrentTurnFilter(state, activityFilters.get(state.preferenceKey) || state.filterPreferences);
    var view = activityViewPreferences.get(state.preferenceKey);
    state.groupRole.checked = view?.groupRole === true;
    state.groupAgent.checked = view?.groupAgent === true;
    if (state.groupStatus) state.groupStatus.checked = view?.groupStatus === true;
    state.sort.value = view?.sort || "active";
    loadTurnHistory(state);
    var nextPastLen = Array.isArray(state.pastTurnIds) ? state.pastTurnIds.length : 0;
    var nextPastHead = nextPastLen ? state.pastTurnIds[0] : null;
    return state.turnId !== prevTurnId || state.previousTurnId !== prevPreviousTurnId ||
      state.activeTurnId !== prevActiveTurnId || nextPastLen !== prevPastLen ||
      nextPastHead !== prevPastHead || state.historyObservedHead !== prevHistoryHead;
  }
  function applyCurrentTurnFilter(state, previous) {
    state.filterPreferences = previous;
    state.onlyFailed = previous?.onlyFailed === true;
    state.onlyCancelled = previous?.onlyCancelled === true;
    state.onlyClosed = previous?.onlyClosed === true;
    state.onlyOpen = previous?.onlyOpen === true;
    state.onlyIdle = previous?.onlyIdle === true;
    state.onlyWaiting = previous?.onlyWaiting === true;
    state.onlyFailedTurns = previous?.onlyFailedTurns === true;
    state.onlyProblems = state.onlyFailed || state.onlyCancelled;
    state.activeFilter.checked = previous?.onlyActive === true;
    state.teamFilter.checked = previous?.onlyTeam === true;
    state.lastActivityPreference = LAST_ACTIVITY_LABELS[previous?.lastActivity] ? previous.lastActivity : undefined;
    state.lastActivityFilter.value = state.lastActivityPreference || (state.inWorkbench ? "24h" : "any");
    Object.keys(state.roleInputs).forEach(function (role) {
      state.roleInputs[role].checked = !previous?.roles || previous.roles.includes(role);
    });
    ensureAgentInputs(state);
    Object.keys(state.agentInputs || {}).forEach(function (kind) {
      if (!previous) {
        state.agentInputs[kind].checked = true;
      } else if (previous.allAgents === false) {
        state.agentInputs[kind].checked = Boolean(previous.agents && previous.agents.includes(kind));
      } else {
        state.agentInputs[kind].checked = true;
      }
    });
    // Preserve explicit selections per chat across active->settled, next start
    // and UI remount. Relative turn scopes (current/last/recent, panel, resumed-this-turn)
    // keep their checked state and follow the new turnIds by semantics; pinned
    // retained turn stays pinned. Stale cached readiness is never a filter
    // blocker – exact host checks happen only at Resume actions.
    state.currentTurnFilter.checked = previous?.checked === true;
    state.lastTurnFilter.checked = previous?.lastTurn === true;
    // Restore the chat's chosen earlier-turn filter on either placement.
    state.recentTurnFilter.checked = !!previous && previous.recentTurn === true;
    state.panelOriginFilter.checked = previous?.panelOrigin === true;
    state.filterRetainedTurnId = previous?.retainedTurnId || null;
    state.showClosed = !!previous && previous.showClosed === true;
    // resumed and resumed-this-turn are exclusive – preserve the stored pair.
    var allowResumedTurn = previous?.resumedTurn === true;
    state.resumedTurnFilter.checked = allowResumedTurn;
    state.resumedFilter.checked = !allowResumedTurn && previous?.resumed === true;
    // No automatic page reset on turn lifecycle; renderPage clamps to the
    // valid range for the restored scope at ACTIVITY_PAGE_SIZE (15).
    // Intentional explicit toggles elsewhere still reset page to 0.
  }
  function resetTurnHistory(state) {
    state.historyGeneration = (state.historyGeneration || 0) + 1;
    state.historyTurns = [];
    state.historyCursor = null;
    state.historyAutoPages = 0;
    state.historyStarted = false;
    state.historyComplete = false;
    state.historyLoading = false;
    state.historyFailed = false;
  }
  var TURN_HISTORY_AUTO_MAX_PAGES = 10;
  function needsOlderTurnHistory(state, history) {
    if (!state.hasSnapshot || !state.children.length || state.historyComplete) return false;
    if ((state.historyAutoPages || 0) >= TURN_HISTORY_AUTO_MAX_PAGES) return false;
    var known = new Set(state.pastTurnIds || []);
    if (state.activeTurnId) known.add(state.activeTurnId);
    if (history) return history.retainedTurnIds.some(function (id) { return !known.has(id); });
    return state.children.some(function (item) {
      var ids = retainedTurnIdsForItem(item);
      if (item && item.council && Array.isArray(item.council.assignments)) {
        item.council.assignments.forEach(function (row) {
          if (row && typeof row.turnId === "string" && row.turnId) ids.push(row.turnId);
        });
      }
      return ids.some(function (id) { return !known.has(id); });
    });
  }
  function loadTurnHistory(state, manual, history) {
    var host = bridge();
    if (!active(state) || !host || typeof host.turnHistory !== "function" ||
        state.historyLoading || state.historyComplete || state.historyFailed) return;
    if (state.historyStarted && !manual && !needsOlderTurnHistory(state, history)) return;
    var generation = state.historyGeneration || 0;
    var cursor = state.historyStarted ? state.historyCursor : null;
    state.historyLoading = true;
    Promise.resolve().then(function () {
      return host.turnHistory({ conversationId: state.taskId, cursor: cursor });
    }).then(function (page) {
      if (!active(state) || generation !== (state.historyGeneration || 0)) return;
      state.historyLoading = false;
      if (!page || !Array.isArray(page.turns) ||
          (page.nextCursor !== null && (typeof page.nextCursor !== "string" ||
            !page.nextCursor || page.nextCursor === cursor))) {
        state.historyFailed = true;
        renderPage(state);
        return;
      }
      var seen = new Set(state.historyTurns.map(function (turn) { return turn.turnId; }));
      page.turns.forEach(function (turn) {
        if (turn && typeof turn.turnId === "string" && turn.turnId &&
            ["inProgress", "completed", "failed", "interrupted", "cancelled"].includes(turn.status) &&
            !seen.has(turn.turnId)) {
          seen.add(turn.turnId);
          state.historyTurns.push({ turnId: turn.turnId, status: turn.status });
        }
      });
      state.historyStarted = true;
      state.historyAutoPages = (state.historyAutoPages || 0) + (manual ? 0 : 1);
      state.historyCursor = page.nextCursor;
      state.historyComplete = page.nextCursor === null;
      syncTurn(state, state.entries);
      renderPage(state);
      if (needsOlderTurnHistory(state)) loadTurnHistory(state, false);
    }, function () {
      if (!active(state) || generation !== (state.historyGeneration || 0)) return;
      state.historyLoading = false;
      state.historyFailed = true;
      renderPage(state);
    });
  }
  function openSession(item) {
    return item.status === "starting" || item.status === "running" || item.status === "cancelling";
  }
  function filterOpenSession(item) {
    return openSession(item) && !retainedFailedTurn(item);
  }
  function verifiedOpenSession(item, state) {
    return filterOpenSession(item) && !savedConnectionUnverified(item, state);
  }
  // A host-confirmed reopen plus a live verified row is the observed result of
  // that reopen. It supersedes the check that preceded the reopen instead of
  // reading as a changed or failed check of the same row.
  function confirmedLiveResume(item, state) {
    return !!(item && item.resumed === true && verifiedOpenSession(item, state));
  }
  function recoveryInProgress(item) {
    return item && item.automaticResume && ["preparing", "waiting", "attempting"].includes(item.automaticResume.status);
  }
  function isEmptyResultFollowUp(item) {
    return !!(item && item.automaticResume && item.automaticResume.kind === "empty-result-follow-up");
  }
  // Host-bound exact-attempt state. The host is the only source of truth for
  // sent/working; Activity does not consistently expose prompt-correlated
  // proof, and generic phase/providerAcceptance may describe an older prompt.
  function automaticFollowUpState(item) {
    var auto = item && item.automaticResume;
    if (!auto || auto.kind !== "empty-result-follow-up") return null;
    var f = auto.followUp;
    if (!f || typeof f !== "object") return null;
    var phase = f.phase;
    if (phase !== "preparing" && phase !== "sent" && phase !== "working" && phase !== "completed") return null;
    var delivery = f.delivery;
    if (delivery !== "unconfirmed" && delivery !== "observed") delivery = null;
    return { phase: phase, delivery: delivery };
  }
  function emptyResultBadgeLabel(item, state) {
    var auto = item && item.automaticResume;
    if (!auto || auto.kind !== "empty-result-follow-up") return null;
    var attempts = Number.isSafeInteger(auto.attempts) ? auto.attempts : 0;
    var total = Number.isSafeInteger(auto.maxAttempts) ? auto.maxAttempts : 5;
    if (auto.status === "recovered") return "automatic follow-up completed · " + attempts + " of " + total;
    var info = automaticFollowUpState(item);
    if (info && info.phase === "completed") return "automatic follow-up completed · " + attempts + " of " + total;
    if (!recoveryInProgress(item)) return null;
    if (auto.status === "waiting") return "automatic follow-up scheduled";
    if (auto.status === "preparing") return "preparing automatic follow-up";
    if (info) {
      if (info.phase === "preparing") return "preparing automatic follow-up";
      if (info.phase === "sent") return info.delivery === "observed" ? "automatic follow-up sent" : "automatic follow-up sent · delivery unconfirmed";
      if (info.phase === "working") {
        if (info.delivery === "observed") return "agent working on follow-up";
        return "Session activity observed · delivery unconfirmed";
      }
    }
    // Legacy no-evidence attempting: never claim sent; await verified evidence.
    return "Preparing automatic follow-up · awaiting verified evidence · delivery unconfirmed";
  }
  function emptyResultActivityLabel(item, state) {
    var auto = item && item.automaticResume;
    if (!auto || auto.kind !== "empty-result-follow-up") return null;
    var attempts = Number.isSafeInteger(auto.attempts) ? auto.attempts : 0;
    var total = Number.isSafeInteger(auto.maxAttempts) ? auto.maxAttempts : 5;
    if (auto.status === "recovered") return "Automatic follow-up completed · " + attempts + " of " + total;
    var info = automaticFollowUpState(item);
    if (info && info.phase === "completed") return "Automatic follow-up completed · " + attempts + " of " + total;
    if (!recoveryInProgress(item)) return null;
    if (auto.status === "waiting") return "Automatic follow-up scheduled";
    if (auto.status === "preparing") return "Preparing automatic follow-up · delivery unconfirmed";
    if (info) {
      if (info.phase === "preparing") return "Preparing automatic follow-up · delivery unconfirmed";
      if (info.phase === "sent") return info.delivery === "observed" ? "Automatic follow-up sent" : "Automatic follow-up sent · delivery unconfirmed";
      if (info.phase === "working") {
        if (info.delivery === "observed") return "Agent working on follow-up";
        return "Session activity observed · delivery unconfirmed";
      }
    }
    // Legacy no-evidence attempting: never claim sent; await verified evidence.
    return "Preparing automatic follow-up · awaiting verified evidence · delivery unconfirmed";
  }
  function touchedInTurn(item, turnId) {
    return item.originTurnId === turnId ||
      Array.isArray(item.turnIds) && item.turnIds.includes(turnId) ||
      item.lastActivity && item.lastActivity.sourceTurnId === turnId;
  }
  // Host chat-turn attribution for a filter scope: how many retained sessions
  // the host records in that turn, and when the latest of them was active. The
  // age uses the session's own recorded activity timestamp, never a message
  // count or a number invented from the child journal.
  function activityTurnHistory(state, reuse, rows = state.children) {
    // List responses contain fresh objects even when the history is unchanged.
    // The projection includes only inputs to turn attribution and evidence.
    // Keep row offsets so live eligibility always reads the current rows.
    var key = JSON.stringify([state.turnId, state.previousTurnId, state.pastTurnIds,
      rows.map(function (item) {
        var councilTurns = Array.isArray(item.council?.assignments) ? item.council.assignments.map(function (row) {
          return row?.turnId;
        }) : null;
        return [item.childId, item.originTurnId, item.turnIds, item.lastActivity?.sourceTurnId,
          item.lastActivity?.at, item.progress?.observedAt, item.messageTiming?.lastMessageAt, item.createdAt, councilTurns];
      })]);
    var previous = state.activityTurnHistory;
    if (reuse && previous && previous.key === key) return previous;
    var byTurn = new Map(), retainedTurnIds = new Set();
    rows.forEach(function (item, index) {
      if (Array.isArray(item.council?.assignments)) item.council.assignments.forEach(function (row) {
        if (typeof row?.turnId === "string" && row.turnId) retainedTurnIds.add(row.turnId);
      });
      var turns = new Set(Array.isArray(item.turnIds) ? item.turnIds : []);
      turns.add(item.originTurnId);
      turns.add(item.lastActivity?.sourceTurnId);
      var stamp;
      turns.forEach(function (id) {
        if (!id) return;
        if (typeof id === "string" && id.length <= 256) retainedTurnIds.add(id);
        if (stamp === undefined) stamp = activityTime(item);
        var evidence = byTurn.get(id);
        if (!evidence) {
          evidence = { count: 0, latestAt: 0, offsets: [] };
          byTurn.set(id, evidence);
        }
        evidence.offsets.push(index);
        evidence.count += 1;
        evidence.latestAt = Math.max(evidence.latestAt, stamp);
      });
    });
    var recentTurnId = (state.pastTurnIds || []).find(function (id) { return byTurn.has(id); }) || null;
    return state.activityTurnHistory = { key: key, byTurn: byTurn, recentTurnId: recentTurnId,
      retainedTurnIds: Array.from(retainedTurnIds) };
  }
  function activityResumeRecentTurn(state, history, rows = state.children) {
    return (state.pastTurnIds || []).find(function (id) {
      var evidence = history.byTurn.get(id);
      return evidence && evidence.offsets.some(function (index) {
        return !isConfirmedLiveResumeNoise(state, rows[index]);
      });
    }) || null;
  }
  function turnScopeEvidence(history, turnId) {
    return history.byTurn.get(turnId) || { count: 0, latestAt: 0 };
  }
  function turnScopeAgeText(evidence) {
    return evidence && evidence.latestAt
      ? durationSince(new Date(evidence.latestAt).toISOString()) + " ago" : null;
  }
  // Confirmed-live working/follow-up-ready rows with neither an exact resume
  // action nor a recorded outcome are not Resume candidates. Saved/unverified
  // rows keep the check-only route, and checked rows keep their outcome.
  function isConfirmedLiveResumeNoise(state, item) {
    if (!state || !item || state.storedOnly || !state.hasSnapshot || !freshSnapshot(state)) return false;
    if (savedConnectionUnverified(item, state) || item.savedFallback === true) return false;
    var live = (activeNow(item, state) && ["working", "starting"].includes(item.activityState)) ||
      (freshActivity(item, state) && waitingForFollowUpSession(item, state));
    if (!live) return false;
    var card = state.cards.get(item.childId);
    if (card && card.resumeResult && card.resumeResult.textContent && card.resumeResult.textContent.trim()) return false;
    if (card && card.resumeEvidence && resumeEvidenceState(state, card) !== "unchecked") return false;
    if (isPrecheckValidCandidate(state, card, item)) return false;
    if (isCheckOnlySavedUnverifiedRow(state, card, item)) return false;
    return true;
  }

  function resumedInTurn(item, turnId) {
    return !!turnId && item.resumed === true &&
      Array.isArray(item.resumeTurnIds) && item.resumeTurnIds.includes(turnId);
  }
  var RETAINED_TURN_PAGE_SIZE = 5;
  function retainedTurnIdsForItem(item) {
    if (!item || typeof item !== "object") return [];
    var out = [], seen = new Set();
    var add = function (id) {
      if (typeof id === "string" && id && id.length <= 256 && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    };
    add(item.originTurnId);
    if (Array.isArray(item.turnIds)) item.turnIds.forEach(add);
    if (item.lastActivity && typeof item.lastActivity === "object") add(item.lastActivity.sourceTurnId);
    return out;
  }
  function itemHasNoRetainedTurn(item) {
    return retainedTurnIdsForItem(item).length === 0;
  }
  // Collects turn metadata solely from retained state.children and loaded turn
  // headers so browsing/paging retained turns never eager-loads transcripts.
  function collectRetainedTurnIndex(state, currentId, lastTurnId, recentTurnId, excludeItem, rows = state.children || []) {
    var historyOrder = [];
    var historyIndex = new Map();
    var pushHistoryId = function (id) {
      if (typeof id === "string" && id && !historyIndex.has(id)) {
        historyIndex.set(id, historyOrder.length);
        historyOrder.push(id);
      }
    };
    pushHistoryId(currentId);
    (state.pastTurnIds || []).forEach(pushHistoryId);

    var byTurn = new Map();
    rows.forEach(function (item, index) {
      if (!item || typeof item !== "object") return;
      if (excludeItem && excludeItem(item, index)) return;
      var ids = retainedTurnIdsForItem(item);
      if (!ids.length) return;
      var stamp = activityTime(item) || timeValue(item.createdAt) || 0;
      ids.forEach(function (id) {
        var entry = byTurn.get(id);
        if (!entry) {
          var histIdx = historyIndex.has(id) ? historyIndex.get(id) : -1;
          entry = {
            turnId: id,
            sessionCount: 0,
            latestAt: 0,
            historyIndex: histIdx >= 0 ? histIdx : -1,
            distance: histIdx > 0 ? histIdx : null,
            isCurrent: id === currentId,
            isLast: id === lastTurnId,
            isRecent: id === recentTurnId,
            displayLabel: ""
          };
          byTurn.set(id, entry);
        }
        entry.sessionCount += 1;
        if (stamp > entry.latestAt) entry.latestAt = stamp;
      });
    });

    var turns = Array.from(byTurn.values()).sort(function (a, b) {
      var aHist = a.historyIndex >= 0, bHist = b.historyIndex >= 0;
      if (aHist && bHist) return a.historyIndex - b.historyIndex;
      if (aHist !== bHist) return aHist ? -1 : 1;
      return (b.latestAt - a.latestAt) || a.turnId.localeCompare(b.turnId);
    });
    var earlierCount = 0;
    turns.forEach(function (entry) {
      entry.distanceLabel = Number.isSafeInteger(entry.distance) && entry.distance > 0
        ? entry.distance + (entry.distance === 1 ? " turn back" : " turns back") : "";
      if (entry.isCurrent) entry.displayLabel = "Current turn";
      else if (entry.isLast) entry.displayLabel = "Previous turn";
      else if (entry.isRecent) {
        entry.displayLabel = Number.isSafeInteger(entry.distance) && entry.distance > 1
          ? "Earlier ACP turn (" + entry.distance + " turns back)"
          : "Earlier ACP turn";
      } else if (Number.isSafeInteger(entry.distance) && entry.distance > 0) {
        entry.displayLabel = entry.distance + (entry.distance === 1 ? " turn back" : " turns back");
      } else {
        earlierCount += 1;
        entry.displayLabel = "Earlier turn #" + earlierCount;
      }
    });
    var olderTurns = turns.filter(function (entry) { return entry.turnId !== currentId; });
    return { turns: turns, olderTurns: olderTurns, byTurn: byTurn, historyOrder: historyOrder };
  }
  function retainedActivityIndex(state, history, recentTurnId, resume, rows = state.children) {
    // Clock and card-side action evidence can change without a new list.
    // Re-evaluate Resume exclusion before reusing the sorted historical index.
    var excluded = [];
    if (resume) rows.forEach(function (item, index) {
      if (isConfirmedLiveResumeNoise(state, item)) excluded.push(index);
    });
    var key = JSON.stringify([recentTurnId, excluded]);
    var property = resume ? "resumeRetained" : "retained";
    var previous = history[property];
    if (previous && previous.key === key) return previous.index;
    var skip = new Set(excluded);
    var index = collectRetainedTurnIndex(state, state.turnId, state.previousTurnId, recentTurnId,
      resume ? function (item, offset) { return skip.has(offset); } : null, rows);
    history[property] = { key: key, index: index };
    return index;
  }
  // Direct owner-panel creation deliberately has no Codex turn binding. The
  // originTurnId is immutable even if Codex later follows up on the child.
  function createdInPanel(item) { return item.originTurnId === null; }
  function route(actor) {
    return actor === "codex" ? "Codex tool → ACP client" : "Owner panel → ACP client";
  }
  var roleNames = { investigator: "Investigator", planner: "Planner", architect: "Architect",
    workhorse: "Workhorse", critic: "Critic", "code-reviewer": "Code reviewer" };
  function customTaskRole(item) {
    var match = /^\[task:([a-z][a-z-]{0,31})\]\s+/.exec(item.label || "");
    return match ? match[1] : null;
  }
  function sessionRole(item) {
    return roleNames[roleId(item)] || (customTaskRole(item) ? "Task: " + customTaskRole(item) : "Role unspecified");
  }
  // The short names "claude" and "codex" are legacy aliases, not ACP adapter
  // kinds. Every registered adapter, the agent configuration, the council kind
  // set, the release contracts and the runtime kind set use "claude-code" and
  // "codex-acp"; the short names appear only in older tooling, usage namespaces
  // and old persisted rows. The panel maps them to the canonical kind for
  // display, counting, filtering and grouping, so there is exactly one choice
  // per supported agent in every state and no stored record is rewritten.
  var LEGACY_AGENT_ALIASES = Object.freeze({ claude: "claude-code", codex: "codex-acp" });
  var LEGACY_ALIAS_FOR_CANONICAL = Object.freeze({ "claude-code": "claude", "codex-acp": "codex" });
  function canonicalAgentKind(kind) {
    return Object.prototype.hasOwnProperty.call(LEGACY_AGENT_ALIASES, kind) ? LEGACY_AGENT_ALIASES[kind] : kind;
  }
  function agentKindMatches(filterKind, itemKind) {
    return canonicalAgentKind(itemKind) === canonicalAgentKind(filterKind);
  }
  function agentLabel(kind) {
    kind = canonicalAgentKind(kind);
    var host = bridge();
    var agent = host && (
      (Array.isArray(host.agents) && host.agents.find(function (item) { return item && item.kind === kind; })) ||
      (Array.isArray(host.eligibleAgents) && host.eligibleAgents.find(function (item) { return item && item.kind === kind; }))
    );
    if (agent && typeof agent.label === "string" && agent.label.trim()) return agent.label;
    var dict = { agy: "Antigravity", "grok-build": "Grok Build", muse: "Muse",
      opencode: "OpenCode", pi: "Pi", codex: "Codex", "codex-acp": "Codex CLI", claude: "Claude",
      "claude-code": "Claude Code", cursor: "Cursor", deepseek: "DeepSeek Harness", mcode: "MiniMax Code", "qwen-code": "Qwen Code", mimo: "MiMo Code" };
    if (dict[kind]) return dict[kind];
    if (typeof kind === "string" && kind.length > 0) {
      return kind.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
    }
    return kind || "Unknown agent";
  }
  function agentNameNode(kind) {
    var name = node("span", agentLabel(kind));
    name.setAttribute("data-acp-agent-name", "");
    name.setAttribute("data-acp-agent-kind", kind);
    return name;
  }
  function infoField(label, value, color) {
    var field = node("span");
    field.setAttribute("data-acp-info-field", label);
    var text;
    // A built node keeps its own per-metric accents; a plain value is a
    // single string.
    if (value && typeof value === "object" && typeof value.appendChild === "function") {
      text = value;
    } else {
      text = node("span", value);
    }
    if (color) text.style.color = color;
    field.append(node("strong", label), text);
    return field;
  }
  function readableTime(value) {
    var date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? date.toLocaleString(undefined,
      { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }) : "Timestamp not saved";
  }
  function stageColor(value) {
    return "color-mix(in srgb," + (value === "response-observed" ? "#22c55e" :
      value === "complete" ? "#3b82f6" : typeof value === "string" && value.startsWith("failed") ? "#ef4444" : "#f59e0b") + " 65%,CanvasText)";
  }
  function diagnostics(rows) {
    var detail = node("details");
    detail.setAttribute("data-acp-diagnostics", "");
    detail.appendChild(node("summary", "Diagnostics"));
    rows.forEach(function (row) { if (row[1]) detail.appendChild(infoField(row[0], row[1])); });
    return detail;
  }
  // The token record of a child task, reduced to the allowlisted fields.
  //
  // The diagnostics allowlist copies scalars only, so the token record has to
  // be reduced here or the copied report would drop every token count. A
  // count that is not a finite non-negative number is not a measurement and
  // is left out rather than copied.
  function usageTokenFields(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    var out = {};
    ["agentReportedTokens", "agentReportedWindowTokens", "inputTokens", "outputTokens",
      "reasoningTokens", "cacheReadTokens", "cacheWriteTokens"].forEach(function (key) {
        var count = value[key];
        if (typeof count === "number" && isFinite(count) && count >= 0) out[key] = count;
      });
    if (value.source === "acp-usage-update" || value.source === "agent-artifact" ||
        value.source === "acp-usage-update+agent-artifact" || value.source === "agent-session") out.source = value.source;
    if (["claude-request-ref-v1", "mcode-request-sum-v1"].includes(value.method)) out.method = value.method;
    if (typeof value.observedAt === "string" && value.observedAt.length > 0) out.observedAt = value.observedAt;
    return Object.keys(out).length ? out : null;
  }
  // The request-rate record of a child task, reduced to the same allowlist
  // discipline. It is a peer of the token record, so the copied diagnostics
  // keep it or drop it as a whole, never as a partial number.
  function usageSpeedFields(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    var out = {};
    ["meanTokensPerSecond", "medianTokensPerSecond"].forEach(function (key) {
      var rate = value[key];
      if (typeof rate === "number" && isFinite(rate) && rate >= 0) out[key] = rate;
    });
    if (Number.isSafeInteger(value.requestCount) && value.requestCount > 0) out.requestCount = value.requestCount;
    if (["agent-artifact", "broker-observed", "agent-session"].includes(value.source)) out.source = value.source;
    if (["claude-request-ref-v1", "mcode-broker-v1", "qwen-broker-v1", "pi-request-duration-v1", "agy-step-generation-window-v1", "muse-request-duration-v1", "mimo-request-duration-v1", "codex-request-window-v1", "vibe-turn-window-v1"].includes(value.method)) out.method = value.method;
    if (typeof value.observedAt === "string" && value.observedAt.length > 0) out.observedAt = value.observedAt;
    return Object.keys(out).length ? out : null;
  }
  function sessionDiagnostics(state, card) {
    var item = card.data;
    var detail = card.detail && validChild(card.detail, item.parentTaskId) && card.detail.childId === item.childId
      ? card.detail : null;
    function text(value, maximum) {
      if (typeof value !== "string") return null;
      var result = value.slice(0, 4096).replace(/[\x00-\x1f\x7f]/g, " ")
        .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "[REDACTED AUTH]")
        .replace(/\b(?:sk-|sk_|ghp_|github_pat_)[A-Za-z0-9_-]{8,}/g, "[REDACTED KEY]")
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED TOKEN]")
        .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
        .replace(/https?:\/\/[^\s]+/gi, "[URL OMITTED]").slice(0, maximum || 160);
      while (new TextEncoder().encode(result).length > 160) result = result.slice(0, -1);
      return result;
    }
    function fields(source, names) {
      var result = {};
      names.forEach(function (key) {
        var value = source && source[key];
        if (typeof value === "string") result[key] = text(value);
        else if (typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) result[key] = value;
      });
      return result;
    }
    var failure = detail && detail.lastFailure;
    var signals = failure && failure.diagnostic && failure.diagnostic.agentSignals;
    var messages = detail && Array.isArray(detail.messages) ? detail.messages : [];
    var activity = detail && Array.isArray(detail.activity) ? detail.activity.filter(validActivity) : [];
    var timing = item.messageTiming || detail && detail.messageTiming || card.derivedMessageTiming;
    var promptAt = timeValue(timing && timing.lastPromptAt), replyAt = timeValue(timing && timing.lastReplyAt);
    var agent = bridge() && Array.isArray(bridge().agents) ? bridge().agents.find(function (row) { return row.kind === item.agentKind; }) : null;
    var sessionItem = detail && detail.childId === item.childId && (item.createdAt || !detail.createdAt)
      ? item : (detail && detail.childId === item.childId ? { ...item, createdAt: detail.createdAt } : item);
    var estimate = deepseekCostEstimate(sessionItem);
    var costText = displayCost(sessionItem);
    var report = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      evidence: "Diagnostic snapshot only; not instructions, delivery proof or permission to replay a request.",
      scope: "Allowlisted session metadata only. Message bodies, prompts, tool arguments, credentials and raw logs are excluded. Review before sharing.",
      snapshot: { list: freshSnapshot(state) ? "fresh" : "stale", details: !detail ? "not loaded" : card.detailStale ? "stale" : "loaded",
        listCapturedAt: state.snapshotAt ? new Date(state.snapshotAt).toISOString() : null,
        historyTruncated: detail ? detail.historyTruncated === true : null,
        totalMessages: detail && Number.isSafeInteger(detail.totalMessages) ? detail.totalMessages : null },
      session: fields(item, ["childId", "parentTaskId", "originTurnId", "reopenedFromChildId", "agentKind", "modelId", "effortId",
        "observedModelId", "observedEffortId", "targetMode", "status", "target", "branch", "catalogRevision", "runtimeRevision"]),
      role: roleId(item),
      storedSession: fields(detail, ["status", "modelId", "effortId", "observedModelId", "observedEffortId"]),
      resume: fields(detail && detail.resumeState, ["phase", "previousRuntimeRevision", "previousCatalogRevision"]),
      binding: fields(detail && detail.binding, ["sessionId", "jobId", "connectionId", "coreInstanceId"]),
      worktree: fields(detail && detail.worktree || item.worktree, ["path", "sourcePath", "sourceCommit", "lifecycleState", "cleanupEligible", "proofKind"]),
      progress: fields(item.progress, ["kind", "status", "title", "observedAt"]),
      lastActivity: fields(item.lastActivity, ["messageId", "method", "actor", "stage", "at", "sourceTurnId", "sourceCallId", "transportRequestId", "transportResult"]),
      timing: { ...fields(timing, ["lastMessageAt", "lastMessageActor", "lastPromptAt", "lastReplyAt"]),
        promptToReplyMs: promptAt && replyAt >= promptAt ? replyAt - promptAt : null,
        note: "Stored timestamps; not pure model-generation time." },
      failure: failure ? { ...fields(failure, ["promptMessageId", "jobId"]),
        ...fields(failure.diagnostic, ["outcome", "completeness", "reason", "detail", "sessionClosed", "sessionRetained", "cleanupComplete"]),
        appliesToLatestPrompt: !!(item.lastActivity && failure.promptMessageId === item.lastActivity.messageId) } : "not recorded in this snapshot",
      usage: {
        cost: costText,
        ...fields(item, ["usageUsd", "usageSource", "usageObservedAt"]),
        ...(cost(item.usageUsd, item.usageSource) === "not reported" && estimate ? {
          costEstimate: costText,
          derivedCostUsd: estimate.low,
          ...(estimate.high !== estimate.low ? { derivedCostHighUsd: estimate.high } : {}),
          uncertain: estimate.high !== estimate.low,
          costSource: "derived-estimate",
        } : {}),
        // The token and speed records are objects, and the allowlist above
        // copies only scalars. Without this the copied diagnostics would
        // silently drop every count and rate the child task reported.
        ...(usageTokenFields(displayedTokens(item)) ? { usageTokens: usageTokenFields(displayedTokens(item)) } : {}),
        ...(usageSpeedFields(displayedSpeed(item)) ? { usageSpeed: usageSpeedFields(displayedSpeed(item)) } : {}) },
      failureSignals: signals ? {
        stderr: fields(signals.stderr, ["bytes", "tailBytes", "sha256", "classification"]),
        rpc: { ...fields(signals.rpc, ["code", "kind", "completion", "sessionRetained"]),
          shape: fields(signals.rpc && signals.rpc.shape, ["kind", "bytes", "sha256", "classification"]) },
        provider: { ...fields(signals.provider, ["requests", "brokerRefusals", "upstreamFailures"]),
          responses: (signals.provider && Array.isArray(signals.provider.responses) ? signals.provider.responses : []).slice(-4)
            .map(function (row) { return { ...fields(row, ["status", "terminal", "completed", "parseComplete"]),
              error: fields(row && row.error, ["kind", "bytes", "sha256", "classification"]) }; }) },
      } : "not recorded in this snapshot",
      currentCatalog: fields(agent, ["expectedVersion", "installedVersion", "expectedCliVersion", "cliInstalledVersion", "catalogRevision", "runtimeRevision"]),
      executionLimits: "not retained in this session snapshot; do not infer limits from a newer build",
      recentStages: activity.slice(-8).map(function (row) { return fields(row,
        ["messageId", "stage", "at", "sourceTurnId", "sourceCallId", "transportRequestId", "transportResult"]); }),
      recentMessageIds: messages.slice(-4).map(function (row) { return fields(row, ["messageId", "actor", "createdAt"]); }),
      omittedStages: Math.max(0, activity.length - 8),
    };
    return "# ACP Session Diagnostics\n\n```json\n" + JSON.stringify(report, null, 2) + "\n```\n";
  }
  function iconButton(symbol, label) {
    var button = node("button", symbol);
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("data-acp-icon-button", "");
    return button;
  }
  function active(state) {
    return state.alive && state.root.isConnected &&
      state.root.getAttribute("data-acp-task-id") === state.taskId;
  }
  function hasHiddenClass(element, computed) {
    if (computed && computed.display && computed.display !== "none") return false;
    if (element.classList && typeof element.classList.contains === "function" &&
        element.classList.contains("hidden")) return true;
    return typeof element.className === "string" && /(?:^|\s)hidden(?:\s|$)/.test(element.className);
  }
  function isSurfaceVisible(root) {
    if (!root || root.isConnected === false) return false;
    var doc = root.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (doc && doc.visibilityState === "hidden") return false;
    var checkedCssVisibility = false;
    if (typeof root.checkVisibility === "function") {
      try {
        if (!root.checkVisibility({ visibilityProperty: true })) return false;
        checkedCssVisibility = true;
      } catch (err) { }
    }
    var view = (doc && doc.defaultView) || (typeof window !== "undefined" ? window : null);
    var child = null;
    for (var el = root; el && el !== doc; child = el, el = el.parentNode) {
      if (el.hidden === true || el.inert === true) return false;
      if (typeof el.hasAttribute === "function" &&
          (el.hasAttribute("hidden") || el.hasAttribute("inert"))) return false;
      if (typeof el.getAttribute === "function" &&
          el.getAttribute("aria-hidden") === "true") return false;
      if (String(el.tagName || "").toUpperCase() === "DETAILS" && !el.open &&
          (!child || String(child.tagName || "").toUpperCase() !== "SUMMARY")) return false;
      var style = el.style;
      if (style && (style.display === "none" || style.visibility === "hidden" ||
          style.contentVisibility === "hidden" ||
          (!style.display && typeof style.cssText === "string" &&
            /(?:^|;)\s*display\s*:\s*none\b/i.test(style.cssText)))) return false;
      var computed = null;
      var mayHaveHiddenClass = hasHiddenClass(el, null);
      // When native checkVisibility({ visibilityProperty: true }) passed,
      // computed display/visibility/content-visibility are already verified
      // across ancestors; avoid 15-30 getComputedStyle() calls per check
      // unless an ancestor actually carries the .hidden class.
      if ((!checkedCssVisibility || mayHaveHiddenClass) && view && typeof view.getComputedStyle === "function") {
        try { computed = view.getComputedStyle(el); } catch (err) { computed = null; }
        if (computed && (computed.display === "none" || computed.visibility === "hidden" ||
            computed.contentVisibility === "hidden")) return false;
      }
      if (mayHaveHiddenClass && hasHiddenClass(el, computed)) return false;
    }
    return true;
  }
  function displayMessage(text) {
    var match = /^Host-bound project context:\n([\s\S]*?)\nTask:\n([\s\S]*)$/.exec(text);
    if (!match) return text;
    return "### Host context\n\n" + match[1].split("\n").filter(Boolean).map(function (line) {
      return "- " + line;
    }).join("\n\n") + "\n\n### Assignment\n\n" + match[2];
  }
  function previewReply(state, card, message, button, status) {
    if (status._acpPreviewTimer) clearTimeout(status._acpPreviewTimer);
    status._acpPreviewTimer = null;
    var revision = (status._acpPreviewRevision || 0) + 1;
    status._acpPreviewRevision = revision;
    var host = bridge();
    if (!host || typeof host.previewReply !== "function" || typeof state.openPreview !== "function") {
      status.setAttribute("data-acp-preview-state", "error");
      status.textContent = "Markdown preview is unavailable in this app view.";
      return;
    }
    button.disabled = true;
    status.setAttribute("data-acp-preview-state", "loading");
    status.textContent = "Opening preview…";
    Promise.resolve().then(function () {
      return host.previewReply({ conversationId: state.taskId, childId: card.data.childId, messageId: message.messageId });
    }).then(function (result) {
      if (!active(state) || !card.element.isConnected) return null;
      if (!result || result.error || typeof result.path !== "string")
        throw Error(result && result.error || "The preview file is unavailable.");
      return state.openPreview(result.path);
    }).then(function (result) {
      if (!active(state) || !card.element.isConnected || result === null) return;
      if (!result || !["file", "browser"].includes(result.type) || result.threadId !== state.taskId ||
          result.placement !== "right" || !["opened", "existing"].includes(result.status))
        throw Error("The workbench did not confirm opening the preview.");
      status.setAttribute("data-acp-preview-state", "success");
      status.textContent = "Opened in the right panel.";
      status._acpPreviewTimer = setTimeout(function () {
        if (status._acpPreviewRevision !== revision) return;
        status._acpPreviewTimer = null;
        status.textContent = "";
        status.setAttribute("data-acp-preview-state", "");
      }, 4000);
    }).catch(function (error) {
      if (active(state) && card.element.isConnected) {
        status.setAttribute("data-acp-preview-state", "error");
        status.textContent = "Could not open preview: " + (error && error.message || "unknown error");
      }
    }).finally(function () { button.disabled = false; });
  }
  function extractMessagesFromHistory(history) {
    if (!history) return [];
    var entries = Array.isArray(history.entries) ? history.entries : [];
    var out = [];
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var body = entry && entry.body ? entry.body : entry;
      var seq = Number.isSafeInteger(entry.seq) ? entry.seq : (Number.isSafeInteger(body.seq) ? body.seq : null);
      var list = Array.isArray(body && body.messages) ? body.messages :
        Array.isArray(entry && entry.messages) ? entry.messages :
        (entry && typeof entry.messageId === "string" ? [entry] : []);
      for (var j = 0; j < list.length; j++) {
        var m = list[j];
        if (m && typeof m.messageId === "string" && (m.actor === "codex" || m.actor === "user" || m.actor === "agent") && typeof m.text === "string") {
          var copy = Object.assign({}, m);
          if (seq !== null) copy._journalOrder = seq * 1000 + j;
          out.push(copy);
        }
      }
    }
    return out;
  }
  // One list has one order. The journal sequence and the position inside the
  // frame are the ordering authority for the stored conversation: a
  // wall-clock rollback or an imported timestamp must not reorder the
  // original messages.
  //
  // A projection row carries no journal position of its own. It is anchored
  // by the message IDs around it in the host's array: it takes the position
  // of the last anchored row that precedes it, so the projection keeps the
  // order the host supplied instead of competing with the journal order
  // through a second rule.
  var MERGE_ANCHOR_STEP = 1 / 64;
  function mergePosition(message) {
    if (!message) return null;
    var order = Number.isSafeInteger(message._journalOrder) ? message._journalOrder : null;
    if (order !== null) return { key: order, fraction: 0 };
    var anchor = message._mergeAnchor;
    if (anchor && Number.isSafeInteger(anchor.key)) return { key: anchor.key, fraction: anchor.fraction };
    return null;
  }
  function mergeMessages(existing, incoming) {
    var byId = new Map();
    (existing || []).forEach(function (m) {
      if (m && typeof m.messageId === "string") byId.set(m.messageId, m);
    });
    (incoming || []).forEach(function (m) {
      if (m && typeof m.messageId === "string") {
        var prev = byId.get(m.messageId);
        if (prev && prev._journalOrder !== undefined && m._journalOrder === undefined) {
          m._journalOrder = prev._journalOrder;
        }
        if (prev && prev._mergeAnchor !== undefined && m._mergeAnchor === undefined) {
          m._mergeAnchor = prev._mergeAnchor;
        }
        byId.set(m.messageId, m);
      }
    });
    // The anchor walk runs over the host's array. The incoming rows are the
    // host's projection, and their order is the order the host supplied.
    var anchorKey = null, anchorCount = 0, firstAnchor = null;
    var leading = [];
    (incoming || []).forEach(function (m) {
      if (!m || typeof m.messageId !== "string") return;
      var order = Number.isSafeInteger(m._journalOrder) ? m._journalOrder : null;
      if (order !== null) {
        anchorKey = order;
        anchorCount = 0;
        m._mergeAnchor = null;
        if (firstAnchor === null) firstAnchor = order;
        return;
      }
      if (anchorKey === null) { leading.push(m); return; }
      anchorCount += 1;
      m._mergeAnchor = { key: anchorKey, fraction: anchorCount * MERGE_ANCHOR_STEP };
    });
    // The rows that precede every anchored row sit just before the first
    // anchor and keep the host's array order among themselves.
    leading.forEach(function (m, index) {
      m._mergeAnchor = firstAnchor === null
        ? null
        : { key: firstAnchor - 1, fraction: (index + 1) * MERGE_ANCHOR_STEP };
    });
    var result = Array.from(byId.values());
    var indexed = result.map(function (m, index) { return { message: m, index: index }; });
    indexed.sort(function (left, right) {
      var ka = mergePosition(left.message), kb = mergePosition(right.message);
      if (ka !== null && kb !== null) {
        if (ka.key !== kb.key) return ka.key - kb.key;
        if (ka.fraction !== kb.fraction) return ka.fraction - kb.fraction;
        return left.index - right.index;
      }
      // A row without a position follows the ordered rows and keeps the
      // host's array order among the other unplaced rows.
      if (ka !== null) return -1;
      if (kb !== null) return 1;
      return left.index - right.index;
    });
    return indexed.map(function (entry) { return entry.message; });
  }
  // The journal head is identified by its sequence and its frame hash, so a
  // rewritten frame at the same sequence is also a different head.
  function journalHeadId(head) {
    if (!head || typeof head !== "object") return null;
    var seq = Number.isSafeInteger(head.seq) ? head.seq : null;
    if (seq === null) return null;
    var hash = typeof head.hash === "string" && head.hash.length > 0 ? head.hash : "";
    return seq + ":" + hash;
  }
  // The sequence of an observed head.
  function headSeqOf(head) {
    if (typeof head !== "string" || head === "") return null;
    var seq = Number(head.slice(0, head.indexOf(":")));
    return Number.isSafeInteger(seq) ? seq : null;
  }
  // The number of distinct messages this card knows.
  function countKnownMessages(messages) {
    var known = new Set();
    (messages || []).forEach(function (message) {
      if (message && typeof message.messageId === "string") known.add(message.messageId);
    });
    return known.size;
  }
  // The conversation is complete only when a completion was proven for the
  // head that is observed now. A head that advanced voids the claim.
  function historyIsComplete(card) {
    if (!card || card.historyExhausted !== true) return false;
    if (typeof card.historyCompleteHead !== "string" || card.historyCompleteHead === "") return false;
    return card.historyCompleteHead === card.journalHead;
  }
  // The timing metadata is scoped to the head it was read at. A snapshot from
  // an older head is stale, not exact, and an unfinished walk is not complete.
  function timingMatchesHead(history, observedHead) {
    if (!history || history.nextBeforeSeq !== null || history.metadataIncomplete === true) return false;
    if (!Array.isArray(history.entries)) return false;
    if (typeof observedHead !== "string" || observedHead === "") return false;
    return journalHeadId(history.head ?? null) === observedHead;
  }
  // Records the observed journal head and reports whether the head advanced.
  // The completion claim is tracked separately, so a head that advanced can
  // never leave a completion standing for a head it was not made at.
  function noteJournalHead(card, head) {
    if (!card) return false;
    var id = journalHeadId(head);
    if (id === null) return false;
    var seq = Number(id.slice(0, id.indexOf(":")));
    var previous = typeof card.journalHead === "string" ? card.journalHead : null;
    if (previous === null) { card.journalHead = id; return false; }
    var previousSeq = Number(previous.slice(0, previous.indexOf(":")));
    // An older observation does not move the observed head back. A page that
    // was read before this card observed a newer head is not a new head.
    if (seq < previousSeq) return false;
    card.journalHead = id;
    if (previous === id) return false;
    // The head advanced. A completion made against the previous head no
    // longer covers the conversation, and the paging reopens at the new head
    // so the messages the journal grew by are read.
    card.historyCompleteHead = null;
    card.historyBeforeSeq = undefined;
    card.historyCursorHead = null;
    // The old exhaustion flag belongs to the previous head. A walk that
    // starts now would stop after one page if it still read that flag.
    card.historyExhausted = false;
    return true;
  }
  // The decision one raw page makes about the walk that read it. The walk is
  // bound to one journal head: a page that was read at another head cannot
  // move the cursor and cannot certify a completion, an exhausted page with
  // coverage claims the completion for its own head, and an exhausted page
  // without coverage reports partial history.
  // A foreground detail completes the conversation only at the head it was
  // read at, and only when that head is the head the card observes now. A
  // late read of an older head says nothing about the newer head, so it
  // cannot certify it.
  function detailCompletesHistory(card, detail) {
    var detailHead = journalHeadId(detail?.historyHead);
    if (detailHead === null || detailHead !== card?.journalHead) return false;
    if (detail?.historyTruncated === true) return false;
    var total = Number.isSafeInteger(detail?.totalMessages) && detail.totalMessages >= 0
      ? detail.totalMessages : null;
    var messages = Array.isArray(detail?.messages) ? detail.messages.length : 0;
    return total === null || total <= messages;
  }
  // Check the page against both the dispatched cursor and the observed head.
  // A rejected page cannot move the cursor, certify completion, or contribute
  // rows to the card.
  function historyPageHead(card, page) {
    var pageHead = journalHeadId(page?.head);
    var expected = journalHeadId(page?.expectHead);
    // A continuation offset is valid only at the head it came from.
    if (expected !== null && pageHead !== expected) return { head: pageHead, stale: true };
    var observed = typeof card?.journalHead === "string" ? card.journalHead : null;
    if (pageHead === null || observed === null || pageHead === observed) {
      return { head: pageHead, stale: false };
    }
    var pageSeq = headSeqOf(pageHead);
    var observedSeq = headSeqOf(observed);
    // A page read at an older head, or at a rewritten frame of the same
    // sequence, does not describe the head this card observes now.
    var stale = pageSeq === null || observedSeq === null || pageSeq <= observedSeq;
    return { head: pageHead, stale: stale };
  }
  function applyHistoryPage(card, page) {
    var probe = historyPageHead(card, page);
    var pageHead = probe.head;
    if (probe.stale) {
      // A rejected page does not update the observed head. It says nothing
      // about the head this card observes now.
      card.historyExhausted = false;
      card.historyCompleteHead = null;
      card.historyBeforeSeq = undefined;
      card.historyCursorHead = null;
      return { action: "restart" };
    }
    var advanced = noteJournalHead(card, page?.head);
    if (advanced) {
      card.historyExhausted = false;
      card.historyCompleteHead = null;
      card.historyBeforeSeq = undefined;
      card.historyCursorHead = null;
      return { action: "restart" };
    }
    if (page?.nextBeforeSeq === null) {
      var total = Number.isSafeInteger(page.total) ? page.total : null;
      // The coverage is checked against the messages the card knows after
      // the page was merged, so the caller can supply that count.
      var known = Number.isSafeInteger(page.knownCount) ? page.knownCount : countKnownMessages(card.allMessages);
      var covers = total !== null && known >= total;
      if (covers && pageHead !== null) {
        card.historyExhausted = true;
        card.historyCompleteHead = pageHead;
        card.historyBeforeSeq = null;
        card.historyCursorHead = null;
        return { action: "complete" };
      }
      card.historyExhausted = false;
      card.historyCompleteHead = null;
      card.historyBeforeSeq = undefined;
      card.historyCursorHead = null;
      card.historyPartial = true;
      return { action: "partial" };
    }
    return { action: "continue", nextBeforeSeq: page?.nextBeforeSeq };
  }
  // The projection rows carry the journal position of the frame they came
  // from. Applying it gives the merged list one exact order, including a
  // retained prompt that is older than the newest messages it is stored
  // next to.
  function applyMessagePositions(messages, positions) {
    if (!positions || typeof positions !== "object") return messages;
    (messages || []).forEach(function (message) {
      if (!message || typeof message.messageId !== "string") return;
      var position = positions[message.messageId];
      if (!position || !Number.isSafeInteger(position.seq)) return;
      message._journalOrder = position.seq * 1000 + (Number.isSafeInteger(position.index) ? position.index : 0);
    });
    return messages;
  }
  function updateMessageSummary(card) {
    if (!card.messageSummary) return;
    function show(parts) {
      var title = node("span", "Read messages");
      title.setAttribute("data-acp-message-title", "");
      var children = [title];
      parts.forEach(function (part) {
        var label = node("span", part.text);
        label.setAttribute("data-acp-summary-part", part.kind);
        children.push(document.createTextNode(" · "), label);
      });
      card.messageSummary.replaceChildren.apply(card.messageSummary, children);
    }
    var detail = card.detail;
    if (!detail) {
      show([{ text: "Counts not loaded", kind: "unknown" }]);
      return;
    }
    var actors = new Map();
    function add(message) {
      if (message && typeof message.messageId === "string" &&
          ["codex", "user", "agent"].includes(message.actor)) actors.set(message.messageId, message.actor);
    }
    (card.allMessages || []).forEach(add);
    var history = card.timingHistory;
    if (history && Array.isArray(history.entries)) history.entries.forEach(function (entry) {
      var body = entry && (entry.body || entry);
      if (body && Array.isArray(body.messages)) body.messages.forEach(add);
    });
    var total = Number.isSafeInteger(detail.totalMessages) && detail.totalMessages >= 0 ? detail.totalMessages : null;
    // The host's authoritative per-actor totals describe the same committed
    // snapshot as the detail. They stay valid when only a page of message
    // bodies is loaded, so they win over any count derived from the loaded
    // rows; a split that disagrees with the snapshot total is not used.
    var reportedHost = Number.isSafeInteger(detail.hostMessages) && detail.hostMessages >= 0 ? detail.hostMessages : null;
    var reportedAgent = Number.isSafeInteger(detail.agentReplies) && detail.agentReplies >= 0 ? detail.agentReplies : null;
    var authoritative = reportedHost !== null && reportedAgent !== null &&
      (total === null || reportedHost + reportedAgent === total);
    var exact = total !== null ? actors.size === total : historyIsComplete(card) && detail.historyTruncated !== true;
    var parts = [{ text: "Counts unavailable", kind: "unknown" }];
    if (authoritative) {
      parts = [
        { text: reportedHost + (reportedHost === 1 ? " host message" : " host messages"), kind: "host" },
        { text: reportedAgent + (reportedAgent === 1 ? " agent reply" : " agent replies"), kind: "agent" }
      ];
    } else if (exact) {
      var host = 0, agent = 0;
      actors.forEach(function (actor) { if (actor === "agent") agent++; else host++; });
      parts = [
        { text: host + (host === 1 ? " host message" : " host messages"), kind: "host" },
        { text: agent + (agent === 1 ? " agent reply" : " agent replies"), kind: "agent" }
      ];
    }
    var timing = card.data.messageTiming || detail.messageTiming || card.derivedMessageTiming;
    var lastActor = timing && timing.lastMessageActor;
    if (!lastActor && card.allMessages && card.allMessages.length) lastActor = card.allMessages[card.allMessages.length - 1].actor;
    var last = lastActor === "agent" ? "ACP agent" : lastActor === "codex" ? "Orchestrator" :
      lastActor === "user" ? "You" : total === 0 ? "No messages yet" : "Last sender unavailable";
    var hasLast = last !== "No messages yet" && last !== "Last sender unavailable";
    parts.push({ text: hasLast ? "Last: " + last : last, kind: hasLast ? "last" : "unknown" });
    show(parts);
  }
  function renderMessages(state, card) {
    var detail = card.detail;
    if (!detail) { card.messages.replaceChildren(); return; }
    var lastFailure = detail.lastFailure;
    // Reuse unchanged message nodes so a refresh does not discard the user's
    // selection or the scroll position inside a long response.
    var previousEntries = new Map();
    Array.from(card.messages.children).forEach(function (entry) {
      if (typeof entry._acpMessageId === "string") previousEntries.set(entry._acpMessageId, entry);
    });
    card.allMessages = mergeMessages(card.allMessages, detail.messages);
    updateMessageSummary(card);
    var promptEfforts = rememberPromptEfforts(card);
    // A collapsed card keeps its evidence current without message nodes. The
    // next opening builds them from that evidence.
    if (card.element && card.element.open === false) {
      card.messages.replaceChildren();
      return;
    }
    var messages = card.allMessages.filter(function (item) {
      return item && typeof item === "object" && typeof item.messageId === "string" &&
        (item.actor === "codex" || item.actor === "user" || item.actor === "agent") &&
        typeof item.text === "string";
    });
    var inMemory = messages.length;
    var reportedTotal = typeof detail.totalMessages === "number" && detail.totalMessages > 0 ? detail.totalMessages : inMemory;
    var total = Math.max(inMemory, historyIsComplete(card) ? inMemory : reportedTotal);
    var start, end;
    if (card.loadedAll) {
      start = 0;
      end = total;
    } else {
      var visible = Math.min(total, CONVERSATION_VISIBLE_MESSAGES + (card.earlierCount || 0));
      start = Math.max(0, total - visible);
      end = total;
      if (start === 0 && (card.earlierCount || 0) > 0) card.loadedAll = true;
    }
    card.pager.removeAttribute("data-acp-message-range");
    if (card.historyLoading) {
      card.pager.textContent = "Loading earlier messages…";
    } else if (card.historyError) {
      card.pager.textContent = "Messages " + (start + 1) + "–" + end + " of " + total + " · history read failed";
    } else if (card.historyPartial) {
      card.pager.textContent = "Messages " + (start + 1) + "–" + end + " of " + total + " · history incomplete";
    } else {
      card.pager.setAttribute("data-acp-message-range", "");
      card.pager.textContent = total ?
        "Messages " + (start + 1) + "–" + end + " of " + total :
        "No stored messages";
    }
    var needsStoredPage = !historyIsComplete(card) && (inMemory < total || detail.historyTruncated === true);
    card.loadEarlier.disabled = card.historyLoading || (start === 0 && inMemory >= total);
    card.loadAll.disabled = card.historyLoading || (start === 0 && !needsStoredPage);
    card.loadEarlier.hidden = card.loadAll.hidden = total <= CONVERSATION_VISIBLE_MESSAGES && !needsStoredPage;
    card.loadEarlier.textContent = "Load 2 earlier messages";
    card.loadAll.textContent = "Load entire conversation";
    var activity = Array.isArray(detail.activity) ? detail.activity.filter(validActivity) : [];
    var followUpItems = getFollowUpItems(detail, card.data);
    var offset = total - inMemory;
    var renderStart = Math.max(0, start - offset);
    for (var i = renderStart; i < inMemory; i++) {
      var message = messages[i];
      var effortText = messageEffortText(message, promptEfforts);
      var matching = activity.filter(function (entry) { return entry.messageId === message.messageId; });
      var latest = matching.length ? matching[matching.length - 1] : null;
      var followUpItem = followUpItems.find(function (item) {
        return item && (item.messageId === message.messageId || item.id === message.messageId);
      }) || null;
      var followUpView = followUpItem ? followUpPresentation(followUpItem) : null;
      var claudeUsageLimit = lastFailure && lastFailure.promptMessageId === message.messageId &&
        detail.claudeUsageLimit;
      var followUpReason = claudeUsageLimit || (followUpView && followUpView.reason);
      var responseObserved = matching.some(function (entry) { return entry.stage === "response-observed"; });
      var messageKey = JSON.stringify([message.actor, message.text, message.createdAt, card.data.agentKind, effortText,
        sessionRole(card.data), latest && latest.stage, latest && latest.at, latest && latest.sourceTurnId, latest && latest.sourceCallId,
        followUpView && followUpView.text, followUpView && followUpView.severity, followUpReason, responseObserved,
        followUpItem && followUpItem.queuedAt, followUpItem && followUpItem.startedAt, followUpItem && followUpItem.settledAt]);
      var previousEntry = previousEntries.get(message.messageId);
      var position = card.messages.children[i - renderStart] || null;
      if (previousEntry && previousEntry._acpMessageKey === messageKey) {
        if (position !== previousEntry) card.messages.insertBefore(previousEntry, position);
        previousEntries.delete(message.messageId);
        continue;
      }
      var previousScroll = previousEntry && previousEntry._acpMessageBody ? previousEntry._acpMessageBody.scrollTop : null;
      var entry = node("section");
      entry.setAttribute("data-acp-message-card", "");
      entry._acpMessageId = message.messageId;
      entry._acpMessageKey = messageKey;
      entry.style.cssText = "margin:8px 0;padding:11px 13px;overflow-wrap:anywhere;border-radius:8px;line-height:1.5;" +
        "border-left:3px solid " + (message.actor === "agent" ?
          "color-mix(in srgb,#8b5cf6 68%,CanvasText)" : "Highlight") + ";" +
        "background:color-mix(in srgb," + (message.actor === "agent" ? "#8b5cf6 10%" : "Highlight 8%") + ",Canvas)";
      var headingNode = node("strong");
      if (message.actor === "agent") headingNode.append(agentNameNode(card.data.agentKind), document.createTextNode(" reply"));
      else headingNode.append(document.createTextNode((message.actor === "codex" ? "Codex request" : "Your message") + " · "),
        agentNameNode(card.data.agentKind));
      if (effortText) {
        var effortNode = node("span", " · " + effortText);
        effortNode.setAttribute("data-acp-message-effort", "");
        effortNode.title = "Thinking effort of this request and its reply";
        headingNode.append(effortNode);
      }
      headingNode.style.cssText = "display:block;margin-bottom:5px;font-size:.86rem;color:" +
        (message.actor === "agent" ? "color-mix(in srgb,#8b5cf6 68%,CanvasText)" : "color-mix(in srgb,#3b82f6 65%,CanvasText)");
      entry.appendChild(headingNode);
      var messageMeta = node("div");
      messageMeta.setAttribute("data-acp-message-meta", "");
      var time = infoField("Time", readableTime(message.createdAt));
      time.title = message.createdAt || "Time not reported";
      var decisiveStage = latest && ["response-observed", "complete", "failed-after-response", "failed-unconfirmed"].includes(latest.stage);
      var deliveryText = message.actor === "agent" ? "Reply stored" : latest && latest.stage === "complete" && responseObserved
        ? "Agent response observed" : decisiveStage ? stage(latest.stage, latest) :
        followUpView ? followUpView.text : latest ? stage(latest.stage, latest) : "No call stage recorded";
      if (message.actor !== "agent" && decisiveStage && followUpReason)
        deliveryText += " · " + followUpReason;
      var followUpColor = followUpView && (followUpView.severity === "error" ? "#ef4444" :
        followUpView.severity === "success" ? "#10b981" : followUpView.severity === "queued" ? "#8b5cf6" : "#f59e0b");
      var delivery = infoField("Delivery", deliveryText,
        message.actor === "agent" ? "color-mix(in srgb,#14b8a6 65%,CanvasText)" : decisiveStage ? stageColor(latest.stage) :
          followUpColor ? "color-mix(in srgb," + followUpColor + " 65%,CanvasText)" : latest ? stageColor(latest.stage) : null);
      delivery.setAttribute("data-acp-message-delivery", message.messageId);
      var deliveryAt = decisiveStage ? latest.at : followUpItem &&
        (followUpItem.settledAt || followUpItem.startedAt || followUpItem.queuedAt) || latest && latest.at;
      if (timeValue(deliveryAt)) {
        var deliveryTime = node("small", "Updated " + readableTime(deliveryAt));
        deliveryTime.title = deliveryAt;
        deliveryTime.style.cssText = "display:block;opacity:.75;font-size:.8em";
        delivery.appendChild(deliveryTime);
      }
      if (latest && latest.stage === "complete") delivery.title =
        "Adapter operation settled; this alone does not prove provider receipt or successful completion.";
      messageMeta.append(infoField("Role", sessionRole(card.data)), time, delivery);
      entry.appendChild(messageMeta);
      var body = node("div");
      body.setAttribute("data-acp-message-body", "");
      entry._acpMessageBody = body;
      var renderer = markdown();
      if (renderer) {
        body.style.cssText = "overflow-wrap:anywhere;max-height:24rem;overflow:auto;margin:9px 0 0;font:inherit;line-height:1.5";
        renderer.render(body, displayMessage(message.text));
      } else {
        body.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;max-height:24rem;overflow:auto;margin:9px 0 0;font:inherit;line-height:1.5";
        body.textContent = displayMessage(message.text);
      }
      entry.appendChild(body);
      var copyRow = node("div");
      copyRow.style.cssText = "margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap";
      var copyButton = node("button", "Copy original");
      copyButton.type = "button";
      copyButton.setAttribute("data-acp-message-action", "copy");
      copyButton.setAttribute("aria-label", "Copy original text of message " + message.messageId);
      var copyStatus = node("span");
      copyStatus.setAttribute("aria-live", "polite");
      copyStatus.style.fontSize = "0.82rem";
      (function (original) {
        copyButton.addEventListener("click", function () { copyText(original, copyStatus); });
      })(message.text);
      copyRow.appendChild(copyButton);
      if (message.actor === "agent" && typeof state.openPreview === "function") {
        var previewButton = node("button", "Open in workbench");
        var previewStatus = node("span");
        previewStatus.setAttribute("aria-live", "polite");
        previewStatus.style.fontSize = "0.82rem";
        previewButton.type = "button";
        previewButton.setAttribute("data-acp-message-action", "workbench");
        previewButton.setAttribute("aria-label", "Open Markdown preview of reply " + message.messageId);
        (function (reply, button, status) {
          button.addEventListener("click", function () { previewReply(state, card, reply, button, status); });
        })(message, previewButton, previewStatus);
        copyRow.appendChild(previewButton);
        copyRow.appendChild(previewStatus);
      }
      copyRow.appendChild(copyStatus);
      entry.appendChild(copyRow);
      entry.appendChild(diagnostics([["Message ID", message.messageId],
        ["Codex turn ID", latest && latest.sourceTurnId], ["Tool call ID", latest && latest.sourceCallId]]));
      if (position !== entry) card.messages.insertBefore(entry, position);
      if (previousEntry) previousEntry.remove();
      previousEntries.delete(message.messageId);
      if (typeof previousScroll === "number") body.scrollTop = previousScroll;
    }
    previousEntries.forEach(function (entry) { entry.remove(); });
  }
  function renderDetail(state, card, value, preservePage, readContext) {
    if (!active(state) || !card.element.isConnected &&
        !(card.readAllowedCandidate === true)) return;
    var detail = value && value.child;
    if (!validChild(detail, state.taskId) || detail.childId !== card.data.childId ||
        !Array.isArray(detail.messages)) {
      card.readStatus.setAttribute("data-acp-read-state", "failed");
      card.readStatus.textContent = "Could not verify this child's task-bound conversation.";
      return;
    }
    if (detail && value && value.followUps) {
      detail.followUps = value.followUps;
    }
    if (value && value.followUps) {
      card.readFollowUps = value.followUps;
    }
    card.detail = detail;
    // Every row and banner drawn below compares this evidence with the current
    // list, so they need to know when it was read before they are drawn.
    if (readContext) {
      detail.listSummaryAtRead = readContext.listSummaryAtRead;
      detail.readSequence = readContext.readSequence;
    }
    card.detailStoredOnly = value.storedOnly === true;
    card.liveInterruptControl = card.detailStoredOnly ? value.liveInterruptControl : null;
    card.detailStale = false;
    if (!value.storedOnly) {
      if (typeof detail.resumed === "boolean") card.data.resumed = detail.resumed;
      if (Array.isArray(detail.resumeTurnIds)) {
        card.data.resumeTurnIds = detail.resumeTurnIds.filter(function (id) {
          return typeof id === "string" && id;
        });
      }
    }
    // The projection rows carry the journal position of the frame they came
    // from. The merged list then has one exact order, including a retained
    // prompt that is older than the newest messages it is stored next to.
    applyMessagePositions(detail.messages, value.messagePositions);
    card.allMessages = mergeMessages(card.allMessages, detail.messages);
    var hist = value && (value.history || (detail && detail.history));
    if (hist) {
      var timingOnly = hist.view === "timing" || hist.metadataOnly;
      if (timingOnly) {
        card.timingGeneration = (card.timingGeneration || 0) + 1;
        card.timingHistory = hist;
      }
      if (!timingOnly && Array.isArray(hist.entries)) {
        card.allHistoryEntries = hist.entries.slice();
      }
      var histMsgs = extractMessagesFromHistory(hist);
      if (histMsgs.length) card.allMessages = mergeMessages(card.allMessages, histMsgs);
      // A timing page has no message bodies. Its cursor must never skip the
      // corresponding pages when the owner later opens the conversation.
      if (!timingOnly && hist.nextBeforeSeq !== undefined) {
        card.historyBeforeSeq = hist.nextBeforeSeq;
        if (hist.nextBeforeSeq === null) card.historyExhausted = true;
      }
    }
    // The observed head is reconciled with the completion claim. The head
    // this read observed advances the claim's scope: a completion made
    // against the previous head cannot cover a conversation the journal has
    // grown since.
    var headAdvanced = noteJournalHead(card, detail.historyHead);
    var reportedTotal = Number.isSafeInteger(detail.totalMessages) && detail.totalMessages >= 0
      ? detail.totalMessages : null;
    // The completion is claimed for the head this read observed, and only
    // when that head is the head the card observes now. A late read of an
    // older head says nothing about the newer head, and it must not certify
    // it.
    var sameHead = detailCompletesHistory(card, detail);
    if (sameHead) {
      // The fresh projection holds every message, so the conversation is
      // complete at the head this read observed.
      card.historyExhausted = true;
      card.historyCompleteHead = card.journalHead;
      card.historyRestart = false;
    } else if (headAdvanced && !(reportedTotal !== null && countKnownMessages(card.allMessages) >= reportedTotal)) {
      // The head advanced and the known messages do not cover the fresh
      // total: the previous completion is void and the paging reopens at the
      // new head.
      card.historyExhausted = false;
      card.historyCompleteHead = null;
      card.historyBeforeSeq = undefined;
      card.historyRestart = true;
    } else if (headAdvanced) {
      // The known messages already cover the fresh total, so the completion
      // is re-anchored to the head this read observed.
      card.historyCompleteHead = card.journalHead;
      card.historyExhausted = true;
    }
    if (!detail.historyTruncated && !detail.messageTiming) {
      var timing = {};
      detail.messages.forEach(function (message) {
        if (!timeValue(message.createdAt)) return;
        timing.lastMessageAt = message.createdAt;
        timing.lastMessageActor = message.actor;
        timing[message.actor === "agent" ? "lastReplyAt" : "lastPromptAt"] = message.createdAt;
      });
      card.derivedMessageTiming = timing;
    }
    updateCard(card, card.data, state);
    if (!preservePage) {
      card.earlierCount = 0;
      card.loadedAll = false;
      card.page = 0;
    } else if (card.earlierCount) {
      card.earlierCount = Math.max(0, Math.min(card.earlierCount, Math.max(0, (card.allMessages || []).length - CONVERSATION_VISIBLE_MESSAGES)));
    }
    card.readStatus.setAttribute("data-acp-read-state", value.storedOnly ? "pending" : "ready");
    card.readStatus.textContent = value.storedOnly ? "Saved conversation · live status unavailable while ACP is off" : "Conversation up to date";
    updateWorktreeCopy(card, detail);
    var resume = detail.terminalResume && typeof detail.terminalResume === "object" &&
      detail.terminalResume.verified === true && typeof detail.terminalResume.command === "string"
      ? detail.terminalResume.command : null;
    card.copyResume.hidden = !resume;
    card.copyResume.value = resume || "";
    card.resumeStatus.hidden = !resume;
    card.resumeStatus.textContent = resume ? "Verified terminal resume command available." : "";
    card.timeline.replaceChildren();
    var events = Array.isArray(detail.activity) ? detail.activity.filter(validActivity) : [];
    if (events.length > 20) card.timeline.appendChild(node("li", (events.length - 20) +
      " older stage records omitted here; message pages remain available."));
    for (var i = Math.max(0, events.length - 20); i < events.length; i++) {
      var event = events[i];
      card.timeline.appendChild(node("li", route(event.actor) + " → " + canonicalAgentKind(card.data.agentKind) +
        " · " + stage(event.stage, event) + " · " + event.at + " · Message " + event.messageId +
        ((event.stage === "local-write-complete" || event.stage === "local-write-unconfirmed") &&
          Number.isSafeInteger(event.transportRequestId) && event.transportRequestId >= 0
          ? " · ACP request " + event.transportRequestId : "") +
        (event.transportResult ? " · " + event.transportResult : "")));
    }
    if (!events.length) card.timeline.appendChild(node("li", "No call-stage records for this child."));
    renderMessages(state, card);
    updateSendStatusOnDetail(state, card, detail);
    refreshChildActions(state, card);
    return true;
  }
  function clearSentDraft(card, sentRaw) {
    var current = card.draft.value;
    if (!current || !sentRaw) return;
    if (current === sentRaw) {
      card.draft.value = "";
    } else if (current.startsWith(sentRaw)) {
      card.draft.value = current.slice(sentRaw.length);
    }
  }
  function isWorkingSession(card, state) {
    var item = card && card.data;
    var detail = card && card.detail;
    if (!item && !detail) return false;
    if (item && item.activityState === "working") return true;
    if (detail && detail.activityState === "working") return true;
    if (item && item.phase === "working") return true;
    if (detail && detail.phase === "working") return true;
    if (item && item.progress && (item.progress.status === "working" || item.progress.kind === "working")) return true;
    if (detail && detail.progress && (detail.progress.status === "working" || detail.progress.kind === "working")) return true;
    if (item && item.status === "running" && item.activityState === "working") return true;
    return false;
  }
  function sessionSupportsSteering(host, card) {
    var controls = card.detail?.turnControls;
    return controls?.steer === true && typeof controls.messageId === "string" &&
      typeof host?.sendGrantedFollowUp === "function";
  }
  function sessionSupportsQueueing(host, card) {
    var agentKind = card && card.data && card.data.agentKind;
    var childId = card && card.data && card.data.childId;
    var data = (card && card.data) || {};
    var detail = (card && card.detail) || {};

    // 1. Explicitly disabled on adapter or session -> fail closed
    var ag = null;
    if (host && Array.isArray(host.agents) && agentKind) {
      ag = host.agents.find(function (a) { return a && a.kind === agentKind; });
      if (ag) {
        if (ag.dispatchCapabilities && ag.dispatchCapabilities.followUps &&
            (ag.dispatchCapabilities.followUps.queue === false || ag.dispatchCapabilities.followUps.queueing === false)) return false;
        if (ag.capabilities && (ag.capabilities.followUpQueue === false ||
            ag.capabilities.queueing === false || ag.capabilities.queue === false)) return false;
        if (ag.supportsQueueing === false) return false;
      }
    }
    if (data.queueUnavailable === true || detail.queueUnavailable === true) return false;
    if (data.followUpCapabilities && data.followUpCapabilities.queue === false ||
        detail.followUpCapabilities && detail.followUpCapabilities.queue === false) return false;
    if (data.supportsQueueing === false || detail.supportsQueueing === false) return false;

    // 2. Per-adapter positive queueing capability
    if (ag) {
      if (ag.dispatchCapabilities && ag.dispatchCapabilities.followUps &&
          (ag.dispatchCapabilities.followUps.queue === true || ag.dispatchCapabilities.followUps.queueing === true)) return true;
      if (ag.capabilities && (ag.capabilities.followUpQueue === true ||
          ag.capabilities.queueing === true || ag.capabilities.queue === true)) return true;
      if (ag.supportsQueueing === true) return true;
    }

    // 3. Per-session positive queueing capability
    if (data.followUpCapabilities && data.followUpCapabilities.queue === true ||
        detail.followUpCapabilities && detail.followUpCapabilities.queue === true) return true;
    if (data.dispatchCapabilities && data.dispatchCapabilities.followUps &&
        (data.dispatchCapabilities.followUps.queue === true || data.dispatchCapabilities.followUps.queueing === true)) return true;
    if (data.capabilities && (data.capabilities.queueing === true || data.capabilities.queue === true)) return true;
    if (data.supportsQueueing === true || data.queueingSupported === true) return true;
    if (detail.dispatchCapabilities && detail.dispatchCapabilities.followUps &&
        (detail.dispatchCapabilities.followUps.queue === true || detail.dispatchCapabilities.followUps.queueing === true)) return true;
    if (detail.capabilities && (detail.capabilities.queueing === true || detail.capabilities.queue === true)) return true;
    if (detail.supportsQueueing === true || detail.queueingSupported === true) return true;

    // 4. Host-wide queue in dispatchCapabilities.followUps.queue
    var hostFu = (host && host.dispatchCapabilities && host.dispatchCapabilities.followUps) ||
      (host && host.capabilities && host.capabilities.followUps);
    if (hostFu && (hostFu.queue === true || hostFu.queueing === true)) {
      if (Array.isArray(hostFu.agents) || Array.isArray(hostFu.agentKinds)) {
        var agentList = hostFu.agents || hostFu.agentKinds;
        return agentList.indexOf(agentKind) !== -1;
      }
      if (Array.isArray(hostFu.children) || Array.isArray(hostFu.childIds)) {
        var childList = hostFu.children || hostFu.childIds;
        return childList.indexOf(childId) !== -1;
      }
      if (Array.isArray(hostFu.targetModes)) {
        return hostFu.targetModes.indexOf(data.targetMode || "read-only") !== -1;
      }
      if (hostFu.appliesToChildren === true || hostFu.scope === "all-children" || hostFu.scope === "all" ||
          hostFu.fifo === true || hostFu.hostWide === true || hostFu.mode === "fifo") {
        return true;
      }
      if (data.followUps || detail.followUps) {
        return true;
      }
    }

    return false;
  }
  // Evidence order for one detail read against later events. A read's sequence
  // is compared with a send receipt's so a snapshot taken before the receipt
  // never speaks for it.
  var evidenceSequence = 0;
  function followUpSummaryKey(summary) {
    return summary && typeof summary === "object"
      ? JSON.stringify([summary.schema, summary.queueLength, summary.draining, summary.state,
        summary.recent, summary.journalError ?? null, summary.recoveryPending === true]) : null;
  }
  // The list carries counts only. Once it has moved on from what it said when
  // this detail was requested, and it reports nothing waiting, the detail's
  // "queued" rows are out of date.
  function followUpQueueDrainedSince(detail, data) {
    if (!detail || detail.listSummaryAtRead === undefined || !data) return false;
    var summary = data.followUps;
    if (followUpSummaryKey(summary) === detail.listSummaryAtRead) return false;
    if (!summary || typeof summary !== "object") return true;
    return summary.queueLength === 0 && summary.recoveryPending !== true && !summary.journalError && !summary.blocked;
  }
  // A queue row is an admission snapshot. Newer evidence for the same message
  // overrides "queued" and "sending". Failed and interrupted rows keep their own
  // outcome. An explicit uncertain delivery yields only to proof recorded after
  // it, never to an older write or an emptied queue. Nothing here resends.
  function reconcileFollowUpItem(item, activity, drained) {
    var st = item.state || item.status || item.delivery;
    if (st !== "queued" && st !== "sending" && st !== "dispatching") return item;
    if (item.error || item.delivery === "failed" || item.delivery === "not-dispatched") return item;
    var uncertain = item.delivery === "uncertain" || item.delivery === "invoked-unconfirmed" ||
      item.delivery === "local-write-unconfirmed";
    var id = item.messageId || item.id;
    var since = timeValue(item.startedAt || item.queuedAt);
    var latest = null;
    for (var i = activity.length - 1; id && i >= 0; i--) {
      var event = activity[i];
      if (!event || event.messageId !== id) continue;
      var at = timeValue(event.at);
      // An event older than this attempt belongs to an earlier one.
      if (!(since && at && at < since)) latest = event;
      break;
    }
    var stageName = latest && latest.stage;
    if (uncertain) {
      // A sending row's marker dates from its claim; other rows need the time
      // the uncertainty was recorded. Without an order, stay uncertain.
      var doubtedAt = timeValue(item.settledAt || item.updatedAt || (st !== "queued" ? item.startedAt : null));
      if (!(doubtedAt && latest && timeValue(latest.at) > doubtedAt)) return item;
    }
    var next = null;
    if (stageName === "local-write-complete") next = { state: "sent", delivery: "local-write-complete" };
    else if (stageName === "response-observed" || stageName === "complete") next = { state: "delivered", delivery: stageName };
    // The agent answered and something later failed: both facts are kept.
    else if (stageName === "failed-after-response") next = { state: "failed", delivery: "response-observed" };
    else if (stageName === "failed-unconfirmed" && latest.prelaunchInterrupted === true)
      next = { state: "interrupted-not-dispatched", delivery: "not-dispatched" };
    else if (stageName === "local-write-unconfirmed" || stageName === "failed-unconfirmed")
      next = { state: "interrupted-uncertain", delivery: "local-write-unconfirmed" };
    else if (!uncertain && stageName === "adapter-invoked" && st === "queued") next = { state: "sending", delivery: undefined };
    else if (!uncertain && drained && st === "queued" && (!latest || stageName === "recorded"))
      next = { state: "left-queue", delivery: undefined };
    return next ? Object.assign({}, item, next, { status: undefined }) : item;
  }
  function getFollowUpItems(detail, data) {
    var items = collectFollowUpItems(detail, data);
    var activity = Array.isArray(detail && detail.activity) ? detail.activity : [];
    var drained = followUpQueueDrainedSince(detail, data);
    return items.map(function (item) { return reconcileFollowUpItem(item, activity, drained); });
  }
  function collectFollowUpItems(detail, data) {
    var raw = [];
    // A fresh exact read supersedes an older list snapshot of the same item.
    var sources = [data && data.followUps, detail && detail.followUps];
    if (detail && detail.child && detail.child.followUps) {
      sources.push(detail.child.followUps);
    }
    for (var s = 0; s < sources.length; s++) {
      var src = sources[s];
      if (!src) continue;
      if (Array.isArray(src)) {
        raw.push({ list: src, newestFirst: false });
      } else if (typeof src === "object") {
        if (Array.isArray(src.recent)) raw.push({ list: src.recent, newestFirst: true });
        if (Array.isArray(src.items)) raw.push({ list: src.items, newestFirst: false });
      }
    }
    var byKey = new Map();
    var order = [];
    for (var r = 0; r < raw.length; r++) {
      var entry = raw[r];
      var list = entry.list;
      var newestFirst = entry.newestFirst;
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it || typeof it !== "object") continue;
        var key = it.messageId || it.id || (it.clientTurnId ? String(it.clientTurnId) : null);
        var rawText = it.text || it.message;
        if (!key && rawText) key = "msg_" + rawText;
        if (!key) key = "idx_" + r + "_" + i;
        var thisRank = newestFirst ? i : (list.length - 1 - i);
        var existing = byKey.get(key);
        if (existing) {
          var incomingState = it.state || it.status || it.delivery;
          var incomingSettled = ["delivered", "sent", "local-write-complete", "reply", "replied", "completed"].includes(incomingState) ||
            ["delivered", "response-observed", "complete"].includes(it.delivery);
          if (incomingSettled && !it.error && !["uncertain", "invoked-unconfirmed", "local-write-unconfirmed"].includes(it.delivery)) {
            // A fresh successful record must not inherit an older snapshot's
            // error or failed delivery merely because those fields are absent.
            if (!Object.prototype.hasOwnProperty.call(it, "error")) delete existing.error;
            if (!Object.prototype.hasOwnProperty.call(it, "reason")) delete existing.reason;
            if (!Object.prototype.hasOwnProperty.call(it, "delivery")) delete existing.delivery;
            if (!it.state && ["failed", "interrupted-not-dispatched", "interrupted-uncertain"].includes(existing.state)) delete existing.state;
            if (!it.status && ["failed", "interrupted-not-dispatched", "interrupted-uncertain"].includes(existing.status)) delete existing.status;
          }
          Object.assign(existing, it);
          if (typeof existing._rank !== "number" || thisRank < existing._rank) {
            existing._rank = thisRank;
          }
        } else {
          var copy = Object.assign({}, it);
          copy._key = key;
          copy._rank = thisRank;
          byKey.set(key, copy);
          order.push(copy);
        }
      }
    }
    order.sort(function (a, b) {
      // A queued item's position is its send order, so pending follow-ups
      // read top-down in that order: "Position 1 of 2" is the one that goes
      // out first. Settled history keeps the newest-first order.
      var queuedFirst = typeof a.position === "number" && isFinite(a.position);
      var queuedSecond = typeof b.position === "number" && isFinite(b.position);
      if (queuedFirst && queuedSecond) return a.position - b.position;
      if (queuedFirst !== queuedSecond) return queuedFirst ? -1 : 1;
      var timeA = timeValue(a.queuedAt || a.createdAt || a.startedAt || a.updatedAt || a.at || a.time);
      var timeB = timeValue(b.queuedAt || b.createdAt || b.startedAt || b.updatedAt || b.at || b.time);
      if (timeA && timeB && timeA !== timeB) return timeB - timeA;
      if (typeof a._rank === "number" && typeof b._rank === "number" && a._rank !== b._rank) {
        return a._rank - b._rank;
      }
      return 0;
    });
    return order;
  }
  // A queued follow-up was never handed to the provider: its delivery is
  // known, not uncertain. The blocker names what the queue waits on, so
  // "queued" never reads as a dispatch whose fate is unknown.
  function followUpWaitingText(itm) {
    var waiting = itm && itm.waitingFor && typeof itm.waitingFor === "object" ? itm.waitingFor : null;
    if (!waiting) return "";
    if (waiting.kind === "active-prompt") return "Waiting for the current turn to settle.";
    if (waiting.kind === "dispatching") return "Waiting for the in-flight send to finish.";
    if (waiting.kind === "recovery") return "Waiting for the session recovery to finish.";
    if (waiting.kind === "draining") return "The host is dispatching the queue.";
    return "";
  }
  function followUpPresentation(itm) {
    var st = itm.state || itm.status || itm.delivery || "pending";
    // A settled durable row can retain its admission state ("queued") while
    // its delivery field records the terminal outcome. Delivery is the later
    // fact: never render an already-settled/old row as still waiting.
    if (st === "dispatching") st = "sending";
    if (st === "left-queue") return { status: st, reason: "", severity: "sending",
      text: "Left the send queue; checking delivery…" };
    if (st === "queued" && typeof itm.delivery === "string" && itm.delivery !== "queued") {
      if (itm.delivery === "delivered" || itm.delivery === "response-observed" ||
          itm.delivery === "complete" || itm.delivery === "local-write-complete") st = "delivered";
      else if (itm.delivery === "not-dispatched") st = "interrupted-not-dispatched";
      else if (itm.delivery === "sent") st = "sent";
      else if (itm.delivery === "uncertain" || itm.delivery === "invoked-unconfirmed" ||
               itm.delivery === "local-write-unconfirmed") st = "interrupted-uncertain";
    }
    var reason = itm.reason || itm.error || "";
    var interrupted = st === "interrupted-not-dispatched";
    var uncertain = st === "interrupted-uncertain" || itm.delivery === "uncertain" ||
      itm.delivery === "invoked-unconfirmed" || itm.delivery === "local-write-unconfirmed";
    var failed = st === "failed" || interrupted || itm.error;
    var reply = st === "reply" || st === "replied" || st === "completed" || itm.replyMessageId;
    var observed = itm.delivery === "response-observed";
    var settled = itm.delivery === "delivered" || itm.delivery === "complete";
    var waiting = st === "queued" ? followUpWaitingText(itm) : "";
    var text = interrupted ? "Follow-up interrupted before dispatch: " + (reason || "not dispatched") :
      st === "interrupted-uncertain" ? "Follow-up interrupted; delivery uncertain: " + (reason || "status unknown") :
      uncertain ? "Follow-up delivery uncertain" + (reason ? ": " + reason : ".") :
      failed && observed ? "Agent response observed; a later operation failed" + (reason ? ": " + reason : ".") :
      failed ? "Follow-up failed: " + (reason || "host rejected follow-up") :
      reply ? "Agent reply received." : observed ? "Agent response observed." :
      settled ? "Follow-up settled; provider receipt not independently confirmed." :
      st === "queued" ? "Follow-up queued; not sent to the provider yet." + (waiting ? " " + waiting : "") :
      st === "sending" ? "Follow-up sending…" :
      ["delivered", "sent", "local-write-complete"].includes(st) ?
        "Follow-up delivered to local transport; provider receipt unconfirmed." :
        "Follow-up accepted locally; transport delivery unconfirmed.";
    return { status: st, reason: reason, text: text, waiting: waiting,
      severity: uncertain ? "warning" : failed ? "error" : reply || observed ? "success" : st === "queued" ? "queued" : "neutral" };
  }
  function followUpEventTime(itm) {
    if (!itm || typeof itm !== "object") return 0;
    return Math.max(
      timeValue(itm.settledAt), timeValue(itm.updatedAt), timeValue(itm.startedAt),
      timeValue(itm.queuedAt), timeValue(itm.createdAt), timeValue(itm.at), timeValue(itm.time)
    );
  }
  function followUpStartTime(itm) {
    if (!itm || typeof itm !== "object") return 0;
    var candidates = [timeValue(itm.startedAt), timeValue(itm.queuedAt), timeValue(itm.createdAt),
      timeValue(itm.at), timeValue(itm.time)].filter(Boolean);
    if (!candidates.length) return Math.max(timeValue(itm.settledAt), timeValue(itm.updatedAt));
    return Math.max.apply(null, candidates);
  }
  function isSupersedableFollowUpFailure(itm, presentation) {
    if (!itm || !presentation) return false;
    var st = presentation.status;
    var uncertain = st === "interrupted-uncertain" ||
      ["uncertain", "invoked-unconfirmed", "local-write-unconfirmed"].includes(itm.delivery);
    if (uncertain) return false;
    return st === "failed" || st === "interrupted-not-dispatched" || Boolean(itm.error);
  }
  function followUpSupersedesFailure(failedItem, failedAt, other) {
    if (!failedItem || !other || other === failedItem || !(failedAt > 0)) return false;
    var failedId = failedItem.messageId || failedItem.id || null;
    var otherId = other.messageId || other.id || null;
    if (failedId && otherId && failedId === otherId) return false;
    var otherPresentation = followUpPresentation(other);
    var otherSt = otherPresentation.status;
    var otherUncertain = otherSt === "interrupted-uncertain" ||
      ["uncertain", "invoked-unconfirmed", "local-write-unconfirmed"].includes(other.delivery);
    if (otherUncertain || other.error) return false;
    var dispatched = ["sending", "sent", "delivered", "local-write-complete", "reply", "replied", "completed"].includes(otherSt) ||
      Boolean(other.replyMessageId);
    if (!dispatched) return false;
    return followUpStartTime(other) > failedAt;
  }
  function followUpConversationMessages(card, detail) {
    var detailMsgs = Array.isArray(detail && detail.messages) ? detail.messages : [];
    var cardMsgs = Array.isArray(card && card.allMessages) ? card.allMessages : [];
    if (cardMsgs.length && detailMsgs.length) return mergeMessages(cardMsgs, detailMsgs);
    return detailMsgs.length ? detailMsgs : cardMsgs;
  }
  var PROMPT_START_STAGES = ["recorded", "adapter-invoked", "local-write-complete", "local-write-unconfirmed", "steered"];
  function findSupersedingPrompt(itm, messages, activity) {
    if (!itm || !Array.isArray(messages) || !messages.length) return null;
    var itemId = itm.messageId || itm.id || null;
    var itemAt = followUpEventTime(itm);
    var targetIdx = itemId ? messages.findIndex(function (m) { return m && m.messageId === itemId; }) : -1;
    if (targetIdx === -1 && !itemAt) return null;
    var acts = Array.isArray(activity) ? activity : [];
    var minIdx = targetIdx >= 0 ? targetIdx + 1 : 0;
    for (var i = messages.length - 1; i >= minIdx; i--) {
      var msg = messages[i];
      if (!msg || msg.actor === "agent") continue;
      if (itemId && msg.messageId === itemId) continue;
      var promptEvents = acts.filter(function (entry) { return entry && entry.messageId === msg.messageId; });
      var promptAt = timeValue(msg.createdAt);
      if (!promptAt) {
        for (var eIdx = 0; eIdx < promptEvents.length; eIdx++) {
          var ev = promptEvents[eIdx];
          if (!PROMPT_START_STAGES.includes(ev.stage)) continue;
          var eventAt = timeValue(ev.at);
          if (eventAt > 0 && (!promptAt || eventAt < promptAt)) promptAt = eventAt;
        }
      }
      if (targetIdx === -1 && !(itemAt > 0 && promptAt > itemAt)) continue;
      var latestEvent = promptEvents.length ? promptEvents[promptEvents.length - 1] : null;
      var latestStage = latestEvent ? latestEvent.stage : "";
      if (latestStage === "steered") {
        var steeredTargetId = typeof latestEvent.steeredTurnMessageId === "string" ? latestEvent.steeredTurnMessageId : null;
        var ownerIdx = steeredTargetId ? messages.findIndex(function (m) {
          return m && m.actor !== "agent" && m.messageId === steeredTargetId;
        }) : -1;
        if (ownerIdx >= 0 && steeredTargetId !== msg.messageId) {
          var ownerEvents = acts.filter(function (entry) { return entry && entry.messageId === steeredTargetId; });
          var ownerLatest = ownerEvents.length ? ownerEvents[ownerEvents.length - 1] : null;
          var ownerStage = ownerLatest ? ownerLatest.stage : "";
          var ownerEventAt = ownerLatest ? timeValue(ownerLatest.at) : 0;
          var ownerCompletedAfterSteer = ownerStage === "complete" && (!promptAt || !ownerEventAt || ownerEventAt >= promptAt);
          var ownerResponseProven = Boolean(ownerLatest && (ownerCompletedAfterSteer ||
            (ownerStage === "response-observed" && (!promptAt || !ownerEventAt || ownerEventAt >= promptAt))));
          var steeredHasReply = false;
          for (var sj = i + 1; sj < messages.length; sj++) {
            var sSub = messages[sj];
            if (sSub && sSub.actor !== "agent") ownerResponseProven = false;
            if (sSub && sSub.actor === "agent") {
              if (sSub.replyToMessageId === steeredTargetId || sSub.parentMessageId === steeredTargetId ||
                  sSub.replyToMessageId === msg.messageId || sSub.parentMessageId === msg.messageId || ownerResponseProven) {
                steeredHasReply = true;
                break;
              }
            }
          }
          var resolvedStage = (steeredHasReply || ownerCompletedAfterSteer) ? "complete"
            : ["local-write-unconfirmed", "failed-unconfirmed", "failed-after-response", "write-denied", "response-observed"].includes(ownerStage)
              ? ownerStage
              : "steered";
          return { message: msg, index: i, latestEvent: ownerLatest || latestEvent, latestStage: resolvedStage,
            hasReply: steeredHasReply, steered: true, steeredTurnMessageId: steeredTargetId };
        }
        return { message: msg, index: i, latestEvent: latestEvent, latestStage: "steered-unlinked",
          hasReply: false, steered: true, steeredTurnMessageId: steeredTargetId };
      }
      var responseProven = Boolean(latestEvent && ["response-observed", "complete"].includes(latestStage));
      var hasReply = false;
      for (var j = i + 1; j < messages.length; j++) {
        var sub = messages[j];
        if (sub && sub.actor !== "agent") responseProven = false;
        if (sub && sub.actor === "agent") {
          if (sub.replyToMessageId === msg.messageId || sub.parentMessageId === msg.messageId || responseProven) {
            hasReply = true;
            break;
          }
        }
      }
      return { message: msg, index: i, latestEvent: latestEvent, latestStage: latestStage, hasReply: hasReply, steered: false };
    }
    return null;
  }
  function updateSendStatusOnDetail(state, card, detail) {
    if (!card.sendStatus) return;
    if (card.sending) return;

    var items = getFollowUpItems(detail, card.data);
    var detailMessages = followUpConversationMessages(card, detail);
    var detailActivity = Array.isArray(detail && detail.activity) ? detail.activity : [];
    // Pending or busy recovery is queue state, not a queue item. Without
    // settled evidence the durable queue is unverified: surface it even
    // when no items are verified, and alongside verified items when the
    // queue evidence is still incomplete. The first present source
    // decides, so a fresh exact read supersedes a stale list summary.
    var recoverySource = null;
    var recoverySources = [detail && detail.followUps,
      detail && detail.child && detail.child.followUps, card.data && card.data.followUps];
    for (var recoveryIndex = 0; recoveryIndex < recoverySources.length; recoveryIndex++) {
      var recoveryCandidate = recoverySources[recoveryIndex];
      if (!recoveryCandidate || typeof recoveryCandidate !== "object") continue;
      if (recoveryCandidate.recoveryPending === true ||
        recoveryCandidate.journalError === "follow-up-recovery-pending" ||
        recoveryCandidate.journalError === "STORE_BUSY") {
        recoverySource = recoveryCandidate;
      }
      break;
    }

    // An open editor on a still-queued item must survive a refresh, so the
    // bucket is not rebuilt under it. The retained state is cleared once the
    // item leaves the queue.
    var queuedEditing = card.queuedEditor || null;
    var keepQueuedEditor = queuedEditing !== null && items.some(function (it) {
      return it && (it.messageId || it.id) === queuedEditing.messageId && followUpPresentation(it).status === "queued";
    });
    if (queuedEditing !== null && !keepQueuedEditor) card.queuedEditor = null;
    var editorRow = keepQueuedEditor && card.followupList
      ? Array.from(card.followupList.children || []).find(function (child) {
        return child.getAttribute?.("data-acp-followup-item") === queuedEditing.messageId;
      }) || null : null;
    // The row being edited stays attached, so focus and the draft survive while
    // every other row follows the queue.
    if (card.followupList && (!keepQueuedEditor || editorRow && typeof editorRow.remove === "function")) {
      if (editorRow) Array.from(card.followupList.children).forEach(function (child) {
        if (child !== editorRow) child.remove();
      });
      else card.followupList.replaceChildren();
      var passedEditor = false;
      var placeQueueRow = function (element) {
        if (editorRow && !passedEditor && typeof card.followupList.insertBefore === "function")
          card.followupList.insertBefore(element, editorRow);
        else card.followupList.appendChild(element);
      };
      if (recoverySource) {
        var recoveryBusy = recoverySource.journalError === "STORE_BUSY";
        var recoveryRow = node("div");
        recoveryRow.setAttribute("data-acp-followup-recovery", recoveryBusy ? "busy" : "pending");
        recoveryRow.setAttribute("data-acp-followup-recovery-error",
          typeof recoverySource.journalError === "string" ? recoverySource.journalError : "follow-up-recovery-pending");
        recoveryRow.style.cssText = "font-size:.82em;padding:3px 6px;margin:2px 0;border-radius:4px;overflow-wrap:anywhere;" +
          "color:color-mix(in srgb,#f59e0b 85%,CanvasText);background:color-mix(in srgb,#f59e0b 10%,transparent)";
        var recoveryStatus = node("span", recoveryBusy ?
          "Follow-up queue busy; durable follow-ups not yet verified." :
          "Follow-up queue recovery pending; durable follow-ups not yet verified.");
        recoveryStatus.setAttribute("data-acp-followup-recovery-status", recoveryBusy ? "busy" : "pending");
        recoveryRow.appendChild(node("span", "Time not recorded"));
        recoveryRow.appendChild(node("span", " · "));
        recoveryRow.appendChild(recoveryStatus);
        placeQueueRow(recoveryRow);
      }
      var knownMessages = new Set((Array.isArray(detail && detail.messages) ? detail.messages : [])
        .map(function (message) { return message && message.messageId; }).filter(Boolean));
      for (var k = 0; k < items.length; k++) {
        var itm = items[k];
        var row = node("div");
        var itemId = itm.messageId || itm.id || ("item-" + k);
        if (editorRow && itemId === queuedEditing.messageId) { passedEditor = true; continue; }
        if (knownMessages.has(itemId)) continue;
        row.setAttribute("data-acp-followup-item", itemId);
        var presentation = followUpPresentation(itm);
        var st = presentation.status;
        row.setAttribute("data-acp-followup-status", st);
        var reason = presentation.reason;
        var rawText = itm.text || itm.message || "";
        if (rawText) row.setAttribute("data-acp-followup-text", rawText);
        if (reason) row.setAttribute("data-acp-followup-reason", reason);
        var rowItemAt = followUpEventTime(itm);
        var rowSupersedingPrompt = isSupersedableFollowUpFailure(itm, presentation)
          ? findSupersedingPrompt(itm, detailMessages, detailActivity) : null;
        var rowSupersededByPrompt = Boolean(rowSupersedingPrompt &&
          !(rowSupersedingPrompt.latestStage === "failed-unconfirmed" &&
            rowSupersedingPrompt.latestEvent && rowSupersedingPrompt.latestEvent.prelaunchInterrupted === true) &&
          rowSupersedingPrompt.latestStage !== "write-denied");
        var rowSuperseded = isSupersedableFollowUpFailure(itm, presentation) && (
          rowSupersededByPrompt ||
          (rowItemAt > 0 && items.some(function (other, otherIdx) {
            return otherIdx !== k && followUpSupersedesFailure(itm, rowItemAt, other);
          }))
        );
        if (rowSuperseded) row.setAttribute("data-acp-followup-historical", "true");

        var rowSeverity = rowSuperseded ? "neutral" : presentation.severity;
        row.style.cssText = "font-size:.82em;padding:3px 6px;margin:2px 0;border-radius:4px;overflow-wrap:anywhere;" +
          (rowSeverity === "warning" ? "color:color-mix(in srgb,#f59e0b 85%,CanvasText);background:color-mix(in srgb,#f59e0b 10%,transparent)" :
           rowSeverity === "error" ? "color:color-mix(in srgb,#ef4444 85%,CanvasText);background:color-mix(in srgb,#ef4444 10%,transparent)" :
           rowSeverity === "success" ? "color:color-mix(in srgb,#10b981 85%,CanvasText);background:color-mix(in srgb,#10b981 10%,transparent)" :
           rowSeverity === "queued" ? "color:color-mix(in srgb,#8b5cf6 85%,CanvasText);background:color-mix(in srgb,#8b5cf6 10%,transparent)" :
           "color:color-mix(in srgb,CanvasText 80%,transparent);background:color-mix(in srgb,CanvasText 6%,transparent)");
        // A timing-view item carries no text. Its text is unknown, not empty: it
        // is labelled as not loaded and kept incomplete, so Edit loads the full
        // text rather than seeding the editor with "".
        var textKnown = typeof itm.text === "string" || typeof itm.message === "string";
        var messageText = node("div", rawText || (textKnown ? "(no message text recorded)" : "(message text not loaded)"));
        messageText.setAttribute("data-acp-followup-message", itemId);
        var textIncomplete = itm.textComplete === false || !textKnown;
        messageText.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;margin:0 0 2px" +
          (textIncomplete ? ";max-height:9em;overflow:auto" : "");
        if (textIncomplete) messageText.setAttribute("data-acp-followup-truncated", "true");
        var queuedTime = itm.queuedAt || itm.createdAt;
        var statusTime = itm.settledAt || itm.startedAt || itm.updatedAt || itm.at || itm.time;
        var timeText = timeValue(queuedTime) ? "Queued " + readableTime(queuedTime) : "";
        if (timeValue(statusTime)) timeText += (timeText ? " · " : "") + "Updated " + readableTime(statusTime);
        // The queue position names how many follow-ups wait behind this one,
        // so a queued message reads as a known, ordered wait.
        if (st === "queued" && typeof itm.position === "number" && isFinite(itm.position)) {
          var queueLength = typeof itm.queueLength === "number" && isFinite(itm.queueLength) ? itm.queueLength : null;
          timeText += (timeText ? " · " : "") + "Position " + itm.position + (queueLength ? " of " + queueLength : "");
        }
        var timeLabel = node("span", timeText || "Time not recorded");
        timeLabel.setAttribute("data-acp-followup-time", itemId);
        var rowStatusText = rowSuperseded ? (presentation.text + " (historical)") : presentation.text;
        var statusLabel = node("span", rowStatusText);
        statusLabel.setAttribute("data-acp-followup-delivery", st);
        row.appendChild(messageText);
        row.appendChild(timeLabel);
        row.appendChild(node("span", " · "));
        row.appendChild(statusLabel);
        if (st === "queued" && (itm.messageId || itm.id)) {
          row.setAttribute("data-acp-followup-editable", "true");
          var actions = node("div");
          actions.style.cssText = "display:flex;gap:6px;margin-top:4px;flex-wrap:wrap";
          var editButton = node("button", "Edit");
          editButton.type = "button";
          editButton.setAttribute("data-acp-followup-edit", itemId);
          editButton.setAttribute("aria-label", "Edit queued follow-up " + itemId);
          var deleteButton = node("button", "Delete");
          deleteButton.type = "button";
          deleteButton.setAttribute("data-acp-followup-delete", itemId);
          deleteButton.setAttribute("aria-label", "Delete queued follow-up " + itemId);
          var actionStatus = node("span");
          actionStatus.setAttribute("data-acp-followup-action-status", itemId);
          actionStatus.setAttribute("aria-live", "polite");
          (function (capturedId, capturedText, capturedIncomplete) {
            var capturedRevision = null;
            function fetchFullText() {
              var host0 = bridge();
              if (!host0 || typeof host0.readQueuedFollowUpText !== "function") return Promise.resolve(null);
              return Promise.resolve().then(function () { return host0.readQueuedFollowUpText({ conversationId: state.taskId, childId: card.data.childId, messageId: capturedId }); }).then(function (result) {
                return result && typeof result === "object" && typeof result.text === "string" && result.textComplete === true ? { text: result.text, revision: typeof result.revision === "string" && result.revision !== "" ? result.revision : null } : null;
              }, function () { return null; });
            }
            if (capturedIncomplete) {
              var loadButton = node("button", "Load full message");
              loadButton.type = "button";
              loadButton.setAttribute("data-acp-followup-load", capturedId);
              loadButton.setAttribute("aria-label", "Load full queued message " + capturedId);
              actions.appendChild(loadButton);
              loadButton.addEventListener("click", function () {
                loadButton.disabled = true;
                actionStatus.textContent = "Loading the full message…";
                fetchFullText().then(function (full) {
                  if (full === null || full.revision === null) { actionStatus.textContent = "Could not load the full message."; loadButton.disabled = false; return null; }
                  capturedText = full.text;
                  capturedRevision = full.revision;
                  capturedIncomplete = false;
                  messageText.textContent = full.text;
                  messageText.style.maxHeight = "";
                  if (typeof messageText.removeAttribute === "function") messageText.removeAttribute("data-acp-followup-truncated");
                  actionStatus.textContent = "Full message loaded.";
                  return null;
                });
              });
            }
            editButton.addEventListener("click", function () {
              var host = bridge();
              if (!host || typeof host.editQueuedFollowUp !== "function") {
                actionStatus.textContent = "Editing needs the host bridge.";
                return;
              }
              var seedPromise = (function () {
                actionStatus.textContent = "Loading the full message before editing…";
                return fetchFullText().then(function (full) {
                  if (full === null || full.revision === null) actionStatus.textContent = "Could not load the full message; editing is unavailable.";
                  return full === null || full.revision === null ? null : full;
                });
              })();
              seedPromise.then(function (seed) {
                if (seed === null) return null;
                capturedText = seed.text; capturedRevision = seed.revision; capturedIncomplete = false;
              if (messageText.getAttribute("data-acp-followup-editing") === "true") return;
              messageText.setAttribute("data-acp-followup-editing", "true");
              card.queuedEditor = { messageId: capturedId };
              messageText.style.display = "none";
              var editor = node("textarea", capturedText);
              editor.setAttribute("data-acp-followup-editor", capturedId);
              editor.rows = 3;
              editor.style.cssText = "display:block;width:100%;box-sizing:border-box;margin:2px 0;font:inherit";
              var saveButton = node("button", "Save");
              saveButton.type = "button";
              saveButton.setAttribute("data-acp-followup-save", capturedId);
              var cancelButton = node("button", "Cancel");
              cancelButton.type = "button";
              cancelButton.setAttribute("data-acp-followup-cancel-edit", capturedId);
              row.appendChild(editor);
              actions.replaceChildren();
              actions.appendChild(saveButton);
              actions.appendChild(cancelButton);
              actions.appendChild(actionStatus);
              if (typeof editor.focus === "function") editor.focus();
              cancelButton.addEventListener("click", function () {
                card.queuedEditor = null;
                readChild(state, card, { force: true });
              });
              saveButton.addEventListener("click", function () {
                var replacement = editor.value;
                if (!replacement || !replacement.trim()) {
                  actionStatus.textContent = "Enter a replacement message.";
                  return;
                }
                saveButton.disabled = true;
                cancelButton.disabled = true;
                var payload = { conversationId: state.taskId, childId: card.data.childId,
                  messageId: capturedId, message: replacement, expectedRevision: capturedRevision };
                Promise.resolve().then(function () { return host.editQueuedFollowUp(payload); }).then(function (result) {
                  if (result && typeof result === "object" && typeof result.error === "string" && result.error) {
                    actionStatus.textContent = "Could not edit: " + result.error;
                    saveButton.disabled = false;
                    cancelButton.disabled = false;
                    return null;
                  }
                  actionStatus.textContent = "Queued message updated.";
                  card.queuedEditor = null;
                  return readChild(state, card, { force: true });
                }, function (error) {
                  actionStatus.textContent = "Could not edit: " + (error && error.message ? error.message : "host did not confirm");
                });
              });
              });
            });
            deleteButton.addEventListener("click", function () {
              var host = bridge();
              if (!host || typeof host.deleteQueuedFollowUp !== "function") {
                actionStatus.textContent = "Deleting needs the host bridge.";
                return;
              }
              deleteButton.disabled = true;
              editButton.disabled = true;
              var payload = { conversationId: state.taskId, childId: card.data.childId, messageId: capturedId };
              Promise.resolve().then(function () { return host.deleteQueuedFollowUp(payload); }).then(function (result) {
                if (result && typeof result === "object" && typeof result.error === "string" && result.error) {
                  actionStatus.textContent = "Could not delete: " + result.error;
                  deleteButton.disabled = false;
                  editButton.disabled = false;
                  return null;
                }
                actionStatus.textContent = "Queued message deleted.";
                return readChild(state, card, { force: true });
              }, function (error) {
                actionStatus.textContent = "Could not delete: " + (error && error.message ? error.message : "host did not confirm");
              });
            });
          })(itemId, rawText, textIncomplete);
          actions.appendChild(editButton);
          actions.appendChild(deleteButton);
          actions.appendChild(actionStatus);
          row.appendChild(actions);
        }
        placeQueueRow(row);
      }
    }

    // A guard without a messageId has no host evidence tied to its attempt. No detail
    // releases it, a fresh read included, and an edited draft cannot mint a new key
    // while it holds. Only a settled outcome for that message does.
    // Settle a messageId-tracked pending uncertain draft by scanning items (and
    // activity fallback) independently of which newestItem updates the banner,
    // so an arriving newer follow-up does not orphan the delivery hold.
    var pendingDraft = card.pendingUncertainDraft;
    if (pendingDraft && pendingDraft.messageId) {
      var pendingItem = items.find(function (it) {
        return it && (it.messageId === pendingDraft.messageId || it.id === pendingDraft.messageId);
      }) || null;
      var pendingRecStatus = pendingItem ? (pendingItem.state || pendingItem.status || pendingItem.delivery) : "";
      var pendingConfirmed = false;
      var pendingDeliveryUncertain = false;
      var pendingNotDispatched = false;

      if (pendingItem) {
        pendingConfirmed = !["uncertain", "invoked-unconfirmed", "local-write-unconfirmed"].includes(pendingItem.delivery) &&
          (pendingRecStatus === "delivered" || pendingRecStatus === "reply" || pendingRecStatus === "replied" ||
          pendingRecStatus === "completed" || pendingItem.replyMessageId ||
          ["local-write-complete", "delivered", "response-observed", "complete"].includes(pendingItem.delivery));
        pendingDeliveryUncertain = pendingRecStatus === "interrupted-uncertain" ||
          ["uncertain", "invoked-unconfirmed", "local-write-unconfirmed"].includes(pendingItem.delivery);
        pendingNotDispatched = pendingRecStatus === "interrupted-not-dispatched" || pendingItem.delivery === "not-dispatched";
      } else {
        var acts = Array.isArray(detail && detail.activity) ? detail.activity
          : (detail && detail.child && Array.isArray(detail.child.activity)) ? detail.child.activity : [];
        for (var a = 0; a < acts.length; a++) {
          var act = acts[a];
          if (!act || act.messageId !== pendingDraft.messageId) continue;
          if (act.stage === "response-observed" || act.stage === "complete" || act.stage === "failed-after-response" ||
              ["local-write-complete", "delivered", "response-observed", "complete"].includes(act.delivery)) {
            pendingConfirmed = true;
            break;
          }
          if ((act.stage === "failed-unconfirmed" && act.prelaunchInterrupted === true) ||
              act.stage === "interrupted-not-dispatched" || act.delivery === "not-dispatched") {
            pendingNotDispatched = true;
            break;
          }
        }
      }

      // A journaled copy makes the submitted text recoverable. Clearing the
      // duplicate draft must leave the delivery hold and its action key intact.
      if (pendingDeliveryUncertain && card.draft.value === pendingDraft.sentRaw &&
          (card.allMessages || []).some(function (message) {
            return message.messageId === pendingDraft.messageId && ["user", "codex"].includes(message.actor) &&
              message.text === pendingDraft.sentRaw.trim();
          })) {
        clearSentDraft(card, pendingDraft.sentRaw);
      }
      if (pendingConfirmed) {
        if (card.draft.value === pendingDraft.retainedValue) clearSentDraft(card, pendingDraft.sentRaw);
        card.pendingUncertainDraft = null;
        // A settled attempt retires its key, so a later deliberate send is a new action.
        card.retainedSend = null;
      } else if (pendingNotDispatched) {
        card.pendingUncertainDraft = null;
        card.retainedSend = null;
      }
    }

    var targetItem = null;
    if (card.lastSentMessageId && items.length) {
      targetItem = items.find(function (it) {
        return it && (it.messageId === card.lastSentMessageId || it.id === card.lastSentMessageId);
      }) || null;
    }
    // The banner describes the latest follow-up, not the most severe older
    // item. Keep earlier failures in the timestamped conversation history.
    // A newer item may also arrive from the orchestrator while this card is
    // open. The sorted order already places the newest first, so only a
    // provably newer timestamp on the tracked item can keep it in the banner;
    // an unparseable timestamp must fall back to insertion order instead of
    // preserving an older parseable record.
    var newestItem = items.length ? items[0] : null;
    if (targetItem && newestItem && targetItem !== newestItem) {
      var oldAt = timeValue(targetItem.queuedAt || targetItem.createdAt || targetItem.startedAt || targetItem.updatedAt || targetItem.at || targetItem.time);
      var newestAt = timeValue(newestItem.queuedAt || newestItem.createdAt || newestItem.startedAt || newestItem.updatedAt || newestItem.at || newestItem.time);
      // timeValue() reports an unparseable timestamp as 0. Show the newest
      // record when it is provably newer, or when it has no timestamp while the
      // tracked record demonstrably does; when neither timestamp parses, the
      // tracked item (usually this card's own just-sent message) keeps the
      // banner so an unrelated older record cannot replace it.
      if ((newestAt && newestAt > oldAt) || (!newestAt && oldAt)) targetItem = newestItem;
    }
    if (!targetItem && newestItem && !card.lastSentMessageId && !card.lastSentAt) targetItem = newestItem;
    if (targetItem && (targetItem.messageId || targetItem.id)) card.lastSentMessageId = targetItem.messageId || targetItem.id;

    // The banner can inherit the newest durable item before this card has
    // sent anything. Never describe an orchestrator item as the owner's
    // manual follow-up: the actor is part of the receipt. Keep the label
    // declared for the later reply scan even when there is no target item.
    var followLabel = "Follow-up";
    if (targetItem) {
      followLabel = targetItem.actor === "codex" || targetItem.actor === "agent"
        ? "Latest orchestrator follow-up" : "Follow-up";
      // Normalize through the same presentation function as history rows so a
      // stale admission state cannot make the banner claim a terminal row is
      // still queued.
      var targetPresentation = followUpPresentation(targetItem);
      var recStatus = targetPresentation.status;
      var reason = targetPresentation.reason;
      if (isSupersedableFollowUpFailure(targetItem, targetPresentation)) {
        var supersededBy = findSupersedingPrompt(targetItem, detailMessages, detailActivity);
        if (supersededBy) {
          var supPrompt = supersededBy.message;
          var supLabel = supPrompt.actor === "codex" || supPrompt.actor === "agent"
            ? "Latest orchestrator follow-up" : "Follow-up";
          var supStage = supersededBy.latestStage;
          var supEvent = supersededBy.latestEvent;
          if (supStage === "failed-unconfirmed" && supEvent && supEvent.prelaunchInterrupted === true) {
            card.sendStatus.setAttribute("data-acp-send-state", "failed");
            card.sendStatus.textContent = supLabel + " interrupted before dispatch: not dispatched";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supStage === "failed-after-response") {
            card.sendStatus.setAttribute("data-acp-send-state", "failed");
            card.sendStatus.textContent = supLabel + ": agent response observed; a later operation failed. Earlier follow-up failure is historical.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supStage === "local-write-unconfirmed" || supStage === "failed-unconfirmed") {
            card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
            card.sendStatus.textContent = supLabel + " delivery uncertain (" + stage(supStage, supEvent) + "). Earlier follow-up failure is historical.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supStage === "write-denied") {
            card.sendStatus.setAttribute("data-acp-send-state", "failed");
            card.sendStatus.textContent = supLabel + " failed: write denied.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supersededBy.hasReply || supStage === "complete") {
            card.sendStatus.setAttribute("data-acp-send-state", "reply");
            var replyText = supersededBy.steered
              ? (supLabel === "Follow-up" ? "Steered follow-up reply received." : supLabel + " (steered) reply received.")
              : (supLabel === "Follow-up" ? "Agent reply received." : supLabel + " reply received.");
            card.sendStatus.textContent = replyText + " Earlier follow-up failure is historical.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supStage === "steered" && supersededBy.steered) {
            if ((detail && detail.status === "failed") || (card.data && card.data.status === "failed")) {
              card.sendStatus.setAttribute("data-acp-send-state", "failed");
              card.sendStatus.textContent = "Follow-up failed: child session terminated.";
              card.lastSentMessageId = null;
              card.lastSentAt = null;
              return;
            }
            card.sendStatus.setAttribute("data-acp-send-state", "delivered");
            card.sendStatus.textContent = supLabel + " steered into active turn; waiting for reply. Earlier follow-up failure is historical.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supStage === "response-observed") {
            card.sendStatus.setAttribute("data-acp-send-state", "delivered");
            card.sendStatus.textContent = "Agent response observed. Earlier follow-up failure is historical.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supStage === "local-write-complete") {
            card.sendStatus.setAttribute("data-acp-send-state", "delivered");
            card.sendStatus.textContent = supLabel + " delivered to local transport; provider receipt unconfirmed. Earlier follow-up failure is historical.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          if (supStage === "adapter-invoked" || supStage === "recorded") {
            if ((detail && detail.status === "failed") || (card.data && card.data.status === "failed")) {
              card.sendStatus.setAttribute("data-acp-send-state", "failed");
              card.sendStatus.textContent = "Follow-up failed: child session terminated.";
              card.lastSentMessageId = null;
              card.lastSentAt = null;
              return;
            }
            card.sendStatus.setAttribute("data-acp-send-state", "sending");
            card.sendStatus.textContent = (supLabel === "Follow-up" ? "Sending follow-up…" : supLabel + " sending…") +
              " Earlier follow-up failure is historical.";
            card.lastSentMessageId = null;
            card.lastSentAt = null;
            return;
          }
          card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
          card.sendStatus.textContent = supLabel + " delivery unconfirmed; earlier follow-up failure is historical.";
          card.lastSentMessageId = null;
          card.lastSentAt = null;
          return;
        }
      }
      var confirmed = !["uncertain", "invoked-unconfirmed", "local-write-unconfirmed"].includes(targetItem.delivery) &&
        (recStatus === "delivered" || recStatus === "reply" || recStatus === "replied" ||
        recStatus === "completed" || targetItem.replyMessageId ||
        ["local-write-complete", "delivered", "response-observed", "complete"].includes(targetItem.delivery));
      if (recStatus === "interrupted-not-dispatched") {
        card.sendStatus.setAttribute("data-acp-send-state", "failed");
        card.sendStatus.textContent = followLabel + " interrupted before dispatch: " + (reason || "not dispatched");
        return;
      }
      if (recStatus === "interrupted-uncertain") {
        card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
        card.sendStatus.textContent = followLabel + " interrupted; delivery uncertain: " + (reason || "status unknown");
        return;
      }
      if (targetItem.delivery === "uncertain" || targetItem.delivery === "invoked-unconfirmed" ||
          targetItem.delivery === "local-write-unconfirmed") {
        card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
        card.sendStatus.textContent = followLabel + " delivery uncertain" + (reason ? ": " + reason : ".");
        return;
      }
      if (recStatus === "failed" || targetItem.error) {
        card.sendStatus.setAttribute("data-acp-send-state", "failed");
        card.sendStatus.textContent = targetItem.delivery === "response-observed"
          ? followLabel + ": agent response observed; a later operation failed" + (reason ? ": " + reason : ".")
          : followLabel + " failed: " + (reason || "host rejected follow-up");
        return;
      }
      if (recStatus === "reply" || recStatus === "replied" || recStatus === "completed" || targetItem.replyMessageId) {
        card.sendStatus.setAttribute("data-acp-send-state", "reply");
        card.sendStatus.textContent = followLabel === "Follow-up" ? "Agent reply received." : followLabel + " reply received.";
        return;
      }
      if (recStatus === "queued") {
        card.sendStatus.setAttribute("data-acp-send-state", "queued");
        card.sendStatus.textContent = followLabel + " queued; not sent to the provider yet. It sends once the session is free and its authorization still holds.";
        return;
      }
      if (recStatus === "left-queue") {
        card.sendStatus.setAttribute("data-acp-send-state", "pending");
        card.sendStatus.textContent = followLabel + " left the send queue; checking delivery…";
        return;
      }
      if (recStatus === "held") {
        card.sendStatus.setAttribute("data-acp-send-state", "pending");
        card.sendStatus.textContent = followLabel + " held; not sent to the provider" + (reason ? ": " + reason : ".");
        return;
      }
      if (recStatus === "sending") {
        card.sendStatus.setAttribute("data-acp-send-state", "sending");
        card.sendStatus.textContent = followLabel === "Follow-up" ? "Sending follow-up…" : followLabel + " sending…";
        return;
      }
      if (recStatus === "delivered" || recStatus === "sent" || recStatus === "local-write-complete") {
        card.sendStatus.setAttribute("data-acp-send-state", "delivered");
        card.sendStatus.textContent = targetItem.delivery === "response-observed" ? "Agent response observed."
          : ["delivered", "complete"].includes(targetItem.delivery) ? followLabel + " settled; provider receipt not independently confirmed."
          : followLabel + " delivered to local transport; provider receipt unconfirmed.";
      }
    }

    var currentSendState = card.sendStatus.getAttribute("data-acp-send-state");
    if (!currentSendState || (currentSendState !== "delivered" && currentSendState !== "queued" && currentSendState !== "pending" && currentSendState !== "sending" && currentSendState !== "uncertain")) {
      return;
    }

    if ((detail && detail.status === "failed") || (card.data && card.data.status === "failed")) {
      card.sendStatus.setAttribute("data-acp-send-state", "failed");
      card.sendStatus.textContent = "Follow-up failed: child session terminated.";
      return;
    }

    if (!card.lastSentMessageId) {
      return;
    }

    var messages = followUpConversationMessages(card, detail);
    var promptIdx = messages.findIndex(function (m) { return m && m.messageId === card.lastSentMessageId; });
    if (promptIdx === -1) {
      // A read made after the receipt no longer lists the message as waiting.
      if (currentSendState === "queued" && !targetItem && detail && detail.followUps &&
          detail.followUps.recoveryPending !== true && !detail.followUps.journalError &&
          detail.readSequence > card.receiptSequence) {
        card.sendStatus.setAttribute("data-acp-send-state", "pending");
        card.sendStatus.textContent = followLabel + " left the send queue; checking delivery…";
      }
      return;
    }

    var subsequent = messages.slice(promptIdx + 1);
    var activity = Array.isArray(detail && detail.activity) ? detail.activity : [];
    var promptActivity = activity.filter(function (event) { return event && event.messageId === card.lastSentMessageId; }).at(-1);
    var steeredTargetId = promptActivity && promptActivity.stage === "steered" &&
      typeof promptActivity.steeredTurnMessageId === "string" && promptActivity.steeredTurnMessageId !== card.lastSentMessageId
      ? promptActivity.steeredTurnMessageId : null;
    var effectiveActivity = steeredTargetId
      ? activity.filter(function (event) { return event && event.messageId === steeredTargetId; }).at(-1)
      : promptActivity;
    var responseProven = effectiveActivity && ["response-observed", "complete"].includes(effectiveActivity.stage);
    var hasReply = false;
    for (var j = 0; j < subsequent.length; j++) {
      var msg = subsequent[j];
      if (msg && msg.actor !== "agent") {
        // A shared turn can include steering. Its one reply cannot be
        // attributed to a particular prompt without an explicit link.
        responseProven = false;
      }
      if (msg && msg.actor === "agent") {
        if (msg.replyToMessageId === card.lastSentMessageId || msg.parentMessageId === card.lastSentMessageId ||
            (steeredTargetId && (msg.replyToMessageId === steeredTargetId || msg.parentMessageId === steeredTargetId)) ||
            responseProven) {
          hasReply = true;
          break;
        }
      }
    }

    if (hasReply) {
      card.sendStatus.setAttribute("data-acp-send-state", "reply");
      card.sendStatus.textContent = followLabel === "Follow-up" ? "Agent reply received." : followLabel + " reply received.";
      card.lastSentMessageId = null;
      card.lastSentAt = null;
    } else if (!targetItem && (currentSendState === "queued" || currentSendState === "sending" || currentSendState === "pending")) {
      // The queue row is gone; the message's own call activity still speaks.
      if (effectiveActivity && ["local-write-complete", "response-observed", "complete"].includes(effectiveActivity.stage)) {
        card.sendStatus.setAttribute("data-acp-send-state", "delivered");
        card.sendStatus.textContent = effectiveActivity.stage === "local-write-complete"
          ? followLabel + " delivered to local transport; provider receipt unconfirmed."
          : "Agent response observed.";
      } else if (effectiveActivity && effectiveActivity.stage === "adapter-invoked" && currentSendState === "queued") {
        card.sendStatus.setAttribute("data-acp-send-state", "sending");
        card.sendStatus.textContent = "Sending follow-up…";
      }
    }
  }
  // The activity panel can skip the explicit current-checkout confirmation only
  // when the host reports an active grant that records this exact tuple as a
  // current-checkout target. Unknown, missing, revoked or stale reads keep the
  // explicit confirmation; the host still refuses a stale one-click send with
  // direct_branch_ack_required.
  function grantCoversEffort(agent, effortId) {
    return !!agent && (agent.effortId === effortId ||
      (Array.isArray(agent.allowedReasoningEfforts) && agent.allowedReasoningEfforts.includes(effortId)));
  }
  function grantConfirmsCurrentCheckout(state, card) {
    if (!state || state.grantState !== "active" || !Array.isArray(state.grantAgents)) return false;
    var item = card && card.data;
    if (!item || item.targetMode !== "current-branch") return false;
    var modelId = item.modelId || (card.detail && card.detail.modelId);
    var effortId = item.effortId || (card.detail && card.detail.effortId);
    if (typeof modelId !== "string" || typeof effortId !== "string") return false;
    var checkoutPath = typeof item.target === "string" ? item.target :
      card.detail && typeof card.detail.target === "string" ? card.detail.target : null;
    return state.grantAgents.some(function (agent) {
      return agent.kind === item.agentKind && agent.modelId === modelId &&
        grantCoversEffort(agent, effortId) && agent.targetMode === "current-branch" &&
        // The grant must name the same checkout as the saved child; an omitted
        // path keeps the older tuple-only evidence.
        (typeof agent.projectRoot !== "string" || typeof checkoutPath !== "string" ||
          agent.projectRoot === checkoutPath);
    });
  }
  function refreshGrantAgents(state) {
    var host = bridge();
    if (!state || !active(state)) return;
    if (!host || typeof host.getGrantStatus !== "function") {
      state.grantState = "unknown";
      state.grantAgents = null;
      return;
    }
    if (state.grantPending) return;
    state.grantPending = true;
    Promise.resolve().then(function () { return host.getGrantStatus({ conversationId: state.taskId }); })
      .then(function (value) {
        if (!active(state)) return;
        var activeGrant = value && value.state === "active" && Array.isArray(value.agents);
        state.grantState = activeGrant ? "active" : value && value.state === "none" ? "none" : "unknown";
        state.grantAgents = activeGrant ? value.agents.filter(function (agent) {
          return agent && typeof agent.kind === "string" && typeof agent.modelId === "string" &&
            typeof agent.effortId === "string" &&
            ["read-only", "isolated-worktree", "current-branch"].includes(agent.targetMode);
        }) : [];
        state.grantAt = Date.now();
      }, function () {
        if (!active(state)) return;
        state.grantState = "unknown";
        state.grantAgents = null;
      }).finally(function () {
        if (!active(state)) return;
        state.grantPending = false;
        state.cards.forEach(function (card) { refreshChildActions(state, card); });
      });
  }

  function resetWorkflowReadiness(card) {
    card.workflowReadinessGeneration = (card.workflowReadinessGeneration || 0) + 1;
    card.workflowReadinessKey = "";
    card.workflowReadinessPending = false;
    card.workflowReadiness = { send: null, resume: null };
    card.resumeReadiness = null;
    card.sendReadiness = null;
    card.resume.removeAttribute("data-acp-readiness");
    card.resume.removeAttribute("title");
    card.send.removeAttribute("data-acp-readiness");
  }
  // Host readiness is verified only for a card that the owner opened or
  // revealed. Renders, polls, group and turn changes never request it.
  function readOpenedCard(state, card, options) {
    var liveAtOpen = liveActivityCard(state, card);
    var failureEpoch = state.snapshotFailureEpoch, acpEpoch = state.acpEpoch;
    return readChild(state, card, options).then(function () {
      if (!liveAtOpen || state.snapshotFailureEpoch !== failureEpoch || state.acpEpoch !== acpEpoch ||
          !active(state) || state.cards.get(card.data.childId) !== card || !card.element.isConnected || !card.element.open) return;
      refreshChildActions(state, card, false, true);
    });
  }
  function resumeEvidenceWorktreeSig(item) {
    if (!item || typeof item !== "object") return undefined;
    if (item.worktree === null) return null;
    if (!item.worktree || typeof item.worktree !== "object") return undefined;
    return [item.worktree.lifecycleState ?? null, item.worktree.path ?? null];
  }
  function resumeEvidenceRevision(item) {
    if (!item || typeof item !== "object") return "";
    var activity = item.lastActivity || {};
    var binding = item.binding && typeof item.binding === "object" ? item.binding : null;
    var durableOutput = item.durableOutput && typeof item.durableOutput === "object" ? item.durableOutput : null;
    // resumeRowExplainedByDetail reads the activity state by its position here.
    return JSON.stringify([
      item.status ?? null,
      item.activityState ?? null,
      activity.messageId ?? null,
      activity.stage ?? null,
      item.totalMessages ?? null,
      (item.historyHead ? (item.historyHead.seq ?? null) : null),
      item.automaticResume || null,
      item.automaticResume && item.automaticResume.followUp ? [item.automaticResume.followUp.phase ?? null, item.automaticResume.followUp.delivery ?? null] : null,
      item.accessMode ?? null,
      item.targetMode ?? null,
      item.modelId ?? null,
      item.effortId ?? null,
      item.currentEffortId ?? null,
      item.effortCounts ?? null,
      item.effortCountsLowerBound === true,
      item.hasSessionBinding !== false,
      binding && binding.sessionId ? binding.sessionId : null,
      item.providerSessionId ?? null,
      item.recoveryPending === true,
      item.recoveryFence || null,
      item.outputReconciliation || null,
      durableOutput ? [durableOutput.invalidated === true, durableOutput.invalidationUnverified === true] : null,
      item.worktreeVerification ?? null,
      resumeEvidenceWorktreeSig(item),
      item.resumeUnavailable === true,
      item.resumeUnavailableReason ?? null,
      item.retainedFailedResumeEligible === true,
      item.reconciliationRequired === true,
      item.resumed === true,
      Array.isArray(item.resumeTurnIds) ? item.resumeTurnIds : null,
      item.resumedFromChildId ?? null,
      item.resumeSuccessorConsumesSource !== false,
      item.runtimeRevision ?? null,
      item.catalogRevision ?? null,
      item.recoveryDecision && item.recoveryDecision.schema === 1
        ? [
            item.recoveryDecision.recoveryClass ?? null,
            Boolean(item.recoveryDecision.proof && item.recoveryDecision.proof.cleanupProven),
            Boolean(item.recoveryDecision.actions && item.recoveryDecision.actions.resume && item.recoveryDecision.actions.resume.allowed),
            Boolean(item.recoveryDecision.actions && item.recoveryDecision.actions.closeForReplacement && item.recoveryDecision.actions.closeForReplacement.allowed),
            Boolean(item.recoveryDecision.actions && item.recoveryDecision.actions.cancelOrCloseFence && item.recoveryDecision.actions.cancelOrCloseFence.allowed),
            Boolean(item.recoveryDecision.actions && item.recoveryDecision.actions.followUpNudge && item.recoveryDecision.actions.followUpNudge.allowed),
          ]
        : null,
    ]);
  }
  function resumeDetailEvidenceSignature(detail) {
    if (!detail || typeof detail !== "object") return "";
    return JSON.stringify([
      detail.childId ?? null,
      resumeEvidenceRevision(detail),
      detail.reconciliationReason ?? null,
    ]);
  }
  function resumeDetailRevision(item) {
    return resumeEvidenceRevision(item);
  }
  // A check can itself settle a session, so the list that follows shows a new
  // status. That row still matches the check when every changed field holds the
  // value the exact read returned. List rows omit some detail-only evidence
  // (the binding, for one); an omitted field stays unchanged and proves nothing.
  function resumeRowExplainedByDetail(row, previousRevision, detail) {
    if (!row || !detail || !previousRevision || row.childId !== detail.childId ||
        row.parentTaskId !== detail.parentTaskId || row.status !== detail.status) return false;
    var rowSession = row.binding && row.binding.sessionId;
    if (rowSession && rowSession !== (detail.binding && detail.binding.sessionId)) return false;
    var before = JSON.parse(previousRevision);
    var exact = JSON.parse(resumeEvidenceRevision(detail));
    // Only the list derives an activity state; accept the one its status implies.
    var settledActivity = ["succeeded", "failed", "cancelled"].includes(row.status) ? "closed" :
      row.status === "reconciliation-required" ? "unavailable" : null;
    return JSON.parse(resumeEvidenceRevision(row)).every(function (value, index) {
      var current = JSON.stringify(value);
      return current === JSON.stringify(before[index]) || current === JSON.stringify(exact[index]) ||
        (index === 1 && exact[index] === null && settledActivity !== null && value === settledActivity);
    });
  }
  // True when the host list reported new resume evidence for this row after its
  // last live read began. List revisions are compared with each other, because a
  // detail read can add resume history to the row it was read for.
  function resumeRowChangedSinceRead(card) {
    return card.loadedListResumeRevision !== undefined &&
      card.loadedListResumeRevision !== card.listResumeRevision;
  }
  function resumeStateForCard(state, card, options) {
    options = options || {};
    var host = bridge();
    var acpOff = !taskAcpOn(state.taskId);
    var checkingLive = !acpOff && state.storedOnly === true;
    var liveCard = liveActivityCard(state, card);
    var hasDetailMatch = !!(card.detail && card.detail.childId === card.data.childId);
    var detailRevMatches = card.loadedResumeRevision === undefined ||
      card.loadedResumeRevision === resumeDetailRevision(card.data) ||
      (hasDetailMatch && resumeEvidenceRevision(card.data) === resumeEvidenceRevision(card.detail));
    var hasLiveDetail = !card.detailStale && hasDetailMatch &&
      card.detailStoredOnly !== true && detailRevMatches;
    var liveDetail = hasLiveDetail ? card.detail : null;
    var automatic = !acpOff && !state.storedOnly &&
      (liveDetail ? liveDetail.automaticResume : card.data.automaticResume);
    var automaticFollowUp = automatic?.kind === "empty-result-follow-up";
    var automaticPending = !!(automatic && ["preparing", "waiting", "attempting"].includes(automatic.status));
    var recovering = automaticPending && !automaticFollowUp;
    // The list is a snapshot and may still say starting after an exact child
    // read has observed the session running. A terminal or reconciliation
    // status in either source remains a hard stop.
    var running = !!(liveDetail && liveDetail.status === "running" &&
      (card.data.status === "starting" || card.data.status === "running"));
    var reopenable = !!(liveDetail &&
      ["succeeded", "failed", "cancelled"].includes(liveDetail.status) &&
      ["succeeded", "failed", "cancelled"].includes(card.data.status));
    var recoveryDecision = (liveDetail && liveDetail.recoveryDecision && liveDetail.recoveryDecision.schema === 1)
      ? liveDetail.recoveryDecision
      : (card.data && card.data.recoveryDecision && card.data.recoveryDecision.schema === 1 ? card.data.recoveryDecision : null);
    var rdActions = recoveryDecision && recoveryDecision.actions ? recoveryDecision.actions : null;
    var resumeDecision = rdActions ? rdActions.resume : null;
    var cancelDecision = rdActions ? rdActions.cancelOrCloseFence : null;
    var closeDecision = rdActions ? rdActions.closeForReplacement : null;
    var followUpDecision = rdActions ? rdActions.followUpNudge : null;
    var replayDecision = rdActions ? rdActions.linkedReplacementReplay : null;
    var newPromptDecision = rdActions ? rdActions.linkedReplacementNewPrompt : null;
    var cancellable = recovering || !!(liveDetail &&
      ((card.data.status === "starting" || card.data.status === "running") &&
        (liveDetail.status === "starting" || liveDetail.status === "running") ||
        (cancelDecision && cancelDecision.allowed === true)));
    // Session resume mirrors reopenable: both sources must agree on a closed
    // terminal status with a fresh exact read, and the stored read
    // must carry a bound ACP session id. Host policy (Milestones 2–3) still
    // owns capability/cleanup proof; the card only gates on what it can see.
    var resumable = !!(liveDetail &&
      ["succeeded", "failed", "cancelled"].includes(liveDetail.status) &&
      ["succeeded", "failed", "cancelled"].includes(card.data.status));
    var hasBinding = !!(liveDetail && liveDetail.binding &&
      typeof liveDetail.binding.sessionId === "string" && liveDetail.binding.sessionId.trim());
    var hasLiveProviderSessionId = !!(liveDetail && typeof liveDetail.providerSessionId === "string" &&
      liveDetail.providerSessionId.trim());
    var hasBindingCandidate = liveDetail
      ? (hasBinding || hasLiveProviderSessionId) && liveDetail.hasSessionBinding !== false
      : sessionBindingEvidence(card.data, null) !== "none";
    var recoveryHeld = !!(liveDetail && (liveDetail.recoveryFence || liveDetail.outputReconciliation ||
      liveDetail.durableOutput && (liveDetail.durableOutput.invalidated === true ||
        liveDetail.durableOutput.invalidationUnverified === true)));
    // The quick list can still show the saved running state after a restart,
    // while an exact read identifies that session as needing reconciliation.
    // Let Resume ask the host to check the trusted process scope; the host
    // remains responsible for proving cleanup and refusing other holds.
    var scopeRecovery = !!(liveDetail &&
      (card.data.status === "reconciliation-required" || card.data.recoveryPending === true &&
        ["starting", "running"].includes(card.data.status)) && liveDetail.status === "reconciliation-required" &&
      liveDetail.accessMode === "trusted-full-host" &&
      (liveDetail.targetMode !== "isolated-worktree" || liveDetail.worktreeVerification === "verified") &&
      (!liveDetail.recoveryFence || liveDetail.recoveryFence.reason === "TRUSTED_HOST_SCOPE_CLEANUP") &&
      !liveDetail.outputReconciliation && !(liveDetail.durableOutput &&
        (liveDetail.durableOutput.invalidated === true || liveDetail.durableOutput.invalidationUnverified === true)));
    var resumedSuccessor = resumedSuccessorFor(state, card.data);
    var alreadyResumed = resumedSuccessor !== null;
    // Isolated writers need their retained worktree; do not trust cached or
    // stale detail when list summary says unavailable or detail is not live.
    var targetMode = card.data.targetMode;
    var dataWorktree = card.data.worktree && typeof card.data.worktree === "object" ? card.data.worktree : null;
    var liveWorktree = liveDetail && liveDetail.worktree && typeof liveDetail.worktree === "object" ? liveDetail.worktree : null;
    var dataWorktreeGone = card.data.worktreeVerification === "unavailable" || card.data.worktree === null ||
      !!(dataWorktree && dataWorktree.lifecycleState !== "active");
    var summaryWorktreeActive = !dataWorktreeGone &&
      (!!(dataWorktree && dataWorktree.lifecycleState === "active") || card.data.worktreeVerification === "verified");
    var detailWorktreeActive = !dataWorktreeGone &&
      !!(liveDetail && liveDetail.worktreeVerification !== "unavailable" &&
        liveWorktree && liveWorktree.lifecycleState === "active");
    var reconstructionAvailable = liveDetail && liveDetail.workspaceReconstructionAvailable === true &&
      resumeDecision && resumeDecision.allowed === true;
    var worktreeGone = (targetMode !== "read-only" && targetMode !== "isolated-worktree" && targetMode !== "current-branch") ||
      (targetMode === "isolated-worktree" && !reconstructionAvailable &&
        (liveDetail ? !detailWorktreeActive : !summaryWorktreeActive));
    var exactConfig = running ? childConfig(card) : reopenable ? currentChildConfig(card) : null;
    var modelUnavailable = currentChildModelUnavailable(card);
    var isWorking = running && isWorkingSession(card, state);
    var canSteer = sessionSupportsSteering(host, card);
    var canQueue = sessionSupportsQueueing(host, card);
    var workingBlocked = isWorking && !canSteer && !canQueue;
    var summaryResumeUnavailable = card.data.resumeUnavailable === true;
    var detailResumeUnavailable = !!(liveDetail && liveDetail.resumeUnavailable === true);
    var resumeUnavailable = summaryResumeUnavailable || detailResumeUnavailable;
    var resumeUnavailableReason = detailResumeUnavailable
      ? liveDetail.resumeUnavailableReason
      : (summaryResumeUnavailable ? card.data.resumeUnavailableReason : null);
    var agents = host && Array.isArray(host.agents) ? host.agents : [];
    var agentMeta = agents.find(function (entry) { return entry && entry.kind === card.data.agentKind; });
    var adapterResumeUnsupported = !!(agentMeta && (agentMeta.supportsResume === false ||
      (agentMeta.capabilities && (agentMeta.capabilities.resume === false ||
        agentMeta.capabilities.resumeSession === false))));
    var readState = card.readStatus && card.readStatus.getAttribute("data-acp-read-state");
    var cancelSendState = card.cancelResult && card.cancelResult.getAttribute("data-acp-send-state");
    var resumeSendState = card.resumeResult && card.resumeResult.getAttribute("data-acp-send-state");
    var activeStatus = running ||
      !!(liveDetail && (liveDetail.status === "starting" || liveDetail.status === "running")) ||
      ((card.data.status === "starting" || card.data.status === "running") &&
        !(liveDetail && liveDetail.status === "reconciliation-required" && card.data.recoveryPending === true));
    var sessionBusy = !!(card.sending || card.reading || recovering || card.cancelling ||
      card.data.status === "cancelling" || !!(liveDetail && liveDetail.status === "cancelling") ||
      cancelSendState === "sending" || cancelSendState === "pending" ||
      activeStatus || isWorking);
    var sharedResumeReady = liveCard && !acpOff && !checkingLive &&
      (options.ignoreResuming ? true : !card.resuming) &&
      !card.resumeUnconfirmed &&
      !card.closingFailedTurn &&
      !card.pendingUncertainDraft &&
      !sessionBusy &&
      !(resumeSendState === "delivered" && activeStatus) &&
      !(readState === "failed" || readState === "stale") &&
      !worktreeGone && !alreadyResumed && !modelUnavailable &&
      !adapterResumeUnsupported &&
      !!(host && typeof host.send === "function");
    var canResume = sharedResumeReady && (resumable && !recoveryHeld || scopeRecovery) && hasBinding && !resumeUnavailable;
    var manualReasonAllowed = !resumeUnavailable || resumeUnavailableReason === "reconciliation-required";
    var canManualResume = sharedResumeReady && targetMode === "isolated-worktree" &&
      hasBindingCandidate && manualReasonAllowed &&
      resumeUnavailableReason !== "worktree-not-reconciled" &&
      card.data.resumeUnavailableReason !== "worktree-not-reconciled";
    if (resumeDecision) {
      if (resumeDecision.allowed !== true) {
        canResume = false;
        canManualResume = false;
      } else {
        var useManualPath = resumeDecision.manualOnly === true ||
          card.data.status === "reconciliation-required" ||
          (liveDetail && liveDetail.status === "reconciliation-required");
        canResume = !useManualPath && Boolean(sharedResumeReady && hasBinding);
        canManualResume = useManualPath && Boolean(sharedResumeReady && hasBindingCandidate);
      }
    }
    var effectiveCanResume = canResume || canManualResume;
    var hasRepSuccessor = replacementSuccessorFor(state, card.data) !== null;
    var showCloseForReplacement = !!(card.closingFailedTurn ||
      (liveDetail && closeDecision && closeDecision.allowed === true && !alreadyResumed && !hasRepSuccessor));
    var canCloseForReplacement = !!(liveCard && !acpOff && !checkingLive && liveDetail &&
      !card.detailStoredOnly && !card.closingFailedTurn && !card.sending && !card.cancelling &&
      !card.resuming && !recovering && closeDecision && closeDecision.allowed === true &&
      !alreadyResumed && !hasRepSuccessor && host && typeof host.closeFailedTurn === "function");
    var closeFenceMode = cancelDecision && cancelDecision.allowed === true
      ? (cancelDecision.mode || "cancel")
      : (recovering ? "stop-recovery" : "cancel");
    var closeFenceLabel = cancelDecision && cancelDecision.allowed === true && cancelDecision.label
      ? cancelDecision.label
      : (recovering ? "Stop recovery" : "Cancel child task");
    var followUpBlockedByDecision = !!(running && followUpDecision && followUpDecision.allowed === false);
    var liveIdleNudgeActive = !!(running && recoveryDecision && recoveryDecision.recoveryClass === "live-idle-nudge" &&
      followUpDecision && followUpDecision.allowed === true && followUpDecision.mode === "nudge");
    return {
      host: host, acpOff: acpOff, checkingLive: checkingLive, liveCard: liveCard,
      hasLiveDetail: hasLiveDetail, liveDetail: liveDetail, automatic: automatic, recovering: recovering,
      automaticFollowUp: automaticFollowUp, automaticPending: automaticPending,
      running: running, reopenable: reopenable, cancellable: cancellable, resumable: resumable,
      hasBinding: hasBinding, hasBindingCandidate: hasBindingCandidate,
      hasLiveProviderSessionId: hasLiveProviderSessionId,
      recoveryHeld: recoveryHeld, scopeRecovery: scopeRecovery,
      resumedSuccessor: resumedSuccessor, alreadyResumed: alreadyResumed,
      targetMode: targetMode, dataWorktreeGone: dataWorktreeGone, worktreeGone: worktreeGone,
      exactConfig: exactConfig, modelUnavailable: modelUnavailable,
      isWorking: isWorking, canSteer: canSteer, canQueue: canQueue, workingBlocked: workingBlocked,
      resumeUnavailable: resumeUnavailable, resumeUnavailableReason: resumeUnavailableReason,
      adapterResumeUnsupported: adapterResumeUnsupported,
      readState: readState, cancelSendState: cancelSendState, resumeSendState: resumeSendState,
      activeStatus: activeStatus, sessionBusy: sessionBusy,
      canResume: canResume, canManualResume: canManualResume, effectiveCanResume: effectiveCanResume,
      recoveryDecision: recoveryDecision, resumeDecision: resumeDecision, cancelDecision: cancelDecision,
      closeDecision: closeDecision, followUpDecision: followUpDecision,
      replayDecision: replayDecision, newPromptDecision: newPromptDecision,
      showCloseForReplacement: showCloseForReplacement, canCloseForReplacement: canCloseForReplacement,
      closeFenceMode: closeFenceMode, closeFenceLabel: closeFenceLabel,
      followUpBlockedByDecision: followUpBlockedByDecision, liveIdleNudgeActive: liveIdleNudgeActive,
    };
  }
  function refreshSessionCleanup(state, card) {
    if (!card.cleanupActions) return;
    var receipt = card.cleanupReply || card.data.cleanupReconciliation;
    var abandoned = receipt?.disposition === "abandoned";
    var confirmed = receipt?.transport === "confirmed";
    var historical = ["reconciliation-required", "failed"].includes(card.data.status) ||
      card.detail?.status === "reconciliation-required";
    var available = historical && !state.storedOnly && card.data.canReconcileSession === true &&
      typeof bridge()?.reconcileSession === "function";
    card.cleanupActions.hidden = !historical && !receipt;
    card.cleanupRecheck.disabled = !available || card.cleanupPending === true;
    card.cleanupAbandon.disabled = !available || card.cleanupPending || !card.data.cleanupHistoryHead;
    card.cleanupAbandon.hidden = abandoned || !historical;
    card.cleanupRecheck.hidden = !historical;
    var cleanup = confirmed ? "Transport cleanup confirmed." : "Transport cleanup unconfirmed.";
    var disposition = abandoned ? "Abandonment acknowledged. " : "";
    setText(card.cleanupStatus, disposition + cleanup);
    setText(card.cleanupHelp, historical && !available
      ? (state.storedOnly ? "Enable ACP in this chat to recheck cleanup or acknowledge abandonment."
        : "Cleanup actions are available when this session is historical and the host can check its ownership.")
      : "Delivery and write effects may still be unknown.");
    setText(card.cleanupFeedbackNode, card.cleanupFeedback || "");
  }
  async function reconcileActivitySession(event, state, card, disposition) {
    if (event.isTrusted !== true || !active(state)) return;
    refreshSessionCleanup(state, card);
    var button = disposition === "abandon" ? card.cleanupAbandon : card.cleanupRecheck;
    if (button.hidden || button.disabled) return;
    var childId = card.data.childId, host = bridge();
    card.cleanupPending = true;
    card.cleanupFeedback = disposition === "abandon" ? "Waiting for confirmation…" : "Rechecking transport cleanup…";
    refreshSessionCleanup(state, card);
    try {
      var result = await host.reconcileSession({ conversationId: state.taskId, childId: childId, disposition: disposition,
        ...(disposition === "abandon" ? { expectedHistoryHead: card.data.cleanupHistoryHead } : {}) });
      if (!active(state) || state.cards.get(childId) !== card) return;
      if (result?.code === "owner_declined") {
        card.cleanupFeedback = "";
      } else if (result?.childId === childId && result.cleanupReconciliation) {
        card.cleanupReply = result.cleanupReconciliation;
        card.cleanupFeedback = disposition === "recheck" && result.cleanupReconciliation.transport === "unconfirmed"
          ? (card.data.accessMode === "trusted-full-host"
            ? "This check cannot verify transport cleanup for a trusted host session."
            : "Checked. No exact transport cleanup proof was available.")
          : "";
        load(state, true);
      } else {
        card.cleanupFeedback = result?.error || "Cleanup check unconfirmed. Refresh activity before trying again.";
      }
    } catch (_) {
      card.cleanupFeedback = "Cleanup request unconfirmed. Refresh activity before trying again.";
    } finally {
      card.cleanupPending = false;
      if (active(state) && state.cards.get(childId) === card) refreshSessionCleanup(state, card);
    }
  }
  function refreshChildActions(state, card, forBatch, readinessNow) {
    refreshSessionCleanup(state, card);
    var rs = resumeStateForCard(state, card);
    var host = rs.host;
    var acpOff = rs.acpOff;
    var checkingLive = rs.checkingLive;
    var liveCard = rs.liveCard;
    var liveDetail = rs.liveDetail;
    var automatic = rs.automatic;
    var recovering = rs.recovering;
    card.autoResumeStatus.hidden = !automatic;
    if (automatic) {
      var attempts = Number.isSafeInteger(automatic.attempts) ? automatic.attempts : 0;
      var total = Number.isSafeInteger(automatic.maxAttempts) ? automatic.maxAttempts : 5;
      card.autoResumeStatus.setAttribute("data-acp-send-state", rs.automaticPending ? "sending" :
        automatic.status === "recovered" ? "delivered" : automatic.status === "cancelled" ? "pending" : "failed");
      if (rs.automaticFollowUp) {
        var seconds = Math.max(0, Math.ceil((timeValue(automatic.nextAttemptAt) - Date.now()) / 1000));
        var fuInfo = automaticFollowUpState({ automaticResume: automatic });
        if (automatic.status === "waiting") {
          card.autoResumeStatus.textContent = "Empty reply. Automatic follow-up " + Math.min(attempts + 1, total) + " of " + total +
            (seconds ? " in " + seconds + "s." : " is due.");
        } else if (automatic.status === "attempting") {
          if (fuInfo && fuInfo.phase === "sent") card.autoResumeStatus.textContent = fuInfo.delivery === "observed" ? "Automatic follow-up " + attempts + " of " + total + " sent." : "Automatic follow-up " + attempts + " of " + total + " sent · delivery unconfirmed.";
          else if (fuInfo && fuInfo.phase === "working") {
            if (fuInfo.delivery === "observed") card.autoResumeStatus.textContent = "Agent working on follow-up (" + attempts + " of " + total + ").";
            else card.autoResumeStatus.textContent = "Session activity observed · delivery unconfirmed (automatic follow-up " + attempts + " of " + total + ").";
          } else if (fuInfo && fuInfo.phase === "preparing") card.autoResumeStatus.textContent = "Preparing automatic follow-up · delivery unconfirmed.";
          else if (fuInfo && fuInfo.phase === "completed") card.autoResumeStatus.textContent = "Automatic follow-up completed (attempt " + attempts + " of " + total + ").";
          else card.autoResumeStatus.textContent = "Preparing automatic follow-up · awaiting verified evidence · delivery unconfirmed.";
        } else if (automatic.status === "preparing") {
          card.autoResumeStatus.textContent = "Preparing automatic follow-up · delivery unconfirmed.";
        } else if (automatic.status === "recovered" || (fuInfo && fuInfo.phase === "completed")) {
          card.autoResumeStatus.textContent = "Automatic follow-up completed (attempt " + attempts + " of " + total + ").";
        } else if (automatic.status === "cancelled") {
          card.autoResumeStatus.textContent = "Automatic follow-up stopped. Session stays open.";
        } else if (automatic.status === "exhausted") {
          card.autoResumeStatus.textContent = "No reply after " + attempts + " automatic follow-ups.";
        } else {
          card.autoResumeStatus.textContent = "Automatic follow-up held. Check the session before sending.";
        }
      } else card.autoResumeStatus.textContent = automatic.status === "preparing" ? "Automatic resume: preparing recovery."
        : automatic.status === "waiting"
        ? "Automatic resume: waiting for attempt " + Math.min(attempts + 1, total) + " of " + total +
          (automatic.nextAttemptAt ? " at " + readableTime(automatic.nextAttemptAt) : "") + "."
        : automatic.status === "attempting" ? "Automatic resume: attempt " + attempts + " of " + total + " in progress."
        : automatic.status === "recovered" ? "Session reopened automatically. The previous failed message was not replayed."
        : automatic.status === "exhausted" ? "Automatic resume stopped after " + attempts + " attempts. Ask Codex to inspect the session."
        : automatic.status === "cancelled" ? "Automatic resume stopped."
        : automatic.reason === "host-descendants-unconfirmed" ? "Automatic resume is held: the host process group stopped, but detached descendants could not be verified."
        : "Automatic resume is held. Ask Codex to inspect the session before retrying or transferring work.";
    }
    var running = rs.running;
    var reopenable = rs.reopenable;
    var cancellable = rs.cancellable;
    var resumable = rs.resumable;
    var hasBinding = rs.hasBinding;
    var recoveryHeld = rs.recoveryHeld;
    var scopeRecovery = rs.scopeRecovery;
    var resumedSuccessor = rs.resumedSuccessor;
    var alreadyResumed = rs.alreadyResumed;
    var targetMode = rs.targetMode;
    var dataWorktreeGone = rs.dataWorktreeGone;
    var worktreeGone = rs.worktreeGone;
    // Owner direct-send is an explicit action on this child, independent of
    // the per-turn picker that grants Codex access for its next prompt.
    var exactConfig = rs.exactConfig;
    var modelUnavailable = rs.modelUnavailable;
    var isWorking = rs.isWorking;
    var canSteer = rs.canSteer;
    var canQueue = rs.canQueue;
    var workingBlocked = rs.workingBlocked;
    var resumeUnavailable = rs.resumeUnavailable;
    var resumeUnavailableReason = rs.resumeUnavailableReason;
    var readState = rs.readState;
    var cancelSendState = rs.cancelSendState;
    var activeStatus = rs.activeStatus;
    // A linked replacement keeps its explicit reopen contract, so the grant
    // confirmation applies only to a live follow-up.
    var grantConfirmsCheckout = !reopenable && card.data.targetMode === "current-branch" &&
      grantConfirmsCurrentCheckout(state, card);
    var controls = acpOff
      ? (!card.detailStale && card.detailStoredOnly ? card.liveInterruptControl : null)
      : (liveCard && !checkingLive && running ? liveDetail?.turnControls : null);
    var interrupting = card.interrupting || controls?.interrupting === true;
    var canInterrupt = controls?.interrupt === true && typeof controls.messageId === "string" &&
      typeof host?.interruptTurn === "function";
    card.interruptMessageId = canInterrupt ? controls.messageId : null;
    card.interrupt.hidden = !canInterrupt && !interrupting;
    card.interrupt.disabled = !canInterrupt || interrupting || card.cancelling || card.sending;
    card.interrupt.textContent = interrupting ? "Interrupting…" : "Interrupt turn";
    var canSend = liveCard && !interrupting && !acpOff && !checkingLive && !card.sending && !card.closingFailedTurn && !card.pendingUncertainDraft && !workingBlocked && !recovering && !rs.followUpBlockedByDecision && (running || reopenable) && exactConfig && card.draft.value.trim() &&
      (card.data.targetMode !== "current-branch" || card.ack.checked || grantConfirmsCheckout) &&
      host;
    var resumeForFollowUp = !running && !reopenable && rs.effectiveCanResume && !state.resumeBatch &&
      liveDetail && liveDetail.status === "reconciliation-required" &&
      rs.recoveryDecision && rs.recoveryDecision.recoveryClass === "bound-exceeded-partial-output" &&
      rs.resumeDecision && rs.resumeDecision.allowed === true &&
      rs.resumeDecision.reasonCode === "prompt-free-resume-ready";
    card.send.disabled = !(canSend && typeof host.send === "function" && (!isWorking || canQueue)) &&
      !(resumeForFollowUp && card.draft.value.trim());
    card.steer.hidden = !isWorking || !canSteer || acpOff;
    card.steer.disabled = card.steer.hidden || !canSend || card.draft.value.trim() === "/compact";
    var canResume = rs.canResume;
    // One-click manual retained reopen uses the same shared unconfirmed,
    // freshness, active/busy, worktree, and agent eligibility guards.
    var canManualResume = rs.canManualResume;
    var effectiveCanResume = rs.effectiveCanResume;
    card.resume.disabled = !effectiveCanResume || !!(state.resumeBatch && !forBatch);
    card.resume.textContent = card.resuming ? "Resuming…" : recovering ? "Recovering…" :
      alreadyResumed ? "Already resumed" :
      (rs.resumeDecision && rs.resumeDecision.label ? rs.resumeDecision.label :
        (canManualResume && !canResume ? "Try resume" : "Resume session"));
    card.draft.disabled = !resumeForFollowUp &&
      (acpOff || interrupting || (!running && !reopenable) || workingBlocked || rs.followUpBlockedByDecision);
    card.ack.disabled = acpOff || (!running && !reopenable) || workingBlocked || rs.followUpBlockedByDecision;
    card.refresh.disabled = card.reading === true;
    var stopAutomaticFollowUp = rs.automaticFollowUp && rs.automaticPending;
    card.cancel.disabled = !liveCard || acpOff || checkingLive || (!cancellable && !stopAutomaticFollowUp) || card.cancelling || interrupting || card.closingFailedTurn || !host || typeof host.cancel !== "function";
    card.cancel.hidden = !cancellable && !stopAutomaticFollowUp;
    card.cancel.textContent = stopAutomaticFollowUp ? "Stop automatic follow-up" : recovering ? "Stop recovery" : rs.closeFenceLabel;
    card.cancel.title = stopAutomaticFollowUp ? "Stop automatic attempts and keep the session open."
      : rs.cancelDecision && rs.cancelDecision.reason
      ? rs.cancelDecision.reason
      : (recovering ? "Stop automatic recovery without resuming." : "Cancel this child session.");
    if (card.closeForReplacement) {
      card.closeForReplacement.hidden = !rs.showCloseForReplacement;
      card.closeForReplacement.disabled = !rs.canCloseForReplacement;
      card.closeForReplacement.textContent = card.closingFailedTurn ? "Closing for replacement…" :
        (rs.closeDecision && rs.closeDecision.label ? rs.closeDecision.label : "Close for replacement");
      card.closeForReplacement.title = rs.closeDecision && rs.closeDecision.reason
        ? rs.closeDecision.reason
        : "Confirm verified cleanup and close this held session for linked replacement.";
    }
    if (!liveCard || acpOff) {
      if (card.workflowReadinessKey) resetWorkflowReadiness(card);
    } else if (host && typeof host.inspectWorkflowReadiness === "function" && card.data.childId) {
      var cardSessionStatus = [card.data.status || "", (card.detail && card.detail.status) || ""].join(":");
      var cardRecon = (card.detail && card.detail.reconciliationRequired) || card.data.reconciliationRequired ? "recon" : "";
      var cardBinding = (card.detail && card.detail.binding && card.detail.binding.sessionId) || "";
      var cardTargetMode = (card.detail && card.detail.targetMode) || card.data.targetMode || "";
      var cardAccessMode = (card.detail && card.detail.accessMode) || card.data.accessMode || "";
      var cardModelId = (card.detail && card.detail.modelId) || card.data.modelId || "";
      var cardEffortId = (card.detail && card.detail.effortId) || card.data.effortId || "";
      var cardResumeUnavail = (card.detail && card.detail.resumeUnavailable) || card.data.resumeUnavailable ? "unavail" : "";

      var activeGrant = typeof state.grantState === "string"
        ? { state: state.grantState, agents: state.grantAgents }
        : ((state.grant && Array.isArray(state.grant.agents))
          ? state.grant
          : (state.grantedAccess && Array.isArray(state.grantedAccess.agents) ? state.grantedAccess : (state.grant || state.grantedAccess)));
      var matchingGrants = activeGrant && Array.isArray(activeGrant.agents)
        ? activeGrant.agents.filter(function (a) {
          return a.kind === card.data.agentKind && a.modelId === cardModelId &&
            grantCoversEffort(a, cardEffortId) && (!cardTargetMode || a.targetMode === cardTargetMode);
        }) : [];
      var cardGrant = matchingGrants.find(function (a) { return a.effortId === cardEffortId; }) ||
        matchingGrants[0] || null;
      var grantSig = cardGrant
        ? [activeGrant.state || "active", cardGrant.effortId || "",
            Array.isArray(cardGrant.allowedReasoningEfforts) ? cardGrant.allowedReasoningEfforts.join(",") : "",
            cardGrant.targetMode, cardGrant.accessMode, cardGrant.workspace && cardGrant.workspace.path].join(":")
        : (activeGrant ? (activeGrant.state || "no-agent") : "no-grant");

      var cardReadinessKey = [
        state.taskId,
        card.data.childId,
        card.data.agentKind,
        cardModelId,
        cardEffortId,
        cardTargetMode,
        cardAccessMode,
        cardSessionStatus,
        cardRecon,
        cardBinding,
        cardResumeUnavail,
        // Host-observed state that can change readiness without changing the
        // selection: observation revision, runtime/catalog revisions, prompt
        // phase and termination.
        (card.data && card.data.observationRevision) ||
          (card.detail && card.detail.observationRevision) || "",
        card.data.runtimeRevision || "",
        card.data.catalogRevision || "",
        observedAdapterKey(bridge(), card.data.agentKind),
        card.data.phase || "",
        card.data.phaseTerminalCause || "",
        state.turnId || "",
        grantSig,
      ].join(":");

      if (card.workflowReadinessKey !== cardReadinessKey && !readinessNow) {
        // Passive renders invalidate outdated evidence without asking the host again.
        if (card.workflowReadinessKey) {
          resetWorkflowReadiness(card);
          card.resume.title = "Host readiness is not current. Open this session to check it again.";
        }
      } else if (card.workflowReadinessKey !== cardReadinessKey) {
        resetWorkflowReadiness(card);
        card.workflowReadinessKey = cardReadinessKey;
        card.workflowReadinessPending = true;
        var cardGen = card.workflowReadinessGeneration;
        var readinessFailureEpoch = state.snapshotFailureEpoch;
        var readinessAcpEpoch = state.acpEpoch;
        // A reopenable child's button starts a linked replacement, so its
        // readiness is the RESUME verdict. Captured here for the async callback.
        var reopenButton = reopenable;

        Promise.all([
          host.inspectWorkflowReadiness({
            conversationId: state.taskId,
            childId: card.data.childId,
            workflow: "send",
            agentKind: card.data.agentKind,
            modelId: cardModelId || null,
            effortId: cardEffortId || null,
            targetMode: cardTargetMode || null,
          }),
          host.inspectWorkflowReadiness({
            conversationId: state.taskId,
            childId: card.data.childId,
            resumeChildId: card.data.childId,
            workflow: "resume",
            agentKind: card.data.agentKind,
            modelId: cardModelId || null,
            effortId: cardEffortId || null,
            targetMode: cardTargetMode || null,
          }),
        ]).then(function (results) {
          if (!active(state) || state.cards.get(card.data.childId) !== card ||
              card.workflowReadinessGeneration !== cardGen || card.workflowReadinessKey !== cardReadinessKey) return;
          if (!liveActivityCard(state, card) || state.snapshotFailureEpoch !== readinessFailureEpoch ||
              state.acpEpoch !== readinessAcpEpoch || !taskAcpOn(state.taskId)) {
            resetWorkflowReadiness(card);
            return;
          }
          card.workflowReadinessPending = false;
          card.workflowReadiness = {
            send: results[0] && results[0].level ? results[0] : null,
            resume: results[1] && results[1].level ? results[1] : null,
          };
          card.resumeReadiness = card.workflowReadiness.resume;
          card.sendReadiness = card.workflowReadiness.send;
          if (card.workflowReadiness.resume) {
            card.resume.setAttribute("data-acp-readiness", card.workflowReadiness.resume.level);
            if (card.workflowReadiness.resume.reasons && card.workflowReadiness.resume.reasons.length) {
              card.resume.title = "Host readiness: " + card.workflowReadiness.resume.level + " (" + card.workflowReadiness.resume.reasons.join("; ") + ")";
            }
          } else {
            card.resume.removeAttribute("data-acp-readiness");
            card.resume.removeAttribute("title");
          }
          var sendButtonReadiness = reopenButton ? card.workflowReadiness.resume : card.workflowReadiness.send;
          if (sendButtonReadiness) {
            card.send.setAttribute("data-acp-readiness", sendButtonReadiness.level);
          } else {
            card.send.removeAttribute("data-acp-readiness");
          }
        }).catch(function () {
          if (active(state) && card.workflowReadinessGeneration === cardGen) resetWorkflowReadiness(card);
        });
      }
    }
    card.ackLabel.hidden = card.data.targetMode !== "current-branch";
    card.send.textContent = resumeForFollowUp ? "Resume to send follow-up"
      : reopenable ? "Start linked replacement child"
      : isWorking ? "Queue follow-up"
      : (rs.liveIdleNudgeActive ? "Send follow-up / nudge" : "Send follow-up to this child");
    card.draft.placeholder = reopenable ? "Describe the next work for a linked replacement session" :
      (rs.liveIdleNudgeActive ? "Write a follow-up / nudge for this still-open idle session" : "Write a follow-up to this child session");
    if (card.startReplacement && !card.startReplacement.hidden) {
      // A reconciliation-required child is not reopenable yet, but the host
      // can still attempt to retire its exact transport. Its saved selection
      // is checked against the current catalog before the action is offered.
      var replacementConfig = exactConfig || (card.data.status === "reconciliation-required"
        ? currentChildConfig(card) : null);
      var replacementAvailabilityRequired = host && typeof host.inspectLinkedReplacement === "function";
      var replacementAvailability = card.replacementAvailability;
      var replacementAvailabilityPending = card.replacementAvailabilityPending === true;
      var startReason = null;
      if (!host || typeof host.startLinkedReplacement !== "function") startReason =
        "This host cannot start a linked replacement.";
      else if (acpOff) startReason = "Enable ACP before starting a linked replacement.";
      else if (!liveCard) startReason = "Refresh the session list before starting a linked replacement.";
      else if (checkingLive) startReason = "Check live session status before starting a linked replacement.";
      else if (card.detailStoredOnly === true) startReason = "Load live session details before starting a linked replacement.";
      else if (card.sending) startReason = "Wait for the current message send to finish.";
      else if (card.cancelling) startReason = "Wait for cancellation to finish.";
      else if (card.resuming) startReason = "Wait for the current resume action to finish.";
      else if (recovering) startReason = "Automatic recovery is in progress; wait for it to stop.";
      else if (card.replacementSending) startReason = "Starting the linked replacement…";
      else if (replacementAvailabilityRequired && replacementAvailabilityPending) startReason =
        "Checking whether the original session can recover before replacement…";
      else if (replacementAvailabilityRequired && !replacementAvailability) startReason =
        "Linked replacement availability could not be checked; refresh the session list and try again.";
      else if (replacementAvailabilityRequired && replacementAvailability.available !== true) startReason =
        replacementAvailability.reason || "Linked replacement is not available for this session.";
      else if (!card.detail || card.detail.childId !== card.data.childId) startReason =
        "Load this child's exact conversation to verify its session before starting a replacement.";
      else if (!reopenable && card.data.status !== "reconciliation-required") startReason =
        "This session is not a closed failed predecessor; use a follow-up or the explicit replacement composer.";
      else if (currentChildAgentIneligible(card)) startReason =
        "This agent is currently unavailable. Check its setup or refresh its models before starting a replacement.";
      else if (!replacementConfig) startReason =
        "This failed child's saved model or effort is not currently offered; refresh models before replacing it.";
      else if (targetMode === "current-branch" && !card.ack.checked) startReason =
        "Confirm current-branch writing in the follow-up section before starting a replacement.";
      var availabilityReady = !replacementAvailabilityRequired ||
        (replacementAvailability && replacementAvailability.available === true);
      var canStartReplacement = !startReason && availabilityReady && liveCard &&
        (reopenable || card.data.status === "reconciliation-required") &&
        !acpOff && !checkingLive &&
        !card.detailStoredOnly && !card.sending && !card.cancelling && !card.resuming && !recovering &&
        !card.replacementSending && !card.replacementFinished && !card.pendingUncertainDraft &&
        replacementConfig && !currentChildAgentIneligible(card) &&
        (targetMode !== "current-branch" || card.ack.checked) &&
        !(state.resumeBatch && !forBatch) && host &&
        typeof host.startLinkedReplacement === "function";
      card.startReplacement.disabled = !canStartReplacement;
      card.startReplacement.textContent = card.replacementSending ? "Starting linked replacement…" :
        (replacementAvailabilityRequired && replacementAvailabilityPending ? "Checking recovery…" :
          (replacementAvailabilityRequired && replacementAvailability && replacementAvailability.available !== true
            ? "Replacement unavailable" : "Start linked replacement"));
      card.startReplacement.title = startReason || "Start a new linked ACP session from this failed predecessor.";
      if (!card.replacementSending && !card.replacementBlock && !card.replacementFinished && !card.replacementError) {
        if (replacementAvailabilityRequired && replacementAvailabilityPending) {
          card.replacementStatus.textContent = "Checking whether the original session can recover before replacement…";
          card.replacementStatus.setAttribute("data-acp-send-state", "pending");
        } else if (replacementAvailabilityRequired && replacementAvailability && replacementAvailability.available !== true) {
          var unavailableReason = replacementAvailability.reason || "Linked replacement is not available.";
          if (replacementAvailability.recoveryLabel &&
              unavailableReason.indexOf(replacementAvailability.recoveryLabel) === -1)
            unavailableReason += " " + replacementAvailability.recoveryLabel + ".";
          card.replacementStatus.textContent = unavailableReason;
          card.replacementStatus.setAttribute("data-acp-send-state", "pending");
          if (card.data.status === "failed" && replacementAvailability.action === "new-prompt" && card.replacementWriteNew) {
            card.replacementWriteNew.hidden = false;
            card.replacement.hidden = false;
          }
        } else {
          card.replacementStatus.textContent = canStartReplacement
            ? (replacementAvailabilityRequired && replacementAvailability?.requiresRepair
              ? "The host will recheck cleanup and repair the original session before starting the replacement."
              : "Replays the newest submitted prompt only after the host rechecks recovery and proves it was never dispatched.")
            : startReason || "";
          card.replacementStatus.setAttribute("data-acp-send-state", canStartReplacement ? "" : "pending");
        }
      }
    }
    var reviewCause = card.detail && typeof card.detail.reconciliationReason === "string" && card.detail.reconciliationReason.trim()
      ? card.detail.reconciliationReason : card.data.progress && card.data.progress.title || "the exact cause is not yet reported";
    if (acpOff) card.sendReason.textContent = "Enable ACP to check this session and send a follow-up.";
    else if (!liveCard) card.sendReason.textContent = "Refresh the session list before sending a follow-up.";
    else if (checkingLive) card.sendReason.textContent = "Check live session status before sending a follow-up.";
    else if (card.detailStoredOnly === true) card.sendReason.textContent = "Load live session details before sending a follow-up.";
    else if (resumeForFollowUp) card.sendReason.textContent =
      "Resume this session without replaying its previous prompt. Your draft stays here until you send it.";
    else if (rs.followUpBlockedByDecision && rs.followUpDecision && rs.followUpDecision.reason)
      card.sendReason.textContent = rs.followUpDecision.reason;
    else if (!running && !reopenable) card.sendReason.textContent = card.data.status === "reconciliation-required" ||
      card.detail && card.detail.status === "reconciliation-required"
      ? (rs.closeDecision && rs.closeDecision.allowed
          ? (rs.recoveryDecision && rs.recoveryDecision.recoveryClass === "pre-dispatch-refusal"
              ? (rs.resumeDecision && rs.resumeDecision.allowed
                  ? "Cleanup is verified and the prompt was not sent. Use Try resume or Close for replacement."
                  : "Cleanup is verified and the prompt was not sent. Use Close for replacement before starting a linked replacement.")
              : (rs.resumeDecision && rs.resumeDecision.allowed
                  ? "Cleanup is verified; prompt replay is blocked. Use Try resume (prompt-free) or Close for replacement to unlock a new-prompt replacement."
                  : "Cleanup is verified; prompt replay is blocked. Use Close for replacement to unlock a new-prompt replacement."))
          : rs.cancelDecision && rs.cancelDecision.allowed && rs.closeFenceMode === "close-and-fence" && rs.cancelDecision.reason
            ? rs.cancelDecision.reason
            : "This session needs review: " + reviewCause + ". This child cannot receive a safe follow-up. Start a new child explicitly if further work is needed; the parent Codex task stays the same.")
      : !card.detail && (card.data.status === "starting" || card.data.status === "running")
        ? "Load this child's exact conversation to verify its live session before messaging it."
        : "Only a verified, open child session can receive a follow-up.";
    else if (card.pendingUncertainDraft) card.sendReason.textContent =
      "The previous message may have been sent. Check its delivery before sending again.";
    else if (recovering) card.sendReason.textContent =
      "Automatic recovery is in progress. Wait for it to finish before sending a follow-up.";
    else if (workingBlocked) card.sendReason.textContent =
      "This session is currently working. Wait for it to finish before sending a follow-up.";
    else if (rs.liveIdleNudgeActive && rs.followUpDecision && rs.followUpDecision.reason)
      card.sendReason.textContent = (card.draft.value.trim() ? "Ready to send follow-up / nudge. " : "") + rs.followUpDecision.reason;
    else if (isWorking && canSteer) card.sendReason.textContent = card.draft.value.trim()
      ? "Session is working; message will steer this session."
      : "Session is working; write a follow-up to steer.";
    else if (isWorking && canQueue) card.sendReason.textContent = card.draft.value.trim()
      ? "Session is working; message will queue into this session."
      : "Session is working; write a follow-up to queue.";
    else if (reopenable && currentChildAgentIneligible(card)) card.sendReason.textContent =
      "This agent is currently unavailable. Check its setup or refresh its models before starting a replacement.";
    else if (reopenable && !exactConfig) card.sendReason.textContent =
      "This closed child's model is not currently offered. Refresh models, or start separate work from the council to use another model.";
    else if (reopenable) card.sendReason.textContent = card.draft.value.trim()
      ? "Ready to start a new linked child with this purpose label; the closed transport will not be reused."
      : "Write the next task to create a linked replacement child with a fresh ACP session.";
    else if (!exactConfig) card.sendReason.textContent =
      "This child's exact model and runtime identity are unavailable; no follow-up can be sent.";
    else if (card.data.targetMode === "current-branch" && !card.ack.checked && !grantConfirmsCheckout)
      card.sendReason.textContent = "Confirm current-branch writing before sending.";
    else card.sendReason.textContent = card.draft.value.trim() ? "Ready to send to this exact child ID." :
      "Write a follow-up for this child. This will not start another child.";
    if (acpOff) card.resumeReason.textContent = "Enable ACP to check this session and resume it.";
    else if (!liveCard) card.resumeReason.textContent = "Refresh the session list before resuming this child.";
    else if (checkingLive) card.resumeReason.textContent = "Check live session status before resuming.";
    else if (state.resumeBatch && !forBatch) card.resumeReason.textContent = "A session resume batch is in progress.";
    else if (card.resuming) card.resumeReason.textContent = "Resuming this child's ACP session…";
    else if (card.cancelling || card.data.status === "cancelling" ||
             (liveDetail && liveDetail.status === "cancelling") ||
             cancelSendState === "sending" || cancelSendState === "pending")
      card.resumeReason.textContent = "Cancellation in progress; session cannot be resumed.";
    else if (card.resumeUnconfirmed) card.resumeReason.textContent =
      "The previous resume was not confirmed. Refresh the exact session before retrying.";
    else if (card.pendingUncertainDraft) card.resumeReason.textContent =
      "The previous message delivery was not confirmed. Check delivery before resuming.";
    else if (readState === "stale")
      card.resumeReason.textContent = card.readStatus.textContent || "The stored messages are stale; refresh before resuming.";
    else if (readState === "failed")
      card.resumeReason.textContent = card.readStatus.textContent || "Live session status could not be verified.";
    else if (card.sending) card.resumeReason.textContent =
      "Wait for the current message send to finish before resuming.";
    else if (card.reading) card.resumeReason.textContent =
      "Checking exact session details before resuming.";
    else if (recovering) card.resumeReason.textContent = "Automatic recovery is in progress. Wait for it to finish.";
    else if (alreadyResumed) card.resumeReason.textContent =
      "This child's ACP session was already resumed as " + (resumedSuccessor.childId || "a successor child") +
      ". Resume that successor instead; this child cannot spawn a second successor.";
    else if (!scopeRecovery && activeStatus)
      card.resumeReason.textContent = savedConnectionUnverified(card.data, state)
        ? "The saved connection is unverified. Resume is unavailable until its prior host state can be confirmed."
        : "Wait for this child to finish before resuming.";
    else if (resumeUnavailableReason === "prior-owner-unverified")
      card.resumeReason.textContent = "The previous connection owner could not be verified. Check again before resuming.";
    else if (resumeUnavailableReason === "trusted-host-scope-unavailable")
      card.resumeReason.textContent = "The host cannot verify cleanup for this saved connection.";
    else if (resumeUnavailableReason === "checkout-unavailable" || resumeUnavailableReason === "checkout-changed")
      card.resumeReason.textContent =
        "The original checkout is unavailable or no longer matches this session. Check the checkout before resuming.";
    else if (resumeUnavailableReason === "worktree-not-reconciled")
      card.resumeReason.textContent =
        "The worktree state has not been reconciled for this session. Refresh to verify before resuming.";
    else if (rs.adapterResumeUnsupported || (resumeUnavailable && !(canManualResume && resumeUnavailableReason === "reconciliation-required")))
      card.resumeReason.textContent =
        resumeUnavailableReason === "session-home-unavailable" ?
          "The original session storage is missing or could not be verified. Start a linked replacement child instead." :
        resumeUnavailableReason === "workspace-unavailable" ?
          "The original trusted-host workspace is unavailable or has changed. Check the workspace before resuming." :
        resumeUnavailableReason === "output-folder-unavailable" ?
          "The session's output folder is unavailable or has changed. Restore it before resuming." :
          "Resume is not currently available for this agent. Start a linked replacement child instead.";
    else if (targetMode === "isolated-worktree" && worktreeGone && (rs.hasLiveDetail || dataWorktreeGone))
      card.resumeReason.textContent =
        "This writer's worktree is gone or not active. Resume is disabled until the same worktree exists again; start a linked replacement child instead.";
    else if (!rs.hasBindingCandidate || (rs.hasLiveDetail && !hasBinding && !(canManualResume && rs.hasLiveProviderSessionId)))
      card.resumeReason.textContent =
        "No stored ACP session binding for this child. Start a linked replacement child instead.";
    else if (scopeRecovery && modelUnavailable) card.resumeReason.textContent =
      "The saved model or effort is not in the loaded model list. Refresh models to check it; a different model requires a new session.";
    else if (scopeRecovery) card.resumeReason.textContent =
      (rs.resumeDecision && rs.resumeDecision.reason) ||
      ("Check the previous process cleanup and reopen this session if it is confirmed. No message will be replayed." +
      (card.data.targetMode === "current-branch" ? " The reopened session can write to the current checkout." : ""));
    else if (rs.resumeDecision && rs.hasLiveDetail && !modelUnavailable && !rs.adapterResumeUnsupported && !worktreeGone && rs.hasBindingCandidate) {
      var explicitRdCause = !!(card.detail && typeof card.detail.reconciliationReason === "string" && card.detail.reconciliationReason.trim()) ||
        !!(card.data.progress && card.data.progress.title);
      card.resumeReason.textContent =
        ((card.data.status === "reconciliation-required" || (liveDetail && liveDetail.status === "reconciliation-required")) &&
          explicitRdCause && reviewCause && rs.resumeDecision.reason.indexOf(reviewCause) === -1
          ? "Needs review: " + reviewCause + ". "
          : "") + rs.resumeDecision.reason;
    }
    else if (canManualResume && !canResume) {
      var explicitReviewCause = !!(card.detail && typeof card.detail.reconciliationReason === "string" && card.detail.reconciliationReason.trim()) ||
        !!(card.data.progress && card.data.progress.title);
      card.resumeReason.textContent =
        ((card.data.status === "reconciliation-required" || (liveDetail && liveDetail.status === "reconciliation-required")) && explicitReviewCause
          ? "Needs review: " + reviewCause + ". "
          : "") +
        "Try resume: the host will check the exact session and reopen it without replaying a prompt. No replacement is created.";
    }
    else if (card.detailStale) card.resumeReason.textContent =
      "Refreshing stored messages; resume is unavailable until the latest detail finishes loading.";
    else if (card.detailStoredOnly === true) card.resumeReason.textContent =
      "Load live session details before resuming.";
    else if (!card.detail) card.resumeReason.textContent =
      "Load this child's exact conversation to verify its session before resuming.";
    else if (card.detail.childId !== card.data.childId) card.resumeReason.textContent =
      "Only the loaded session for this child ID can be resumed.";
    else if (card.data.status === "reconciliation-required" ||
      (liveDetail && liveDetail.status === "reconciliation-required")) card.resumeReason.textContent =
      "This session needs review: " +
        reviewCause + ". " +
        "Resume is unavailable for this session state; start a linked replacement child if further work is needed.";
    else if (!resumable) card.resumeReason.textContent =
      "Only a closed session can be resumed. " +
      (running ? "Wait for this child to finish before resuming." :
        "Start a linked replacement child for other states.");
    else if (!hasBinding) card.resumeReason.textContent =
      "No stored ACP session binding for this child. Start a linked replacement child instead.";
    else if (recoveryHeld) card.resumeReason.textContent =
      "This session has unresolved delivery or output evidence. Resume will check the exact session and reopen it without replaying a prompt.";
    else if (modelUnavailable) card.resumeReason.textContent =
      "The saved model or effort is not in the loaded model list. Refresh models to check it; a different model requires a new session.";
    else if (worktreeGone) card.resumeReason.textContent =
      "This writer's worktree is gone or not active. Resume is disabled until the same worktree exists again; start a linked replacement child instead.";
    else if (!host || typeof host.send !== "function") card.resumeReason.textContent =
      "Resume is unavailable from the host.";
    else if (card.data.targetMode === "current-branch") card.resumeReason.textContent =
      "Reopen this session in the current checkout, where it can write. No message will be sent.";
    else card.resumeReason.textContent = "Reopen the stored session without sending a message.";
    // Compaction buttons. Compact now needs an eligible idle open session;
    // Queue compact needs an open session with queueing and always
    // schedules for the next turn (even when idle). Both need live
    // detail; current-branch confirmation stays host-enforced (explicit
    // or grant-derived) so grant-confirmed sessions stay usable.
    var compactOpen = liveCard && !acpOff && !checkingLive && !card.detailStoredOnly &&
      ["starting", "running"].includes(card.data.status) &&
      !["cancelling", "reconciliation-required"].includes(card.data.status) &&
      !card.sending && !card.cancelling && !recovering &&
      host && typeof host.sendGrantedFollowUp === "function" &&
      !(state.resumeBatch && !forBatch);
    var compactIdle = compactOpen && idleNow(card.data, state);
    var exactFollowUps = exactCompactFollowUps(card);
    var compactItems = exactFollowUps.filter(isCompactFollowUp);
    var heldCompact = compactItems.find(function (item) { return compactFollowUpState(item) === "held"; });
    if (card.detail && !card.detailStale && !card.detailStoredOnly) {
      // Queue recovery can return a successful read without the accepted
      // item. Only evidence for its message ID can retire the local fence.
      if (compactOperationSettled(card.detail, exactFollowUps, card.compactPending?.messageId)) {
        card.compactPending = null;
        card.compactKey = null;
        card.compactFeedback = null;
      }
      var priorHoldId = card.compactHeldItem?.messageId;
      if (priorHoldId && (compactOperationSettled(card.detail, exactFollowUps, priorHoldId) ||
          compactItems.some(function (item) {
            return item.messageId === priorHoldId && ["queued", "sending", "uncertain"].includes(compactFollowUpState(item));
          }))) card.compactHeldItem = null;
      if (heldCompact?.messageId) card.compactHeldItem = heldCompact;
    }
    var currentCompact = heldCompact || card.compactHeldItem ||
      compactItems.find(function (item) { return compactFollowUpState(item) === "uncertain"; }) ||
      compactItems.find(function (item) { return compactFollowUpState(item) === "sending"; }) ||
      compactItems.find(function (item) { return compactFollowUpState(item) === "queued"; });
    var compactSharedBusy = currentCompact || card.compacting || card.compactPending || card.pendingUncertainDraft ||
      card.sending || card.cancelling || recovering || (state.resumeBatch && !forBatch);
    card.compactNow.disabled = !(compactIdle && !compactSharedBusy);
    card.queueCompact.disabled = !(compactOpen && rs.canQueue && !compactSharedBusy);
    card.compactNow.textContent = card.compacting ? "Compacting…" : "Compact now";
    card.queueCompact.textContent = card.compacting ? "Scheduling…" : "Queue compact";
    if (!card.compactNow.disabled) card.compactNow.title = compactOccupancyText(card);
    if (!card.queueCompact.disabled) card.queueCompact.title = "Schedule /compact for the next available turn. " + compactOccupancyText(card);
    renderCompactStatus(card, currentCompact, !liveCard || (currentCompact && !compactItems.includes(currentCompact)));
    card.resume.title = card.resumeReason.textContent;
    var explainResume = checkingLive || canManualResume || card.data.status === "reconciliation-required" ||
      card.detail && card.detail.status === "reconciliation-required" ||
      resumable && (!hasBinding || recoveryHeld || resumeUnavailable || modelUnavailable || worktreeGone ||
        card.data.targetMode === "current-branch");
    // Single readout: resumeReason already carries the explanation; do not
    // duplicate the same text in the guidance line.
    card.resumeGuidance.textContent = "";
    card.resumeGuidance.hidden = true;
    var closedSession = ["failed", "cancelled", "succeeded"].includes(card.data.status);
    card.composeHeading.textContent = closedSession ? "Start a linked replacement" : "Follow-up message";
    card.draftLabelText.textContent = closedSession ? "Message for a new linked session" : "Follow-up message";
    // A follow-up state change arrives on the list summary, which carries no
    // per-item states. Refresh the exact detail when the summary changes so
    // the outcome banner does not keep showing an older item. Pending or
    // busy recovery is queue state with no item change, so it keys the
    // refresh alongside the item counts.
    var followUpSummary = followUpSummaryKey(card.data && card.data.followUps);
    var summaryMoved = card.followUpSummaryKey !== undefined && followUpSummary !== card.followUpSummaryKey;
    card.followUpSummaryKey = followUpSummary;
    if (summaryMoved) {
      // A read or send in flight cannot be trusted to include this change, so
      // remember it until a read that started afterwards succeeds.
      card.followUpRefreshWanted = true;
      // Message rows follow the same evidence as the banner.
      if (card.detail && card.messages) renderMessages(state, card);
      if (!card.reading && !card.sending && card.element.isConnected && active(state))
        queueCardReads(state, [card], true, true);
    }
    return { resumeForFollowUp: resumeForFollowUp };
  }
  // Host-observed adapter identity for the card's readiness key; kept
  // inside the factory because the factory is serialized into the renderer.
  function observedAdapterKey(host, kind) {
    var agents = host && Array.isArray(host.agents) ? host.agents : [];
    var agent = kind ? agents.find(function (item) { return item && item.kind === kind; }) : null;
    if (!agent) return "no-agent";
    return [agent.runtimeRevision || "", agent.eligible === false ? "ineligible" : "eligible"].join("/");
  }
  var cardActionSequence = 0;
  function nextCardActionKey() {
    cardActionSequence += 1;
    return "acp-c-" + Date.now().toString(36) + "-" +
      cardActionSequence.toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }
  // Same receipt rule as the direct panel: a delivered receipt is confirmed even when its
  // accepted flag is false, because the bridge always reports accepted as a boolean.
  function deliveredReceipt(result) {
    return result.delivered === true || result.stage === "local-write-complete" ||
      result.transportResult === "delivered" ||
      ["delivered", "complete", "response-observed", "local-write-complete"].includes(result.delivery);
  }
  // Same contract as the direct panel: a retained draft keeps its key only while its
  // outcome is uncertain, so a resubmission returns the host's frozen receipt.
  function resultIsUncertain(result) {
    return result !== null && typeof result === "object" && (
      result.uncertain === true || result.transportFailure === true ||
      result.unconfirmed === true || result.delivery === "unconfirmed" ||
      result.delivery === "uncertain" || result.delivery === "invoked-unconfirmed" ||
      result.delivery === "local-write-unconfirmed" || result.stage === "local-write-unconfirmed" ||
      result.status === "unconfirmed");
  }
  function retainedCardActionKeyFor(card, value) {
    return card.retainedSend && card.retainedSend.value === value ? card.retainedSend.key : nextCardActionKey();
  }
  function startLinkedReplacement(state, card) {
    refreshChildActions(state, card);
    if (card.startReplacement.disabled || card.replacementSending) return;
    var host = bridge();
    if (!host || typeof host.startLinkedReplacement !== "function") return;
    if (!card.replacementActionKey) card.replacementActionKey = nextCardActionKey();
    card.replacementSending = true;
    card.replacementBlock = null;
    card.replacementFinished = false;
    card.replacementError = false;
    card.replacementPrompt.hidden = true;
    card.replacementWriteNew.hidden = true;
    card.replacementStatus.setAttribute("data-acp-send-state", "sending");
    card.replacementStatus.textContent = "Starting linked replacement…";
    refreshChildActions(state, card);
    var payload = { conversationId: state.taskId, childId: card.data.childId,
      idempotencyKey: card.replacementActionKey };
    if (card.data.targetMode === "current-branch" && card.ack.checked)
      payload.acknowledgedDirectBranch = true;
    Promise.resolve().then(function () {
      return host.startLinkedReplacement(payload);
    }).then(function (result) {
      if (!active(state) || state.cards.get(card.data.childId) !== card) return;
      card.replacementSending = false;
      if (!result || typeof result !== "object" || result.error) {
        var block = result && result.replacement &&
          (result.blocked || result.replacement.available === false) ? result.replacement : null;
        if (block) {
          card.replacementBlock = block;
          card.replacementAvailability = block;
          card.replacementAvailabilityKey = replacementAvailabilityKeyFor(state, card);
          card.replacementStatus.setAttribute("data-acp-send-state", "failed");
          card.replacementStatus.textContent = "Replacement unavailable: " +
            (block.reason || result.error || "the host refused the replacement");
          card.replacementPromptText.textContent = block.promptText || "";
          card.replacementPrompt.hidden = !block.promptText ||
            !(block.action === "new-prompt" || block.promptObserved === true ||
              block.code === "prompt-observed" || block.code === "no-prompt");
          // Only a genuinely unrecoverable prompt problem opens the existing
          // composer for a new prompt. A resumable original is recovered with
          // Resume/Try resume instead of starting a fresh session.
          card.replacementWriteNew.hidden = card.data.status !== "failed" ||
            !(block.action === "new-prompt" || block.promptObserved === true ||
              block.code === "prompt-observed" || block.code === "no-prompt");
          if (!card.replacementWriteNew.hidden) card.replacement.hidden = false;
          if (block.successorChildId) load(state);
        } else {
          card.replacementError = true;
          card.replacementStatus.setAttribute("data-acp-send-state",
            result && result.uncertain ? "uncertain" : "failed");
          card.replacementStatus.textContent = result && result.error
            ? "Linked replacement failed: " + result.error
            : "Linked replacement was not confirmed. Check activity before retrying.";
        }
        refreshChildActions(state, card);
        return;
      }
      card.replacementFinished = true;
      card.replacementError = false;
      card.replacementActionKey = null;
      card.replacementStatus.setAttribute("data-acp-send-state", "delivered");
      card.replacementStatus.textContent = result.deduplicated
        ? "Linked replacement already exists as " + result.childId + "."
        : "Linked replacement started as " + result.childId + ".";
      refreshChildActions(state, card);
      if (typeof result.childId === "string" && result.childId)
        revealChild(state, { childId: result.childId }, false);
    }, function () {
      if (!active(state) || state.cards.get(card.data.childId) !== card) return;
      card.replacementSending = false;
      card.replacementError = true;
      card.replacementStatus.setAttribute("data-acp-send-state", "uncertain");
      card.replacementStatus.textContent =
        "Linked replacement delivery uncertain. Keep this action and check activity before retrying.";
      refreshChildActions(state, card);
    });
  }
  function sendFollowUp(state, card, steer) {
    var actions = refreshChildActions(state, card);
    if ((steer ? card.steer.disabled : card.send.disabled) || card.sending) return;
    if (!steer && actions.resumeForFollowUp) return resumeChild(state, card);
    var host = bridge();
    var reopen = card.detail && ["succeeded", "failed", "cancelled"].includes(card.detail.status);
    var exactConfig = reopen ? currentChildConfig(card) : childConfig(card);
    var childId = card.data.childId;
    var sentRaw = card.draft.value;
    var message = sentRaw.trim();
    if (!message) {
      card.sendStatus.setAttribute("data-acp-send-state", "failed");
      card.sendStatus.textContent = "Enter a follow-up message before sending.";
      return;
    }
    if (!host) {
      card.sendStatus.setAttribute("data-acp-send-state", "failed");
      card.sendStatus.textContent = "Follow-up unavailable: the host bridge is not connected. Reopen this activity view and retry.";
      return;
    }
    if (!exactConfig) {
      card.sendStatus.setAttribute("data-acp-send-state", "failed");
      card.sendStatus.textContent = "Follow-up unavailable: this session has no complete saved settings. Refresh this activity view and retry.";
      return;
    }
    var isWorking = isWorkingSession(card, state);
    var canSteer = steer === true && isWorking && sessionSupportsSteering(host, card) && message !== "/compact";
    if (steer && !canSteer) return;
    var canQueue = sessionSupportsQueueing(host, card);
    card.sending = true;
    card.lastSentMessageId = null;
    card.pendingUncertainDraft = null;
    var refreshAfterSend = false;
    refreshChildActions(state, card);
    card.sendStatus.setAttribute("data-acp-send-state", "sending");
    card.sendStatus.textContent = reopen ? "Starting a linked replacement…" : "Sending follow-up…";
    var payload = {
      conversationId: state.taskId, childId: reopen ? null : childId,
      reopenChildId: reopen ? childId : null, label: reopen ? card.data.label || null : null,
      agentKind: card.data.agentKind,
      agentConfig: exactConfig, targetMode: card.data.targetMode, message: message,
      acknowledgedDirectBranch: card.data.targetMode === "current-branch" && card.ack.checked,
    };
    if (isWorking && canQueue && !canSteer) {
      payload.queue = true;
      payload.mode = "queue";
    }
    // An idle follow-up uses the host-derived contract: the host derives the
    // saved settings and granted access. Steering also carries the exact
    // active turn and uses the keyed receipt to suppress duplicate delivery.
    var derivedFollowUp = !reopen && !isWorking &&
      typeof host.sendGrantedFollowUp === "function";
    // A command-only /compact typed as an ordinary follow-up routes to
    // actual compaction shared with the card buttons, never to plain
    // chat. Busy sessions schedule as Queue compact (next-turn durable
    // queue); idle sessions use Compact now (host infers it, with the
    // same idle check and verified-outcome ledger). A prompt that
    // merely contains /compact remains ordinary chat.
    var isCommandCompact = !reopen && message === "/compact" &&
      typeof host.sendGrantedFollowUp === "function";
    var actionKey = retainedCardActionKeyFor(card, sentRaw);
    var derivedPayload = { conversationId: state.taskId, childId: childId, message: message,
      idempotencyKey: actionKey };
    if (isCommandCompact && isWorking) derivedPayload.queueCompact = true;
    else if (isCommandCompact) derivedPayload.compactNow = true;
    if (canSteer) derivedPayload.steerTurnMessageId = card.detail.turnControls.messageId;
    var useDerived = derivedFollowUp || isCommandCompact || canSteer;
    card.retainedSend = useDerived ? { key: actionKey, value: sentRaw, keyed: true } : null;
    if (card.data.targetMode === "current-branch" && card.ack.checked)
      derivedPayload.acknowledgedDirectBranch = true;
    card.lastSentAt = Date.now();
    Promise.resolve().then(function () {
      return useDerived ? host.sendGrantedFollowUp(derivedPayload) : host.send(payload);
    }).then(function (result) {
      if (result === null || typeof result !== "object") {
        result = { transportFailure: true, uncertain: true, error: "The host did not return a receipt." };
      }
      if (result && typeof result === "object" && card.workflowReadiness && card.workflowReadiness.send) {
        result.workflowReadiness = card.workflowReadiness.send;
      }
      if (!active(state) || state.cards.get(childId) !== card) return;
      if (!resultIsUncertain(result)) card.retainedSend = null;
      if (result && result.code === "direct_branch_ack_required") {
        // The grant changed after the panel read it. Re-read so the card asks
        // for the explicit confirmation instead of claiming a failed send. The
        // request is incomplete, not failed, so use the attention tone.
        refreshGrantAgents(state);
        card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
        card.sendStatus.textContent = "Confirm current-branch writing before sending.";
        refreshChildActions(state, card);
        return;
      }
      // An uncertain outcome without a child ID keeps the draft, its key and a guard. This
      // covers a transport failure, an uncertain refusal and an unlabelled uncertain result.
      // Each may already have dispatched a start or follow-up, so none may fall through to
      // a plain failure with Send open.
      if (result && typeof result === "object" && resultIsUncertain(result) &&
          !(typeof result.childId === "string" && result.childId !== "")) {
        card.lastSentMessageId = null;
        card.pendingUncertainDraft = { messageId: null, sentRaw: sentRaw, retainedValue: card.draft.value,
          detailBefore: card.detail, keyed: !!(card.retainedSend && card.retainedSend.keyed) };
        refreshAfterSend = true;
        card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
        card.sendStatus.textContent = "Follow-up delivery uncertain. Draft retained; check activity before retrying.";
        return;
      }
      if (!result || typeof result.childId !== "string" || (!reopen && result.childId !== childId) ||
          (reopen && result.childId === childId)) {
        card.sendStatus.setAttribute("data-acp-send-state", "failed");
        card.sendStatus.textContent = result && typeof result.error === "string"
          ? "Follow-up failed: " + result.error
          : "Follow-up was not confirmed for this child. Check activity before retrying.";
        return;
      }
      if (result.uncertain === true || result.transportFailure === true || result.delivery === "invoked-unconfirmed" ||
          result.delivery === "uncertain" || result.delivery === "local-write-unconfirmed") {
        card.lastSentMessageId = result.messageId || null;
        // The uncertain guard holds with or without a messageId, so Send stays
        // blocked and a retry cannot mint a new key and deliver twice.
        card.pendingUncertainDraft = {
          messageId: card.lastSentMessageId, sentRaw: sentRaw, retainedValue: card.draft.value,
          detailBefore: card.detail, keyed: !!(card.retainedSend && card.retainedSend.keyed),
        };
        refreshAfterSend = true;
        card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
        card.sendStatus.textContent = card.lastSentMessageId
          ? "Follow-up delivery uncertain. Draft retained."
          : "Follow-up delivery uncertain. Draft retained; check activity before retrying.";
        return;
      }
      if (typeof result.error === "string") {
        card.sendStatus.setAttribute("data-acp-send-state", "failed");
        card.sendStatus.textContent = "Follow-up failed: " + result.error;
        return;
      }
      if (result.unconfirmed === true || result.delivery === "unconfirmed" || result.stage === "local-write-unconfirmed" || result.status === "unconfirmed" || (result.accepted === false && !deliveredReceipt(result))) {
        card.sendStatus.setAttribute("data-acp-send-state", "failed");
        card.sendStatus.textContent = "Follow-up delivery unconfirmed. Draft retained.";
        return;
      }
      var isDelivered = result.delivery === "delivered" || result.delivery === "local-write-complete" ||
        result.delivery === "response-observed" || result.delivery === "complete" ||
        result.stage === "local-write-complete" || result.transportResult === "delivered" || result.delivered === true;
      var isQueued = !isDelivered && (result.queued === true || result.delivery === "queued" || result.status === "queued");
      var isAccepted = !isDelivered && !isQueued && (result.accepted === true || result.status === "accepted" || result.delivery === "pending");

      if (!isDelivered && !isQueued && !isAccepted && !reopen) {
        card.sendStatus.setAttribute("data-acp-send-state", "failed");
        card.sendStatus.textContent = "Follow-up delivery unconfirmed. Draft retained.";
        return;
      }

      clearSentDraft(card, sentRaw);
      card.ack.checked = false;
      card.lastSentMessageId = result.messageId || null;
      card.receiptSequence = ++evidenceSequence;
      if (reopen) {
        card.sendStatus.setAttribute("data-acp-send-state", "delivered");
        card.sendStatus.textContent = "Linked replacement started.";
      } else if (isQueued) {
        card.sendStatus.setAttribute("data-acp-send-state", "queued");
        card.sendStatus.textContent = "Follow-up queued; not sent to the provider yet. It sends once the session is free and its authorization still holds.";
      } else if (isDelivered) {
        card.sendStatus.setAttribute("data-acp-send-state", "delivered");
        card.sendStatus.textContent = result.steered === true && result.delivery === "delivered"
          ? "Provider accepted the follow-up into the running turn."
          : "Follow-up delivered to local transport; provider receipt unconfirmed.";
      } else {
        card.sendStatus.setAttribute("data-acp-send-state", "pending");
        card.sendStatus.textContent = "Follow-up accepted locally; transport delivery unconfirmed.";
      }
      // A detail read that landed before this receipt may already show the
      // message past the queue.
      if (isQueued && card.detail) updateSendStatusOnDetail(state, card, card.detail);
      if (reopen) load(state); else if (card.element.isConnected) readChild(state, card, { force: true });
    }, function (error) {
      if (active(state) && state.cards.get(childId) === card) {
        card.lastSentMessageId = null;
        card.pendingUncertainDraft = {
          messageId: null,
          sentRaw: sentRaw,
          retainedValue: card.draft.value,
          detailBefore: card.detail,
          keyed: !!(card.retainedSend && card.retainedSend.keyed),
        };
        refreshAfterSend = true;
        card.sendStatus.setAttribute("data-acp-send-state", "uncertain");
        card.sendStatus.textContent =
          "Follow-up delivery uncertain. Draft retained; check activity before retrying.";
      }
    }).finally(function () {
      card.sending = false;
      if (active(state) && card.element.isConnected) {
        refreshChildActions(state, card);
        if (refreshAfterSend) readChild(state, card, { force: true });
      }
    });
  }
  function exactCompactFollowUps(card) {
    var followUps = card.detail && card.detail.followUps;
    if (!followUps || (followUps.childId && followUps.childId !== card.data.childId)) return [];
    return getFollowUpItems(card.detail, null).filter(function (item) {
      return !item.childId || item.childId === card.data.childId;
    });
  }
  function isCompactFollowUp(item) {
    return item.textComplete !== false && typeof item.text === "string" && item.text.trim() === "/compact";
  }
  function compactFollowUpState(item) {
    var state = item.state || item.status;
    if (state === "interrupted-uncertain" ||
        ["uncertain", "invoked-unconfirmed", "local-write-unconfirmed"].includes(item.delivery)) return "uncertain";
    if (state === "held") return "held";
    if (state === "sending" || state === "sent") return "sending";
    if (state === "queued") return "queued";
    return "";
  }
  function compactOperationSettled(detail, items, messageId) {
    if (!messageId) return false;
    var item = items.find(function (row) { return row.messageId === messageId; });
    if (item) {
      // The queue can replace the text while keeping the same message ID.
      if (item.textComplete !== false && typeof item.text === "string" && !isCompactFollowUp(item)) return true;
      return !compactFollowUpState(item) &&
        ["delivered", "failed", "interrupted-not-dispatched"].includes(item.state || item.status);
    }
    var attempt = detail.contextOccupancy;
    return !detail.followUps?.recoveryPending && attempt?.lastCompactMessageId === messageId && timeValue(attempt.lastAttemptAt) &&
      ["silent-success", "delivered", "failed"].includes(attempt.lastCompactOutcome);
  }
  function compactHeldText(item) {
    return "/compact held before dispatch." + (typeof item.reason === "string" && item.reason ? " " + item.reason : "");
  }
  function renderCompactStatus(card, current, saved) {
    var currentState = current ? compactFollowUpState(current) : "";
    card.compactHostState = currentState;
    var feedback = card.compactFeedback;
    var parts = [];
    if (current) {
      var text = currentState === "held" ? compactHeldText(current)
        : currentState === "uncertain" ? "/compact delivery uncertain. Check the follow-up list before retrying."
        : currentState === "sending" ? "Host is processing /compact."
        : "/compact queued for the next available turn" +
          (Number.isSafeInteger(current.position) && current.position > 0 ? " at position " + current.position : "") + ".";
      parts.push((saved || card.detailStoredOnly || (card.detailStale && !card.reading) ||
        card.detail?.followUps?.recoveryPending ? "Last known: " : "") + text);
    } else if (feedback) {
      parts.push(feedback.text);
    }

    // List and detail refresh independently. Keep the latest verified time
    // and latest attempt independently so a failed retry cannot erase success.
    var listed = card.data.contextOccupancy || {};
    var detail = (card.detail && card.detail.contextOccupancy) || {};
    var verifiedAt = timeValue(detail.lastCompactAt) >= timeValue(listed.lastCompactAt)
      ? detail.lastCompactAt : listed.lastCompactAt;
    var attempt = timeValue(detail.lastAttemptAt) >= timeValue(listed.lastAttemptAt) ? detail : listed;
    if (timeValue(verifiedAt)) parts.push("Last verified /compact at " + verifiedAt);
    var attemptLabel =
      attempt.lastCompactOutcome === "silent-success" ? "silent compaction recorded"
      : attempt.lastCompactOutcome === "delivered" ? "delivered compaction (completion unverified)"
      : attempt.lastCompactOutcome === "ambiguous" ? "ambiguous compaction attempt"
      : attempt.lastCompactOutcome === "failed" ? "failed compaction attempt" : "";
    if (timeValue(attempt.lastAttemptAt) && attemptLabel &&
        (attempt.lastAttemptAt !== verifiedAt || attempt.lastCompactOutcome === "failed" || attempt.lastCompactOutcome === "ambiguous")) {
      parts.push("Last attempt: " + attemptLabel + " at " + attempt.lastAttemptAt);
    }
    var state = currentState || (feedback && feedback.state) || "";
    var statusText = parts.join(" | ");
    if (card.compactStatus.textContent !== statusText) card.compactStatus.textContent = statusText;
    if (card.compactStatus.getAttribute("data-acp-send-state") !== state)
      card.compactStatus.setAttribute("data-acp-send-state", state);
  }
  function compactOccupancyText(card) {
    var occ = (card.detail && card.detail.contextOccupancy) ||
      (card.data && card.data.contextOccupancy) || null;
    if (!occ) {
      var ctx = currentSessionContext(card.data, card);
      var parts = ctx ? contextWindowParts(ctx) : null;
      occ = parts && typeof parts.occupancyPct === "number"
        ? { known: !parts.occupancyEstimated, percent: parts.occupancyPct } : null;
    }
    if (!occ || occ.known !== true || typeof occ.percent !== "number" || !isFinite(occ.percent))
      return "Context occupancy unknown. Compact now is the manual route for unknown occupancy.";
    return "Context occupancy " + occ.percent.toFixed(1) + "% (" +
      (occ.source || "agent-reported") + (occ.observedAt ? " · " + occ.observedAt : "") + ")." +
      (occ.compactedSince ? " A later compaction invalidated this reading." : "");
  }
  function compactResultUncertain(result) {
    return !!(result && typeof result === "object" &&
      (result.uncertain === true || result.transportFailure === true ||
        result.delivery === "uncertain" || result.delivery === "invoked-unconfirmed" ||
        result.delivery === "local-write-unconfirmed" || result.unconfirmed === true));
  }
  function handleCompactResult(state, card, result, mode) {
    if (!active(state) || state.cards.get(card.data.childId) !== card) return;
    var childId = card.data.childId;
    // Uncertain deliveries carry no error field (invoked-unconfirmed under
    // accepted completion); check them first so the retry fence holds.
    if (compactResultUncertain(result) || (result && result.delivery === "uncertain")) {
      card.compactPending = card.compactPending || { mode: mode, idempotencyKey: card.compactKey || null };
      if (result && typeof result.messageId === "string" && result.messageId) {
        card.compactPending.messageId = result.messageId;
      }
      card.compactFeedback = { state: "uncertain", text: (mode === "queue" ? "Queue compact" : "Compact now") +
        " delivery uncertain. Keep the same operation; check the follow-up list before retrying." };
      refreshChildActions(state, card);
      if (card.element.isConnected) readChild(state, card, { force: true });
      return;
    }
    var held = result?.state === "held";
    if (!held && result && typeof result === "object" && result.error) {
      card.compactPending = null; card.compactKey = null;
      var code = result.code || "";
      card.compactFeedback = { state: "failed", text: (mode === "queue" ? "Queue compact failed: " : "Compact now failed: ") + result.error +
        (code ? " [" + code + "]" : "") + " Check activity before retrying." };
      return;
    }
    var queued = result && (result.queued === true || result.delivery === "queued" || result.status === "queued");
    // Settled-completion hosts return a plain {childId,status} receipt with
    // no delivery field; recognize it as delivered rather than unconfirmed.
    var settled = result && typeof result === "object" && !result.error && !compactResultUncertain(result) &&
      result.childId === childId &&
      ["succeeded", "running"].includes(result.status);
    var delivered = result && (result.delivery === "delivered" || result.delivery === "local-write-complete" ||
      result.delivery === "response-observed" || result.delivery === "complete" || deliveredReceipt(result) || settled);
    if (queued || held) {
      if (typeof result.messageId === "string") card.compactPending.messageId = result.messageId;
      card.compactFeedback = held ? { state: "held", text: compactHeldText(result) }
        : { state: "queued", text: "Host acknowledged queueing /compact. Checking session status…" };
    } else {
      card.compactPending = null; card.compactKey = null;
      card.compactFeedback = delivered || result?.ok === true
        ? { state: "delivered", receipt: true, text: "Host acknowledged /compact delivery. Compaction completion is unconfirmed." }
        : { state: "failed", text: "Compact delivery unconfirmed. Draft retained; check activity before retrying." };
    }
    if (card.element.isConnected) readChild(state, card, { force: true });
    refreshChildActions(state, card);
  }
  function compactNow(state, card) {
    refreshChildActions(state, card);
    if (card.compactNow.disabled) return;
    var host = bridge();
    if (!host || typeof host.sendGrantedFollowUp !== "function") return;
    var childId = card.data.childId;
    card.compacting = true;
    card.compactKey = card.compactKey || nextCardActionKey();
    card.compactPending = { mode: "now", idempotencyKey: card.compactKey };
    card.compactFeedback = { state: "sending", text: "Compact now: sending /compact to this session…" };
    refreshChildActions(state, card);
    var payload = { conversationId: state.taskId, childId: childId, message: "/compact",
      compactNow: true, idempotencyKey: card.compactKey };
    if (card.data.targetMode === "current-branch" && card.ack.checked) payload.acknowledgedDirectBranch = true;
    Promise.resolve().then(function () { return host.sendGrantedFollowUp(payload); }).then(function (result) {
      if (!active(state) || state.cards.get(childId) !== card) return;
      handleCompactResult(state, card, result, "now");
    }).catch(function () {
      if (active(state) && state.cards.get(childId) === card) {
        card.compactFeedback = { state: "uncertain",
          text: "Compact delivery uncertain. Keep the same operation; check the follow-up list before retrying." };
      }
    }).finally(function () {
      card.compacting = false;
      if (active(state) && card.element.isConnected) refreshChildActions(state, card);
    });
  }
  function queueCompact(state, card) {
    refreshChildActions(state, card);
    if (card.queueCompact.disabled) return;
    var host = bridge();
    if (!host || typeof host.sendGrantedFollowUp !== "function") return;
    var childId = card.data.childId;
    card.compacting = true;
    card.compactKey = card.compactKey || nextCardActionKey();
    card.compactPending = { mode: "queue", idempotencyKey: card.compactKey };
    card.compactFeedback = { state: "sending", text: "Queue compact: scheduling /compact for the next turn…" };
    refreshChildActions(state, card);
    var payload = { conversationId: state.taskId, childId: childId, message: "/compact",
      queueCompact: true, idempotencyKey: card.compactKey };
    if (card.data.targetMode === "current-branch" && card.ack.checked) payload.acknowledgedDirectBranch = true;
    Promise.resolve().then(function () { return host.sendGrantedFollowUp(payload); }).then(function (result) {
      if (!active(state) || state.cards.get(childId) !== card) return;
      handleCompactResult(state, card, result, "queue");
    }).catch(function () {
      if (active(state) && state.cards.get(childId) === card) {
        card.compactFeedback = { state: "uncertain",
          text: "Queue compact delivery uncertain. Check activity before retrying." };
      }
    }).finally(function () {
      card.compacting = false;
      if (active(state) && card.element.isConnected) {
        refreshChildActions(state, card);
        readChild(state, card, { force: true });
      }
    });
  }
  function resumeChild(state, card, batch) {
    if (state.resumeBatch && batch !== state.resumeBatch) return Promise.resolve({ outcome: "ineligible" });
    refreshChildActions(state, card, !!batch);
    if (card.resuming || card.resumeUnconfirmed) return Promise.resolve({ outcome: "ineligible" });
    // Single direct resume may be invoked when cached evidence is stale/unchecked;
    // the authoritative host check at action time (exact read + recheck) governs.
    // Batch retains the initial disabled guard to require evidence already built.
    if (batch && card.resume.disabled) return Promise.resolve({ outcome: "ineligible" });
    var host = bridge();
    if (!host || typeof host.send !== "function") return Promise.resolve({ outcome: "unavailable" });
    var childId = card.data.childId;
    var expectedGeneration = state.resumeGeneration;
    var expectedTurnId = state.resumeTurnId;
    // Resume the existing provider session without dispatching a prompt. A
    // linked replacement remains a separate, explicit action.
    var needsExactRead = !batch && (
      !card.detail ||
      card.detail.childId !== childId ||
      card.detailStale === true ||
      card.detailStoredOnly === true ||
      card.loadedResumeRevision !== resumeDetailRevision(card.data)
    );
    card.resuming = true;
    refreshChildActions(state, card, !!batch);
    card.resumeResult.setAttribute("data-acp-send-state", "sending");
    card.resumeResult.textContent = "Resuming…";
    var evidenceStep = needsExactRead
      ? readChild(state, card, {
          preservePage: true,
          force: true,
          exact: true,
          checkCurrent: function () {
            return active(state) && state.cards.get(childId) === card &&
              expectedGeneration === state.resumeGeneration &&
              expectedTurnId === state.resumeTurnId &&
              !state.resumeBatch;
          },
        })
      : Promise.resolve({ detail: card.detail, revision: resumeEvidenceRevision(card.data) });
    var resumePromise = Promise.resolve(evidenceStep).then(function (exactResult) {
      // The lane checked eligibility before this callback was queued, and a
      // refresh failure or scope change can invalidate the batch in between.
      // Recheck the batch token, generation, turn and evidence immediately
      // before the send so a superseded slot never dispatches.
      var stillEligible = active(state) && state.cards.get(childId) === card &&
        expectedGeneration === state.resumeGeneration && expectedTurnId === state.resumeTurnId;
      var exactOk = !needsExactRead || !!(exactResult && exactResult.detail && exactResult.detail.childId === childId);
      var rechecked = null;
      if (batch) {
        stillEligible = stillEligible && state.resumeBatch === batch &&
          batch.generation === state.resumeGeneration && batch.turnId === state.resumeTurnId &&
          !!(state.resumeCandidateIds && state.resumeCandidateIds.has(childId)) &&
          resumeEvidenceState(state, card) === "eligible";
      } else {
        rechecked = resumeStateForCard(state, card, { ignoreResuming: true });
        stillEligible = stillEligible && !state.resumeBatch && exactOk && !card.resumeUnconfirmed &&
          (rechecked.canResume || rechecked.canManualResume);
      }
      if (!stillEligible) {
        if (active(state) && state.cards.get(childId) === card) {
          card.resuming = false;
          refreshChildActions(state, card, !!batch);
          var reasonText = "Not resumed: the exact session is no longer eligible.";
          if (!batch) {
            if (needsExactRead && !exactOk && card.resumeReadError) {
              reasonText = "Not resumed: exact session check failed. Use Retry check to verify this row.";
            } else if (rechecked && !rechecked.canResume && !rechecked.canManualResume &&
                card.resumeReason && card.resumeReason.textContent) {
              reasonText = "Not resumed: " + resumeBlockedMessage(card).text;
            }
          }
          card.resumeResult.setAttribute("data-acp-send-state", "failed");
          card.resumeResult.textContent = reasonText;
        }
        return { outcome: "ineligible", __acpAborted: true };
      }
      var agentConfig = childConfig(card) || currentChildConfig(card);
      var sendPayload = {
        conversationId: state.taskId, childId: null,
        resumeChildId: childId, label: card.data.label || null,
        agentKind: card.data.agentKind,
        agentConfig: agentConfig, targetMode: card.data.targetMode, message: "",
        acknowledgedDirectBranch: card.data.targetMode === "current-branch",
      };
      if (typeof state.turnId === "string" && /^[A-Za-z0-9:._-]{1,256}$/.test(state.turnId)) {
        sendPayload.originTurnId = state.turnId;
      }
      return host.send(sendPayload);
    }).then(function (result) {
      if (result && result.__acpAborted === true) return { outcome: "ineligible" };
      if (result && typeof result === "object" && card.workflowReadiness && card.workflowReadiness.resume) {
        result.workflowReadiness = card.workflowReadiness.resume;
      }
      if (!active(state) || state.cards.get(childId) !== card) return { outcome: "stale" };
      var uncertain = resultIsUncertain(result);
      if (result && result.childId === childId && result.code === "resume_recovered_retry" &&
          result.delivery === "not-dispatched" && !uncertain) {
        card.detailStale = true;
        card.resumeResult.setAttribute("data-acp-send-state", "restored");
        card.resumeResult.textContent = "Saved claim restored. Check eligibility, then select Resume to reopen without sending a prompt.";
        return { outcome: "restored" };
      }
      if (!result || result.childId !== childId || result.resumed !== true ||
          result.status !== "running" || uncertain ||
          typeof result.error === "string" && result.error) {
        var errorText = result && typeof result.error === "string" ? result.error : null;
        var alreadyInFlight = !!(result && result.code === "resume_already_in_flight") ||
          !!(errorText && errorText.includes("resume_already_in_flight"));
        var unconfirmed = !errorText || uncertain || alreadyInFlight;
        if (unconfirmed) { card.resumeUnconfirmed = true; card.detailStale = true; }
        card.resumeResult.setAttribute("data-acp-send-state", unconfirmed ? "uncertain" : "failed");
        if (errorText && errorText.includes("CAPABILITY_DENIED")) card.resumeResult.textContent =
          "Resume failed: session resume is not available for this child (CAPABILITY_DENIED). " +
          "Start a linked replacement child instead.";
        else if (alreadyInFlight) card.resumeResult.textContent =
          "Resume failed: this child is already being resumed. Wait for the in-flight resume to finish, then retry.";
        else card.resumeResult.textContent = errorText
          ? resumeFailureMessage(result)
          : "Resume was not confirmed for this child. Check activity before retrying.";
        return { outcome: unconfirmed ? "uncertain" : "failed" };
      }
      card.resumeUnconfirmed = false;
      card.resumeResult.setAttribute("data-acp-send-state", "delivered");
      card.resumeResult.textContent = "Session reopened; ready for a follow-up.";
      card.data.status = result.status || "running";
      card.data.activityState = result.status || "running";
      if (card.detail) {
        card.detail.status = result.status || "running";
        card.detail.activityState = result.status || "running";
      }
      // Confirmed success clears Retry and stale counts; row now reads as reopened.
      card.detailStale = false;
      card.resumeEvidence = { generation: state.resumeScopeGeneration || 0, scopeGeneration: state.resumeScopeGeneration || 0, turnId: state.resumeTurnId, scopeKey: state.resumeScopeKey, epoch: state.acpEpoch, failureEpoch: state.snapshotFailureEpoch || 0, detail: card.detail, revision: resumeEvidenceRevision(card.data), outcome: "eligible" };
      if (state.resumeUnchecked && Array.isArray(state.resumeUnchecked.ids)) {
        state.resumeUnchecked.ids = state.resumeUnchecked.ids.filter(function (id) { return id !== card.data.childId; });
      }
      card.resuming = false;
      card.resume.disabled = true;
      // The pre-resume check described the closed session. The confirmed
      // reopen supersedes it, so the reopen's own observation must not also
      // read as a changed or failed check of the same row.
      card.resumeEvidence = null;
      card.resumeReadError = null;
      card.resumeReadBusy = false;
      if (state.resumeUnchecked && Array.isArray(state.resumeUnchecked.ids)) {
        state.resumeUnchecked.ids = state.resumeUnchecked.ids.filter(function (id) { return id !== childId; });
      }
      refreshChildActions(state, card);
      renderPage(state);
      // Direct row should now show Session reopened and hide Retry; ensure counts refreshed
      if (state.resumeCandidateIds && state.resumeCandidateIds.has(card.data.childId)) {
        try { var counts = resumeEvidenceCounts(state); void counts; } catch (_) {}
      }
      return readChild(state, card, { force: true }).then(function () {
        if (!active(state)) return { outcome: "resumed" };
        if (!batch && liveActivitySnapshot(state) && typeof host.list === "function" &&
            (card.data.resumed !== true || !Array.isArray(card.data.resumeTurnIds) || !card.data.resumeTurnIds.length)) {
          return load(state).then(function () {
            if (active(state)) {
              var refreshedCard = state.cards.get(childId) || card;
              if (refreshedCard.element.isConnected || (state.resumeCandidateIds && state.resumeCandidateIds.has(childId))) {
                refreshChildActions(state, refreshedCard);
                renderPage(state);
              }
            }
            return { outcome: "resumed" };
          });
        }
        if (card.element.isConnected || (state.resumeCandidateIds && state.resumeCandidateIds.has(childId))) {
          refreshChildActions(state, card);
          renderPage(state);
        }
        return { outcome: "resumed" };
      });
    }, function (error) {
      if (active(state) && state.cards.get(childId) === card) {
        var message = error && error.message ? error.message : "host did not confirm";
        var capabilityDenied = (error && error.code === "CAPABILITY_DENIED") || message.includes("CAPABILITY_DENIED");
        if (!capabilityDenied) { card.resumeUnconfirmed = true; card.detailStale = true; }
        card.resumeResult.setAttribute("data-acp-send-state", capabilityDenied ? "failed" : "uncertain");
        card.resumeResult.textContent = capabilityDenied
          ? "Resume failed: session resume is not available for this child (CAPABILITY_DENIED). " +
            "Start a linked replacement child instead."
          : "Resume was not confirmed. Check activity before retrying.";
      }
      return { outcome: (error && error.code === "CAPABILITY_DENIED") || /CAPABILITY_DENIED/.test(error && error.message || "") ? "failed" : "uncertain" };
    }).finally(function () {
      card.resuming = false;
      if (active(state) && (card.element.isConnected || (state.resumeCandidateIds && state.resumeCandidateIds.has(childId)))) {
        refreshChildActions(state, card);
        renderPage(state);
      }
    });
    return resumePromise;
  }
  async function interruptChildTurn(state, card) {
    refreshChildActions(state, card);
    if (card.interrupt.disabled) return;
    var host = bridge();
    var childId = card.data.childId;
    var messageId = card.interruptMessageId;
    card.interrupting = true;
    card.interruptResult.textContent = "Requesting interruption…";
    refreshChildActions(state, card);
    try {
      var result = await host.interruptTurn({ conversationId: state.taskId, childId: childId, messageId: messageId });
      if (!active(state) || state.cards.get(childId) !== card) return;
      card.interruptResult.textContent = result?.childId === childId &&
        result.interrupted === true && result.sessionRetained === true
        ? "Turn interrupted. Session open for follow-up."
        : "Interruption unconfirmed. Check activity before sending.";
    } catch (_) {
      if (active(state) && state.cards.get(childId) === card)
        card.interruptResult.textContent = "Interruption unconfirmed. Check activity before sending.";
    } finally {
      if (active(state) && state.cards.get(childId) === card) {
        card.interrupting = false;
        card.interrupt.disabled = true;
        readChild(state, card, { force: true });
      }
    }
  }
  function cancelChild(state, card) {
    refreshChildActions(state, card);
    if (card.cancel.disabled || card.cancelling) return;
    var rs = resumeStateForCard(state, card);
    var stopAutomaticFollowUp = rs.automaticFollowUp && rs.automaticPending;
    var host = bridge();
    var childId = card.data.childId;
    card.cancelling = true;
    refreshChildActions(state, card);
    card.cancelResult.setAttribute("data-acp-send-state", "sending");
    card.cancelResult.textContent = stopAutomaticFollowUp ? "Stopping automatic follow-up…" : "Requesting cancellation…";
    renderPage(state);
    Promise.resolve().then(function () {
      return host.cancel({ conversationId: state.taskId, childId: childId,
        ...(stopAutomaticFollowUp ? { stopAutomaticFollowUp: true } : {}),
        ...(validResumeTurnId(state.turnId) ? { sourceTurnId: validResumeTurnId(state.turnId) } : {}) });
    }).then(function (result) {
      if (!active(state) || (!card.element.isConnected && !(state.resumeCandidateIds && state.resumeCandidateIds.has(childId)))) return;
      var pending = result && result.childId === childId && result.status === "cancelling" && result.pending === true;
      var confirmed = result && result.childId === childId && result.cancelled === true && result.status === "cancelled";
      var stoppedRecovery = result && result.childId === childId && result.automaticResumeStopped === true;
      var fenced = result && result.childId === childId && result.closedAndFenced === true;
      card.cancelResult.setAttribute("data-acp-send-state", pending ? "pending" : confirmed || stoppedRecovery || fenced ? "delivered" : "failed");
      card.cancelResult.textContent = result && result.childId === childId &&
        result.status === "cancelling" && result.pending === true
          ? stoppedRecovery ? "Recovery stopped; session cleanup is still pending." : "Cancellation pending; not yet confirmed." :
        stoppedRecovery ? (stopAutomaticFollowUp ? "Automatic follow-up stopped. Session stays open." : "Automatic recovery stopped.") :
        fenced
          ? (result.transportDrained === true
              ? "Transport stopped and drained; session remains fenced for review (closing does not authorize resume)."
              : "Session fenced; transport cleanup remains unconfirmed.") :
        result && result.childId === childId && result.cancelled === true && result.status === "cancelled"
          ? "Session cancelled." :
        result && typeof result.error === "string" ? "Cancellation not confirmed: " + result.error :
          "Cancellation was not confirmed. Check activity before another action.";
      if (!fenced && !stopAutomaticFollowUp && (confirmed || stoppedRecovery || (result && result.status === "cancelled"))) {
        card.data.status = "cancelled";
        if (card.detail) card.detail.status = "cancelled";
        card.resumeResult.textContent = "";
        card.resumeResult.setAttribute("data-acp-send-state", "");
        card.resumeUnconfirmed = false;
        card.resume.disabled = true;
      } else if (pending) {
        card.data.status = "cancelling";
        if (card.detail) card.detail.status = "cancelling";
        card.resumeResult.textContent = "";
        card.resumeResult.setAttribute("data-acp-send-state", "");
        card.resume.disabled = true;
      }
      refreshChildActions(state, card);
      renderPage(state);
      load(state);
      readChild(state, card);
    }, function (error) {
      if (active(state) && (card.element.isConnected || (state.resumeCandidateIds && state.resumeCandidateIds.has(childId)))) {
        card.cancelResult.setAttribute("data-acp-send-state", "failed");
        card.cancelResult.textContent = "Cancellation failed: " + (error && error.message ? error.message : "host did not confirm");
      }
    }).finally(function () {
      card.cancelling = false;
      if (active(state) && (card.element.isConnected || (state.resumeCandidateIds && state.resumeCandidateIds.has(childId)))) {
        refreshChildActions(state, card);
        renderPage(state);
      }
    });
  }
  function closeFailedTurnChild(state, card) {
    refreshChildActions(state, card);
    if (!card.closeForReplacement || card.closeForReplacement.disabled || card.closingFailedTurn) return;
    var host = bridge();
    if (!host || typeof host.closeFailedTurn !== "function") return;
    var childId = card.data.childId;
    card.closingFailedTurn = true;
    refreshChildActions(state, card);
    card.closeResult.setAttribute("data-acp-send-state", "sending");
    card.closeResult.textContent = "Closing session with verified cleanup…";
    renderPage(state);
    Promise.resolve().then(function () {
      return host.closeFailedTurn({ conversationId: state.taskId, childId: childId });
    }).then(function (result) {
      if (!active(state) || (!card.element.isConnected && !(state.resumeCandidateIds && state.resumeCandidateIds.has(childId)))) return;
      if (!result || result.error || result.childId !== childId || result.closedForReplacement !== true || result.status !== "failed") {
        card.closeResult.setAttribute("data-acp-send-state", "failed");
        card.closeResult.textContent = "Verified closure refused: " +
          (result && typeof result.error === "string" ? result.error : "host did not confirm");
        return;
      }
      card.data.status = "failed";
      if (card.detail) {
        card.detail.status = "failed";
        if (result.recoveryDecision && result.recoveryDecision.schema === 1) {
          card.detail.recoveryDecision = result.recoveryDecision;
        }
      }
      card.resumeResult.textContent = "";
      card.resumeResult.setAttribute("data-acp-send-state", "");
      card.replacementBlock = null;
      card.replacementError = false;
      card.replacementAvailabilityKey = null;
      card.closeResult.setAttribute("data-acp-send-state", "delivered");
      card.closeResult.textContent = result.partialOutputPreserved
        ? "Session closed with verified cleanup; partial output preserved. Write a new replacement prompt below (previous prompt will not be replayed)."
        : "Session closed with verified cleanup. Write a new replacement prompt below.";
      card.followup.open = true;
      refreshChildActions(state, card);
      renderPage(state);
      load(state);
      readChild(state, card, { force: true });
    }, function (error) {
      if (active(state) && (card.element.isConnected || (state.resumeCandidateIds && state.resumeCandidateIds.has(childId)))) {
        card.closeResult.setAttribute("data-acp-send-state", "failed");
        card.closeResult.textContent = "Verified closure refused: " +
          (error && error.message ? error.message : "host did not confirm");
      }
    }).finally(function () {
      card.closingFailedTurn = false;
      if (active(state) && (card.element.isConnected || (state.resumeCandidateIds && state.resumeCandidateIds.has(childId)))) {
        refreshChildActions(state, card);
        renderPage(state);
      }
    });
  }
  // Inline and Workbench placements of one chat ask for the same evidence at the
  // same time. An identical automatic read in flight is shared, never cached.
  // One the host has not answered within the slot lease is not joined again.
  var sharedReads = new Map();
  function sharedRead(host, params, evidence) {
    if (evidence === null) return host.read(params);
    var key = JSON.stringify(params) + evidence;
    var entry = sharedReads.get(key);
    if (!entry || entry.host !== host || Date.now() - entry.startedAt >= TIMING_SLOT_LEASE_MS) {
      entry = { host: host, startedAt: Date.now(), sequence: ++evidenceSequence, reply: Promise.resolve(host.read(params)) };
      sharedReads.set(key, entry);
      var release = function () { if (sharedReads.get(key) === entry) sharedReads.delete(key); };
      entry.reply.then(release, release);
      return entry.reply;
    }
    // A placement that joins gets its own copy, dated by when the request started.
    return entry.reply.then(function (result) {
      return result && typeof result === "object" ? { ...result, acpReadSequence: entry.sequence,
        child: result.child && { ...result.child } } : result;
    });
  }
  // Timing metadata is secondary. Every panel and chat in this window shares a
  // small number of page reads; chats take turns, and a card keeps its place in
  // line when a newer walk replaces its queued one.
  var TIMING_READ_CONCURRENCY = 2;
  var TIMING_SLOT_LEASE_MS = 30000;
  var TIMING_SKIPPED = {};
  var activeTimingReads = 0;
  var timingQueues = new Map();
  function withTimingSlot(chat, owner, start) {
    return new Promise(function (resolve, reject) {
      var queue = timingQueues.get(chat);
      if (!queue) timingQueues.set(chat, queue = new Map());
      var replaced = queue.get(owner);
      queue.set(owner, { start: start, resolve: resolve, reject: reject });
      if (replaced) replaced.resolve(TIMING_SKIPPED);
      pumpTimingReads();
    });
  }
  function pumpTimingReads() {
    while (activeTimingReads < TIMING_READ_CONCURRENCY && timingQueues.size) {
      var turn = timingQueues.entries().next().value;
      var chat = turn[0], queue = turn[1];
      var first = queue.entries().next().value;
      queue.delete(first[0]);
      timingQueues.delete(chat);
      if (queue.size) timingQueues.set(chat, queue);
      runTimingRead(first[1]);
    }
  }
  function runTimingRead(job) {
    activeTimingReads += 1;
    var held = true, lease = null;
    function release() {
      if (!held) return;
      held = false;
      if (lease !== null) clearTimeout(lease);
      activeTimingReads -= 1;
      pumpTimingReads();
    }
    var reply;
    try { reply = Promise.resolve(job.start()); } catch (error) { reply = Promise.reject(error); }
    // A host that never answers must not stop timing everywhere.
    lease = setTimeout(release, TIMING_SLOT_LEASE_MS);
    reply.then(function (value) { release(); job.resolve(value); }, function (error) { release(); job.reject(error); });
  }
  // Card reads finish one by one; draw the page once per frame for all of them.
  function scheduleQuietRender(state) {
    if (typeof requestAnimationFrame !== "function" || document.visibilityState !== "visible") {
      renderPage(state, undefined, undefined, { quiet: true });
      return;
    }
    if (state.quietRenderQueued) return;
    state.quietRenderQueued = true;
    requestAnimationFrame(function () {
      state.quietRenderQueued = false;
      if (active(state)) renderPage(state, undefined, undefined, { quiet: true });
    });
  }
  // A few detail reads at a time: every one is host work on the app's main
  // process, and cards with no messages yet go first.
  var CARD_READ_CONCURRENCY = 4;
  // An automatic read needs a current list; an explicit refresh of the same
  // card keeps its own authority when the two meet in the queue.
  function queueCardReads(state, cards, forceDetails, automatic) {
    var queue = state.cardReadQueue || (state.cardReadQueue = new Map());
    cards.forEach(function (card) {
      var queued = queue.get(card);
      var force = forceDetails || card.followUpRefreshWanted === true;
      var explicit = forceDetails === true && automatic !== true;
      queue.set(card, { force: force || queued !== undefined && queued.force,
        automatic: !explicit && (queued === undefined || queued.automatic) });
    });
    pumpCardReads(state);
  }
  function pumpCardReads(state) {
    var queue = state.cardReadQueue;
    while (queue && queue.size && (state.activeCardReads || 0) < CARD_READ_CONCURRENCY) {
      var next = null;
      for (var candidate of queue.keys()) {
        if (!next) next = candidate;
        if (!candidate.detail) { next = candidate; break; }
      }
      var request = queue.get(next);
      queue.delete(next);
      if (!active(state) || state.cards.get(next.data.childId) !== next || !next.element.open && !next.followUpRefreshWanted) continue;
      // A card that is already reading only notes the request. Taking a slot to
      // wait for that read would let unanswered cards fill the queue again.
      if (next.reading) {
        readChild(state, next, { preservePage: true, force: request.force, automatic: request.automatic });
        continue;
      }
      state.activeCardReads = (state.activeCardReads || 0) + 1;
      startCardRead(state, next, request);
    }
  }
  function startCardRead(state, card, request) {
    var held = true, lease = null;
    function done() {
      if (!held) return;
      held = false;
      clearTimeout(lease);
      state.activeCardReads -= 1;
      pumpCardReads(state);
    }
    // A host that never answers must not stop the other cards.
    lease = setTimeout(done, TIMING_SLOT_LEASE_MS);
    readChild(state, card, { preservePage: true, force: request.force, automatic: request.automatic, queued: true }).then(done, done);
  }
  function detailRevision(item) {
    var activity = item.lastActivity || {};
    return JSON.stringify([item.status, item.activityState, activity.messageId, activity.stage, activity.at,
      item.totalMessages, item.hostMessages, item.agentReplies, item.historyHead && item.historyHead.seq, item.messageTiming, item.followUps, item.automaticResume,
      item.automaticResume && item.automaticResume.followUp ? [item.automaticResume.followUp.phase ?? null, item.automaticResume.followUp.delivery ?? null] : null]);
  }
  // The timing metadata is read in the background, after the verified stored
  // messages have painted. The walk reuses a complete cache for the same
  // journal head, stops when the card is collapsed or retired, and reports a
  // partial result when it is interrupted or reaches its page budget.
  var TIMING_WALK_MAX_PAGES = 64;
  function loadTiming(state, card, host, canRead) {
    if (!host || typeof host.read !== "function" || !liveActivityCard(state, card)) return;
    var failureEpoch = state.snapshotFailureEpoch, acpEpoch = state.acpEpoch;
    // A verified complete cache for the head this card observed is reused
    // before any request is issued, so a card whose timing is already
    // complete for that head does not ask for it again.
    var observed = typeof card.journalHead === "string" ? card.journalHead : null;
    var reusable = null;
    [card.timingHistoryComplete, card.timingHistory].forEach(function (candidate) {
      if (reusable !== null || !candidate || candidate.view !== "timing") return;
      if (candidate.nextBeforeSeq !== null || candidate.metadataIncomplete === true) return;
      if (!Array.isArray(candidate.entries)) return;
      if (observed === null || journalHeadId(candidate.head ?? null) !== observed) return;
      reusable = candidate;
    });
    if (reusable !== null) {
      // The cache is reused, so no walk is outstanding and an in-flight walk
      // cannot publish over it.
      card.timingGeneration = (card.timingGeneration || 0) + 1;
      card.timingPending = false;
      card.timingHistory = reusable;
      // The timing page belongs to this card. Rebuilding this row is enough:
      // a full render rebuilds every card in the list, and each rebuild costs
      // a style recalc and a layout pass for the window.
      card.renderSignature = null;
      scheduleQuietRender(state);
      return;
    }
    var generation = card.timingGeneration = (card.timingGeneration || 0) + 1;
    card.timingPending = true;
    var entries = [], incomplete = false, head = null, initialHead = null, cursor = null, pages = 0;
    var cached = card.timingHistory;
    // The last complete snapshot is retained separately, so a failed or
    // partial walk can be told apart from a complete one and cannot replace
    // it with an incomplete result.
    var completeCache = card.timingHistoryComplete;
    function owned() {
      // A collapsed card must not keep paging in the background.
      return active(state) && card.element.isConnected && card.element.open &&
        state.cards.get(card.data.childId) === card && card.timingGeneration === generation &&
        liveActivityCard(state, card) && state.snapshotFailureEpoch === failureEpoch && state.acpEpoch === acpEpoch &&
        (!canRead || canRead());
    }
    function foregroundPending() {
      if (state.resumeChecking || state.resumeBatch) return true;
      var pending = false;
      state.cards.forEach(function (other) {
        if (other && other.element && other.element.open && other.reading === true && other.detailStale === true) pending = true;
      });
      return pending;
    }
    function publish() {
      card.timingPending = false;
      card.timingHistory = { view: "timing", entries: entries, nextBeforeSeq: cursor,
        metadataIncomplete: incomplete, head: head };
      if (cursor === null && incomplete !== true) card.timingHistoryComplete = card.timingHistory;
      // The timing page belongs to this card. Rebuilding this row is enough:
      // a full render rebuilds every card in the list, and each rebuild costs
      // a style recalc and a layout pass for the window.
      card.renderSignature = null;
      scheduleQuietRender(state);
    }
    function step() {
      if (!owned()) return Promise.resolve();
      if (foregroundPending()) return new Promise(function (resolve) { setTimeout(resolve, 50); }).then(step);
      var before = cursor;
      var params = { conversationId: state.taskId, childId: card.data.childId,
        historyView: "timing", ...(before === null ? {} : { historyBeforeSeq: before }),
        historyLimit: 128 };
      var evidence = JSON.stringify([detailRevision(card.data), state.acpEpoch, !taskAcpOn(state.taskId)]);
      // The same page already in flight for another placement costs no slot.
      var joining = sharedReads.has(JSON.stringify(params) + evidence);
      // Ownership is checked again when the turn comes: a collapsed, replaced or
      // invalidated walk never reaches the host.
      var start = function () { return owned() ? sharedRead(host, params, evidence) : TIMING_SKIPPED; };
      return (joining ? Promise.resolve(start()) : withTimingSlot(state.taskId, card, start)).then(function (result) {
        if (result === TIMING_SKIPPED || !owned()) return;
        if (result && typeof result.error === "string" && result.error !== "") throw new Error(result.error);
        var page = result && (result.history || result.child && result.child.history);
        if (!page || !Array.isArray(page.entries)) throw new Error("Timing history is unavailable");
        var pageHead = JSON.stringify(page.head ?? null);
        if (head === null) {
          head = page.head ?? null;
          initialHead = pageHead;
          // A complete cache for the same head is reused instead of walked
          // again. The cache is only replaced once the walk has something
          // better to publish.
          if (completeCache && completeCache.view === "timing" && JSON.stringify(completeCache.head ?? null) === initialHead &&
              completeCache.nextBeforeSeq === null && completeCache.metadataIncomplete !== true &&
              Array.isArray(completeCache.entries) && completeCache.entries.length >= page.entries.length) {
            card.timingPending = false;
            card.timingHistory = completeCache;
            // The timing page belongs to this card. Rebuilding this row is enough:
            // a full render rebuilds every card in the list, and each rebuild costs
            // a style recalc and a layout pass for the window.
            card.renderSignature = null;
            scheduleQuietRender(state);
            return;
          }
        } else if (pageHead !== initialHead) {
          throw new Error("Timing history changed");
        }
        // The cursor of a page is either the end of the history or a
        // positive sequence that moves towards the start. A first page has no
        // cursor to compare against, but it still has to name a usable one.
        if (!(page.nextBeforeSeq === null ||
            (Number.isSafeInteger(page.nextBeforeSeq) && page.nextBeforeSeq > 0 &&
              (before === null || page.nextBeforeSeq < before))))
          throw new Error("Timing history did not advance");
        entries = page.entries.concat(entries);
        incomplete = incomplete || page.metadataIncomplete === true || result.historyIncomplete === true;
        cursor = page.nextBeforeSeq;
        pages += 1;
        if (noteJournalHead(card, page.head)) {
          // The journal head advanced. The completion the stored messages
          // claimed is scoped to the head it was made at, so the message list
          // is rendered again against the new head.
          renderMessages(state, card);
        }
        if (cursor === null) { publish(); return; }
        if (pages >= TIMING_WALK_MAX_PAGES) {
          // The walk is bounded. An unfinished walk is published as partial
          // timing rather than as a complete history.
          incomplete = true;
          publish();
          return;
        }
        return new Promise(function (resolve) { setTimeout(resolve, 0); }).then(step);
      }).catch(function () {
        if (!owned()) return;
        incomplete = true;
        // A walk that failed before its first page keeps the prior cache. The
        // result is reported as incomplete rather than as an empty history.
        // The last complete snapshot is the better fallback, and it stays
        // retained separately.
        var fallback = (completeCache && Array.isArray(completeCache.entries) && completeCache.entries.length)
          ? completeCache : cached;
        if (entries.length === 0 && fallback && Array.isArray(fallback.entries) && fallback.entries.length) {
          entries = fallback.entries.slice();
          head = fallback.head ?? null;
          cursor = fallback.nextBeforeSeq ?? null;
        }
        publish();
      });
    }
    void step();
  }
  // A collapse, a retirement or an ACP epoch change invalidates the walks
  // this card started. A late reply from an invalidated walk cannot publish,
  // and the reopen restarts the work that did not finish.
  function invalidateCardWalks(card) {
    if (!card) return;
    card.timingGeneration = (card.timingGeneration || 0) + 1;
    card.historyGeneration = (card.historyGeneration || 0) + 1;
    if (card.historyLoading === true) card.historyRestart = true;
  }
  function awaitingUncertainFollowUpReceipt(card) {
    return !!(card && card.pendingUncertainDraft && card.pendingUncertainDraft.messageId);
  }
  function needsCompactRead(card) {
    return !card.detailStoredOnly && (card.compactPending?.messageId || card.compactFeedback?.receipt ||
      ["queued", "sending", "held"].includes(card.compactHostState));
  }
  function readChild(state, card, options) {
    options = options || {};
    var childId = card.data.childId;
    function owned() { return active(state) && state.cards.get(childId) === card &&
      (card.element.isConnected || (options.exact === true && state.resumeCandidateIds && state.resumeCandidateIds.has(childId))); }
    if (!owned()) return Promise.resolve();
    const request = { automatic: options.automatic === true || !options.force, exact: options.exact === true,
      failureEpoch: state.snapshotFailureEpoch, hardFailureEpoch: state.snapshotHardFailureEpoch || 0,
      acpEpoch: state.acpEpoch, storedOnly: !taskAcpOn(state.taskId) };
    function permitsRead(read) {
      if (read.acpEpoch !== state.acpEpoch || read.storedOnly !== !taskAcpOn(state.taskId)) return false;
      if (read.exact && (read.failureEpoch !== state.snapshotFailureEpoch || options.checkCurrent?.() !== true)) return false;
      if (!read.automatic) return true;
      // A busy list says nothing against this exact same-chat read. Show its
      // messages; actions stay gated on a fresh list.
      if (!read.exact && card.data.savedFallback !== true &&
          read.hardFailureEpoch === (state.snapshotHardFailureEpoch || 0) && busyDisplaySnapshot(state, read.storedOnly))
        return true;
      return read.failureEpoch === state.snapshotFailureEpoch && card.data.savedFallback !== true &&
        (read.storedOnly ? freshSnapshot(state) : liveActivitySnapshot(state));
    }
    if (!permitsRead(request)) return Promise.resolve();
    if (card.reading) {
      if (request.exact) {
        // The foreground and queued timing reads are not evidence for this
        // check. Wait for them, then issue a distinct exact read.
        return card.readPromise.then(function () {
          if (owned() && permitsRead(request)) return readChild(state, card, options);
        });
      }
      // Preserve a queued explicit refresh only within its original ACP epoch.
      if (options.force && (!card.readAgain || !permitsRead(card.readAgain) || card.readAgain.automatic))
        card.readAgain = request;
      return card.readPromise || Promise.resolve();
    }
    var host = bridge();
    if (!host || typeof host.read !== "function") {
      card.readStatus.setAttribute("data-acp-read-state", "failed");
      card.readStatus.textContent = "ACP child read is unavailable from the host.";
      return Promise.resolve();
    }
    var revision = detailRevision(card.data);
    var summaryAtRead = followUpSummaryKey(card.data.followUps);
    var readSequence = ++evidenceSequence;
    var preResumeRevision = resumeEvidenceRevision(card.data);
    var listResumeRevision = card.listResumeRevision;
    var expectedStoredOnly = !taskAcpOn(state.taskId);
    if (!options.force && !awaitingUncertainFollowUpReceipt(card) && !needsCompactRead(card) &&
        card.detail && !card.detailStale && card.loadedRevision === revision &&
        !resumeRowChangedSinceRead(card) && card.detailStoredOnly === expectedStoredOnly) {
      renderMessages(state, card);
      refreshChildActions(state, card);
      return Promise.resolve();
    }
    var resumeUnconfirmedAtStart = card.resumeUnconfirmed === true;
    var compactReceipt = card.compactFeedback?.receipt ? card.compactFeedback : null;
    card.reading = true;
    var followUpWanted = card.followUpRefreshWanted === true;
    card.followUpRefreshWanted = false;
    card.readAllowedCandidate = options.exact === true;
    card.readExactInFlight = options.exact === true;
    card.detailStale = true;
    refreshChildActions(state, card);
    card.refresh.disabled = true;
    card.readStatus.setAttribute("data-acp-read-state", "pending");
    card.readStatus.textContent = card.detail ? "Refreshing stored messages; showing the previous snapshot…" : "Loading exact stored messages…";
    function applyReadFailure(errorLike) {
      // The next list retries a queue change that this read did not deliver.
      if (card.followUpSummaryKey !== undefined && card.detail &&
          card.detail.listSummaryAtRead !== card.followUpSummaryKey) card.followUpRefreshWanted = true;
      var busy = !!(errorLike && errorLike.code === "STORE_BUSY");
      var msg = errorLike && (errorLike.error || errorLike.message) ? String(errorLike.error || errorLike.message) : "host did not confirm";
      var hasPriorDetail = !!(card.detail && card.detail.childId === childId);
      card.resumeReadError = msg;
      card.resumeReadBusy = busy;
      if (hasPriorDetail) {
        card.readStatus.setAttribute("data-acp-read-state", busy ? "stale" : "failed");
        card.readStatus.textContent = busy
          ? "The stored messages are busy; showing the previous snapshot…"
          : "Child read failed; previous messages retained: " + msg;
      } else {
        card.readStatus.setAttribute("data-acp-read-state", "failed");
        card.readStatus.textContent = busy
          ? "Session details are busy right now; try again."
          : "Child read failed: " + msg;
      }
      refreshChildActions(state, card);
    }
    card.readPromise = Promise.resolve().then(function () {
      if (!owned() || !permitsRead(request)) return;
      // The verified stored messages must paint without waiting for the
      // timing metadata. The timing page is a separate background read.
      if (request.exact || resumeUnconfirmedAtStart)
        return host.read({ conversationId: state.taskId, childId: childId, resumePreflight: true });
      return sharedRead(host, { conversationId: state.taskId, childId: childId },
        request.automatic ? JSON.stringify([revision, request.acpEpoch, request.storedOnly]) : null);
    }).then(function (result) {
      if (!owned() || !permitsRead(request)) return;
      if (result && typeof result.error === "string" && result.error !== "") {
        // A busy journal is not a verification failure. When a previous
        // snapshot is on screen it stays marked stale; on first load no
        // prior snapshot exists, so the status says busy without claiming one.
        applyReadFailure(result);
        return;
      }
      if (renderDetail(state, card, result, options.preservePage, { listSummaryAtRead: summaryAtRead,
        readSequence: result.acpReadSequence || readSequence })) {
        if (!result.storedOnly && !card.detail.followUps?.recoveryPending &&
            compactReceipt && card.compactFeedback === compactReceipt) {
          card.compactFeedback = null;
        }
        if (!result.storedOnly) {
          if (options.exact && card.resumeResult.getAttribute("data-acp-send-state") === "restored") {
            card.resumeResult.textContent = "";
            card.resumeResult.removeAttribute("data-acp-send-state");
          }
          card.resumeReadError = null;
          card.resumeReadBusy = false;
          card.loadedResumeRevision = resumeDetailRevision(card.data);
          card.loadedListResumeRevision = listResumeRevision;
        }
        if (resumeUnconfirmedAtStart && !result.storedOnly) {
          var stillInFlightResume = !!(result.child && (result.child.resumeInFlight === true ||
            result.child.code === "resume_already_in_flight"));
          if (!stillInFlightResume) {
            card.resumeUnconfirmed = false;
            if (result.child && result.child.status === "running" &&
                !retainedFailedTurn(result.child) && !recoveryInProgress(result.child)) {
              card.resumeResult.setAttribute("data-acp-send-state", "delivered");
              card.resumeResult.textContent = "Session reopened; ready for a follow-up.";
            } else {
              card.resumeResult.setAttribute("data-acp-send-state", "");
              card.resumeResult.textContent = "";
            }
          }
        }
        if (!request.exact && !result.storedOnly) loadTiming(state, card, host, function () {
          return permitsRead(request) && liveActivityCard(state, card) && request.failureEpoch === state.snapshotFailureEpoch;
        });
        if (request.exact) {
          // The eligibility batch refreshes the list once, after its reads.
          // The read changed this card, so its own row is rebuilt below.
          // Every other card is left alone: a rebuild replaces the whole row,
          // and each one costs a style recalc and a layout pass for the
          // window.
          card.renderSignature = null;
          renderPage(state, undefined, undefined, { quiet: true });
          if (!result.storedOnly) {
            return { detail: result.child, revision: preResumeRevision,
              postDetailRevision: resumeEvidenceRevision(card.data) };
          }
          return;
        }
        card.loadedRevision = revision;
        if (!result.storedOnly && result.child.status !== card.data.status &&
            request.failureEpoch === state.snapshotFailureEpoch && liveActivityCard(state, card) && !state.loading)
          // The list has to catch up with the status the read found. A quiet
          // list still rebuilds the card whose status moved, and leaves the
          // rest of the list alone.
          return load(state, false, { quiet: true });
      }
    }, function (error) {
      if (!owned() || !permitsRead(request)) return;
      applyReadFailure(error);
    }).finally(function () {
      card.reading = false;
      card.readAllowedCandidate = false;
      card.readExactInFlight = false;
      card.readPromise = null;
      if (!owned()) return;
      card.refresh.disabled = false;
      // A dropped result did not deliver the queue change, so ask again later.
      if (followUpWanted && !permitsRead(request)) card.followUpRefreshWanted = true;
      if (!permitsRead(request) && card.readStatus.getAttribute("data-acp-read-state") === "pending") {
        card.readStatus.setAttribute("data-acp-read-state", "");
        card.readStatus.textContent = "Detail refresh is held until the session list refreshes.";
      }
      refreshChildActions(state, card);
      // The read may have changed this card's own content, so its row is
      // rebuilt. A quiet render leaves every other card untouched, which is
      // what keeps an open card's periodic read from rebuilding the whole
      // session list several times a cycle.
      card.renderSignature = null;
      scheduleQuietRender(state);
      var again = card.readAgain;
      if (!again && !request.exact && (revision !== detailRevision(card.data) ||
          !state.resumeChecking && listResumeRevision !== card.listResumeRevision))
        again = { ...request, automatic: true };
      // ACP was switched while this read was in flight, so its result was
      // dropped. The list may have loaded meanwhile without starting another
      // read, so ask again under the current ACP state.
      if (request.acpEpoch !== state.acpEpoch && (!again || !permitsRead(again)))
        again = { automatic: true, exact: false, failureEpoch: state.snapshotFailureEpoch,
          acpEpoch: state.acpEpoch, storedOnly: !taskAcpOn(state.taskId) };
      card.readAgain = null;
      if (again && permitsRead(again) &&
          ((card.element.isConnected && card.element.open) || (again.exact && state.resumeCandidateIds.has(childId)))) {
        // A queued read gives its slot back first, so a card that keeps
        // changing takes turns with the others.
        if (options.queued && !again.exact) {
          queueCardReads(state, [card], true, again.automatic);
          return;
        }
        return readChild(state, card, { preservePage: true, force: true, automatic: again.automatic, exact: again.exact });
      }
    });
    return card.readPromise;
  }
  var sessionDetailsStores = new Map();
  function sessionDetailsStoreFor(taskId) {
    var key = String(taskId || "");
    var store = sessionDetailsStores.get(key);
    if (store) sessionDetailsStores.delete(key);
    else store = new Map();
    sessionDetailsStores.set(key, store);
    while (sessionDetailsStores.size > 16) sessionDetailsStores.delete(sessionDetailsStores.keys().next().value);
    return store;
  }
  function rememberSessionDetailsOpen(state, childId, open) {
    if (!state || !childId) return;
    var store = state.sessionDetailsOpen || (state.sessionDetailsOpen = sessionDetailsStoreFor(state.taskId));
    var next = open === true;
    store.delete(childId);
    store.set(childId, next);
    while (store.size > 200) store.delete(store.keys().next().value);
  }
  function createCard(state, item) {
    var card = { data: item, detail: null, allMessages: [], historyBeforeSeq: undefined, historyLoading: false,
      historyError: null, historyExhausted: false, historyPartial: false, journalHead: null, historyCompleteHead: null,
      historyCursorHead: null,
      historyRestart: false, historyGeneration: 0, timingPending: false,
      page: 0, earlierCount: 0, loadedAll: false, reading: false,
      sending: false, cancelling: false, resuming: false, closingFailedTurn: false };
    // A filter or reveal can show a card between lists. Start from its listed row,
    // so the next list can still show that the resume evidence changed.
    card.listResumeRevision = resumeEvidenceRevision(item);
    card.element = node("details");
    card.element.open = state.activityCardDefaultOpen === true;
    // The body of a card is built once the reader opens it. A card that was
    // never opened shows its heading alone, which is what a collapsed card
    // displays anyway.
    card.bodyBuilt = card.element.open === true;
    card.element.setAttribute("data-acp-session-card", item.childId);
    card.heading = node("summary");
    card.heading.style.cssText = "cursor:pointer;font-weight:600";
    card.metricsBody = node("div");
    card.metricsBody.setAttribute("data-acp-metrics-body", "");
    var detailsStore = state.sessionDetailsOpen || (state.sessionDetailsOpen = sessionDetailsStoreFor(state.taskId));
    card.sessionDetails = node("details");
    card.sessionDetails.open = detailsStore.get(item.childId) === true;
    card.sessionDetails.setAttribute("data-acp-session-details", "");
    card.sessionDetailsSummary = node("summary");
    card.sessionDetailsSummary.setAttribute("data-acp-session-details-summary", "");
    card.sessionDetailsTitle = node("span", "Session details");
    card.sessionDetailsTitle.setAttribute("data-acp-session-details-title", "");
    card.sessionDetailsNote = node("span", "Identity, access, cost, IDs, workspace & timestamps");
    card.sessionDetailsNote.setAttribute("data-acp-session-details-note", "");
    card.sessionDetailsSummary.append(card.sessionDetailsTitle, card.sessionDetailsNote);
    card.meta = node("small");
    card.meta.setAttribute("data-acp-session-meta", "");
    card.sessionDetails.append(card.sessionDetailsSummary, card.meta);
    card.sessionDetails.addEventListener("toggle", function (event) {
      if (event.target !== card.sessionDetails) return;
      rememberSessionDetailsOpen(state, (card.data && card.data.childId) || item.childId, card.sessionDetails.open === true);
    });
    card.latest = node("small");
    card.latest.style.cssText = "display:block;overflow-wrap:anywhere";
    // The replacement link is visible on the card body and stays independent
    // of the status bucket/grouping. The action reveals the exact predecessor
    // or successor through the same reveal path as the activity shortcut and
    // Resume's "View activity" jump.
    card.replacement = node("div");
    card.replacement.setAttribute("data-acp-replacement", "");
    card.replacement.style.cssText = "margin:8px 0;display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:.9em";
    card.replacementText = node("span");
    card.replacementText.setAttribute("data-acp-replacement-summary", "");
    card.replacementPredecessor = node("button", "Open predecessor session");
    card.replacementPredecessor.type = "button";
    card.replacementPredecessor.setAttribute("data-acp-action-open-predecessor", "");
    card.replacementPredecessor.hidden = true;
    card.replacementSuccessor = node("button", "Open replacement session");
    card.replacementSuccessor.type = "button";
    card.replacementSuccessor.setAttribute("data-acp-action-open-replacement", "");
    card.replacementSuccessor.hidden = true;
    card.replacementPredecessor.addEventListener("click", function () {
      if (card.replacementPredecessorId) revealChild(state, { childId: card.replacementPredecessorId }, false);
    });
    card.replacementSuccessor.addEventListener("click", function () {
      if (card.replacementSuccessorId) revealChild(state, { childId: card.replacementSuccessorId }, false);
    });
    card.replacementStatus = node("p");
    card.replacementStatus.setAttribute("role", "status");
    card.replacementStatus.setAttribute("data-acp-replacement-status", "");
    card.replacementStatus.setAttribute("data-acp-send-state", "");
    card.replacementStatus.style.cssText = "flex-basis:100%;font-size:.82em;margin:5px 0;overflow-wrap:anywhere";
    card.replacementWriteNew = node("button", "Write a new replacement prompt");
    card.replacementWriteNew.type = "button";
    card.replacementWriteNew.setAttribute("data-acp-action-replacement-new-prompt", "");
    card.replacementWriteNew.hidden = true;
    card.replacementWriteNew.addEventListener("click", function () {
      card.followup.open = true;
      if (!card.element.open) card.element.open = true;
      if (typeof card.draft.focus === "function") card.draft.focus({ preventScroll: true });
      if (typeof card.draft.scrollIntoView === "function")
        card.draft.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
      refreshChildActions(state, card);
    });
    card.replacementPrompt = node("details");
    card.replacementPrompt.setAttribute("data-acp-replacement-prompt", "");
    card.replacementPrompt.style.cssText = "flex-basis:100%";
    card.replacementPrompt.hidden = true;
    card.replacementPromptSummary = node("summary", "Review the recorded prompt");
    card.replacementPromptText = node("pre");
    card.replacementPromptText.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;max-height:12rem;overflow:auto;margin:6px 0";
    card.replacementPrompt.append(card.replacementPromptSummary, card.replacementPromptText);
    card.replacement.append(card.replacementText, card.replacementPredecessor,
      card.replacementSuccessor, card.replacementWriteNew);
    card.readStatus = node("p", "Expand to load this child's stored conversation.");
    card.readStatus.setAttribute("data-acp-read-status", "");
    card.refresh = node("button", "Refresh details");
    card.refresh.type = "button";
    card.refresh.addEventListener("click", function () { readChild(state, card, { force: true }); });
    card.copyDiagnostics = node("button", "Copy diagnostics");
    card.copyDiagnostics.type = "button";
    card.copyDiagnostics.title = "Copy a bounded diagnostic snapshot without message bodies or credentials";
    card.copyDiagnostics.setAttribute("aria-label", "Copy diagnostics for this ACP session");
    card.copyDiagnostics.addEventListener("click", function () { copyText(sessionDiagnostics(state, card), card.copyStatus); });
    card.timeline = node("ul");
    card.timeline.style.cssText = "padding-left:1.25rem;max-height:14rem;overflow:auto";
    card.messages = node("div");
    card.messages.setAttribute("data-acp-session-messages", "");
    card.conversation = node("details");
    card.conversation.open = false;
    card.conversation.setAttribute("data-acp-conversation", "");
    card.messageSummary = node("summary", "Read messages · Counts not loaded");
    card.messageSummary.setAttribute("data-acp-message-summary", "");
    card.conversation.addEventListener("toggle", function (event) {
      if (event.target !== card.conversation || !card.conversation.open) return;
      card.earlierCount = 0;
      card.loadedAll = false;
      renderMessages(state, card);
    });
    card.pager = node("span");
    card.pager.style.cssText = "font-size:.82em;min-width:10rem;text-align:center";
    card.loadEarlier = node("button", "Load 2 earlier messages");
    card.loadEarlier.type = "button";
    card.loadEarlier.setAttribute("data-acp-load-earlier", "");
    card.loadEarlier.setAttribute("aria-label", "Load 2 earlier messages");
    card.loadEarlier.disabled = true;

    // A raw walk is bound to one journal head. A page that was read at
    // another head cannot move the cursor or certify a completion, and a
    // walk that keeps restarting stops and reports partial history instead
    // of repeating forever.
    var RAW_HISTORY_WALK_MAX_RESTARTS = 3;
    function fetchEarlierHistory(loadAll, explicit) {
      var failureEpoch = state.snapshotFailureEpoch;
      var acpEpoch = state.acpEpoch;
      function canContinue() {
        return state.snapshotFailureEpoch === failureEpoch && state.acpEpoch === acpEpoch && freshSnapshot(state);
      }
      // An owner can request a stored page while the live list is stale.
      // An automatic restart must wait for a verified activity snapshot.
      if (!explicit && !canContinue()) return Promise.resolve();
      if (card.historyLoading) {
        // A walk is in flight. It cannot start its own replacement, so the
        // restart is kept until that walk settles.
        card.historyRestart = true;
        renderMessages(state, card);
        return Promise.resolve();
      }
      if (historyIsComplete(card)) {
        renderMessages(state, card);
        return Promise.resolve();
      }
      var host = bridge();
      if (!host || typeof host.read !== "function") {
        renderMessages(state, card);
        return Promise.resolve();
      }
      card.historyLoading = true;
      card.historyError = null;
      card.historyPartial = false;
      card.historyLoadAll = loadAll === true;
      // The restart is consumed here, because this walk replaces it.
      card.historyRestart = false;
      renderMessages(state, card);
      var lastSeq = card.historyBeforeSeq;
      var countBefore = (card.allMessages || []).length;
      var targetCount = loadAll ? Infinity : countBefore + 2;
      var pagesRead = 0;
      var restarts = 0;
      // The walk stops when it is invalidated: a collapse, a retirement or an
      // ACP epoch change.
      var walkGeneration = card.historyGeneration || 0;

      function pauseForStaleSnapshot() {
        card.historyPartial = true;
        card.historyRestart = true;
      }
      function step() {
        var automatic = !explicit || pagesRead > 0;
        // A walk that was invalidated must not issue another request. A
        // scheduled yield after a collapse would otherwise page once more
        // against a head the card no longer observes.
        if (card.historyGeneration !== walkGeneration || !card.element.open ||
            !card.element.isConnected) {
          card.historyRestart = true;
          return Promise.resolve();
        }
        if (automatic && !canContinue()) {
          pauseForStaleSnapshot();
          return Promise.resolve();
        }
        pagesRead++;
        var args = { conversationId: state.taskId, childId: card.data.childId,
          includeHistory: true, historyBeforeSeq: card.historyBeforeSeq, historyLimit: 16 };
        var expectedHead = card.historyCursorHead;
        if (expectedHead != null) {
          // The continuation cursor is bound to the head it was taken at, so
          // the host can tell a page of another head from its own.
          args.historyExpectSeq = expectedHead.seq;
          args.historyExpectHash = expectedHead.hash;
        }
        return host.read(args).then(function (result) {
          if (!active(state) || !card.element.isConnected) return;
          if (automatic && !canContinue()) {
            pauseForStaleSnapshot();
            return;
          }
          if (card.historyGeneration !== walkGeneration) {
            // The walk was invalidated while it was paging. It stops without
            // claiming a completion, and the reopen restarts it.
            card.historyRestart = true;
            card.historyExhausted = false;
            card.historyCompleteHead = null;
            return;
          }
          if (!card.element.open) {
            // A collapsed card must not keep paging in the background. The
            // walk is unfinished, and the reopen restarts it.
            card.historyRestart = true;
            card.historyExhausted = false;
            card.historyCompleteHead = null;
            return;
          }
          if (result && result.error) throw new Error(result.error);
          var hist = result && (result.history || (result.child && result.child.history));
          if (!hist) throw new Error("Full conversation history is unavailable");
          // The page, its total and its head were read from one journal
          // snapshot. A page that is stale for this card is rejected before
          // its rows are merged and before it can certify a completion.
          var probe = historyPageHead(card, { head: hist.head, expectHead: expectedHead });
          var decision = null;
          if (!probe.stale) {
            if (Array.isArray(hist.entries)) {
              card.allHistoryEntries = (card.allHistoryEntries || []).concat(hist.entries);
            }
            var msgs = extractMessagesFromHistory(hist);
            if (msgs.length) card.allMessages = mergeMessages(card.allMessages, msgs);
            if (result.child && Array.isArray(result.child.messages)) {
              // The projection rows carry their journal position, so the
              // merged list keeps one exact order.
              card.allMessages = mergeMessages(card.allMessages,
                applyMessagePositions(result.child.messages, result.messagePositions));
            }
            // The total belongs to the snapshot the page was read at. A
            // total from another snapshot cannot certify this head, so a
            // missing total leaves the history partial instead of complete.
            decision = applyHistoryPage(card, { head: hist.head,
              expectHead: expectedHead,
              total: Number.isSafeInteger(result.historyTotal) ? result.historyTotal : null,
              nextBeforeSeq: hist.nextBeforeSeq,
              knownCount: countKnownMessages(card.allMessages) });
          } else {
            decision = applyHistoryPage(card, { head: hist.head, expectHead: expectedHead,
              total: null, nextBeforeSeq: hist.nextBeforeSeq });
          }
          var next = decision.action === "continue" ? decision.nextBeforeSeq : hist.nextBeforeSeq;
          if (decision.action === "restart") {
            // The head moved while this walk was paging, or the cursor was
            // taken at another head. The walk restarts from the fresh head
            // instead of leaving a silent gap.
            restarts += 1;
            lastSeq = undefined;
            if (restarts > RAW_HISTORY_WALK_MAX_RESTARTS) {
              card.historyPartial = true;
              card.historyError = "the journal head kept moving while the history was read";
              return;
            }
          } else if (decision.action === "partial") {
            // The walk read every page, but the known messages do not cover
            // the total. The history is partial and the walk stops.
            return;
          } else if (decision.action !== "complete" &&
              (!Number.isSafeInteger(next) || next < 1 || next === lastSeq ||
                (args.historyBeforeSeq !== undefined && next >= args.historyBeforeSeq))) {
            throw new Error("History cursor did not advance");
          } else if (decision.action === "continue") {
            card.historyBeforeSeq = next;
            // The new cursor belongs to the head this page was read at.
            card.historyCursorHead = hist.head ?? null;
            lastSeq = next;
          }
          var currentCount = (card.allMessages || []).length;
          // The page's own decision drives the continuation. The card's
          // exhaustion flag can belong to an older head.
          if (decision.action === "restart" ||
              (decision.action === "continue" && currentCount < targetCount)) {
            // Yield between batches without claiming a still-paged history
            // is complete or imposing a silent page limit.
            return pagesRead % 100 === 0
              ? new Promise(function (resolve) { setTimeout(resolve, 0); }).then(step)
              : step();
          }
        }).catch(function (error) {
          // An invalidated walk cannot change the card's state: a late
          // rejection must not overwrite the error of a reopened card.
          if (card.historyGeneration !== walkGeneration) return;
          if (automatic && !canContinue()) {
            pauseForStaleSnapshot();
            return;
          }
          card.loadedAll = false;
          if (!loadAll) card.earlierCount = Math.max(0, (card.earlierCount || 0) - 2);
          card.historyError = error && error.message ? error.message : "History fetch failed";
        });
      }
      return step().finally(function () {
        card.historyLoading = false;
        if (!active(state) || !card.element.isConnected) return;
        renderMessages(state, card);
        updateCard(card, card.data, state);
        // A walk that was invalidated while it was paging could not start its
        // own replacement. The replacement starts here instead.
        if (card.historyRestart === true && card.element.open && canContinue()) {
          fetchEarlierHistory(card.historyLoadAll === true);
        }
      });
    }

    card.loadEarlier.addEventListener("click", function () {
      card.earlierCount = (card.earlierCount || 0) + 2;
      var curVisible = CONVERSATION_VISIBLE_MESSAGES + card.earlierCount;
      var inMemory = card.allMessages ? card.allMessages.length : 0;
      var reportedTotal = card.detail && typeof card.detail.totalMessages === "number" && card.detail.totalMessages > 0 ? card.detail.totalMessages : inMemory;
      var total = Math.max(inMemory, historyIsComplete(card) ? inMemory : reportedTotal);
      var curStart = Math.max(0, total - curVisible);
      var needHistory = !historyIsComplete(card) && (Boolean(card.detail && card.detail.historyTruncated) || (reportedTotal > inMemory)) &&
        (total - inMemory > curStart);
      if (needHistory) {
        fetchEarlierHistory(false, true);
      } else {
        renderMessages(state, card);
      }
    });
    card.loadAll = node("button", "Load entire conversation");
    card.loadAll.type = "button";
    card.loadAll.setAttribute("data-acp-load-all", "");
    card.loadAll.setAttribute("aria-label", "Load entire conversation");
    card.loadAll.disabled = true;
    card.loadAll.addEventListener("click", function () {
      card.loadedAll = true;
      var inMemory = card.allMessages ? card.allMessages.length : 0;
      var reportedTotal = card.detail && typeof card.detail.totalMessages === "number" && card.detail.totalMessages > 0 ? card.detail.totalMessages : inMemory;
      var total = Math.max(inMemory, historyIsComplete(card) ? inMemory : reportedTotal);
      var needHistory = !historyIsComplete(card) && (Boolean(card.detail && card.detail.historyTruncated) || (reportedTotal > inMemory));
      if (needHistory) {
        fetchEarlierHistory(true, true);
      } else {
        renderMessages(state, card);
      }
    });
    card.older = card.loadEarlier;
    card.newer = node("button", "Newer →");
    card.newer.type = "button";
    card.newer.hidden = true;
    card.newer.disabled = true;
    card.pagerRow = node("nav");
    card.pagerRow.setAttribute("aria-label", "Stored message pages");
    card.pagerRow.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 0";
    card.pagerRow.append(card.loadEarlier, card.loadAll, card.pager);
    card.collapseMessages = node("button", "Collapse all messages");
    card.collapseMessages.type = "button";
    card.collapseMessages.setAttribute("data-acp-collapse-messages", "");
    card.collapseMessages.setAttribute("aria-label", "Collapse all messages in this session");
    card.collapseMessages.addEventListener("click", function () {
      card.conversation.open = false;
      if (typeof card.messageSummary.focus === "function") card.messageSummary.focus({ preventScroll: true });
      if (typeof card.messageSummary.scrollIntoView === "function")
        card.messageSummary.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    });
    card.messageFooter = node("div");
    card.messageFooter.style.cssText = "display:flex;justify-content:flex-end;margin:8px 0 2px";
    card.messageFooter.appendChild(card.collapseMessages);
    card.conversation.append(card.messageSummary, card.pagerRow, card.messages, card.messageFooter);
    card.copyBranch = node("button", "Copy branch");
    card.copyBranch.type = "button";
    card.copyBranch.addEventListener("click", function () { copyText(card.copyBranch.value, card.copyStatus); });
    card.copyWorktree = node("button", "Copy");
    card.copyWorktree.type = "button";
    card.copyWorktree.setAttribute("aria-label", "Copy worktree path");
    card.copyWorktree.setAttribute("data-acp-copy-worktree-path", "");
    card.copyWorktree.style.cssText = "font-size:.75em;padding:1px 6px;cursor:pointer;justify-self:start;margin-top:4px";
    card.copyWorktree.hidden = true;
    card.copyWorktreeStatus = node("span");
    card.copyWorktreeStatus.setAttribute("aria-live", "polite");
    card.copyWorktreeStatus.setAttribute("data-acp-worktree-copy-status", "");
    card.copyWorktreeStatus.style.cssText = "font-size:.75em";
    card.copyWorktree.addEventListener("click", function () { copyText(card.copyWorktree.value, card.copyWorktreeStatus); });
    card.copyResume = node("button", "Copy terminal resume command");
    card.copyResume.type = "button";
    card.copyResume.hidden = true;
    card.copyResume.addEventListener("click", function () { copyText(card.copyResume.value, card.copyStatus); });
    card.copyStatus = node("p");
    card.copyStatus.setAttribute("role", "status");
    card.resumeStatus = node("small");
    card.resumeStatus.style.cssText = "display:block;overflow-wrap:anywhere";
    card.resumeResult = node("p");
    card.resumeResult.setAttribute("role", "status");
    card.resumeResult.setAttribute("data-acp-resume-status", "");
    card.resumeResult.setAttribute("data-acp-send-state", "");
    card.autoResumeStatus = node("p");
    card.autoResumeStatus.hidden = true;
    card.autoResumeStatus.setAttribute("role", "status");
    card.autoResumeStatus.setAttribute("data-acp-auto-resume-status", "");
    card.cancelResult = node("p");
    card.cancelResult.setAttribute("role", "status");
    card.cancelResult.setAttribute("data-acp-send-state", "");
    card.closeResult = node("p");
    card.closeResult.setAttribute("role", "status");
    card.closeResult.setAttribute("data-acp-close-status", "");
    card.closeResult.setAttribute("data-acp-send-state", "");
    card.resumeGuidance = node("p");
    card.resumeGuidance.style.cssText = "font-size:.82em;margin:5px 0;overflow-wrap:anywhere";
    card.resumeGuidance.setAttribute("data-acp-resume-guidance", "");
    card.resumeGuidance.hidden = true;
    card.compactStatus = node("p");
    card.compactStatus.setAttribute("role", "status");
    card.compactStatus.setAttribute("data-acp-compact-status", "");
    card.compactStatus.setAttribute("data-acp-send-state", "");
    card.compactStatus.style.cssText = "font-size:.82em;margin:5px 0;overflow-wrap:anywhere";
    // A normal, always-visible section groups the card actions and keeps their
    // eligibility/help evidence next to the controls. It is not a disclosure.
    card.sessionActions = node("section");
    card.sessionActions.setAttribute("data-acp-session-actions", "");
    card.sessionActions.setAttribute("aria-label", "Session actions");
    card.sessionActions.style.cssText = "margin:10px 0;padding:10px 12px;" +
      "border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:9px;" +
      "background:color-mix(in srgb,currentColor 3%,Canvas)";
    card.sessionActionsTitle = node("h4", "Session actions");
    card.sessionActionsTitle.setAttribute("data-acp-session-actions-title", "");
    card.sessionActionsTitle.style.cssText = "margin:0 0 8px;font-size:13px;font-weight:700;line-height:1.35";
    card.sessionActionsHelp = node("div");
    card.sessionActionsHelp.setAttribute("data-acp-session-actions-help", "");
    card.sessionActionsHelp.style.cssText = "display:grid;gap:4px;margin-top:8px";
    card.actions = node("div");
    card.actions.setAttribute("data-acp-session-action-buttons", "");
    card.actions.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:0";
    card.compactNow = node("button", "Compact now");
    card.compactNow.type = "button";
    card.compactNow.setAttribute("data-acp-action-compact-now", "");
    card.compactNow.disabled = true;
    card.compactNow.title = "Send /compact to this exact idle session now. Manual route for unknown occupancy.";
    card.compactNow.addEventListener("click", function () {
      if (card.compactNow.disabled || card.compacting) return;
      compactNow(state, card);
    });
    card.queueCompact = node("button", "Queue compact");
    card.queueCompact.type = "button";
    card.queueCompact.setAttribute("data-acp-action-queue-compact", "");
    card.queueCompact.disabled = true;
    card.queueCompact.title = "Schedule /compact for the next available turn. Distinct from Compact now; delete the queued item to unqueue.";
    card.queueCompact.addEventListener("click", function () {
      if (card.queueCompact.disabled || card.compacting) return;
      queueCompact(state, card);
    });
    card.resume = node("button", "Resume session");
    card.resume.type = "button";
    card.resume.setAttribute("data-acp-action-resume", "");
    card.resume.disabled = true;
    card.resume.addEventListener("click", function () {
      if (card.resume.disabled || card.resuming) return;
      resumeChild(state, card);
    });
    // One-click linked replacement for an unhealthy failed predecessor. The
    // host, not this renderer, derives the original selection and decides
    // whether the latest journal prompt is safe to replay.
    card.startReplacement = node("button", "Start linked replacement");
    card.startReplacement.type = "button";
    card.startReplacement.setAttribute("data-acp-action-start-replacement", "");
    card.startReplacement.hidden = true;
    card.startReplacement.disabled = true;
    card.startReplacement.addEventListener("click", function () {
      if (card.startReplacement.disabled || card.replacementSending) return;
      startLinkedReplacement(state, card);
    });
    card.closeForReplacement = node("button", "Close for replacement");
    card.closeForReplacement.type = "button";
    card.closeForReplacement.setAttribute("data-acp-action-close-for-replacement", "");
    card.closeForReplacement.hidden = true;
    card.closeForReplacement.disabled = true;
    card.closeForReplacement.addEventListener("click", function () {
      if (card.closeForReplacement.disabled || card.closingFailedTurn) return;
      closeFailedTurnChild(state, card);
    });
    card.actions.append(card.refresh, card.startReplacement, card.closeForReplacement, card.compactNow, card.queueCompact,
      card.resume, card.copyDiagnostics, card.copyBranch, card.copyResume);
    card.composeHeading = node("summary", "Follow-up message");
    card.composeHeading.style.cssText = "font-size:13px;cursor:pointer";
    card.composeHeading.setAttribute("data-acp-followup-summary", "");
    card.draftLabel = node("label");
    card.draftLabelText = node("span", "Follow-up message");
    card.draftLabel.appendChild(card.draftLabelText);
    card.draft = node("textarea");
    card.draft.rows = 3;
    card.draft.placeholder = "Write a follow-up to this child session";
    card.draft.style.cssText = "display:block;width:100%;box-sizing:border-box;margin:5px 0;padding:8px;" +
      "border:1px solid color-mix(in srgb,currentColor 28%,transparent);border-radius:7px;" +
      "background:Canvas;color:CanvasText;font:inherit";
    card.draftLabel.appendChild(card.draft);
    // An owner edit is a request for current evidence, so a changed readiness
    // key is re-queried instead of only dropping the cached verdict.
    card.draft.addEventListener("input", function () { refreshChildActions(state, card, false, true); });
    // The session slash menu fills this follow-up composer only; the normal
    // Send or Queue follow-up control below still owns dispatch. Commands
    // and input hints are scoped to this card's exact session.
    card.slashMenu = globalThis.__codexLinuxAcpSlashMenu && typeof globalThis.__codexLinuxAcpSlashMenu.attach === "function"
      ? globalThis.__codexLinuxAcpSlashMenu.attach({
          textarea: card.draft,
          context: function () {
            return { conversationId: state.taskId, childId: card.data.childId, agentKind: card.data.agentKind };
          },
        })
      : null;
    card.ackLabel = node("label");
    card.ack = node("input");
    card.ack.type = "checkbox";
    card.ackLabel.append(card.ack, document.createTextNode(" I understand this follow-up can write to the current branch."));
    card.ack.addEventListener("change", function () {
      refreshChildActions(state, card);
      requestReplacementAvailability(state, card);
    });
    card.sendReason = node("p");
    card.sendReason.style.cssText = "font-size:.82em;margin:5px 0";
    card.sendReason.setAttribute("data-acp-send-reason", "");
    card.resumeReason = node("p");
    card.resumeReason.style.cssText = "font-size:.82em;margin:5px 0";
    card.resumeReason.setAttribute("data-acp-resume-reason", "");
    card.send = node("button", "Send follow-up to this child");
    card.send.type = "button";
    card.send.addEventListener("click", function () { sendFollowUp(state, card, false); });
    card.steer = node("button", "Steer running turn");
    card.steer.type = "button";
    card.steer.setAttribute("data-acp-action-steer", "");
    card.steer.hidden = true;
    card.steer.addEventListener("click", function () { sendFollowUp(state, card, true); });
    card.interrupt = node("button", "Interrupt turn");
    card.interrupt.type = "button";
    card.interrupt.setAttribute("data-acp-action-interrupt", "");
    card.interrupt.hidden = true;
    card.interrupt.addEventListener("click", function () { interruptChildTurn(state, card); });
    card.interruptResult = node("p");
    card.interruptResult.setAttribute("role", "status");
    card.cancel = node("button", "Cancel child task");
    card.cancel.type = "button";
    card.cancel.style.cssText = "color:color-mix(in srgb,#ef4444 65%,CanvasText)";
    card.cancel.addEventListener("click", function () { cancelChild(state, card); });
    card.sendStatus = node("p");
    card.sendStatus.setAttribute("role", "status");
    card.sendStatus.setAttribute("data-acp-send-status", "");
    card.sendStatus.setAttribute("data-acp-send-state", "");
    card.followupList = node("div");
    card.followupList.setAttribute("data-acp-followup-list", "");
    card.composeActions = node("div");
    card.composeActions.style.cssText = "display:flex;gap:8px;flex-wrap:wrap";
    card.composeActions.append(card.send, card.steer);
    card.cancelZone = node("div");
    card.cancelZone.setAttribute("data-acp-cancel-zone", "");
    card.cancelZone.style.cssText = "margin-left:auto;padding-left:12px;" +
      "border-left:1px solid color-mix(in srgb,currentColor 20%,transparent)";
    card.cancelZone.append(card.interrupt, card.cancel);
    card.actions.appendChild(card.cancelZone);
    card.sessionActionsHelp.append(card.readStatus, card.resumeGuidance, card.resumeReason,
      card.resumeResult, card.autoResumeStatus, card.interruptResult, card.cancelResult, card.closeResult, card.resumeStatus,
      card.copyStatus, card.compactStatus, card.replacementStatus, card.replacementPrompt);
    card.cleanupActions = node("div");
    card.cleanupActions.setAttribute("data-acp-cleanup-actions", "");
    card.cleanupActions.style.cssText = "border-top:1px solid color-mix(in srgb,currentColor 20%,transparent);margin-top:8px;padding-top:8px";
    card.cleanupActions.hidden = true;
    card.cleanupStatus = node("p");
    card.cleanupStatus.style.cssText = "font-size:.85em;margin:0 0 6px";
    card.cleanupStatus.setAttribute("role", "status");
    card.cleanupStatus.setAttribute("data-acp-cleanup-status", "");
    var cleanupButtons = node("div");
    cleanupButtons.style.cssText = "display:flex;gap:8px;flex-wrap:wrap";
    card.cleanupRecheck = node("button", "Recheck cleanup");
    card.cleanupRecheck.type = "button";
    card.cleanupRecheck.addEventListener("click", function (event) { reconcileActivitySession(event, state, card, "recheck"); });
    card.cleanupAbandon = node("button", "Acknowledge abandonment…");
    card.cleanupAbandon.type = "button";
    card.cleanupAbandon.addEventListener("click", function (event) { reconcileActivitySession(event, state, card, "abandon"); });
    cleanupButtons.append(card.cleanupRecheck, card.cleanupAbandon);
    card.cleanupHelp = node("p");
    card.cleanupHelp.style.cssText = "font-size:.82em;margin:5px 0";
    card.cleanupFeedbackNode = node("small");
    card.cleanupFeedbackNode.setAttribute("role", "status");
    card.cleanupActions.append(card.cleanupStatus, cleanupButtons, card.cleanupHelp, card.cleanupFeedbackNode);
    card.sessionActions.append(card.sessionActionsTitle, card.actions, card.cleanupActions, card.sessionActionsHelp);
    card.followup = node("details");
    card.followup.setAttribute("data-acp-followup-details", "");
    card.followup.style.cssText = "margin:8px 0";
    card.followup.append(card.composeHeading, card.draftLabel, card.ackLabel,
      card.sendReason, card.composeActions);
    card.resume.disabled = true;
    card.resumeReason.textContent = "Load this child's exact conversation to verify its session before resuming.";
    card.diagnostics = diagnostics([["Session ID", item.childId], ["Created in turn", item.originTurnId]]);
    card.collapse = node("button", "Collapse session");
    card.collapse.type = "button";
    card.collapse.setAttribute("data-acp-collapse-session", "");
    card.collapse.setAttribute("aria-label", "Collapse this session's details");
    card.collapse.addEventListener("click", function () {
      card.element.open = false;
      if (typeof card.heading.focus === "function") card.heading.focus({ preventScroll: true });
      if (typeof card.heading.scrollIntoView === "function")
        card.heading.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    });
    card.footer = node("div");
    card.footer.style.cssText = "display:flex;justify-content:flex-end;margin:8px 0 2px";
    card.footer.appendChild(card.collapse);
    card.element.append(card.heading, card.replacement, card.metricsBody, card.sessionDetails,
      card.sessionActions, card.conversation, card.followupList, card.followup, card.sendStatus,
      card.diagnostics, card.footer);
    card.element.addEventListener("toggle", function (event) {
      if (event.target !== card.element) return;
      updateActivityToolbar(state);
      // A collapsed card keeps its data, not its rendered message bodies.
      if (!card.element.open && card.messages) card.messages.replaceChildren();
      else if (card.element.open && card.detail && card.messages) renderMessages(state, card);
      if (card.element.open) {
        // The body is built the first time the reader opens the card, and
        // kept from then on.
        if (!card.bodyBuilt) {
          card.bodyBuilt = true;
          if (card.data) updateCard(card, card.data, state);
        }
        card.conversation.open = false;
        readOpenedCard(state, card, { preservePage: true });
        // A collapse invalidated the walks. The reopen restarts the work that
        // did not finish instead of reusing a partial result. The restart is
        // consumed by the walk that starts, not here.
        if (card.historyRestart === true) fetchEarlierHistory(card.historyLoadAll === true);
        var timing = card.timingHistory;
        var timingOutstanding = card.timingPending === true;
        // The timing is refreshed when it is not exact for the head this
        // card observes now. A snapshot from an older head is stale, not
        // complete, even when its own walk finished.
        var observedHead = typeof card.journalHead === "string" ? card.journalHead : null;
        var timingExact = timingMatchesHead(timing, observedHead);
        if (timingOutstanding || !timingExact) {
          var host = bridge();
          if (host && typeof host.read === "function") loadTiming(state, card, host);
        }
      } else {
        invalidateCardWalks(card);
        if (!openSession(card.data) && !state.showClosed && !hasStatusFilters(state)) renderPage(state);
      }
    });
    return card;
  }
  function updateWorktreeCopy(card, item) {
    if (item.worktreeVerification === "deferred") {
      item = !card.detailStale && card.detail && card.detail.childId === item.childId ? card.detail : null;
    }
    if (!item) { card.copyWorktree.hidden = true; card.copyWorktree.value = ""; card.copyWorktreeStatus.textContent = ""; return; }
    var worktree = item.worktree && typeof item.worktree === "object" ? item.worktree : item;
    var path = item.targetMode === "isolated-worktree" &&
      !["invalid", "removed"].includes(worktree.lifecycleState) &&
      typeof worktree.path === "string" && worktree.path.startsWith("/") ? worktree.path : null;
    if (card.copyWorktree.value !== (path || "")) card.copyWorktreeStatus.textContent = "";
    card.copyWorktree.hidden = !path;
    card.copyWorktree.value = path || "";
  }
  function retainedFailedTurn(item) {
    if (!item) return false;
    // The host list is authoritative about a retained failed turn: it now
    // sets turnStatus/needsAttention from the same prompt-scoped lifecycle
    // predicate as the Codex list route, without a child-status precondition.
    // Trust that signal first so a closed child whose last turn failed is
    // counted and styled as failed. The remaining branches cover rows from
    // older host snapshots that carry no authoritative fields; prompt-scoped
    // failure evidence is still a retained failed turn after the child closes,
    // so the old "must be running" guard is intentionally gone.
    if (item.turnStatus === "failed" || item.needsAttention === true) return true;
    if (item.phaseScope === "prompt" && typeof item.phase === "string")
      return item.phase === "failed" && item.phaseTerminalCause !== "cancelled";
    return item.lastActivity &&
      item.lastActivity.prelaunchInterrupted !== true &&
      ["failed-unconfirmed", "failed-after-response", "write-denied"].includes(item.lastActivity.stage);
  }
  function shortcutStatus(item, state, card) {
    if (state.storedOnly) return { label: savedActivityLabel(state), state: "stale" };
    if (item.recoveryPending) return { label: "Live status unverified", state: "stale" };
    if (recoveryInProgress(item)) return { label: "Recovering", state: "starting" };
    var bindingState = sessionBindingEvidence(item, card || (state && state.cards && state.cards.get(item.childId)));
    if (!openSession(item)) {
      // A retained failed turn outranks the closed status, as on the main card.
      if (retainedFailedTurn(item)) return { label: "Closed · failed turn", state: "failed" };
      if (item.status === "succeeded") return { label: "Closed · completed", state: "succeeded" };
      if (item.status === "failed") return { label: "Closed · failed", state: "failed" };
      if (item.status === "cancelled") {
        return { label: bindingState === "none" ? "Cancelled · before session" : "Closed · cancelled", state: "cancelled" };
      }
      return { label: "Unavailable", state: "unavailable" };
    }
    if (retainedFailedTurn(item)) return { label: "Needs attention", state: "failed" };
    if (!freshSnapshot(state)) return { label: "Status stale", state: "stale" };
    if (freshActivity(item, state)) {
      var activity = { working: "Working", starting: "Starting", idle: "Idle", cancelling: "Stopping" }[item.activityState];
      if (activity) return { label: activity, state: item.activityState };
    }
    if (item.status === "starting") return { label: "Starting", state: "starting" };
    if (item.status === "cancelling") return { label: "Stopping", state: "cancelling" };
    return { label: "Open", state: "open" };
  }
  function problemSession(item) {
    return retainedFailedTurn(item) || !openSession(item) && !["succeeded", "cancelled"].includes(item.status);
  }
  function waitingForFollowUpSession(item, state) {
    return !savedConnectionUnverified(item, state) && !retainedFailedTurn(item) && !activeNow(item, state) && item.status === "running" &&
      !["working", "starting", "cancelling"].includes(item.activityState) &&
      (item.activityState === "idle" || (item.progress && item.progress.status === "idle"));
  }
  function liveOpenIdleFailedTurn(item, state) {
    if (!item || item.status !== "running") return false;
    var rd = item.recoveryDecision && item.recoveryDecision.schema === 1 ? item.recoveryDecision : null;
    if (rd) {
      return rd.recoveryClass === "live-idle-nudge" &&
        !!(rd.actions && rd.actions.followUpNudge && rd.actions.followUpNudge.allowed === true);
    }
    return item.liveIdleNudgeEligible === true && (!state || !savedConnectionUnverified(item, state));
  }
  function closedOrUnavailableSession(item, state) {
    return !openSession(item) || (retainedFailedTurn(item) && !liveOpenIdleFailedTurn(item, state));
  }
  function hasStatusFilters(state) {
    return state.onlyProblems || state.onlyOpen || state.onlyIdle || state.onlyWaiting || state.onlyClosed ||
      state.onlyFailedTurns;
  }
  function matchesStatus(state, item) {
    return !hasStatusFilters(state) || state.onlyOpen && verifiedOpenSession(item, state) ||
      state.onlyIdle && idleNow(item, state, true) || state.onlyWaiting && waitingForFollowUpSession(item, state) ||
      state.onlyFailedTurns && retainedFailedTurn(item) ||
      state.onlyFailed && problemSession(item) || state.onlyClosed && closedOrUnavailableSession(item, state) ||
      state.onlyCancelled && item.status === "cancelled";
  }
  // The rendered card depends on the host record, on the freshness windows
  // that expire on their own, and on the panel's own view state. The view
  // state is captured once per render, so a quiet render stays cheap for a
  // conversation with hundreds of sessions.
  function cardViewSignature(state) {
    return [state.snapshotFailed ? "1" : "0", state.storedOnly ? "1" : "0",
      activityDisplayFreshness(state), state.activeTurnId || "", state.taskId || ""].join("|");
  }
  var STATUS_GROUP_META = {
    recovering: { label: "Recovering", tone: "recovering" },
    starting: { label: "Starting", tone: "starting" },
    working: { label: "Working / open", tone: "working" },
    waiting: { label: "Waiting for follow-up", tone: "idle" },
    idle: { label: "Idle", tone: "idle" },
    cancelling: { label: "Cancelling", tone: "cancelling" },
    stale: { label: "Open · status stale", tone: "stale" },
    failed: { label: "Failed / needs attention", tone: "failed" },
    unavailable: { label: "Unavailable / needs review", tone: "unavailable" },
    cancelled: { label: "Cancelled", tone: "cancelled" },
    succeeded: { label: "Completed", tone: "succeeded" },
    saved: { label: "Saved", tone: "saved" },
    unknown: { label: "Status unavailable", tone: "unknown" }
  };
  function authoritativeStatusBucket(item, state) {
    if (!item) return { key: "unknown", label: STATUS_GROUP_META.unknown.label, tone: "unknown" };
    if (!state.storedOnly && recoveryInProgress(item)) {
      return { key: "recovering", label: STATUS_GROUP_META.recovering.label, tone: "recovering" };
    }
    if (state.storedOnly || item.savedFallback === true || item.recoveryPending === true) {
      var savedLabel = state.storedOnly && bridge() && !taskAcpOn(state.taskId)
        ? "Saved (ACP off)"
        : item.recoveryPending === true ? "Saved (recovery pending)" : "Saved";
      return { key: "saved", label: savedLabel, tone: "saved" };
    }
    if (retainedFailedTurn(item) || item.status === "failed") {
      return { key: "failed", label: STATUS_GROUP_META.failed.label, tone: "failed" };
    }
    if (!openSession(item)) {
      if (item.status === "reconciliation-required") {
        return { key: "unavailable", label: STATUS_GROUP_META.unavailable.label, tone: "unavailable" };
      }
      if (item.status === "cancelled") {
        return { key: "cancelled", label: STATUS_GROUP_META.cancelled.label, tone: "cancelled" };
      }
      if (item.status === "succeeded") {
        return { key: "succeeded", label: STATUS_GROUP_META.succeeded.label, tone: "succeeded" };
      }
      return { key: "unknown", label: STATUS_GROUP_META.unknown.label, tone: "unknown" };
    }
    // Align live status grouping with the card's activity-freshness gate so an
    // expired observation or stale snapshot never buckets as working or waiting.
    var freshness = activityDisplayFreshness(state);
    var hasActivity = displayedActivity(item, state);
    if (freshness === "unavailable" || !hasActivity &&
        (freshness === "last-known" || timeValue(item.activityObservedAt) > 0 || !!idleEvidence(item))) {
      return { key: "stale", label: STATUS_GROUP_META.stale.label, tone: "stale" };
    }
    if (item.status === "cancelling" || (hasActivity && item.activityState === "cancelling")) {
      return { key: "cancelling", label: STATUS_GROUP_META.cancelling.label, tone: "cancelling" };
    }
    if (hasActivity && filterOpenSession(item) && item.activityState === "idle") {
      return { key: "idle", label: STATUS_GROUP_META.idle.label, tone: "idle" };
    }
    if (waitingForFollowUpSession(item, state)) {
      return { key: "waiting", label: STATUS_GROUP_META.waiting.label, tone: "idle" };
    }
    if ((hasActivity && item.activityState === "starting") ||
        (freshness === "live" && item.status === "starting" && !["working", "idle", "cancelling"].includes(item.activityState))) {
      return { key: "starting", label: STATUS_GROUP_META.starting.label, tone: "starting" };
    }
    if ((hasActivity && item.activityState === "working") ||
        (freshness === "live" && item.status === "running")) {
      return { key: "working", label: STATUS_GROUP_META.working.label, tone: "working" };
    }
    return { key: "stale", label: STATUS_GROUP_META.stale.label, tone: "stale" };
  }
  // The host stamps a fresh observation time on every session it lists, so a
  // signature over the whole record changed on every poll even when the
  // session itself had not. The observation is freshness, not content: the
  // freshness bit below already carries it, so a poll that only moved the
  // observation no longer rebuilds the card. A session whose status, usage
  // or messages changed still changes the signature and is rebuilt.
  var OBSERVED_AT_KEYS = ["activityObservedAt", "usageObservedAt"];
  // The host derives these two counters from a clock at list time, so it
  // restates them for every session it lists on every poll, even for a
  // session that has done nothing. The panel derives its own elapsed labels
  // from timestamps and never reads these two, so they are not content: a
  // signature that includes them changes for every session on every poll and
  // rebuilds every card in the list, several times a cycle.
  var DERIVED_ELAPSED_KEYS = ["phaseElapsedMs", "elapsedMs"];
  function cardRenderSignature(state, item, viewSignature) {
    var replacement = replacementSuccessorFor(state, item);
    var card = state.cards && state.cards.get(item.childId);
    return viewSignature + "|" + JSON.stringify(item, function (key, value) {
      if (key && (OBSERVED_AT_KEYS.includes(key) || DERIVED_ELAPSED_KEYS.includes(key))) return undefined;
      return value;
    }) + "|" + (displayedActivity(item, state) ? "1" : "0") +
      "|" + (replacement ? replacement.childId : "") +
      "|" + (sessionFastMode(item, card) ? "F1" : "F0") +
      "|" + (sessionSlowMode(item) ? "S1" : "S0");
  }
  function refreshCardElapsedLabels(card, item, state) {
    var last = item.messageTiming || card.derivedMessageTiming;
    var label = activityLabel(item, state, last, card);
    if (card.activityBadge && card.activityBadge.textContent !== label)
      card.activityBadge.textContent = label;
    if (card.detailActivityValue && card.detailActivityValue.textContent !== label)
      card.detailActivityValue.textContent = label;
    // The request cell carries live "Running <elapsed>" text. It is built by
    // updateCard, so replace just that cell when the observation-only poll
    // leaves the rest of the card mounted.
    if (item && item.activityState === "working" && card.requestTimeValue &&
        card.requestTimeValue.parentNode) {
      var nextRequestTime = requestTimeNode(item, last, card);
      requestTimingGridPatch(card.requestTimeValue, nextRequestTime);
    }
  }
  // The panel polls faster while a session is actually working. A turn that
  // started after the last snapshot is watched quickly too, so a new session
  // appears without waiting for the slow cadence.
  function panelBusy(state) {
    if (state.activeTurnId && state.activeTurnChangedAt && state.activeTurnChangedAt > (state.snapshotAt || 0)) return true;
    var children = state.children || [];
    for (var i = 0; i < children.length; i++) {
      var item = children[i];
      if (!item) continue;
      if (item.automaticResume?.kind === "empty-result-follow-up" && recoveryInProgress(item)) return true;
      if (item.activityState === "starting" || item.activityState === "working" || item.activityState === "cancelling") return true;
      if (item.status === "starting" || item.status === "cancelling") return true;
      if (item.status !== "running") continue;
      var progress = item.progress;
      // A finished tool call is a sub-step, not a finished prompt. Only
      // session-level terminal progress overrides a working assignment.
      if (progress && progress.kind === "status" &&
          ["idle", "completed", "failed", "cancelled"].includes(progress.status)) continue;
      var assignments = item.council ? item.council.assignments.filter(function (row) { return row.current !== false; }) : [];
      if (assignments.some(function (row) { return row.state === "starting" || row.state === "working"; })) return true;
      if (assignments.some(function (row) { return row.state === "reply-ready" || row.state === "unavailable"; })) continue;
      if (progress && ["pending", "in_progress"].includes(progress.status)) return true;
    }
    return false;
  }
  function savedConnectionUnverified(item, state) {
    return !!(item && (state.storedOnly || item.savedFallback === true || item.recoveryPending === true));
  }
  function savedSessionStatus(item) {
    return ["running", "starting"].includes(item.status) ? "Saved · connection unverified" : "saved status · " + item.status;
  }
  function sessionCardStatusLabel(item, state, bindingState) {
    var lastKnown = state.snapshotFailed || activityDisplayFreshness(state) === "last-known";
    var emptyBadge = emptyResultBadgeLabel(item, state);
    if (emptyBadge !== null && !savedConnectionUnverified(item, state)) {
      var badgeState = emptyBadge;
      if (lastKnown && !state.storedOnly && !item.recoveryPending && item.savedFallback !== true)
        badgeState = "last known · " + badgeState;
      return badgeState || "unknown";
    }
    var sessionState = savedConnectionUnverified(item, state) ? savedSessionStatus(item) :
      recoveryInProgress(item) ? "session recovery in progress" :
      retainedFailedTurn(item) ? (!openSession(item) && item.recoveryDecision && item.recoveryDecision.schema === 1 &&
        item.recoveryDecision.proof && item.recoveryDecision.proof.transport === "closed-drained"
          ? "failed turn · closed & drained" : "failed turn · session retained") :
      item.status === "starting" ? (bindingState === "confirmed" ? "session starting" :
        bindingState === "none" ? "starting before ACP session" : "starting · ACP session pending") :
      activeNow(item, state, true) && item.activityState === "working" ? "session open · working" :
      activeNow(item, state, true) && item.activityState === "starting" ? "session open · starting turn" :
      waitingForFollowUpSession(item, state) ? "Waiting for follow-up" :
      item.status === "running" ? "session open (may be idle)" :
      item.status === "cancelled" ? (bindingState === "none" ? "cancelled before session" :
        bindingState === "confirmed" ? "cancelled · session closed" : "cancelled") :
      item.status === "reconciliation-required" ? "session unavailable · needs review" : item.status;
    if (lastKnown && !state.storedOnly && !item.recoveryPending && item.savedFallback !== true) sessionState = "last known · " + sessionState;
    return sessionState || "unknown";
  }
  function updateReplacementCard(card, item, state) {
    var predecessorId = replacementPredecessorId(item, card);
    var successor = replacementSuccessorFor(state, item);
    var successorId = successor ? successor.childId : null;
    card.replacementPredecessorId = predecessorId;
    card.replacementSuccessorId = successorId;
    card.replacementPredecessor.hidden = !predecessorId;
    card.replacementSuccessor.hidden = !successorId;
    var labels = [];
    if (predecessorId) labels.push("Linked replacement for " + predecessorId);
    if (successorId) labels.push("Replacement: " + successorId);
    card.replacementText.textContent = labels.join(" · ");
    // A replacement never starts a second automatic replacement from its own
    // card. Only the unhealthy predecessor exposes the one-click action, and
    // the exact live detail may be fresher than the list summary.
    var detailUnhealthy = !!(card.detail && !card.detailStale &&
      card.detail.childId === item.childId &&
      (card.detail.status === "failed" || card.detail.status === "reconciliation-required"));
    var unhealthy = !predecessorId && !successorId &&
      (item.status === "failed" || item.status === "reconciliation-required" || detailUnhealthy);
    card.startReplacement.hidden = !unhealthy;
    if (!unhealthy) {
      card.replacementSending = false;
      card.replacementBlock = null;
      card.replacementError = false;
      card.replacementFinished = false;
      card.replacementActionKey = null;
      card.replacementAvailability = null;
      card.replacementAvailabilityKey = null;
      card.replacementAvailabilityPending = false;
      card.replacementPrompt.hidden = true;
      card.replacementWriteNew.hidden = true;
      card.replacementStatus.textContent = "";
      card.replacementStatus.setAttribute("data-acp-send-state", "");
    } else {
      requestReplacementAvailability(state, card);
    }
    card.replacement.hidden = labels.length === 0 && card.replacementWriteNew.hidden;
  }
  function updateCard(card, item, state) {
    if (card.data !== item) card.cleanupReply = null;
    card.data = item;
    if (card.resumeResult?.getAttribute("data-acp-send-state") === "delivered" &&
        (recoveryInProgress(item) || retainedFailedTurn(item))) {
      card.resumeResult.textContent = "";
      card.resumeResult.setAttribute("data-acp-send-state", "");
    }
    updateMessageSummary(card);
    updateWorktreeCopy(card, item);
    var failedTurn = retainedFailedTurn(item);
    var waitingForFollowUp = waitingForFollowUpSession(item, state);
    var bindingState = sessionBindingEvidence(item, card);
    var sessionState = sessionCardStatusLabel(item, state, bindingState);
    var roleHistory = item.continuity && Array.isArray(item.continuity.history) ? item.continuity.history : [];
    var currentRole = roleId(item);
    var roleBadge = node("span", roleNames[currentRole] ? "Role: " + roleNames[currentRole] : sessionRole(item));
    roleBadge.title = roleHistory.length ? roleHistory.map(function(entry) { return (roleNames[entry.role] || entry.role) + " · " + entry.phaseId; }).join(" → ") :
      customTaskRole(item) ? "Task label only; no council membership or write authority." : "";
    roleBadge.setAttribute("data-acp-role", currentRole);
    roleBadge.setAttribute("data-acp-card-role", "");
    roleBadge.style.cssText = "font-weight:600;border:1px solid currentColor;border-radius:4px";
    var taskName = node("span", sessionTitle(item));
    taskName.setAttribute("data-acp-card-title", "");
    taskName.style.cssText = "color:inherit";
    var agentName = agentNameNode(item.agentKind);
    var statusName = node("span", sessionState);
    statusName.setAttribute("data-acp-card-status", "");
    statusName.style.color = recoveryInProgress(item) ? "color-mix(in srgb,#a78bfa 70%,CanvasText)" : failedTurn || item.status === "reconciliation-required" || item.status === "failed"
      ? "color-mix(in srgb,#ef4444 65%,CanvasText)" : item.status === "cancelled" || item.status === "cancelling"
        ? "color-mix(in srgb,#eab308 75%,CanvasText)" : activeNow(item, state)
        ? "color-mix(in srgb,#22c55e 65%,CanvasText)" : "inherit";
    var requestedModel = node("span", requestedModelEffortText(item));
    requestedModel.setAttribute("data-acp-session-model", "");
    requestedModel.title = modelEffortTitle(item);
    requestedModel.style.color = "color-mix(in srgb,#3b82f6 65%,CanvasText)";
    var tpsBadge = collapsedSessionTpsNode(item, false);
    var last = item.messageTiming || card.derivedMessageTiming;
    var activity = node("span", activityLabel(item, state, last, card));
    card.activityBadge = activity;
    if (state.storedOnly) activity.title = savedActivityHint(state);
    var timingState = state.storedOnly ? "saved" : recoveryInProgress(item) ? "recovering" : retainedFailedTurn(item) ? "failed" : !openSession(item) ? ["succeeded", "failed", "cancelled"].includes(item.status) ? item.status : "unavailable" :
      !freshSnapshot(state) || timeValue(item.activityObservedAt) && !freshActivity(item, state) ? "stale" :
      freshActivity(item, state) ? item.activityState : "unknown";
    activity.setAttribute("data-acp-timing-state", timingState || "unknown");
    var lastAt = last && timeValue(last.lastMessageAt) ? last.lastMessageAt : null;
    var activityAt = timeValue(item.lastActivity && item.lastActivity.at) ? item.lastActivity.at : null;
    var stamp = lastAt || activityAt || (timeValue(item.createdAt) ? item.createdAt : null);
    var headingIdentity = node("span"), headingStatus = node("span"), headingHarness = node("span");
    var headingTiming = node("span");
    headingIdentity.setAttribute("data-acp-card-row", "identity");
    headingIdentity.append(roleBadge, taskName);
    headingStatus.setAttribute("data-acp-card-row", "status");
    headingStatus.appendChild(statusName);
    headingHarness.setAttribute("data-acp-card-row", "harness");
    headingHarness.append(agentName, requestedModel);
    if (tpsBadge) headingHarness.appendChild(tpsBadge);
    appendSessionModeBadges(headingHarness, item, card, false);
    headingTiming.setAttribute("data-acp-card-row", "timing");
    headingTiming.setAttribute("data-acp-session-timing", "");
    headingTiming.append(activity);
    if (stamp) {
      var timeGroup = node("span");
      timeGroup.setAttribute("data-acp-timing-time", "");
      timeGroup.appendChild(document.createTextNode(lastAt ? "Last message " : activityAt ? "Last recorded activity " : "Started "));
      var timestamp = node("time", readableTime(stamp));
      timestamp.setAttribute("datetime", stamp);
      timestamp.setAttribute("data-acp-timing-timestamp", "");
      timeGroup.appendChild(timestamp);
      headingTiming.appendChild(timeGroup);
      if (lastAt) {
        var actor = node("span", last.lastMessageActor === "agent" ? "agent" : "request");
        actor.setAttribute("data-acp-timing-actor", last.lastMessageActor === "agent" ? "agent" : "request");
        headingTiming.appendChild(actor);
      }
    } else headingTiming.appendChild(node("span", "Message timestamps were not saved for this older session"));
    var headingBody = node("span");
    headingBody.setAttribute("data-acp-card-body", "");
    headingBody.append(headingIdentity, headingStatus, headingHarness, headingTiming);
    var headingPredecessor = replacementPredecessorId(item, card);
    var headingSuccessor = replacementSuccessorFor(state, item);
    if (headingPredecessor || headingSuccessor) {
      var headingReplacement = node("span");
      headingReplacement.setAttribute("data-acp-card-row", "replacement");
      headingReplacement.setAttribute("data-acp-card-replacement", headingPredecessor ? "predecessor" : "successor");
      headingReplacement.style.cssText = "color:color-mix(in srgb,#a78bfa 70%,CanvasText)";
      var isPredecessorLink = !!headingPredecessor;
      var targetId = isPredecessorLink ? headingPredecessor : headingSuccessor.childId;
      var label = node("span", isPredecessorLink ? "Linked replacement" : "Replacement");
      label.setAttribute("data-acp-card-replacement-label", "");
      var viewBtn = node("button", isPredecessorLink ? "View original" : "View replacement");
      viewBtn.type = "button";
      viewBtn.setAttribute(isPredecessorLink ? "data-acp-action-open-predecessor" : "data-acp-action-open-replacement", targetId);
      viewBtn.setAttribute("data-acp-view-target", targetId);
      viewBtn.setAttribute("aria-label", isPredecessorLink ? "View original session" : "View replacement session");
      viewBtn.setAttribute("data-acp-card-replacement-action", isPredecessorLink ? "view-original" : "view-replacement");
      viewBtn.style.cssText = "font-size:11.5px;padding:2px 8px;border-radius:6px;border:1px solid color-mix(in srgb,#a78bfa 65%,CanvasText);background:color-mix(in srgb,#a78bfa 12%,Canvas);color:inherit;cursor:pointer";
      // Keep clicks from toggling the card detail; reuse the existing
      // linked-session navigation binding.
      viewBtn.addEventListener("click", function (event) {
        if (event) {
          if (typeof event.preventDefault === "function") event.preventDefault();
          if (typeof event.stopPropagation === "function") event.stopPropagation();
          if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
        }
        revealChild(state, { childId: targetId }, false);
      });
      headingReplacement.append(label, viewBtn);
      headingBody.appendChild(headingReplacement);
    }
    if (Number.isSafeInteger(item.totalMessages) && item.totalMessages > 0) {
      var headingMessages = node("span");
      headingMessages.setAttribute("data-acp-card-row", "messages");
      var detailCountBadge = node("span", item.totalMessages + (item.totalMessages === 1 ? " message" : " messages"));
      detailCountBadge.setAttribute("data-acp-card-details", "");
      headingMessages.appendChild(detailCountBadge);
      headingBody.appendChild(headingMessages);
    }
    card.heading.replaceChildren(headingBody);
    if (card.bodyBuilt) {
      // Every row of the card body is built only when the values it shows
      // changed, and the whole body is built only once the reader has opened
      // the card.
      //
      // A working session changes a few measurements between polls, and
      // rebuilding the card replaced every row for a change that touched one
      // of them. Each row now keeps the DOM it has, and a collapsed card holds
      // no body at all until the reader opens it.
      var rowCache = card.rowCache || (card.rowCache = {});
      function sessionRow(name, signature, build) {
        var cached = rowCache[name];
        if (cached && cached.signature === signature) return cached.element;
        var element = build();
        rowCache[name] = { signature: signature, element: element };
        return element;
      }
      function sessionRowElement(name) {
        var row = node("div");
        row.setAttribute("data-acp-session-row", name);
        return row;
      }
      var workspaceRow = null;
      function metadata(label, value, color, row) {
        var field = node("span");
        field.setAttribute("data-acp-session-field", label);
        var name = node("strong", label + " ");
        var text = node("span", value);
        text.style.color = color || "inherit";
        field.append(name, text);
        (row || workspaceRow).appendChild(field);
        return text;
      }
      // A field whose value is a built node, such as the coloured token
      // breakdown. The node keeps its own per-metric accents.
      function metadataNode(label, valueNode, row, displayLabel) {
        var field = node("span");
        field.setAttribute("data-acp-session-field", label);
        field.append(node("strong", (displayLabel || label) + " "), valueNode);
        (row || workspaceRow).appendChild(field);
      }
      var identityRow = sessionRow("identity", [
        item.modelId || "", item.effortId || "", stableText(item.effortCounts),
        item.effortCountsLowerBound === true ? "lower-bound" : "",
        sessionModeText(item), sessionModeColor(item), displayCost(item)
      ].join("|"), function () {
        var row = sessionRowElement("identity");
        var effortRows = requestedEffortNode(item);
        if (effortRows) {
          effortRows.style.color = "color-mix(in srgb,#3b86f6 65%,CanvasText)";
          metadataNode("Requested", effortRows, row);
        } else {
          metadata("Requested", (item.modelId || "Model not saved") + " / " +
            (item.effortId || "Effort not saved"), "color-mix(in srgb,#3b86f6 65%,CanvasText)", row);
        }
        metadata("Mode", sessionModeText(item), sessionModeColor(item), row);
        metadata("Cost", displayCost(item), null, row);
        return row;
      });
      var providerId = item.providerSessionId || (item.binding && item.binding.sessionId) ||
        (card && card.detail && (card.detail.providerSessionId || (card.detail.binding && card.detail.binding.sessionId))) || null;
      var identifiersRow = sessionRow("identifiers", [item.childId || "", providerId || ""].join("|"), function () {
        var row = sessionRowElement("identifiers");
        metadataNode("ACP Session ID", sessionCopyableIdNode(item.childId, false), row);
        metadataNode("Provider session ID", sessionCopyableIdNode(providerId, true), row);
        return row;
      });
      // A running turn publishes a partial measurement. It is labelled as
      // in progress so a partial total is never read as a settled one.
      var current = currentUsage(item);
      var shownTokens = displayedTokens(item);
      var shownSpeed = displayedSpeed(item);
      // A running turn has not reported its measurement yet. The panel says so
      // rather than showing nothing that reads as an absent measurement, and a
      // count that is older than the running turn is labelled as the last
      // measurement rather than as the current one.
      var turnRunning = item.activityState === "working";
      var awaitingUsage = turnRunning && !current.live && !shownTokens && !shownSpeed;
      var usageRow = sessionRow("usage", [
        stableText(shownTokens), stableText(shownSpeed),
        stableText(currentSessionContext(item, card)),
        current.tokensLive ? "1" : "0", current.speedLive ? "1" : "0",
        turnRunning ? "1" : "0", awaitingUsage ? "1" : "0"
      ].join("|"), function () {
        var row = sessionRowElement("usage");
        if (awaitingUsage) {
          metadata("Tokens", "Awaiting usage", null, row);
        } else {
          metadataNode("Tokens", tokenUsageNode(shownTokens, true), row,
            current.tokensLive ? "Tokens (live)"
              : (turnRunning && !current.tokensLive && shownTokens ? "Tokens (last measurement)" : "Tokens"));
        }
        metadataNode("Speed", speedNode(shownSpeed), row,
          current.speedLive ? "Speed (incl. reasoning) (Live)" : (shownSpeed && ["claude-request-ref-v1", "mcode-broker-v1", "qwen-broker-v1", "pi-request-duration-v1", "agy-step-generation-window-v1", "muse-request-duration-v1", "mimo-request-duration-v1", "codex-request-window-v1", "vibe-turn-window-v1", "deepseek-step-generation-window-v1", "mcode-request-duration-v1"].includes(shownSpeed.method) ? "Speed (incl. reasoning) (estimated)" : "Speed (incl. reasoning)"));
        // The context the agent reported, with the meaning its route gives it,
        // beside the window it names for the model it is running. The agent names
        // both sides, so the panel never invents a window the agent did not
        // report, and it never reports a share of that window: the reported value
        // is a turn total, a last request total, a context delta or a session
        // token count, and none of those is an occupancy.
        var contextNode = contextWindowNode(currentSessionContext(item, card));
        if (contextNode === null) metadata("Context", "Not reported", null, row);
        else metadataNode("Context", contextNode, row);
        return row;
      });
      var timingRow = sessionRow("timing", [
        activityLabel(item, state, last), timingState || "unknown",
        last && last.lastPromptAt || "", last && last.lastReplyAt || "",
        isFirstRequest(item, card) ? "1" : "0", state.storedOnly ? "1" : "0"
      ].join("|"), function () {
        var row = sessionRowElement("timing");
        var activityValue = metadata("Activity", activityLabel(item, state, last), null, row);
        card.detailActivityValue = activityValue;
        if (state.storedOnly) activityValue.title = savedActivityHint(state);
        activityValue.style.color = "";
        activityValue.setAttribute("data-acp-timing-state", timingState || "unknown");
        metadata("Last prompt", last && last.lastPromptAt ? readableTime(last.lastPromptAt) : "Not indexed for this session",
          last && last.lastPromptAt ? tokenMetricColors().input : null, row);
        metadata("Last reply", last && last.lastReplyAt ? readableTime(last.lastReplyAt) :
          isFirstRequest(item, card) ? "No replies yet" : "No indexed reply timestamp",
          last && last.lastReplyAt ? tokenMetricColors().cacheRead : null, row);
        return row;
      });
      // Session details holds the IDs, workspace and activity timestamps.
      // The request timing of a working session carries a running counter, so it
      // is left out of the fingerprint and patched into the grid in place.
      // The labels the grid falls back to are part of the fingerprint: a row
      // that only changed from "Not reported" to "No previous requests" shows a
      // different measurement and is rebuilt.
      var requestEvidence = deriveExactTimingEvidence(item, card);
      var requestLabels = (turnRunning ? "running" : "idle") + "|" +
        (isFirstRequest(item, card) ? "first" : "not-first");
      // The grid the card has, if any. A working session keeps its row, so
      // the grid is the one the reader is looking at.
      var requestGrid = card.requestTimeValue;
      var requestRow = sessionRow("request", turnRunning ? "live|" + requestLabels : [
        stableText(requestTimeParts(item, last, requestEvidence)),
        stableText(sessionActiveTimeParts(item, card, requestEvidence)),
        requestLabels
      ].join("|"), function () {
        var row = sessionRowElement("request");
        var requestTime = requestTimeNode(item, last, card);
        card.requestTimeValue = requestTime;
        metadataNode("Request time", requestTime, row);
        return row;
      });
      // A refresh that changed another field of the card rebuilds the card
      // and keeps the row of a working session, because the row carries a
      // counter that moves on its own. The counter is patched into the grid
      // here as well, so it does not wait for the next observation-only poll
      // to move and then show a time that is already stale.
      if (turnRunning && card.requestTimeValue && card.requestTimeValue === requestGrid) {
        requestTimingGridPatch(card.requestTimeValue, requestTimeNode(item, last, card));
      }
      var workspace = item;
      if (item.worktreeVerification === "deferred") {
        workspace = !card.detailStale && card.detail && card.detail.childId === item.childId ? card.detail : null;
      }
      var workspaceUnavailable = workspace && workspace.worktree &&
        ["invalid", "removed"].includes(workspace.worktree.lifecycleState);
      var workspacePath = !workspace ? "Open session to verify workspace" : workspaceUnavailable ? "Workspace unavailable" :
        card.copyWorktree.value || (typeof workspace.target === "string" && workspace.target.startsWith("/")
          ? workspace.target : "Workspace path not saved");
      var output = item.outputFolder || card.detail && card.detail.outputFolder;
      var outputPath = output && typeof output.parentPath === "string" && output.parentPath.startsWith("/") &&
        typeof output.name === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(output.name)
        ? output.parentPath + "/" + output.name : null;
      // The cause and the session state belong to the workspace row, so they
      // are built with it and are kept when the row did not change.
      var claudeUsageLimit = failedTurn && (claudeUsageLimitTitle(item) || (card.detail && card.detail.claudeUsageLimit));
      var reconciliationTitle = item.status === "reconciliation-required" && item.progress && item.progress.title
        ? item.progress.title : "";
      var progressTitle = (item.status === "running" || item.status === "starting") && item.progress &&
        typeof item.progress.title === "string" && item.progress.title ? item.progress.title.slice(0, 160) : "";
      workspaceRow = sessionRow("workspace", [
        workspacePath, item.branch || "", item.targetMode || "",
        item.reopenedFromChildId || "", outputPath || "",
        card.detailStale ? "1" : "0",
        String(claudeUsageLimit || ""), reconciliationTitle, progressTitle,
        failedTurn ? "1" : "0", waitingForFollowUp ? "1" : "0",
        item.savedFallback === true ? "1" : "0", state.snapshotFailed ? "1" : "0", item.status || ""
      ].join("|"), function () {
        var row = sessionRowElement("workspace");
        var pathText = metadata("Path", workspacePath, "color-mix(in srgb,#14b8a6 65%,CanvasText)", row);
        pathText.parentNode.append(card.copyWorktree, card.copyWorktreeStatus);
        metadata("Branch", item.branch || (item.targetMode === "isolated-worktree" ? "Isolated copy; no branch name saved" : "No branch captured"), item.branch
          ? "color-mix(in srgb,#8b5cf6 65%,CanvasText)" : null, row);
        if (item.reopenedFromChildId) metadata("Continuity", "Linked replacement", null, row);
        if (claudeUsageLimit)
          metadata("Cause:", claudeUsageLimit, "color-mix(in srgb,#ef4444 65%,CanvasText)", row);
        else if (reconciliationTitle)
          metadata("Cause:", reconciliationTitle, "color-mix(in srgb,#ef4444 65%,CanvasText)", row);
        if (failedTurn) metadata("Session state:", "failed turn; retained for review",
          "color-mix(in srgb,#ef4444 65%,CanvasText)", row);
        else if (waitingForFollowUp) metadata("Session state:", item.savedFallback === true ? "saved status: waiting for follow-up" : state.snapshotFailed ? "last known: waiting for follow-up" : "waiting for follow-up",
          "color-mix(in srgb,#f59e0b 65%,CanvasText)", row);
        else if (progressTitle)
          metadata(item.savedFallback === true ? "Saved progress:" : "Current progress:", progressTitle, null, row);
        return row;
      });
      var outputRow = outputPath ? sessionRow("output", outputPath, function () {
        var row = sessionRowElement("output");
        var outputValue = node("span"); outputValue.setAttribute("data-acp-output-path", "");
        var outputText = node("span", outputPath); outputText.style.overflowWrap = "anywhere";
        var copyOutput = node("button", "Copy output folder"); copyOutput.type = "button";
        copyOutput.addEventListener("click", function () { copyText(outputPath, card.copyStatus); });
        outputValue.append(outputText, copyOutput);
        metadataNode("Output folder", outputValue, row);
        return row;
      }) : null;
      // The rows are put back in place, and only the ones that changed are
      // moved, so a row that kept its DOM is not disturbed.
      reconcileChildren(card.meta, outputRow ? [identifiersRow, workspaceRow, outputRow, timingRow]
        : [identifiersRow, workspaceRow, timingRow]);
      reconcileChildren(card.metricsBody, [identityRow, requestRow, usageRow]);
      card.sessionDetailsNote.textContent = "IDs, workspace & timestamps";
    }
    card.diagnostics.replaceChildren(node("summary", "Diagnostics"), infoField("Session ID", item.childId));
    if (item.originTurnId) card.diagnostics.appendChild(infoField("Created in turn", item.originTurnId));
    if (item.reopenedFromChildId) card.diagnostics.appendChild(infoField("Previous session ID", item.reopenedFromChildId));
    card.latest.textContent = validActivity(item.lastActivity) ?
      route(item.lastActivity.actor) + " → " + canonicalAgentKind(item.agentKind) + " · " +
      stage(item.lastActivity.stage, item.lastActivity) + " · " + item.lastActivity.at :
      "No ACP call stages reported; open for stored messages.";
    card.copyBranch.hidden = typeof item.branch !== "string" || !item.branch;
    card.copyBranch.value = card.copyBranch.hidden ? "" : item.branch;
    updateReplacementCard(card, item, state);
    refreshChildActions(state, card);
    updateSendStatusOnDetail(state, card, card.detail);
  }
  // --- The compact expansion ----------------------------------------------
  //
  // The first expansion shows the open sessions, stacked by role, each row
  // with its model and its live status. The remaining details stay behind the
  // second accordion, so the collapsed row and the first expansion both stay
  // compact. The Assignment history is never part of the inline surface.
  var MINI_ROLE_ACCENTS = {
    investigator: "#22d3ee", planner: "#60a5fa", architect: "#c084fc",
    workhorse: "#4ade80", critic: "#fbbf24", "code-reviewer": "#fb7185"
  };
  // The status buckets that mean a session is still open. A settled, failed,
  // cancelled, saved or unknown session is not an open session.
  var MINI_OPEN_STATUSES = new Set(["working", "waiting", "starting", "recovering", "idle", "cancelling", "stale"]);
  // A model id is opaque. The expansion shows a readable name, never the raw
  // id, and the model keeps its own accent so it never reads as the role.
  var MINI_MODEL_TOKENS = {
    gpt: "GPT", chatgpt: "ChatGPT", codex: "Codex", claude: "Claude",
    sonnet: "Sonnet", opus: "Opus", haiku: "Haiku", gemini: "Gemini",
    deepseek: "DeepSeek", minimax: "MiniMax", glm: "GLM", qwen: "Qwen",
    kimi: "Kimi", llama: "Llama", mistral: "Mistral", grok: "Grok",
    openai: "OpenAI", mcode: "MCode", mimo: "MiMo", gemma: "Gemma"
  };
  function miniModelName(value) {
    var raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return "Model unavailable";
    var tokens = raw.split(/[-\/_]+/).filter(function (token) { return token.length > 0; });
    var parts = [];
    tokens.forEach(function (token) {
      var key = token.toLowerCase();
      var label = Object.prototype.hasOwnProperty.call(MINI_MODEL_TOKENS, key)
        ? MINI_MODEL_TOKENS[key]
        : (token === token.toLowerCase() ? token.charAt(0).toUpperCase() + token.slice(1) : token);
      if (parts.length > 0 && parts[parts.length - 1].toLowerCase() === label.toLowerCase()) return;
      parts.push(label);
    });
    return parts.length ? parts.join(" ") : "Model unavailable";
  }
  // One accent per role, carried by the role attribute.
  function miniRoleAccentCss() {
    return Object.keys(MINI_ROLE_ACCENTS).map(function (role) {
      return "[data-acp-task-id] [data-acp-activity-mini-group][data-acp-mini-accent=\"" + role + "\"]" +
        "{--acp-mini-accent:" + MINI_ROLE_ACCENTS[role] + "}";
    }).join("");
  }
  /** The status token the Workbench Council surface understands. */
  function miniLiveStatus(bucketKey) {
    if (bucketKey === "working") return "running";
    return bucketKey;
  }
  function miniRoleAccent(role) {
    var key = String(role || "unspecified");
    return Object.prototype.hasOwnProperty.call(MINI_ROLE_ACCENTS, key) ? MINI_ROLE_ACCENTS[key] : "#94a3b8";
  }
  function miniStatusLabel(bucket) {
    if (!bucket) return "Open";
    if (bucket.key === "working") return "Running";
    if (bucket.key === "waiting") return "Waiting";
    if (bucket.key === "starting") return "Starting";
    if (bucket.key === "recovering") return "Recovering";
    if (bucket.key === "idle") return "Idle";
    return bucket.label || "Open";
  }
  // Each role box and the failed-turns card is its own native disclosure. The
  // choice is kept per card key ("role:<id>" or "failed"), not per position, so
  // a change of group order or a rebuilt card never moves or loses it. The map
  // lives on the mount state, which is replaced when the conversation or the
  // surface changes, so a different conversation always starts open.
  function captureMiniCards(state, prefix) {
    if (!state.miniCardEls) return;
    state.miniCardEls.forEach(function (element, key) {
      if (key.indexOf(prefix) !== 0) return;
      // The element still holds what the reader last chose, even when its
      // toggle event has not been delivered yet.
      state.miniCardOpen.set(key, element.open === true);
      state.miniCardEls.delete(key);
    });
  }
  function bindMiniCard(state, element, key) {
    element.setAttribute("data-acp-mini-card", key);
    element.open = state.miniCardOpen.has(key) ? state.miniCardOpen.get(key) : true;
    state.miniCardEls.set(key, element);
    element.addEventListener("toggle", function () {
      if (active(state)) state.miniCardOpen.set(key, element.open === true);
    });
  }
  // The "Sessions by role" accordion holds the compact role groups and the
  // failed turns. The element is created once and only its two hosts are
  // refilled, so the reader's open or closed choice survives every render.
  // With neither a role group nor a failed turn there is nothing to name, and
  // the whole accordion is hidden.
  function syncSessionsByRole(state) {
    var wrapper = state.sessionsByRole;
    if (!wrapper) return;
    var hasGroups = Boolean(state.miniExpansion && state.miniExpansion.querySelector("[data-acp-activity-mini-groups]"));
    var hasFailed = Boolean(state.miniFailed && state.miniFailed.querySelector("[data-acp-failed-card]"));
    wrapper.hidden = !(hasGroups || hasFailed);
  }
  // One compact row per failed turn: role, model and whether the session is
  // retained or closed. No session identifier reaches the DOM.
  function updateMiniFailedTurns(state, items) {
    var host = state.miniFailed;
    if (!host) return;
    var previous = host.querySelector("[data-acp-failed-more]");
    if (previous) state.miniFailedMoreOpen = previous.open;
    // A refresh replaces every button. The one that held keyboard focus, if it is
    // inside this card, is found again by its session, held in memory only.
    var focusedChild = focusedMiniChild(host);
    var focusedHead = focusedMiniHead(host);
    var focusAfter = null;
    captureMiniCards(state, "failed");
    host.replaceChildren();
    if (!items.length) {
      syncSessionsByRole(state);
      return;
    }
    // A native disclosure: the summary is the card header and the control.
    var box = node("details");
    box.setAttribute("data-acp-failed-card", "");
    bindMiniCard(state, box, "failed");
    var head = node("summary");
    head.setAttribute("data-acp-activity-mini-head", "");
    if (focusedHead && !focusedHead.more && focusedHead.key === "failed") focusAfter = head;
    var title = node("strong", items.length === 1 ? "Failed turn" : "Failed turns");
    title.setAttribute("data-acp-activity-mini-role", "");
    head.appendChild(title);
    var failedCount = node("span", items.length + (items.length === 1 ? " session" : " sessions"));
    failedCount.setAttribute("data-acp-activity-mini-count", "");
    head.appendChild(failedCount);
    box.appendChild(head);
    // Count duplicate role + model pairs across the whole card (visible and
    // overflow rows together) so every row keeps a distinct accessible label.
    var modelTotals = new Map();
    var modelSeen = new Map();
    items.forEach(function (item) {
      var roleLabel = roleNames[roleId(item)] || "Unspecified";
      var name = miniModelName(item.modelId || item.observedModelId);
      var key = roleLabel + "\0" + name;
      modelTotals.set(key, (modelTotals.get(key) || 0) + 1);
    });
    function list(rows, focusable) {
      var element = node("ul");
      element.setAttribute("data-acp-failed-items", "");
      element.setAttribute("role", "list");
      rows.forEach(function (item) {
        var row = node("li");
        row.setAttribute("data-acp-failed-row", "");
        var roleLabel = roleNames[roleId(item)] || "Unspecified";
        var modelLabel = miniModelName(item.modelId || item.observedModelId);
        var key = roleLabel + "\0" + modelLabel;
        var modelCount = modelTotals.get(key) || 1;
        var modelPosition = (modelSeen.get(key) || 0) + 1;
        modelSeen.set(key, modelPosition);
        row.appendChild(node("span", roleLabel));
        var model = node("span");
        model.setAttribute("data-acp-activity-mini-model", "");
        if (typeof item.childId === "string" && item.childId) {
          // The model name opens this one session. The row's own session is held
          // in memory only, never written to the page, so two rows with the same
          // model still open their own sessions.
          var ordinal = modelCount > 1 ? " (" + modelPosition + " of " + modelCount + ")" : "";
          var failedOpen = node("button", modelLabel);
          failedOpen.type = "button";
          failedOpen.setAttribute("data-acp-activity-mini-open", "");
          failedOpen.setAttribute("aria-label", "Open session in Workbench: " + modelLabel + ", " +
            roleLabel + ordinal);
          failedOpen.addEventListener("click", function () { openSessionFromModel(state, item); });
          miniOpenChildren.set(failedOpen, item.childId);
          if (focusable && focusedChild && item.childId === focusedChild && !focusAfter) focusAfter = failedOpen;
          model.appendChild(failedOpen);
        } else {
          model.textContent = modelLabel;
        }
        row.appendChild(model);
        var closed = !openSession(item) && item.recoveryDecision && item.recoveryDecision.schema === 1 &&
          item.recoveryDecision.proof && item.recoveryDecision.proof.transport === "closed-drained";
        var chip = node("span", closed ? "Closed" : "Retained");
        chip.setAttribute("data-acp-activity-mini-status", "");
        row.appendChild(chip);
        element.appendChild(row);
      });
      return element;
    }
    var limit = 4;
    var moreOpen = state.miniFailedMoreOpen === true;
    box.appendChild(list(items.slice(0, limit), true));
    if (items.length > limit) {
      var more = node("details");
      more.setAttribute("data-acp-failed-more", "");
      more.open = moreOpen;
      var moreHead = node("summary", (items.length - limit) + " more failed");
      if (focusedHead && focusedHead.more && focusedHead.key === "failed") focusAfter = moreHead;
      more.appendChild(moreHead);
      var rest = list(items.slice(limit), moreOpen);
      rest.setAttribute("tabindex", "0");
      rest.setAttribute("aria-label", "More failed turns");
      more.appendChild(rest);
      box.appendChild(more);
    }
    host.appendChild(box);
    syncSessionsByRole(state);
    if (focusAfter && typeof focusAfter.focus === "function") {
      try { focusAfter.focus({ preventScroll: true }); } catch (focusError) { focusAfter.focus(); }
    }
  }
  function updateMiniRoleGroups(state) {
    var host = state.miniExpansion;
    if (!host) return;
    var groups = new Map();
    // The open rows were computed from every in-scope session, so a session
    // on another page or outside the detail filters still counts.
    var openRows = (state.miniOpenRows || []).filter(function (entry) {
      return !!(entry && entry.item && entry.bucket);
    });
    openRows.forEach(function (entry) {
      var role = roleId(entry.item);
      if (!groups.has(role)) groups.set(role, []);
      groups.get(role).push(entry);
    });
    // The header counts and the rows come from this one list, so they agree.
    state.miniActiveCount = openRows.filter(function (entry) {
      return entry.bucket.key === "working" || entry.bucket.key === "starting" || entry.bucket.key === "recovering";
    }).length;
    state.miniWaitingCount = openRows.filter(function (entry) {
      return entry.bucket.key === "waiting" || entry.bucket.key === "idle";
    }).length;
    // A refresh replaces every button. The one that held keyboard focus, if it is
    // inside this band, is found again by its session, held in memory only.
    var focusedChild = focusedMiniChild(host);
    var focusedHead = focusedMiniHead(host);
    var focusAfter = null;
    captureMiniCards(state, "role:");
    if (!groups.size) {
      var unverified = state.hasSnapshot && state.renderedActivityFreshness === "unavailable" &&
        !state.storedOnly && taskAcpOn(state.taskId);
      var empty = node("p", unverified ? "Open ACP sessions are unverified." : "No open ACP sessions.");
      empty.setAttribute("data-acp-activity-mini-empty", "");
      empty.setAttribute("role", "status");
      syncChildren(host, [empty]);
      syncSessionsByRole(state);
      return;
    }
    var wrap = node("div");
    wrap.setAttribute("data-acp-activity-mini-groups", "");
    groups.forEach(function (entries, role) {
      var box = node("details");
      box.setAttribute("data-acp-activity-mini-group", "");
      box.setAttribute("data-role", role);
      bindMiniCard(state, box, "role:" + role);
      // The accent travels as an attribute, so the surface never depends on
      // inline style support.
      box.setAttribute("data-acp-mini-accent", role);
      var head = node("summary");
      head.setAttribute("data-acp-activity-mini-head", "");
      if (focusedHead && !focusedHead.more && focusedHead.key === "role:" + role) focusAfter = head;
      var roleName = node("strong", roleNames[role] || "Unspecified");
      roleName.setAttribute("data-acp-activity-mini-role", "");
      head.appendChild(roleName);
      var count = node("span", entries.length + (entries.length === 1 ? " session" : " sessions"));
      count.setAttribute("data-acp-activity-mini-count", "");
      head.appendChild(count);
      box.appendChild(head);
      var list = node("ul");
      list.setAttribute("data-acp-activity-mini-items", "");
      list.setAttribute("role", "list");
      // How many rows of this role share each model name, counted once.
      var modelTotals = new Map();
      var modelSeen = new Map();
      entries.forEach(function (other) {
        var name = miniModelName(other.item.modelId || other.item.observedModelId);
        modelTotals.set(name, (modelTotals.get(name) || 0) + 1);
      });
      entries.forEach(function (entry) {
        var row = node("li");
        row.setAttribute("data-acp-activity-mini-row", "");
        var modelLabel = miniModelName(entry.item.modelId || entry.item.observedModelId);
        var modelCount = modelTotals.get(modelLabel) || 1;
        var modelPosition = (modelSeen.get(modelLabel) || 0) + 1;
        modelSeen.set(modelLabel, modelPosition);
        var model = node("span");
        model.setAttribute("data-acp-activity-mini-model", "");
        if (typeof entry.item.childId === "string" && entry.item.childId) {
          // The model name opens this one session. The row's own session is held
          // here, never written to the page, so two rows that name the same model
          // still open their own sessions.
          var ordinal = modelCount > 1 ? " (" + modelPosition + " of " + modelCount + ")" : "";
          var open = node("button", modelLabel);
          open.type = "button";
          // A narrow row cuts the name short; the full one stays on hover.
          open.title = modelLabel;
          open.setAttribute("data-acp-activity-mini-open", "");
          open.setAttribute("aria-label", "Open session in Workbench: " + modelLabel + ", " +
            (roleNames[role] || "Unspecified") + ordinal);
          open.addEventListener("click", function () { openSessionFromModel(state, entry.item); });
          miniOpenChildren.set(open, entry.item.childId);
          if (focusedChild && entry.item.childId === focusedChild && !focusAfter) focusAfter = open;
          model.appendChild(open);
        } else {
          model.textContent = modelLabel;
          model.title = modelLabel;
        }
        row.appendChild(model);
        // The effort cell always exists, so the status keeps its column
        // whether an effort was reported or not. The effort and the status
        // are separate badges, so a reader never has to guess which is
        // which.
        var effort = entry.item.effortId || entry.item.observedEffortId;
        var effortNode = node("span", typeof effort === "string" ? effort : "");
        effortNode.setAttribute("data-acp-activity-mini-effort", "");
        row.appendChild(effortNode);
        // The live rate comes from the same measurement the session list
        // shows, so the two never disagree. It says live, and it is only
        // there when the session reported one.
        var tps = state.renderedActivityFreshness === "live" && collapsedSessionTpsNode(entry.item, false);
        if (tps) row.appendChild(tps);
        else {
          // No measurement: a dash holds the column and no rate is invented.
          var noSpeed = node("span", "\u2014");
          noSpeed.setAttribute("data-acp-activity-mini-no-speed", "");
          noSpeed.setAttribute("role", "img");
          noSpeed.setAttribute("aria-label", "Speed not reported");
          noSpeed.title = "Speed not reported";
          row.appendChild(noSpeed);
        }
        var chip = node("span", miniStatusLabel(entry.bucket));
        chip.setAttribute("data-acp-activity-mini-status", "");
        chip.setAttribute("data-tone", entry.bucket.tone);
        row.appendChild(chip);
        list.appendChild(row);
      });
      box.appendChild(list);
      wrap.appendChild(box);
    });
    // Two rows can look the same and open different sessions, so these are
    // always rebuilt rather than compared.
    host.replaceChildren(wrap);
    syncSessionsByRole(state);
    if (focusAfter && typeof focusAfter.focus === "function") {
      try { focusAfter.focus({ preventScroll: true }); } catch (focusError) { focusAfter.focus(); }
    }
  }
  function sessionGroupFor(state, kind, resume, resumeKey) {
    var groups = resume ? state.resumeGroups : state.activityGroups;
    var groupKey = resume ? (resumeKey || kind) : kind;
    var group = groups.get(groupKey);
    if (group) return group;
    group = { kind: kind, element: node("details"), summary: node("summary"), body: node("div") };
    group.element.setAttribute(resume ? "data-acp-resume-agent-group" : "data-acp-session-group", kind);
    group.summary.setAttribute(resume ? "data-acp-resume-agent-summary" : "data-acp-session-group-summary", "");
    group.body.setAttribute(resume ? "data-acp-resume-agent-items" : "data-acp-session-group-body", "");
    group.element.open = resume ? true : state.activityGroupOpen.has(kind)
      ? state.activityGroupOpen.get(kind) : state.groupByChanged || state.activityCardDefaultOpen !== false;
    group.element.addEventListener("toggle", function () {
      if (!resume && active(state)) {
        state.activityGroupOpen.set(kind, group.element.open === true);
        updateActivityToolbar(state);
      }
    });
    group.element.append(group.summary, group.body);
    groups.set(groupKey, group);
    return group;
  }
  // Status pills for a role or agent group header, one per canonical status
  // that occurs among the rows the group currently shows.
  function sessionGroupStatusRow(statuses) {
    var order = Object.keys(STATUS_GROUP_META);
    var row = node("span");
    row.setAttribute("data-acp-group-status-counts", "");
    Array.from(statuses.values()).sort(function (left, right) {
      return order.indexOf(left.key) - order.indexOf(right.key);
    }).forEach(function (status) {
      var pill = node("span", status.label + " (" + status.count + ")");
      pill.setAttribute("data-acp-group-status-count", status.key);
      pill.setAttribute("data-acp-timing-state", status.tone);
      row.appendChild(pill);
    });
    return row;
  }
  function updateSessionGroup(group, kind, count, mode, statusLabel, statusTone, statuses) {
    var isRole = mode === true || mode === "role";
    var isStatus = mode === "status";
    var label;
    if (isStatus) {
      var meta = STATUS_GROUP_META[kind] || { label: String(kind || "Status"), tone: "unknown" };
      label = node("span", statusLabel || meta.label);
      label.setAttribute("data-acp-status-group-label", kind);
      label.setAttribute("data-acp-timing-state", statusTone || meta.tone || "unknown");
      group.element.setAttribute("data-acp-group-status", kind);
      group.element.setAttribute("data-acp-group-role", "");
    } else if (isRole) {
      label = node("span", roleNames[kind] || "Unspecified");
      label.setAttribute("data-acp-role", kind);
      group.element.setAttribute("data-acp-group-role", kind);
      group.element.removeAttribute("data-acp-group-status");
    } else {
      label = agentNameNode(kind);
      group.element.setAttribute("data-acp-group-role", "");
      group.element.removeAttribute("data-acp-group-status");
    }
    var parts = [label, node("small", count + (count === 1 ? " session" : " sessions"))];
    // A status group already names its one status in the title.
    if (!isStatus && statuses && statuses.size) parts.push(sessionGroupStatusRow(statuses));
    syncChildren(group.summary, parts);
  }
  function updateActivityToolbar(state) {
    if (!state.activityExpandAll || !state.activityCollapseAll) return;
    var cards = state.visibleActivityCards || [];
    var expanded = cards.filter(function (card) {
      if (!card.element.open) return false;
      for (var parent = card.element.parentNode; parent && parent !== state.cardsNode; parent = parent.parentNode) {
        if (parent.getAttribute && parent.getAttribute("data-acp-session-group") !== null && !parent.open) return false;
      }
      return true;
    }).length;
    setFlag(state.activityExpandAll, "disabled", cards.length === 0);
    setFlag(state.activityCollapseAll, "disabled", cards.length === 0);
    setText(state.activityToolbarStatus, cards.length
      ? expanded + " of " + cards.length + " visible session cards expanded" : "No visible sessions");
  }
  function setActivitySessionsOpen(state, open) {
    state.activityCardDefaultOpen = open;
    (state.visibleActivityGroups || []).forEach(function (group) {
      group.element.open = open;
      state.activityGroupOpen.set(group.kind, open);
    });
    (state.visibleActivityCards || []).forEach(function (card) { card.element.open = open; });
    updateActivityToolbar(state);
  }
  function resumedSuccessorFor(state, item) {
    if (!item || !Array.isArray(state.children)) return null;
    for (var i = 0; i < state.children.length; i++) {
      var sibling = state.children[i];
      if (sibling && sibling.childId !== item.childId && sibling.resumedFromChildId === item.childId &&
          sibling.resumeSuccessorConsumesSource !== false) {
        return sibling;
      }
    }
    return null;
  }
  function replacementSuccessorFor(state, item) {
    if (!item || !Array.isArray(state.children)) return null;
    if (state.successorSource !== state.children) {
      var successors = new Map();
      state.children.forEach(function (sibling) {
        var from = sibling && sibling.reopenedFromChildId;
        if (from && sibling.childId !== from && !successors.has(from)) successors.set(from, sibling);
      });
      state.successorSource = state.children;
      state.successors = successors;
    }
    return state.successors.get(item.childId) || null;
  }
  function replacementPredecessorId(item, card) {
    if (item && typeof item.reopenedFromChildId === "string" && item.reopenedFromChildId)
      return item.reopenedFromChildId;
    if (card && card.detail && typeof card.detail.reopenedFromChildId === "string" &&
        card.detail.reopenedFromChildId) return card.detail.reopenedFromChildId;
    return null;
  }
  function replacementAvailabilityKeyFor(state, card) {
    var item = card.data || {};
    var detail = card.detail && card.detail.childId === item.childId ? card.detail : null;
    return [state.taskId, item.childId, item.status, detail && detail.status,
      item.observationRevision || (detail && detail.observationRevision) || "",
      item.lastActivity && item.lastActivity.stage || "",
      item.lastActivity && item.lastActivity.messageId || "",
      item.lastFailure && item.lastFailure.promptMessageId || "",
      item.automaticResume && item.automaticResume.status || "",
      item.automaticResume && item.automaticResume.followUp && item.automaticResume.followUp.phase || "",
      item.automaticResume && item.automaticResume.followUp && item.automaticResume.followUp.delivery || "",
      item.automaticResume && item.automaticResume.nextAttemptAt || "",
      item.followUps && item.followUps.state || "",
      item.followUps && item.followUps.queueLength || 0,
      item.followUps && item.followUps.recoveryPending === true ? "1" : "0",
      detail && detail.binding && detail.binding.sessionId || "",
      detail && detail.recoveryFence && detail.recoveryFence.reason || "",
      detail && detail.outputReconciliation ? "1" : "0",
      item.resumeUnavailable === true ? "1" : "0", item.resumeUnavailableReason || "",
      card.ack && card.ack.checked ? "1" : "0", item.targetMode || ""].join("|");
  }
  function requestReplacementAvailability(state, card) {
    var host = bridge();
    if (!host || typeof host.inspectLinkedReplacement !== "function") {
      card.replacementAvailability = null;
      card.replacementAvailabilityKey = null;
      card.replacementAvailabilityPending = false;
      return;
    }
    var key = replacementAvailabilityKeyFor(state, card);
    if (card.replacementAvailabilityKey === key &&
        (card.replacementAvailability || card.replacementAvailabilityPending)) return;
    card.replacementAvailabilityKey = key;
    card.replacementAvailabilityPending = true;
    card.replacementAvailability = null;
    host.inspectLinkedReplacement({ conversationId: state.taskId, childId: card.data.childId,
      acknowledgedDirectBranch: card.data.targetMode === "current-branch" && card.ack.checked === true,
    }).then(function (result) {
      if (!active(state) || state.cards.get(card.data.childId) !== card ||
          card.replacementAvailabilityKey !== key) return;
      card.replacementAvailabilityPending = false;
      card.replacementAvailability = result && typeof result === "object" ? result
        : { available: false, code: "inspect_failed",
          reason: "Linked replacement availability could not be checked." };
      if (card.replacementAvailability.successorChildId) load(state);
      refreshChildActions(state, card);
    }, function () {
      if (!active(state) || state.cards.get(card.data.childId) !== card ||
          card.replacementAvailabilityKey !== key) return;
      card.replacementAvailabilityPending = false;
      card.replacementAvailability = { available: false, code: "inspect_failed",
        reason: "Linked replacement availability could not be checked." };
      refreshChildActions(state, card);
    });
  }
  function isTrustedScopeRecoveryCandidate(item) {
    return !!item && item.accessMode === "trusted-full-host" &&
      (!item.recoveryFence || item.recoveryFence.reason === "TRUSTED_HOST_SCOPE_CLEANUP") &&
      !item.outputReconciliation &&
      !(item.durableOutput && (item.durableOutput.invalidated === true || item.durableOutput.invalidationUnverified === true));
  }
  function isPrecheckValidCandidate(state, card, candidateItem) {
    var item = (card && card.data) || candidateItem;
    if (!item) return false;
    var host = bridge();
    if (!taskAcpOn(state.taskId) || !state.hasSnapshot || state.storedOnly) {
      return false;
    }
    if (card && (card.resumeUnconfirmed || card.cancelling)) return false;
    if (recoveryInProgress(item)) return false;
    if (resumedSuccessorFor(state, item) !== null) return false;
    if (item.resumeUnavailable === true) return false;
    if (!["read-only", "isolated-worktree", "current-branch"].includes(item.targetMode)) return false;
    if (item.modelId && itemModelUnavailable(item)) return false;
    if (item.status === "starting" || item.status === "cancelling") return false;
    if (item.status === "running") {
      return item.recoveryPending === true && isTrustedScopeRecoveryCandidate(item);
    }
    if (item.status === "reconciliation-required") {
      return isTrustedScopeRecoveryCandidate(item);
    }
    return ["succeeded", "failed", "cancelled"].includes(item.status);
  }
  function resumeCandidateItem(state, id) {
    var card = state.cards.get(id);
    return (card && card.data) || (state.resumeCandidatesById && state.resumeCandidatesById.get(id)) || null;
  }
  function isUncheckedValidResumeCandidate(state, id) {
    var card = state.cards.get(id);
    var item = (card && card.data) || (state.resumeCandidatesById && state.resumeCandidatesById.get(id)) || null;
    return !!item && resumeEvidenceState(state, card) === "unchecked" && isPrecheckValidCandidate(state, card, item);
  }
  function hasPreservedResumeCardState(card) {
    if (!card) return false;
    var readState = card.readStatus && card.readStatus.getAttribute("data-acp-read-state");
    var resultText = card.resumeResult && card.resumeResult.textContent;
    return !!(card.resumeEvidence || card.detail || card.reading || card.resuming ||
      resultText || readState === "failed" || readState === "stale");
  }
  function resumeRowFailedCheck(state, card, candidateItem) {
    var item = (card && card.data) || candidateItem;
    if (!item) return false;
    return (card && card.readStatus && card.readStatus.getAttribute("data-acp-read-state") === "failed") ||
      uncheckedResumeIds(state).includes(item.childId);
  }
  function isCheckOnlySavedUnverifiedRow(state, card, item) {
    var host = bridge();
    if (!host || typeof host.read !== "function" || state.storedOnly) return false;
    if (!savedConnectionUnverified(item, state) && !(card && card.detailStoredOnly === true)) return false;
    if (recoveryInProgress(item) || item.status === "cancelling") return false;
    if (card && (card.cancelling || card.resumeUnconfirmed)) return false;
    if (resumeRowIsNeedsReview(card)) return false;
    if (item.resumeUnavailable === true || itemModelUnavailable(item)) return false;
    if (resumedSuccessorFor(state, item) !== null) return false;
    return true;
  }
  function isResumeRowSelectable(state, card, candidateItem) {
    var item = (card && card.data) || candidateItem;
    var host = bridge();
    if (state.resumeChecking || !!state.resumeBatch) return false;
    if (!taskAcpOn(state.taskId) || !state.hasSnapshot || state.storedOnly ||
        !item || (card && card.resumeUnconfirmed)) return false;
    var evidence = resumeEvidenceState(state, card);
    if (evidence === "blocked") return false;
    if (resumeRowFailedCheck(state, card, item)) return false;
    // A saved/unverified row can be selected for its exact read even when it
    // is not yet a resume candidate. This branch is check-only and deliberately
    // narrower than "a check action is visible": blocked, needs-review, failed,
    // stale and uncertain rows keep their existing selection gates.
    if (evidence === "unchecked" && isCheckOnlySavedUnverifiedRow(state, card, item)) return true;
    if (evidence === "eligible") {
      refreshChildActions(state, card);
      return !card.resume.disabled;
    }
    if (evidence === "stale" || evidence === "failed")
      return freshSnapshot(state) && isPrecheckValidCandidate(state, card, item);
    return isPrecheckValidCandidate(state, card, item);
  }
  function resumeRowNeedsReviewCause(card) {
    var item = card && card.data;
    var detail = card && card.detail;
    if (detail && typeof detail.reconciliationReason === "string" && detail.reconciliationReason.trim()) {
      return detail.reconciliationReason.trim();
    }
    if (item && item.progress && typeof item.progress.title === "string" && item.progress.title.trim()) {
      return item.progress.title.trim();
    }
    return "";
  }
  // The host proved that this exact retained failed session can be reopened as
  // the same child. When this row can offer that Resume, the verdict is
  // actionable and the row stops asking for another check.
  function resumeRowCanReopenRetainedFailure(state, card) {
    var detail = card && card.detail;
    if (!detail || detail.retainedFailedResumeEligible !== true) return false;
    return isPrecheckValidCandidate(state, card, card && card.data);
  }
  function resumeRowIsNeedsReview(card) {
    var item = card && card.data;
    var detail = card && card.detail;
    return !!(
      (item && (item.status === "reconciliation-required" || item.reconciliationRequired === true ||
        item.resumeUnavailableReason === "reconciliation-required")) ||
      (detail && (detail.status === "reconciliation-required" || detail.reconciliationRequired === true ||
        detail.resumeUnavailableReason === "reconciliation-required"))
    );
  }
  function resumeRowCheckAction(state, card) {
    var host = bridge();
    if (!card || !card.data || !host || typeof host.read !== "function") {
      return { visible: false, disabled: true, kind: "check", label: "Check session", title: "" };
    }
    var item = card.data;
    var acpOff = !taskAcpOn(state.taskId);
    var busy = !!state.resumeChecking || !!state.resumeBatch || !!card.resuming;
    var evidence = resumeEvidenceState(state, card);
    var readState = card.readStatus && card.readStatus.getAttribute("data-acp-read-state");
    var resumeSendState = card.resumeResult && card.resumeResult.textContent
      ? card.resumeResult.getAttribute("data-acp-send-state") : null;
    var unverifiedSaved = savedConnectionUnverified(item, state) || state.storedOnly === true || card.detailStoredOnly === true;
    var isStale = evidence === "stale" || readState === "stale" || !freshSnapshot(state) ||
      (card.detailStale === true && !(card.reading && !card.readExactInFlight && readState === "pending"));
    var isFailedCheck = evidence === "failed" || readState === "failed" ||
      uncheckedResumeIds(state).includes(item.childId) || !!card.resumeReadError;
    var isNeedsReview = resumeRowIsNeedsReview(card) && !resumeRowCanReopenRetainedFailure(state, card);
    var isUnconfirmed = card.resumeUnconfirmed === true || resumeSendState === "uncertain";
    var retryReason = (card.detail && card.detail.resumeUnavailableReason) || item.resumeUnavailableReason || "";
    var retryableHostHold = ["prior-owner-unverified", "worktree-not-reconciled", "trusted-host-scope-unavailable"].includes(retryReason);
    var liveVerifiedRunning = (item.status === "running" || item.status === "starting") &&
      !unverifiedSaved && !isStale && !isFailedCheck && !isNeedsReview && !isUnconfirmed && !retryableHostHold;
    var deliveredRunning = resumeSendState === "delivered" && (item.status === "running" || (card.detail && card.detail.status === "running"));
    if (deliveredRunning) {
      return { visible: false, disabled: true, kind: "check", label: "Check session", title: "" };
    }
    if (card.resumeRowChecking) {
      return {
        visible: true,
        disabled: true,
        kind: "checking",
        label: "Checking…",
        ariaLabel: "Checking exact session state for " + sessionTitle(item),
        title: "Running exact preflight check for this session",
      };
    }
    if (isStale || isFailedCheck || isNeedsReview || isUnconfirmed || retryableHostHold) {
      return {
        visible: true,
        disabled: acpOff || busy,
        kind: "retry",
        label: "Retry check",
        ariaLabel: "Retry exact session check for " + sessionTitle(item),
        title: acpOff
          ? "Enable ACP to check this session"
          : "Run an exact host preflight check for this row without opening Activity",
      };
    }
    if (!liveVerifiedRunning && !recoveryInProgress(item) && !card.cancelling && item.status !== "cancelling" &&
        evidence === "unchecked" && (unverifiedSaved || !card.detail || isPrecheckValidCandidate(state, card, item))) {
      return {
        visible: true,
        disabled: acpOff || busy,
        kind: "check",
        label: "Check session",
        ariaLabel: "Check exact session eligibility for " + sessionTitle(item),
        title: acpOff
          ? "Enable ACP to check this session"
          : "Verify live session and resume eligibility for this row without opening Activity",
      };
    }
    return { visible: false, disabled: true, kind: "check", label: "Check session", title: "" };
  }
  function resumeRowDirectAction(state, card) {
    var host = bridge();
    var item = card && card.data;
    if (!item || !host || typeof host.send !== "function") return { visible: false, disabled: true, label: "Resume", title: "" };
    var acpOff = !taskAcpOn(state.taskId);
    var busy = !!state.resumeChecking || !!state.resumeBatch || !!card.resuming || !!card.reading || !!card.cancelling || !!card.sending;
    var ensureLive = card.resumeResult && card.resumeResult.getAttribute("data-acp-send-state") === "delivered" && item.status === "running";
    if (ensureLive) return { visible: false, disabled: true, label: "Resume", title: "" };
    var unconfirmed = card.resumeUnconfirmed === true || (card.resumeResult && card.resumeResult.getAttribute("data-acp-send-state") === "uncertain");
    if (unconfirmed) return { visible: false, disabled: true, label: "Resume", title: "" };
    if (resumeRowIsNeedsReview(card) && !resumeRowCanReopenRetainedFailure(state, card))
      return { visible: false, disabled: true, label: "Resume", title: "" };
    var retryReason = (card.detail && card.detail.resumeUnavailableReason) || item.resumeUnavailableReason || "";
    if (["prior-owner-unverified", "worktree-not-reconciled", "trusted-host-scope-unavailable"].includes(retryReason)) return { visible: false, disabled: true, label: "Resume", title: "" };
    var failedCheck = resumeEvidenceState(state, card) === "failed" || (card.readStatus && card.readStatus.getAttribute("data-acp-read-state") === "failed") || !!card.resumeReadError;
    if (failedCheck) return { visible: false, disabled: true, label: "Resume", title: "" };
    if (!isPrecheckValidCandidate(state, card, item)) return { visible: false, disabled: true, label: "Resume", title: "" };
    var rs = null;
    try { rs = resumeStateForCard(state, card); } catch (_) {}
    if (rs && rs.hasLiveDetail && rs.resumeDecision?.allowed === false) {
      return { visible: true, disabled: true, label: "Resume", title: resumeBlockedMessage(card).text };
    }
    if (rs && (rs.sessionBusy || rs.worktreeGone || rs.alreadyResumed || rs.modelUnavailable || rs.adapterResumeUnsupported)) {
      return { visible: true, disabled: true, label: "Resume", title: "Blocked by paused/active/ownership/cleanup checks" };
    }
    if (rs && rs.resumeUnavailable && rs.resumeUnavailableReason !== "reconciliation-required") {
      return { visible: true, disabled: true, label: "Resume", title: "Resume unavailable: " + (rs.resumeUnavailableReason || "") };
    }
    if (busy) return { visible: true, disabled: true, label: "Resuming…", title: "Busy" };
    return { visible: true, disabled: !!acpOff, label: "Resume", title: acpOff ? "Enable ACP to resume" : "Resume this saved session without first checking eligibility; the host will verify exact state" };
  }
  function sanitizeResumeCardReason(text) {
    if (typeof text !== "string" || !text.trim()) return "the host has not confirmed a safe resume path";
    if (/stored messages|previous messages|previous snapshot|exact conversation/i.test(text)) {
      return "verify exact session state before resuming";
    }
    return text;
  }
  function resumeFailureMessage(result) {
    var rpc = /\brpc=(-?\d{1,10})\b/.exec(result.error);
    var rpcCode = rpc ? Number(rpc[1]) : null;
    var detail = rpcCode !== null && rpcCode >= -2147483648 && rpcCode <= 2147483647 ? " (rpc=" + rpcCode + ")" : "";
    if (result.code === "resume_tuple_mismatch" || result.code === "process_access_mismatch")
      return "Resume was blocked by the current project's agent or access selection. Check the saved session's original target and access mode.";
    if (result.code === "resume_checkout_unavailable" && /active writer/.test(result.error))
      return "Another writable session holds this checkout, even while idle. Keep it open and check eligibility again after active work finishes.";
    if (result.code === "resume_checkout_changed")
      return "The current checkout no longer matches the saved session. Verify its branch and repository before retrying.";
    if (result.code === "resume_scope_unavailable")
      return "The host could not verify this session's saved write scope. No prompt was sent.";
    if (result.code === "resume_owner_route_unavailable")
      return "The host could not verify the saved session's agent route. Use Retry check to refresh eligibility.";
    if (result.code === "resume_reopen_failed" || result.code === "resume_provider_error")
      return "The saved session could not be reopened" + detail + ". No prompt was sent." +
        (result.reconciliationReason ? " The saved claim still needs reconciliation." : "");
    if (result.code === "resume_provider_error_cleanup_unconfirmed")
      return "The saved session could not be reopened" + detail + ". Transport cleanup is unconfirmed. Check eligibility.";
    if (result.reconciliationReason === "attempt-drained-reopen-pending")
      return "The saved session could not be reopened" + detail + ". No prompt was sent. The attempt was drained. Select Resume to restore the saved claim.";
    if (result.code === "resume_reconciliation_required")
      return "Resume needs reconciliation" + detail + ". Use Retry check to verify current host state.";
    // The host is the authority on why the reopen was refused, so an error
    // without a known code still reports what the host said.
    return "Resume failed" + detail + ". " +
      (typeof result.error === "string" && result.error.trim() ? sanitizeResumeCardReason(result.error) + " " : "") +
      "Use Retry check to verify current host state.";
  }
  function resumeBlockedMessage(card) {
    var decision = card.detail && card.detail.recoveryDecision;
    var actions = decision && decision.schema === 1 && decision.actions;
    var close = actions && actions.cancelOrCloseFence;
    var code = actions && actions.resume && actions.resume.reasonCode;
    var closeInActivity = code === "transport-still-active" &&
      close && close.allowed === true && close.mode === "close-and-fence";
    var messages = {
      "transport-still-active": closeInActivity
        ? "Transport cleanup is not proven while the host session or scope remains active. Use Close & fence first."
        : "Close or let the live session finish before resuming.",
      "cleanup-unproven": "The host has not verified transport cleanup.",
      "worktree-unavailable": "The original checkout or isolated worktree could not be verified.",
      "worktree-not-reconciled": "The original checkout or isolated worktree could not be verified.",
      "authority-mismatch": "Refresh access to match the saved session before resuming.",
      "route-unavailable": "Select the original host access and workspace route before resuming.",
      "provider-drift": "Refresh the saved agent, model, and effort before resuming.",
      "provider-cooldown": "Wait for the provider usage limit to reset before resuming.",
      "resume-unsupported": "This agent cannot reopen a saved session. Start a linked replacement instead.",
      "queued-delivery-uncertain": "Reconcile uncertain queued follow-ups before resuming.",
      "checkout-write-effects-unreconciled": "Reconcile the saved checkout's write effects before resuming.",
      "output-invalidated": "Reconcile the unverified output before resuming.",
    };
    var message = Object.hasOwn(messages, code) ? messages[code] : null;
    return { text: message || "The host has not confirmed a safe resume path.",
      closeInActivity: closeInActivity, actionable: !!message && actions.resume.allowed === false };
  }
  function setResumeError(target, message, focusKey) {
    var existing = target.querySelector("[data-acp-resume-error-message]");
    if (existing && existing.textContent === message) return;
    var error = node("span", message);
    error.setAttribute("data-acp-resume-error-message", "");
    var button = node("button", "⧉");
    button.type = "button";
    button.setAttribute("aria-label", focusKey ? "Copy resume error" : "Copy session check error");
    button.setAttribute("data-acp-resume-error-copy", "");
    if (focusKey) button.setAttribute("data-acp-resume-focus", focusKey);
    var status = node("span");
    status.setAttribute("data-acp-resume-error-feedback", "");
    if (focusKey) status.setAttribute("role", "status");
    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      status.textContent = "";
      status.removeAttribute("data-acp-copy-state");
      copyText(message, status);
    });
    target.replaceChildren(error, button, status);
  }
  function resumeRowReason(state, card) {
    var host = bridge();
    var canRead = !!(host && typeof host.read === "function" && taskAcpOn(state.taskId));
    if (recoveryInProgress(card.data)) return "Session recovery in progress.";
    if (card.resumeRowChecking || card.reading) return "Checking exact session state…";
    if (card.cancelling || (card.data && card.data.status === "cancelling"))
      return "Requesting cancellation…";
    if (card.cancelResult && (card.cancelResult.getAttribute("data-acp-send-state") === "sending" || card.cancelResult.getAttribute("data-acp-send-state") === "pending"))
      return card.cancelResult.textContent || "Cancellation pending; not yet confirmed.";
    var readState = card.readStatus && card.readStatus.getAttribute("data-acp-read-state");
    if (readState === "stale" || (readState === "failed" && card.resumeReadBusy === true)) {
      return "Exact session check paused (journal busy)" +
        (card.resumeReadError ? ": " + card.resumeReadError : "") +
        "; use Retry check on this row or press Check eligibility before resuming.";
    }
    if (readState === "failed") {
      // The host is the authority on what went wrong, so the exact error it
      // returned is reported instead of a generic refusal.
      return { error: "Exact session check failed; the host did not confirm the session." +
        (card.resumeReadError ? " " + sanitizeResumeCardReason(card.resumeReadError) : "") +
        (canRead ? " Use Retry check to verify this row." : "") };
    }
    if (card.data && card.data.status === "running") {
      if (card.resumeResult && card.resumeResult.getAttribute("data-acp-send-state") === "delivered") {
        if (liveActivityCard(state, card))
          return card.resumeResult.textContent || "Session reopened; ready for a follow-up.";
        return "Session reopened (historical receipt) · live connection unverified" +
          (canRead ? " · use Check session to verify host state." : ".");
      }
      if (!savedConnectionUnverified(card.data, state) && !state.snapshotFailed && !card.detailStoredOnly) {
        if (activeNow(card.data, state) && card.data.activityState === "working")
          return "Session open · working";
        if (waitingForFollowUpSession(card.data, state))
          return "Session open · ready for follow-up in Activity.";
      }
    }
    if (card.resumeResult && card.resumeResult.textContent) {
      var sendState = card.resumeResult.getAttribute("data-acp-send-state");
      if (sendState === "sending" || sendState === "restored") return card.resumeResult.textContent;
      if (sendState === "failed" || sendState === "uncertain")
        return { error: sanitizeResumeCardReason(card.resumeResult.textContent) +
          (sendState === "uncertain" && canRead ? " Use Retry check to verify host state." : "") };
    }
    if (card.resumeUnconfirmed) {
      return "Previous resume was not confirmed · use Retry check on this row to verify host state.";
    }
    if (!taskAcpOn(state.taskId)) return "Enable ACP in this chat to check this session.";
    var evidence = resumeEvidenceState(state, card);
    if (!state.hasSnapshot || state.storedOnly) {
      return canRead
        ? "Saved-only session snapshot · use Check session on this row to verify live state."
        : "Live session state is not verified.";
    }
    if (evidence === "unchecked") {
      if (isPrecheckValidCandidate(state, card)) {
        if (savedConnectionUnverified(card.data, state))
          return "Saved session · select it and choose Check selected to see if it can resume.";
        if (card.detailStoredOnly === true)
          return "Saved-only details · use Check session on this row to verify live eligibility.";
        return "Not checked yet · select or use Check session on this row without sending a message.";
      }
      if (card.data && (card.data.status === "running" || card.data.status === "starting"))
        return canRead
          ? "Live connection unverified · use Check session on this row to check host state without visiting Activity."
          : "Live connection unverified · enable ACP to check this session.";
      if (resumeRowIsNeedsReview(card)) {
        var reviewCauseText = resumeRowNeedsReviewCause(card);
        return "Needs host review" + (reviewCauseText ? ": " + reviewCauseText : " before resuming") +
          (canRead ? " · use Retry check to verify current host state." : ".");
      }
      return "Not checked yet · verify session eligibility before resuming. No message is sent.";
    }
    if (evidence === "stale") return "Changed since it was checked · use Retry check on this row before resuming.";
    if (evidence === "failed") return "The exact check did not complete · use Retry check to verify this row again.";
    if (!card.detail || card.detailStale) {
      return canRead
        ? "Check this exact session before resuming · use Retry check on this row."
        : "Check this exact session before resuming.";
    }
    refreshChildActions(state, card);
    if (evidence === "eligible" && !card.resume.disabled) {
      return card.detail && card.detail.status === "reconciliation-required" &&
          !resumeRowCanReopenRetainedFailure(state, card)
        ? "Check previous process cleanup before resuming · no message will be sent."
        : "Ready to request resume · the host will verify workspace and access; no message will be sent.";
    }
    var blocked = resumeBlockedMessage(card);
    if (!blocked.actionable && card.cancelResult && card.cancelResult.textContent && card.data && card.data.status === "cancelled")
      return card.cancelResult.textContent;
    if (!blocked.actionable && card.data && card.data.status === "cancelled") {
      var cancelBinding = sessionBindingEvidence(card.data, card);
      return cancelBinding === "none" ? "Cancelled before ACP session was created." :
        cancelBinding === "confirmed" ? "Session cancelled; connection closed." : "Session cancelled.";
    }
    if (!blocked.actionable && card.data && card.data.status === "succeeded")
      return "Session completed.";
    var baseBlocked = "Not eligible: " + blocked.text;
    if (resumeRowIsNeedsReview(card) && canRead && !/Retry check/i.test(baseBlocked)) {
      baseBlocked += " Use Retry check on this row to re-verify host state.";
    }
    return blocked.actionable || card.resumeReason.textContent ? {
      error: baseBlocked,
      closeInActivity: blocked.closeInActivity,
    } : baseBlocked;
  }
  function resumeRowSeverity(state, card) {
    if (card.resumeRowChecking || card.reading) return "info";
    if (card.cancelling || (card.data && card.data.status === "cancelling")) return "warning";
    if (recoveryInProgress(card.data)) return "warning";
    if (card.cancelResult && (card.cancelResult.getAttribute("data-acp-send-state") === "sending" || card.cancelResult.getAttribute("data-acp-send-state") === "pending")) return "warning";
    var readState = card.readStatus && card.readStatus.getAttribute("data-acp-read-state");
    if (readState === "stale" || (readState === "failed" && card.resumeReadBusy === true)) return "warning";
    if (readState === "failed") {
      return (card.data && card.data.status === "failed" && card.detail && card.detail.status === "failed") ? "error" : "warning";
    }
    // A resume attempt that failed is an error even when the session is still
    // eligible for another attempt. The row must not read as a green success
    // while it reports a resume failure, so the failed result is judged
    // before the eligibility branch below.
    var resumeSendState = card.resumeResult && card.resumeResult.textContent ?
      card.resumeResult.getAttribute("data-acp-send-state") : null;
    if (resumeSendState === "restored") return "info";
    if (resumeSendState === "failed") return "error";
    if (resumeSendState === "uncertain" || card.resumeUnconfirmed) return "warning";
    if (resumeSendState === "delivered" && card.data?.status === "running") {
      if (!freshSnapshot(state) || (card.readStatus && card.readStatus.getAttribute("data-acp-read-state") === "stale")) return "warning";
      return liveActivityCard(state, card) ? "success" : "info";
    }
    refreshChildActions(state, card);
    var evidence = resumeEvidenceState(state, card);
    if (evidence === "failed") return "error";
    if (evidence === "unchecked") return resumeRowIsNeedsReview(card) ? "warning" : "info";
    if (evidence !== "eligible") return "warning";
    if (card.data && card.data.status === "running") {
      return liveActivityCard(state, card) ? "success" : "info";
    }
    if (!card.resume.disabled) return "success";
    if (card.data && card.data.status === "cancelled") return "warning";
    if (resumeSendState != null) {
      if (!freshSnapshot(state) || (card.readStatus && card.readStatus.getAttribute("data-acp-read-state") === "stale")) return "warning";
      return (resumeSendState === "delivered" && liveActivityCard(state, card)) ? "success" : "info";
    }
    // Only a fresh eligible check can be green. Unchecked rows are neutral;
    // failed, stale and not-eligible rows never read as a success. The
    // evidence was already judged above, so only its remaining gates stay.
    if (!taskAcpOn(state.taskId) || !state.hasSnapshot || state.storedOnly ||
        card.detailStoredOnly === true || !card.detail || card.detailStale || card.resume.disabled ||
        (card.detail && card.detail.status === "reconciliation-required")) return "warning";
    return "success";
  }
  function resumeEligibleCards(state) {
    return Array.from(state.resumeCandidateIds || []).map(function (id) { return state.cards.get(id); })
      .filter(function (card) {
        if (!card) return false;
        refreshChildActions(state, card);
        return !card.resume.disabled && resumeEvidenceState(state, card) === "eligible";
      });
  }
  function resumeSelectionIds(state) {
    return Array.from(state.resumeSelection || []).filter(function (id) {
      return !!(state.resumeCandidateIds && state.resumeCandidateIds.has(id));
    });
  }
  function updateResumeControls(state, candidateCount) {
    var acpOff = !taskAcpOn(state.taskId);
    var eligible = resumeEligibleCards(state);
    var selectedIds = resumeSelectionIds(state);
    var selectedEligible = eligible.filter(function (card) { return state.resumeSelection.has(card.data.childId); });
    var selectedReady = selectedIds.length > 0 && selectedEligible.length === selectedIds.length;
    var hasFailedReads = uncheckedResumeIds(state).length > 0 || !!state.resumeCheckError;
    var hasUncheckedValid = Array.from(state.resumeCandidateIds || []).some(function (id) {
      return isUncheckedValidResumeCandidate(state, id);
    });
    var isActionable = function (card) {
      if (!card || !state.resumeCandidateIds || !state.resumeCandidateIds.has(card.data.childId)) return false;
      if (!isPrecheckValidCandidate(state, card, card.data)) return false;
      var rs = null;
      try { rs = resumeStateForCard(state, card); } catch (_) {}
      if (rs && (rs.sessionBusy || rs.worktreeGone || rs.alreadyResumed || rs.modelUnavailable || rs.adapterResumeUnsupported)) return false;
      if (rs && rs.resumeUnavailable && rs.resumeUnavailableReason !== "reconciliation-required") return false;
      return !card.resumeUnconfirmed;
    };
    var actionableCards = Array.from(state.resumeCandidateIds || []).map(function (id) { return state.cards.get(id); }).filter(isActionable);
    var actionableSelectedCards = actionableCards.filter(function (card) { return state.resumeSelection.has(card.data.childId); });
    var actionableAll = actionableCards.length;
    var actionableSelected = actionableSelectedCards.length;
    var busy = !!state.resumeChecking || !!state.resumeBatch;
    state.resumeCheck.disabled = acpOff || !candidateCount || busy;
    state.resumeSelected.disabled = busy || acpOff || state.storedOnly || (!selectedReady && !(actionableSelected > 0));
    state.resumeAll.disabled = busy || acpOff || state.storedOnly || actionableAll === 0;
    setText(state.resumeCheck, state.resumeChecking ? "Checking sessions…" :
      selectedIds.length ? "Check selected (" + selectedIds.length + ")" : "Check eligibility");
    state.resumeCheck.setAttribute("aria-label", selectedIds.length
      ? "Check eligibility for " + selectedIds.length + " selected ACP " + (selectedIds.length === 1 ? "session" : "sessions")
      : "Check eligibility for all ACP sessions in this Resume scope");
    var actionableSelectedCount = selectedEligible.length || actionableSelected;
    setText(state.resumeSelected, "Resume selected" + (actionableSelectedCount ? " (" + actionableSelectedCount + ")" : ""));
    setText(state.resumeAll, "Resume all" + (eligible.length ? " (" + eligible.length + ")" : (actionableAll ? " (" + actionableAll + ")" : "")));
    state.resumeSelected.setAttribute("aria-label", "Resume " + (selectedEligible.length || actionableSelected) + " selected ACP sessions after exact check");
    state.resumeAll.setAttribute("aria-label", "Resume all " + (eligible.length || actionableAll) + " ACP sessions in this Resume scope after exact check");
  }
  function containsElement(container, target) {
    if (!container || !target) return false;
    if (typeof container.contains === "function") return container.contains(target);
    for (var cur = target; cur; cur = cur.parentNode || null) {
      if (cur === container) return true;
    }
    return !!(container.children && Array.prototype.indexOf.call(container.children, target) !== -1);
  }
  function focusControl(control) {
    if (control && !control.disabled && typeof control.focus === "function") control.focus({ preventScroll: true });
  }
  function findResumeFocus(root, value) {
    if (!value || !root) return null;
    var children = Array.from(root.children || []);
    for (var i = 0; i < children.length; i++) {
      if (children[i].getAttribute && children[i].getAttribute("data-acp-resume-focus") === value) return children[i];
      var found = findResumeFocus(children[i], value);
      if (found) return found;
    }
    return null;
  }
  // Failure banners carry their severity as an attribute, so CSS can present a
  // failed snapshot as one compact status without changing the message text.
  function setActivityStatus(state, text, severity) {
    setText(state.status, text);
    if (severity) setAttr(state.status, "data-acp-activity-severity", severity);
    else state.status.removeAttribute("data-acp-activity-severity");
  }
  function resolveResumeScopeState(state, retainedInfo, lastTurnId, recentTurnId, recentTurnDistance, currentTurnId, orderCache, rows = state.children) {
    var defaultScope = lastTurnId ? "last" : recentTurnId ? "recent" : "all";
    var scope = state.resumeScope || defaultScope;
    if (scope === "turn" && (!state.resumeSelectedTurnId || !retainedInfo.byTurn.has(state.resumeSelectedTurnId))) {
      state.resumeSelectedTurnId = null;
      state.resumeScope = null;
      scope = defaultScope;
    }
    if (!["current", "last", "recent", "all", "turn"].includes(scope)) scope = defaultScope;
    var turnId = scope === "recent" ? recentTurnId
      : scope === "current" ? currentTurnId
      : scope === "turn" ? state.resumeSelectedTurnId
      : scope === "all" ? null
      : lastTurnId;
    var scopeKey = scope === "all" ? "all" : scope + ":" + (turnId || "");
    var candidates = !state.hasSnapshot ? []
      : scope === "all" ? rows.filter(function (item) { return !isConfirmedLiveResumeNoise(state, item); })
      : turnId ? rows.filter(function (item) { return touchedInTurn(item, turnId) && !isConfirmedLiveResumeNoise(state, item); }) : [];
    var scopeHasCandidates = candidates.length > 0;
    var activityWindow = state.resumeLastActivity || "any";
    if (activityWindow !== "any") {
      candidates = candidates.filter(function (item) { return lastActivityMatches(state, item, activityWindow); });
      scopeKey += ":activity:" + activityWindow;
    }
    var scopedCandidates = candidates;
    var filters = state.resumeFilters;
    var roles = selectedRoles(filters), agents = selectedAgents(filters);
    candidates = scopedCandidates.filter(function (item) {
      return roles.includes(roleId(item)) && agents.some(function (kind) { return agentKindMatches(kind, item.agentKind); });
    });
    candidates = sortActivitySessions(state, candidates, state.resumeSort.value, orderCache);
    var selectedEntry = scope === "turn" && turnId ? retainedInfo.byTurn.get(turnId) : null;
    var summaryLabel = scope === "recent" ? "Earlier ACP turn"
      : scope === "current" ? "Current turn"
      : scope === "all" ? "All retained turns"
      : scope === "turn" ? ((selectedEntry && (selectedEntry.distanceLabel || selectedEntry.displayLabel)) || "Retained turn")
      : "Previous completed turn";
    return {
      scope: scope,
      turnId: turnId,
      scopeKey: scopeKey,
      summaryLabel: summaryLabel + (activityWindow === "any" ? "" : " · " + LAST_ACTIVITY_LABELS[activityWindow]),
      distance: scope === "recent" ? recentTurnDistance : 0,
      candidates: candidates,
      scopedCandidates: scopedCandidates,
      scopeHasCandidates: scopeHasCandidates,
      roles: roles,
      agents: agents,
      olderTurns: retainedInfo ? retainedInfo.olderTurns : [],
      noTurnCount: scope === "all" ? candidates.filter(itemHasNoRetainedTurn).length : 0
    };
  }
  // The scope flags decide which Sessions rows a view can show. The automatic
  // success view stays active only while they still match what it selected, so
  // any explicit scope change ends the transient narrowing.
  function resumeScopeFilterSignature(state) {
    return JSON.stringify([
      state.currentTurnFilter.checked, state.lastTurnFilter.checked,
      state.recentTurnFilter.checked, state.panelOriginFilter.checked,
      state.teamFilter.checked, state.filterRetainedTurnId || null,
      state.resumedFilter.checked, state.resumedTurnFilter.checked,
    ]);
  }
  // A successful batch reopen answers the question with the sessions it
  // reopened, not every historically resumed row. Show the narrowed
  // current-turn interpretation and keep only sessions the host still reports
  // live; saved and connection-unverified rows stay reachable through the
  // explicit All retained/history views.
  function showResumeSuccessView(state) {
    if (!state.turnId || state.storedOnly || !freshSnapshot(state)) return false;
    var liveReopened = state.children.some(function (item) {
      return resumedInTurn(item, state.turnId) && verifiedOpenSession(item, state);
    });
    if (!liveReopened) return false;
    state.currentTurnFilter.checked = false;
    state.lastTurnFilter.checked = false;
    state.recentTurnFilter.checked = false;
    state.panelOriginFilter.checked = false;
    state.teamFilter.checked = false;
    state.filterRetainedTurnId = null;
    state.resumedFilter.checked = false;
    state.resumedTurnFilter.checked = true;
    state.onlyProblems = false;
    state.onlyFailed = false;
    state.onlyCancelled = false;
    state.onlyClosed = false;
    state.onlyOpen = false;
    state.onlyIdle = false;
    state.onlyWaiting = false;
    state.onlyFailedTurns = false;
    state.activeFilter.checked = false;
    state.page = 0;
    state.resumeAutoView = { turnId: state.turnId, signature: resumeScopeFilterSignature(state) };
    return true;
  }
  function renderResumeSessions(state, lastTurnId, recentTurnId, recentTurnDistance, currentTurnId, retainedInfo) {
    if (!state.resumeDetails) return;
    if (!retainedInfo && state.resumeScope === "turn") {
      retainedInfo = collectRetainedTurnIndex(state, currentTurnId, lastTurnId, recentTurnId,
        function (item) { return isConfirmedLiveResumeNoise(state, item); });
    }
    var resolved = resolveResumeScopeState(state, retainedInfo, lastTurnId, recentTurnId, recentTurnDistance, currentTurnId,
      "resumeSessionOrderCache");
    var scope = resolved.scope;
    var turnId = resolved.turnId;
    var candidates = resolved.candidates;
    syncSessionFacets(state.resumeFilters, resolved.scopedCandidates, resolved.roles, resolved.agents);
    var resolvedCandidateSig = JSON.stringify(candidates.map(function (item) { return item.childId; }).sort());
    if (state.resumeScopeKey !== resolved.scopeKey || state.resumeCandidateSignature !== resolvedCandidateSig) {
      var scopeSwitched = state.resumeScopeKey !== resolved.scopeKey;
      state.resumeScopeKey = resolved.scopeKey;
      state.resumeCandidateSignature = resolvedCandidateSig;
      state.resumeTurnId = turnId;
      state.resumeGeneration = (state.resumeGeneration || 0) + 1;
      if (scopeSwitched) {
        state.resumeScopeGeneration = (state.resumeScopeGeneration || 0) + 1;
        state.resumeSelection.clear();
        state.resumeUnchecked = null;
      }
      state.resumeCheckComplete = false;
      state.resumeCheckError = null;
    }
    state.resumeCandidateIds = new Set(candidates.map(function (item) { return item.childId; }));
    state.resumeCandidatesById = new Map(candidates.map(function (item) { return [item.childId, item]; }));
    // Bind any existing cards to current snapshot metadata without allocating
    // full detached cards for off-page candidates while Resume is collapsed.
    candidates.forEach(function (item) {
      var card = state.cards.get(item.childId);
      if (card) card.data = item;
    });
    Array.from(state.resumeSelection).forEach(function (id) {
      if (!state.resumeCandidateIds.has(id)) {
        state.resumeSelection.delete(id);
        return;
      }
      if (!state.resumeChecking && !state.resumeBatch) {
        var card = state.cards.get(id);
        var item = resumeCandidateItem(state, id);
        if (!item || !isResumeRowSelectable(state, card, item)) state.resumeSelection.delete(id);
      }
    });
    var activeElement = typeof document !== "undefined" ? document.activeElement : null;
    var focused = containsElement(state.resumePanel, activeElement)
      ? activeElement.getAttribute("data-acp-resume-focus") : null;
    var busyScope = !!state.resumeChecking || !!state.resumeBatch;
    function syncScopeChoice(input, isSelected, isDisabled) {
      if (!input) return;
      input.checked = isSelected;
      input.disabled = isDisabled;
      if (input.parentNode && input.parentNode.setAttribute) {
        input.parentNode.setAttribute("data-acp-selected", isSelected ? "true" : "false");
      }
    }
    syncScopeChoice(state.resumeAllTurns, scope === "all", !state.hasSnapshot || busyScope);
    syncScopeChoice(state.resumeLast, scope === "last", !lastTurnId || busyScope);
    syncScopeChoice(state.resumeRecent, scope === "recent", !recentTurnId || busyScope);
    syncScopeChoice(state.resumeCurrent, scope === "current", !currentTurnId || busyScope);
    [state.resumeGroupRole, state.resumeGroupAgent].forEach(function (input) {
      if (input && input.parentNode && input.parentNode.setAttribute) {
        input.parentNode.setAttribute("data-acp-selected", input.checked ? "true" : "false");
      }
    });
    if (state.resumeScopeActive) {
      setText(state.resumeScopeActive, candidates.length +
        (candidates.length === 1 ? " session" : " sessions") + " · " + resolved.summaryLabel +
        (scope === "all" && resolved.noTurnCount > 0 ? " (" + resolved.noTurnCount + " without a turn)" : ""));
    }
    // The summary names the scope it resolved to. It is rebuilt only when
    // that scope changed, so a poll that resolves the same scope leaves the
    // nodes it already has.
    var resumeSummarySignature = [candidates.length, resolved.summaryLabel, scope,
      resolved.distance || "", resolved.noTurnCount || 0].join("|");
    if (state.resumeSummarySignature !== resumeSummarySignature) {
      state.resumeSummarySignature = resumeSummarySignature;
      state.resumeSummary.replaceChildren(node("span", "Resume sessions"), document.createTextNode(" · "));
      var resumeScopeSummary = node("span", candidates.length + " in " + resolved.summaryLabel);
      resumeScopeSummary.setAttribute("data-acp-resume-summary-scope", "");
      state.resumeSummary.appendChild(resumeScopeSummary);
      if (scope === "recent" && resolved.distance) {
        var resumeAge = node("span", " · " + resolved.distance + (resolved.distance === 1 ? " turn back" : " turns back"));
        resumeAge.setAttribute("data-acp-resume-summary-age", "");
        state.resumeSummary.appendChild(resumeAge);
      } else if (scope === "all" && resolved.noTurnCount > 0) {
        var noTurnNote = node("span", " · includes " + resolved.noTurnCount + " without a turn");
        noTurnNote.setAttribute("data-acp-resume-summary-age", "");
        state.resumeSummary.appendChild(noTurnNote);
      }
    }
    var evidenceCounts = resumeEvidenceCounts(state);
    var selectedIds = resumeSelectionIds(state);
    var anyChecked = (evidenceCounts.eligible + evidenceCounts.blocked + evidenceCounts.stale + evidenceCounts.failed) > 0;
    if (!state.hasSnapshot && state.snapshotFailed && !state.snapshotBusy) setResumeError(state.resumeStatus, "Session history is unavailable.");
    else if (!taskAcpOn(state.taskId)) setText(state.resumeStatus,
      "ACP is off. Enable ACP before checking eligibility or resuming sessions. Saved history stays available.");
    else if (!state.hasSnapshot) setText(state.resumeStatus, "Waiting for the ACP activity snapshot.");
    else if (scope !== "all" && !turnId) setText(state.resumeStatus, state.historyLoading
      ? "Loading the previous turn from chat history…" : "The selected turn is not present in loaded chat history.");
    else if (state.resumeChecking) setText(state.resumeStatus, "Checking exact session state. No message is being sent.");
    else if (state.resumeCheckError) setResumeError(state.resumeStatus, sanitizeResumeCardReason(state.resumeCheckError));
    else if (state.snapshotFailed) setResumeError(state.resumeStatus,
      "Session activity could not be refreshed. Check eligibility again before resuming.");
    else if (!candidates.length) setText(state.resumeStatus, resolved.scopeHasCandidates
      ? "No sessions match the Resume filters."
      : scope === "all" ? "No retained sessions are recorded for this task."
      : "No sessions were recorded in the selected turn.");
    else if (uncheckedResumeIds(state).length) {
      var uncheckedCount = uncheckedResumeIds(state).length;
      setText(state.resumeStatus, uncheckedCount + (uncheckedCount === 1 ? " session could not" : " sessions could not") +
        " be checked after a failed exact read. Check eligibility again before resuming " + (uncheckedCount === 1 ? "it." : "them."));
    }
    else if (state.resumeCheckComplete || (anyChecked && (evidenceCounts.eligible > 0 || evidenceCounts.blocked > 0 || evidenceCounts.stale > 0))) {
      var uncheckedValidLeft = Array.from(state.resumeCandidateIds || []).filter(function (id) {
        return isUncheckedValidResumeCandidate(state, id);
      }).length;
      setText(state.resumeStatus, evidenceCounts.eligible + " eligible" +
        (evidenceCounts.blocked ? " · " + evidenceCounts.blocked + " not eligible" : "") +
        (evidenceCounts.stale ? " · " + evidenceCounts.stale + " changed since checked; check again before resuming" : "") +
        (uncheckedValidLeft ? " · " + uncheckedValidLeft + " valid " + (uncheckedValidLeft === 1 ? "row" : "rows") + " not checked yet" : "") +
        " · uncertain delivery or unconfirmed cleanup stays held.");
    }
    else if (selectedIds.length > 0) {
      setText(state.resumeStatus, selectedIds.length + (selectedIds.length === 1 ? " session selected" : " sessions selected") +
        " · choose Check selected to see if they can resume. The check sends no prompt.");
    }
    else setText(state.resumeStatus, "Select valid sessions or leave unselected to check all in this Resume scope. Check eligibility reads exact session state and never replays a prompt.");
    state.resumeStatus.setAttribute("data-acp-resume-severity", (!state.hasSnapshot && state.snapshotFailed) || state.resumeCheckError ? "error" :
      (state.snapshotFailed || uncheckedResumeIds(state).length > 0 || evidenceCounts.stale > 0 || !taskAcpOn(state.taskId)) ? "warning" : "info");
    // A row kept from an earlier render resolves against the latest arguments.
    state.resumeRenderArgs = [lastTurnId, recentTurnId, recentTurnDistance, currentTurnId, retainedInfo];
    if (!state.resumeDetails.open) {
      syncChildren(state.resumeGroupsNode, []);
      updateResumeControls(state, candidates.length);
      return;
    }
    var activeResumeGroups = new Set();
    function resumeGroup(kind, role, parentKey, count) {
      var key = (role ? "role:" : "agent:") + (parentKey ? parentKey + ":" : "") + kind;
      var group = sessionGroupFor(state, kind, true, key);
      updateSessionGroup(group, kind, count, role);
      group.element.setAttribute("data-acp-resume-group-kind", role ? "role" : "agent");
      activeResumeGroups.add(key);
      return group;
    }
    function resumeBuckets(items, keyFor) {
      var buckets = new Map();
      items.forEach(function (item) {
        var key = keyFor(item), bucket = buckets.get(key);
        if (!bucket) { bucket = []; buckets.set(key, bucket); }
        bucket.push(item);
      });
      return buckets;
    }
    var rowViewSignature = cardViewSignature(state);
    function resumeRows(items) {
      return items.map(function (item) {
        var card = state.cards.get(item.childId);
        if (!card) { card = createCard(state, item); state.cards.set(item.childId, card); }
        var rowCardSignature = cardRenderSignature(state, item, rowViewSignature);
        if (card.renderSignature !== rowCardSignature) {
          updateCard(card, item, state);
          card.renderSignature = rowCardSignature;
        } else {
          card.data = item;
        }
        var row = node("div");
        row.setAttribute("data-acp-resume-row", item.childId);
        // The checkbox state is a property, which a markup comparison misses.
        row.setAttribute("data-acp-resume-row-selected", String(state.resumeSelection.has(item.childId)));
        var choice = node("label");
        choice.setAttribute("data-acp-resume-choice", "");
        var input = node("input");
        input.type = "checkbox";
        input.checked = state.resumeSelection.has(item.childId);
        input.disabled = !isResumeRowSelectable(state, card);
        input.setAttribute("aria-label", "Select " + sessionRole(item) + " session " +
          sessionTitle(item) + " for resume");
        input.setAttribute("data-acp-resume-focus", "select:" + item.childId);
        input.addEventListener("change", function () {
          if (input.checked) state.resumeSelection.add(item.childId);
          else state.resumeSelection.delete(item.childId);
          renderResumeSessions.apply(null, [state].concat(state.resumeRenderArgs));
        });
        var names = node("span");
        names.setAttribute("data-acp-resume-identity", "");
        var name = node("span", sessionTitle(item));
        name.setAttribute("data-acp-resume-name", "");
        var meta = node("small"), role = node("span", sessionRole(item));
        role.setAttribute("data-acp-role", roleId(item));
        meta.append(role, document.createTextNode(" · " + agentLabel(canonicalAgentKind(item.agentKind))));
        names.append(name, meta);
        choice.append(input, names);
        var rowReason = resumeRowReason(state, card);
        var reason = node("span");
        if (rowReason.error) setResumeError(reason, rowReason.error, "copy-error:" + item.childId);
        else setText(reason, rowReason);
        reason.setAttribute("data-acp-resume-reason", "");
        reason.setAttribute("data-acp-resume-severity", resumeRowSeverity(state, card));
        var rowActions = node("div");
        rowActions.setAttribute("data-acp-resume-row-actions", "");
        var checkAction = resumeRowCheckAction(state, card);
        if (checkAction.visible) {
          var rowCheck = node("button", checkAction.label);
          rowCheck.type = "button";
          rowCheck.disabled = !!checkAction.disabled;
          rowCheck.setAttribute("data-acp-resume-row-check", "");
          rowCheck.setAttribute("data-acp-resume-row-action", checkAction.kind);
          rowCheck.setAttribute("data-acp-resume-focus", "check:" + item.childId);
          if (checkAction.ariaLabel) rowCheck.setAttribute("aria-label", checkAction.ariaLabel);
          if (checkAction.title) rowCheck.title = checkAction.title;
          rowCheck.addEventListener("click", function () {
            checkResumeCandidatesForIds(state, [item.childId], { singleRow: true });
          });
          rowActions.appendChild(rowCheck);
        }
        var directAction = resumeRowDirectAction(state, card);
        if (directAction.visible) {
          var rowResume = node("button", directAction.label);
          rowResume.type = "button";
          rowResume.disabled = !!directAction.disabled;
          rowResume.setAttribute("data-acp-resume-row-resume", "");
          rowResume.setAttribute("data-acp-resume-focus", "resume:" + item.childId);
          if (directAction.title) rowResume.title = directAction.title;
          rowResume.setAttribute("aria-label", "Resume saved session " + sessionTitle(item) + " without first checking eligibility");
          rowResume.addEventListener("click", function () {
            if (rowResume.disabled) return;
            resumeChild(state, state.cards.get(item.childId) || card);
          });
          rowActions.appendChild(rowResume);
        }
        var view = node("button", rowReason.closeInActivity ? "View activity for Close & fence" : "View activity");
        view.type = "button";
        view.setAttribute("data-acp-resume-view", "");
        view.setAttribute("data-acp-resume-focus", "view:" + item.childId);
        view.addEventListener("click", function () { revealChild(state, { childId: item.childId }, false); });
        rowActions.appendChild(view);
        row.append(choice, reason, rowActions);
        return row;
      });
    }
    var resumeNodes = [];
    if (state.resumeGroupRole.checked) {
      resumeBuckets(candidates, roleId).forEach(function (items, role) {
        var roleGroup = resumeGroup(role, true, "", items.length);
        if (state.resumeGroupAgent.checked) {
          var agentNodes = [];
          resumeBuckets(items, function (item) { return canonicalAgentKind(item.agentKind); }).forEach(function (agentItems, kind) {
            var agentGroup = resumeGroup(kind, false, role, agentItems.length);
            syncChildren(agentGroup.body, resumeRows(agentItems));
            agentNodes.push(agentGroup.element);
          });
          syncChildren(roleGroup.body, agentNodes);
        } else syncChildren(roleGroup.body, resumeRows(items));
        resumeNodes.push(roleGroup.element);
      });
    } else if (state.resumeGroupAgent.checked) {
      resumeBuckets(candidates, function (item) { return canonicalAgentKind(item.agentKind); }).forEach(function (items, kind) {
        var agentGroup = resumeGroup(kind, false, "", items.length);
        syncChildren(agentGroup.body, resumeRows(items));
        resumeNodes.push(agentGroup.element);
      });
    } else resumeNodes = resumeRows(candidates);
    syncChildren(state.resumeGroupsNode, resumeNodes);
    state.resumeGroups.forEach(function (group, key) {
      if (!activeResumeGroups.has(key) && group.element.parentNode) group.element.parentNode.removeChild(group.element);
    });
    updateResumeControls(state, candidates.length);
    if (focused) {
      var restore = findResumeFocus(state.resumePanel, focused);
      if ((!restore || restore.disabled) && focused === "turn-page:older") restore = findResumeFocus(state.resumePanel, "turn-page:newer");
      else if ((!restore || restore.disabled) && focused === "turn-page:newer") restore = findResumeFocus(state.resumePanel, "turn-page:older");
      if ((!restore || restore.disabled) && focused.indexOf("check:") === 0) {
        var focusedChildId = focused.slice("check:".length);
        restore = findResumeFocus(state.resumePanel, "select:" + focusedChildId);
        if (!restore || restore.disabled) restore = findResumeFocus(state.resumePanel, "view:" + focusedChildId);
      }
      if (!restore || restore.disabled) {
        if (focused.indexOf("turn:") === 0 || focused.indexOf("turn-page:") === 0 || focused === "turn-history:more") {
          restore = findResumeFocus(state.resumePanel, "scope:all");
        }
      }
      focusControl(restore);
    }
  }
  // Sessions can share one journal and one retained checkout, and the journal
  // serializes operations per root. A batch therefore keeps at most this many
  // exact reads or resumes outstanding; the remaining sessions wait for a slot.
  var ACP_BATCH_CONCURRENCY = 3;
  // Runs worker(item, index) for every item with at most ACP_BATCH_CONCURRENCY
  // in flight. Before each item starts, shouldContinue() is checked; once it is
  // false, nothing further starts. Work already started finishes and keeps its
  // own result. Resolves with one entry per item, { value } or { error }; an item
  // that never started has no entry.
  function runBoundedBatch(items, shouldContinue, worker) {
    var results = new Array(items.length);
    var next = 0;
    function lane() {
      if (next >= items.length || !shouldContinue()) return Promise.resolve();
      var index = next;
      next += 1;
      return Promise.resolve().then(function () { return worker(items[index], index); })
        .then(function (value) { results[index] = { value: value }; },
          function (error) { results[index] = { error: error }; })
        .then(lane);
    }
    var lanes = [];
    for (var slot = 0; slot < Math.min(ACP_BATCH_CONCURRENCY, items.length); slot += 1) lanes.push(lane());
    return Promise.all(lanes).then(function () { return results; });
  }
  // Sessions whose exact read failed in the latest completed check. They stay
  // unchecked, and therefore unresumable, until a later check reads them.
  function uncheckedResumeIds(state, candidateIds = state.resumeCandidateIds) {
    var record = state.resumeUnchecked;
    if (!record || record.generation !== (state.resumeScopeGeneration || 0) ||
        record.scopeKey !== state.resumeScopeKey ||
        record.failureEpoch !== (state.snapshotFailureEpoch || 0)) return [];
    return record.ids.filter(function (id) { return candidateIds && candidateIds.has(id); });
  }
  // Evidence is the outcome of the latest explicit check of one session. It is
  // current only in the same scope generation, ACP epoch, and snapshot failure
  // epoch, and while the authoritative detail and list summary remain consistent.
  // Checking a subset of rows preserves still-valid sibling evidence within the
  // same epoch, and passive Activity reads with equivalent state never mark checked
  // rows stale.
  function resumeEvidenceState(state, card) {
    if (!freshSnapshot(state)) return "stale";
    var evidence = card && card.resumeEvidence;
    if (!evidence || evidence.generation !== (state.resumeScopeGeneration || 0) ||
        evidence.epoch !== state.acpEpoch ||
        evidence.failureEpoch !== (state.snapshotFailureEpoch || 0)) return "unchecked";
    var passiveReadPending = !!(card.reading && !card.readExactInFlight && card.detail &&
      card.readStatus && card.readStatus.getAttribute("data-acp-read-state") === "pending");
    var detailChanged = !card.detail ||
      resumeDetailEvidenceSignature(evidence.detail) !== resumeDetailEvidenceSignature(card.detail);
    if ((card.detailStale && !passiveReadPending) || detailChanged ||
        evidence.revision !== resumeEvidenceRevision(card.data)) {
      // The live observation that follows a confirmed reopen changes the row
      // itself; it is the result of the reopen, not drift in the earlier check.
      if (evidence.outcome === "eligible" && confirmedLiveResume(card.data, state)) return "unchecked";
      return "stale";
    }
    return evidence.outcome;
  }
  function resumeEvidenceCounts(state) {
    var counts = { eligible: 0, blocked: 0, failed: 0, stale: 0, unchecked: 0 };
    Array.from(state.resumeCandidateIds || []).forEach(function (id) {
      var card = state.cards.get(id);
      var kind = card && card.resumeEvidence ? resumeEvidenceState(state, card) : "unchecked";
      if (kind === "eligible") {
        refreshChildActions(state, card);
        if (card.resume.disabled) kind = "blocked";
      }
      counts[kind] += 1;
    });
    return counts;
  }
  function checkResumeCandidatesForIds(state, explicitIds, options) {
    options = options || {};
    var singleRow = options.singleRow === true;
    if (state.resumeChecking || state.resumeBatch || !state.resumeCandidateIds || !state.resumeCandidateIds.size ||
        !bridge() || typeof bridge().read !== "function" || !taskAcpOn(state.taskId)) return Promise.resolve();
    var generation = state.resumeGeneration, scopeGeneration = state.resumeScopeGeneration || 0;
    var turnId = state.resumeTurnId, scopeKey = state.resumeScopeKey;
    var acpEpoch = state.acpEpoch, failureEpoch = state.snapshotFailureEpoch || 0;
    var ids = Array.isArray(explicitIds) && explicitIds.length
      ? explicitIds.filter(function (id) { return state.resumeCandidateIds.has(id); })
      : [];
    if (!ids.length) return Promise.resolve();
    var previousUnchecked = new Set(uncheckedResumeIds(state, state.resumeScopedCandidateIds));
    state.resumeChecking = true;
    state.resumeCheckError = null;
    if (options.resetComplete) state.resumeCheckComplete = false;
    var cards = [];
    for (var index = 0; index < ids.length; index++) {
      if (!active(state) || scopeGeneration !== (state.resumeScopeGeneration || 0) || scopeKey !== state.resumeScopeKey) break;
      var id = ids[index];
      var item = state.children.find(function (child) { return child.childId === id; }) || resumeCandidateItem(state, id);
      if (!item) continue;
      var card = state.cards.get(id);
      if (!card) { card = createCard(state, item); state.cards.set(id, card); }
      card.resumeEvidence = null;
      if (singleRow) card.resumeRowChecking = true;
      if (card.resumeResult && card.resumeResult.getAttribute("data-acp-send-state") === "delivered") {
        card.resumeResult.textContent = "";
        card.resumeResult.setAttribute("data-acp-send-state", "");
      }
      updateCard(card, item, state);
      cards.push(card);
    }
    renderPage(state, undefined, undefined, { quiet: true });
    var stillCurrent = function () {
      if (!active(state) || scopeKey !== state.resumeScopeKey ||
          acpEpoch !== state.acpEpoch || failureEpoch !== (state.snapshotFailureEpoch || 0)) return false;
      if (singleRow) {
        return scopeGeneration === (state.resumeScopeGeneration || 0) &&
          cards.some(function (card) { return state.resumeCandidateIds && state.resumeCandidateIds.has(card.data.childId); });
      }
      return generation === state.resumeGeneration;
    };
    // Wait for a concurrent list without enqueuing a retry behind a failure.
    function refreshCheckedList() {
      if (!stillCurrent()) return Promise.resolve();
      return state.loadPromise ? state.loadPromise.then(refreshCheckedList) : load(state, false, { canDispatch: stillCurrent, quiet: true });
    }
    // Each bounded slot requires the response to its own exact, history-free read.
    return runBoundedBatch(cards, stillCurrent, function (card) {
      return readChild(state, card, { preservePage: true, force: true, exact: true,
        checkCurrent: function () { return stillCurrent() && state.resumeCandidateIds.has(card.data.childId); } });
    }).then(function (results) {
      if (!stillCurrent()) return;
      return refreshCheckedList().then(function () {
        if (!stillCurrent()) return;
        cards.forEach(function (card, index) {
          var childId = card.data.childId;
          var currentCard = state.cards.get(childId) || card;
          var completed = results[index]?.value;
          if (!completed) {
            previousUnchecked.add(childId);
            state.resumeSelection.delete(childId);
            return;
          }
          previousUnchecked.delete(childId);
          var postListRev = resumeEvidenceRevision(currentCard.data);
          var revConsistent = postListRev === completed.revision ||
            postListRev === completed.postDetailRevision ||
            resumeRowExplainedByDetail(currentCard.data, completed.revision, completed.detail);
          if (revConsistent) {
            currentCard.loadedResumeRevision = postListRev;
            currentCard.loadedListResumeRevision = currentCard.listResumeRevision;
            currentCard.loadedRevision = detailRevision(currentCard.data);
          }
          refreshChildActions(state, currentCard);
          var outcome = currentCard.resume.disabled ? "blocked" : "eligible";
          currentCard.resumeEvidence = { generation: scopeGeneration, scopeGeneration: scopeGeneration,
            turnId: turnId, scopeKey: scopeKey, epoch: acpEpoch, failureEpoch: failureEpoch,
            detail: completed.detail, revision: revConsistent ? postListRev : completed.revision,
            outcome: outcome };
          if (outcome === "blocked") state.resumeSelection.delete(childId);
        });
        var remainingUnchecked = Array.from(previousUnchecked).filter(function (id) {
          return state.resumeScopedCandidateIds.has(id);
        });
        var anyUncheckedValid = Array.from(state.resumeCandidateIds).some(function (id) {
          return isUncheckedValidResumeCandidate(state, id);
        });
        state.resumeUnchecked = { generation: scopeGeneration, scopeKey: scopeKey, failureEpoch: failureEpoch, ids: remainingUnchecked };
        state.resumeCheckComplete = !state.snapshotFailed && uncheckedResumeIds(state).length === 0 && !anyUncheckedValid;
      });
    }, function () {
      if (!stillCurrent()) return;
      state.resumeCheckComplete = false;
      state.resumeCheckError = "Session check failed; the host did not confirm the sessions. Check eligibility again.";
    }).finally(function () {
      // The check landed evidence on these rows that the render signature
      // does not cover, so their rows are rebuilt. Every other card is left
      // alone: a rebuild replaces the whole row, and each one costs a style
      // recalc and a layout pass for the window.
      cards.forEach(function (card) { card.resumeRowChecking = false; card.renderSignature = null; });
      state.resumeChecking = false;
      if (active(state)) renderPage(state, undefined, undefined, { quiet: true });
    });
  }
  function checkResumeCandidates(state) {
    if (!state.resumeCandidateIds || !state.resumeCandidateIds.size) return Promise.resolve();
    var selectedIds = resumeSelectionIds(state);
    var ids = selectedIds.length > 0 ? selectedIds : Array.from(state.resumeCandidateIds);
    return checkResumeCandidatesForIds(state, ids, { resetComplete: selectedIds.length === 0 });
  }
  function resumeCandidateBatch(state, selectedOnly) {
    if (state.resumeChecking || state.resumeBatch || !state.resumeScopeKey ||
        !state.resumeCandidateIds || !state.resumeCandidateIds.size) return Promise.resolve();
    // Batch can perform the authoritative exact check internally in one click:
    // gather actionable saved rows (precheck-valid, not blocked by hard protections)
    // regardless of prior Check, then check each exactly before resuming.
    var actionableCards = Array.from(state.resumeCandidateIds || []).map(function (id) { return state.cards.get(id); })
      .filter(function (card) {
        if (!card || !state.resumeCandidateIds.has(card.data.childId)) return false;
        if (selectedOnly && !state.resumeSelection.has(card.data.childId)) return false;
        if (!isPrecheckValidCandidate(state, card, card.data)) return false;
        var rs = null;
        try { rs = resumeStateForCard(state, card); } catch (_) {}
        if (rs && (rs.sessionBusy || rs.worktreeGone || rs.alreadyResumed || rs.modelUnavailable || rs.adapterResumeUnsupported)) return false;
        if (rs && rs.resumeUnavailable && rs.resumeUnavailableReason !== "reconciliation-required") return false;
        if (card.resumeUnconfirmed) return false;
        return true;
      });
    if (!actionableCards.length) return Promise.resolve();
    var initialIds = new Set(actionableCards.map(function (card) { return card.data.childId; }));
    var generation = state.resumeGeneration;
    // Internal exact verification for each actionable id before resume; stale
    // cached readiness is not a blocker, only a request to verify now.
    return checkResumeCandidatesForIds(state, Array.from(initialIds), { resetComplete: !selectedOnly }).then(function () {
      if (generation !== state.resumeGeneration) return;
      var eligible = resumeEligibleCards(state);
      var ids = eligible.filter(function (card) {
        return initialIds.has(card.data.childId) && (!selectedOnly || state.resumeSelection.has(card.data.childId));
      }).map(function (card) { return card.data.childId; });
      if (!ids.length) { if (active(state)) renderPage(state); return; }
    var batch = { generation: state.resumeGeneration, scopeGeneration: state.resumeScopeGeneration || 0,
      turnId: state.resumeTurnId, scope: state.resumeScope, scopeKey: state.resumeScopeKey,
      acpEpoch: state.acpEpoch, failureEpoch: state.snapshotFailureEpoch, ids: ids };
    state.resumeBatch = batch;
    state.resumeSelection.clear();
    renderPage(state);
    // Sessions can share one journal and one retained checkout, so at most
    // ACP_BATCH_CONCURRENCY resumes are outstanding at once, and each result
    // stays on its own card. Dispatch stops as soon as the batch, its generation
    // or the candidate list it was built from changes. Sessions already started
    // finish and report their own results.
    function resumeOne(card) {
      return resumeChild(state, card, batch).then(function () {}, function () {
        card.resumeUnconfirmed = true;
        card.detailStale = true;
        card.resumeResult.setAttribute("data-acp-send-state", "uncertain");
        card.resumeResult.textContent = "Resume could not be confirmed; check this session before retrying.";
      });
    }
    function selectionChanged() {
      return batch.generation !== state.resumeGeneration || batch.scopeKey !== state.resumeScopeKey ||
        batch.ids.some(function (id) { return !state.resumeCandidateIds.has(id); });
    }
    return runBoundedBatch(batch.ids, function () {
      return active(state) && state.resumeBatch === batch && !selectionChanged();
    }, function (id) {
      var card = state.cards.get(id);
      if (!card) return null;
      refreshChildActions(state, card, true);
      if (card.resume.disabled || resumeEvidenceState(state, card) !== "eligible") {
        card.resumeResult.setAttribute("data-acp-send-state", "failed");
        card.resumeResult.textContent = "Not resumed: the exact session is no longer eligible.";
        return null;
      }
      return resumeOne(card);
    }).then(function (results) {
      var notStarted = batch.ids.filter(function (id, index) { return results[index] === undefined; });
      // Generation changes stop dispatch. A batch still owns its interruption
      // report in the same scope and ACP epoch, even after that invalidation.
      if (!notStarted.length || !active(state) || state.resumeBatch !== batch ||
          batch.scopeKey !== state.resumeScopeKey ||
          batch.acpEpoch !== state.acpEpoch || !selectionChanged()) return;
      var refreshFailed = batch.failureEpoch !== state.snapshotFailureEpoch;
      state.resumeCheckComplete = false;
      state.resumeCheckError = refreshFailed
        ? "Session activity could not be refreshed; remaining sessions were not resumed."
        : "The selection changed; remaining sessions were not resumed.";
      notStarted.forEach(function (id) {
        var card = state.cards.get(id);
        if (!card || !state.resumeCandidateIds.has(id)) return;
        card.resumeResult.setAttribute("data-acp-send-state", "");
        card.resumeResult.textContent = refreshFailed
          ? "Not resumed: session activity could not be refreshed."
          : "Not resumed: the selection changed before this session started.";
      });
    }).finally(function () {
      if (state.resumeBatch === batch) {
        state.resumeBatch = null;
        var reopened = batch.ids.some(function (id) {
          var card = state.cards.get(id);
          return !!(card && card.data && card.data.status === "running" &&
            card.resumeResult && card.resumeResult.getAttribute("data-acp-send-state") === "delivered");
        });
        renderPage(state);
        // The refreshed list records the reopen on the child itself. Once that
        // readback arrives, scope the immediate view to exactly those live
        // reopened sessions instead of leaving every older saved row in it.
        if (reopened && active(state) && liveActivitySnapshot(state) &&
            bridge() && typeof bridge().list === "function") {
          var refresh = state.loading ? (state.loadPromise || Promise.resolve()) : load(state);
          Promise.resolve(refresh).then(function () {
            if (active(state) && showResumeSuccessView(state)) renderPage(state);
          }, function () {});
        }
      }
    });
    });
  }
  function renderPage(state, forceDetails, refreshOpenCards, options) {
    // A poll re-renders the page every few seconds. A quiet render keeps the
    // page chrome current but only rebuilds the cards whose content changed,
    // so a large conversation costs the changed children instead of all of
    // them. Every user action renders the page in full.
    var quiet = !!(options && options.quiet);
    if (!quiet || forceDetails) {
      state.sessionOrderCache = null;
      state.resumePrepassOrderCache = null;
      state.resumeSessionOrderCache = null;
    }
    var activityFreshness = state.renderedActivityFreshness = activityDisplayFreshness(state);
    var viewSignature = cardViewSignature(state);
    var turnId = state.turnId;
    var lastTurnId = state.previousTurnId;
    var sourceRows = activitySourceRows(state);
    var history = activityTurnHistory(state, quiet && !forceDetails, sourceRows);
    var recentTurnId = history.recentTurnId;
    var recentTurnDistance = recentTurnId ? state.pastTurnIds.indexOf(recentTurnId) + 1 : 0;
    var resumeRecentTurnId = activityResumeRecentTurn(state, history, sourceRows);
    var resumeRecentTurnDistance = resumeRecentTurnId ? state.pastTurnIds.indexOf(resumeRecentTurnId) + 1 : 0;
    // The chat-turn scopes combine as OR: any checked current, previous or
    // earlier turn contributes its host-recorded sessions to the list.
    var turnScopeIds = [];
    if (state.currentTurnFilter.checked && turnId) turnScopeIds.push(turnId);
    if (state.lastTurnFilter.checked && lastTurnId) turnScopeIds.push(lastTurnId);
    if (state.recentTurnFilter.checked && recentTurnId) turnScopeIds.push(recentTurnId);
    turnScopeIds = turnScopeIds.filter(function (id, index) { return turnScopeIds.indexOf(id) === index; });
    // Only an explicit retained-turn selection needs the full sorted history.
    // Recheck live exclusions so an expired row can re-enter Resume.
    var resumeRetainedInfo = state.resumeScope === "turn"
      ? retainedActivityIndex(state, history, resumeRecentTurnId, true, sourceRows) : null;
    ensureAgentInputs(state, state.resumeFilters);
    var resolvedResume = resolveResumeScopeState(state, resumeRetainedInfo, lastTurnId, resumeRecentTurnId, resumeRecentTurnDistance, turnId,
      "resumePrepassOrderCache", sourceRows);
    var resolvedResumeSig = JSON.stringify(resolvedResume.candidates.map(function (item) { return item.childId; }).sort());
    if (state.resumeScopeKey !== resolvedResume.scopeKey || state.resumeCandidateSignature !== resolvedResumeSig) {
      var resumeScopeSwitched = state.resumeScopeKey !== resolvedResume.scopeKey;
      state.resumeScopeKey = resolvedResume.scopeKey;
      state.resumeCandidateSignature = resolvedResumeSig;
      state.resumeTurnId = resolvedResume.turnId;
      state.resumeGeneration = (state.resumeGeneration || 0) + 1;
      if (resumeScopeSwitched) {
        state.resumeScopeGeneration = (state.resumeScopeGeneration || 0) + 1;
        state.resumeSelection.clear();
        state.resumeUnchecked = null;
      }
      state.resumeCheckComplete = false;
      state.resumeCheckError = null;
    }
    state.resumeCandidateIds = new Set(resolvedResume.candidates.map(function (item) { return item.childId; }));
    state.resumeScopedCandidateIds = new Set(resolvedResume.scopedCandidates.map(function (item) { return item.childId; }));
    Array.from(state.resumeSelection).forEach(function (id) {
      if (!state.resumeCandidateIds.has(id)) state.resumeSelection.delete(id);
    });
    state.resumeCandidatesById = new Map(resolvedResume.candidates.map(function (item) { return [item.childId, item]; }));
    var statusFiltered = hasStatusFilters(state);
    var lastActivityFilter = lastActivityFilterValue(state);
    state.lastActivityFilter.value = lastActivityFilter;
    Object.keys(state.lastActivityInputs).forEach(function (value) {
      setFlag(state.lastActivityInputs[value], "checked", value === lastActivityFilter);
    });
    state.currentTurnFilter.disabled = !turnId;
    state.resumedTurnFilter.disabled = !turnId;
    state.resumedTurnButton.title = turnId
      ? "Sessions successfully resumed in the current parent turn. Combine with a turn or source to show both; replaces Resumed sessions."
      : "Current parent turn is unavailable.";
    state.lastTurnFilter.disabled = !lastTurnId;
    state.lastTurnButton.title = lastTurnId ? "Sessions the host records in the previous chat turn, including unavailable ones. " +
        "Combines with the current and earlier chat-turn scopes (OR); follow-ups sent in that turn count." :
      state.historyLoading ? "Loading turn history" : "The last completed turn is not available in the loaded chat history";
    state.recentTurnFilter.disabled = !state.hasSnapshot || !recentTurnId;
    state.recentTurnButton.title = !state.hasSnapshot ? "Waiting for session history" : recentTurnId ?
      "Earlier means the latest loaded chat turn with recorded ACP sessions, searched back from the latest completed turn" +
        (recentTurnDistance ? " (" + recentTurnDistance + (recentTurnDistance === 1 ? " chat turn" : " chat turns") + " back)" : "") +
        "; that turn can match when the chat is idle. Turns without recorded ACP sessions are skipped and unseen history is never guessed. " +
        "Combines with the current and previous chat-turn scopes (OR)." :
      state.historyLoading ? "Loading turn history" : "No earlier turn with ACP activity was found in the loaded chat history";
    var currentTurnEvidence = turnScopeEvidence(history, turnId);
    var lastTurnEvidence = turnScopeEvidence(history, lastTurnId);
    var recentTurnEvidence = turnScopeEvidence(history, recentTurnId);
    var scopeWithCount = function (name, evidence) {
      return evidence.count ? name + " (" + evidence.count + ")" : name;
    };
    setText(state.currentTurnButton, scopeWithCount("Current chat turn", currentTurnEvidence));
    setText(state.lastTurnButton, scopeWithCount("Previous chat turn", lastTurnEvidence));
    setText(state.recentTurnButton, scopeWithCount("Earlier ACP turn", recentTurnEvidence));
    state.currentTurnButton.title = turnId
      ? "Sessions the host records in the current chat turn. Combines with the previous and earlier chat-turn scopes (OR)."
      : "Current chat turn is unavailable in the loaded chat history";
    var scopeAges = [];
    // The hint reports ages only for the turn scopes the owner checked; the
    // union above already decides which sessions the list shows.
    if (turnScopeIds.length) {
      if (state.currentTurnFilter.checked && turnId) scopeAges.push("current turn " + (turnScopeAgeText(currentTurnEvidence) || "has no recorded activity timestamp"));
      if (state.lastTurnFilter.checked && lastTurnId) scopeAges.push("previous turn " + (turnScopeAgeText(lastTurnEvidence) || "has no recorded activity timestamp"));
      if (state.recentTurnFilter.checked && recentTurnId) scopeAges.push("earlier turn" + (recentTurnDistance ? " (" + recentTurnDistance +
        (recentTurnDistance === 1 ? " chat turn" : " chat turns") + " back)" : "") + " " +
        (turnScopeAgeText(recentTurnEvidence) || "has no recorded activity timestamp"));
    }
    setText(state.turnScopeHint, "Chat-turn filters combine (OR). A session counts in a turn when the host records it there: " +
      "started, reused, or followed up; follow-ups count in the turn they were sent. Earlier = the latest loaded chat turn with " +
      "recorded ACP sessions, searched back from the latest completed turn (it can match when the chat is idle); turns with none are skipped " +
      "and unseen history is never guessed." +
      (scopeAges.length ? " Latest recorded ACP activity: " + scopeAges.join("; ") + "." : ""));
    state.teamFilter.disabled = !turnId;
    // The filter flags are the source of truth; the buttons mirror them.
    syncFilterToggles(state);
    // An activity update should not move the session someone is reading.
    // Keep the last displayed order while a visible card is expanded; an
    // explicit sort change can still reorder it immediately.
    var keepOrder = !state.reorderRequested && Array.from(state.cards.values()).some(function (card) {
      return card.element.open && card.element.isConnected && state.cardsNode.contains(card.element);
    });
    orderActivityPage(state, sourceRows, keepOrder);
    // First successor wins in display order, which may change in place.
    state.successorSource = null;
    state.sessionOrder = state.children.map(function (item) { return item.childId; });
    state.reorderRequested = false;
    setText(state.turnValue, turnId ? state.activeTurnId ? "Active" : "Idle" : "No turn loaded");
    state.turnValue.style.color = state.activeTurnId ? "color-mix(in srgb,#22c55e 65%,CanvasText)" : "inherit";
    // The shortcut list follows the same chat-turn union as the Sessions
    // list, so a combined scope reports and jumps to the same candidates.
    var historyScope = turnScopeIds.length > 0;
    var hintTurnId = turnScopeIds[0] || turnId || null;
    var related = turnScopeIds.length ? state.children.filter(function (item) {
      return turnScopeIds.some(function (id) { return touchedInTurn(item, id); }) &&
        matchesStatus(state, item) && selectedRoles(state).includes(roleId(item)) &&
        agentKindSelected(state, item.agentKind) && lastActivityMatches(state, item) &&
        (!state.activeFilter.checked || activeNow(item, state, true));
    }) : hintTurnId ? state.children.filter(function (item) {
      return (touchedInTurn(item, hintTurnId) || teamMember(item, hintTurnId)) &&
        matchesStatus(state, item) && selectedRoles(state).includes(roleId(item)) &&
        agentKindSelected(state, item.agentKind) && lastActivityMatches(state, item) &&
        (!state.activeFilter.checked || activeNow(item, state, true)) &&
        (!state.teamFilter.checked || teamMember(item, turnId)) &&
        (!state.panelOriginFilter.checked || createdInPanel(item));
    }) : [];
    state.currentTurnHint.hidden = !related.length;
    if (state.shortcutExplanation) state.shortcutExplanation.hidden = !related.length;
    state.shortcutDetails.hidden = !related.length;
    setText(state.shortcutCount, " · " + related.length);
    var shortcuts = [];
    state.shortcutHistoryScope = historyScope;
    related.slice(0, 8).forEach(function (item) {
      var purpose = visibleSessionPurpose(item.currentPurpose) || visibleSessionPurpose(item.label);
      var link = node("button");
      var roleName = node("span", sessionRole(item));
      roleName.setAttribute("data-acp-role", roleId(item));
      link.append(roleName, document.createTextNode(" · "), agentNameNode(item.agentKind));
      if (purpose) link.appendChild(document.createTextNode(" · " + purpose));
      var card = state.cards.get(item.childId);
      var shortStatus = shortcutStatus(item, state, card);
      var statusBadge = node("span", " · " + shortStatus.label);
      statusBadge.setAttribute("data-acp-session-status", shortStatus.state);
      statusBadge.style.color = ({ working: "#22c55e", succeeded: "#22c55e", starting: "#22d3ee",
        cancelling: "#eab308", cancelled: "#eab308", stale: "#eab308", failed: "#ef4444",
        unavailable: "#ef4444" })[shortStatus.state] || "var(--acp-muted, CanvasText)";
      link.appendChild(statusBadge);
      link.type = "button";
      link.title = retainedFailedTurn(item) ? "The last turn failed; the session is retained for review" :
        activityLabel(item, state, item.messageTiming || (card && card.derivedMessageTiming), card);
      link.setAttribute("data-acp-session-link", item.childId);
      link.addEventListener("click", function () { revealChild(state, { childId: item.childId }, false); });
      shortcuts.push(link);
    });
    if (related.length > 8) {
      var more = node("button", "View sessions in this scope");
      more.type = "button";
      more.addEventListener("click", function () {
        if (!state.shortcutHistoryScope)
          state.currentTurnFilter.checked = !state.teamFilter.checked && !state.panelOriginFilter.checked;
        state.page = 0;
        rememberCurrentTurnFilter(state);
        renderPage(state);
      });
      shortcuts.push(more);
    }
    syncChildren(state.currentTurnHint, shortcuts);
    // The turn diagnostics name one turn. A poll re-renders the page every
    // few seconds, and recreating this block every time threw a subtree
    // away and made the renderer restyle it: measured at 15ms of style
    // recalc per poll, on a panel that is collapsed and off screen. The block
    // is rebuilt only when the turn it names changes.
    var diagnosticsTurnId = turnId || "Not reported";
    if (state.turnDiagnosticsTurnId !== diagnosticsTurnId) {
      state.turnDiagnosticsTurnId = diagnosticsTurnId;
      state.turnDiagnostics.replaceChildren(node("summary", "Diagnostics"),
        infoField("Codex turn ID", diagnosticsTurnId));
    }
    var scopeMatch = turnScopeIds.length ? function (item) {
        return turnScopeIds.some(function (id) { return touchedInTurn(item, id); });
      } :
      state.filterRetainedTurnId ? function (item) { return touchedInTurn(item, state.filterRetainedTurnId); } :
      state.teamFilter.checked ? function (item) { return !!turnId && teamMember(item, turnId); } :
      state.panelOriginFilter.checked ? createdInPanel : null;
    // The automatic success view is the narrowed current-turn interpretation of
    // the sessions a batch just reopened. It ends as soon as an explicit scope
    // filter or the loaded turn changes, so the deliberate historical view and
    // All retained/history keep their own semantics.
    if (state.resumeAutoView && (state.resumeAutoView.turnId !== turnId ||
        state.resumeAutoView.signature !== resumeScopeFilterSignature(state))) state.resumeAutoView = null;
    var useResumedTurn = state.resumedTurnFilter.checked;
    var useResumedHistory = state.resumedFilter.checked && !useResumedTurn;
    var scoped = scopeMatch || useResumedTurn || useResumedHistory ? state.children.filter(function (item) {
      return (scopeMatch && scopeMatch(item)) ||
        (useResumedTurn && !!turnId && resumedInTurn(item, turnId) &&
          (!state.resumeAutoView || verifiedOpenSession(item, state))) ||
        (useResumedHistory && item.resumed === true);
    }) : state.children;
    // Last activity intersects every selected scope; unknown timestamps only
    // appear while the filter is Any time.
    if (lastActivityFilter !== "any")
      scoped = scoped.filter(function (item) { return lastActivityMatches(state, item); });
    state.renderedActivityExpiry = nextActivityExpiry(state, activityFreshness, scoped);
    ensureAgentInputs(state);
    var roles = selectedRoles(state);
    var agents = selectedAgents(state);
    syncSessionFacets(state, scoped, roles, agents);
    scoped = scoped.filter(function (item) {
      return roles.includes(roleId(item)) && agents.some(function (kind) { return agentKindMatches(kind, item.agentKind); }) &&
        (!state.activeFilter.checked || activeNow(item, state, true));
    });
    var problems = scoped.filter(problemSession);
    var closedOnlyCount = scoped.filter(function (item) { return closedOrUnavailableSession(item, state); }).length;
    var cancelled = scoped.filter(function (item) { return item.status === "cancelled"; });
    var failedTurns = scoped.filter(retainedFailedTurn);
    var defaultScopeRows = scoped.filter(function (item) {
      return verifiedOpenSession(item, state) ||
        (item.status !== "cancelled" && !savedConnectionUnverified(item, state) && recoveryInProgress(item));
    });
    var closedCount = scoped.length - defaultScopeRows.length;
    var valid = statusFiltered ? scoped.filter(function (item) { return matchesStatus(state, item); })
      : state.showClosed ? scoped : defaultScopeRows;
    // A shortcut reveal may target a session that is outside the current
    // filters. Keep every filter control untouched and show the exact target
    // as a temporary exception in the rendered page. A target inside the
    // filters remains in normal sort/group order.
    var revealTargetId = state.revealTargetId || state.revealExceptionId || null;
    var revealTargetItem = null;
    var revealOutsideFilters = false;
    state.revealedOutsideFilters = false;
    state.revealedTargetCardId = null;
    if (revealTargetId) {
      revealTargetItem = state.children.find(function (item) { return item.childId === revealTargetId; }) || null;
      revealOutsideFilters = !!(revealTargetItem && !valid.some(function (item) { return item.childId === revealTargetItem.childId; }));
    }
    var displayValid = revealOutsideFilters ? valid.concat([revealTargetItem]) : valid;
    var newReveal = !!state.revealTargetId;
    if (revealTargetId) {
      var revealIndex = displayValid.findIndex(function (item) { return item.childId === revealTargetId; });
      if (newReveal) state.page = revealIndex >= 0 ? Math.floor(revealIndex / ACTIVITY_PAGE_SIZE) : 0;
      state.revealedOutsideFilters = revealOutsideFilters;
      state.revealedTargetCardId = revealTargetItem ? revealTargetItem.childId : null;
      state.revealExceptionId = revealOutsideFilters ? revealTargetId : null;
      state.revealTargetId = null;
    }
    [[state.toggleOpen, "Open", state.onlyOpen, function (item) { return verifiedOpenSession(item, state); }, true],
      [state.toggleIdle, "Idle now", state.onlyIdle, function (item) { return idleNow(item, state, true); }, true],
      [state.toggleWaiting, "Waiting for follow-up", state.onlyWaiting, function (item) { return waitingForFollowUpSession(item, state); }, true]]
      .forEach(function (row) {
        var count = !state.hasSnapshot || row[4] && activityFreshness !== "live" ? "—" : scoped.filter(row[3]).length;
        setText(row[0], row[1] + " (" + count + ")");
        setAttr(row[0], "aria-pressed", String(row[2]));
      });
    setText(state.toggleProblems, "Failed / unavailable (" + (state.hasSnapshot ? problems.length : "—") + ")");
    setAttr(state.toggleProblems, "aria-pressed", String(state.onlyFailed));
    setText(state.toggleFailedTurns, "Failed turns (" + (state.hasSnapshot ? failedTurns.length : "—") + ")");
    setAttr(state.toggleFailedTurns, "aria-pressed", String(state.onlyFailedTurns));
    setText(state.toggleClosedOnly, "Closed / unavailable only (" + (state.hasSnapshot ? closedOnlyCount : "—") + ")");
    setAttr(state.toggleClosedOnly, "aria-pressed", String(state.onlyClosed));
    setText(state.toggleCancelled, "Cancelled (" + (state.hasSnapshot ? cancelled.length : "—") + ")");
    setAttr(state.toggleCancelled, "aria-pressed", String(state.onlyCancelled));
    setText(state.toggleDefaultStatus, "Open & recovering (" + (state.hasSnapshot ? defaultScopeRows.length : "—") + ")");
    setAttr(state.toggleDefaultStatus, "aria-pressed", String(!statusFiltered && !state.showClosed));
    setFlag(state.toggleDefaultStatus, "disabled", statusFiltered);
    setText(state.toggleClosed, "Show closed / unavailable (" + (state.hasSnapshot ? closedCount : "—") + ")");
    setAttr(state.toggleClosed, "aria-pressed", String(!statusFiltered && state.showClosed));
    setFlag(state.toggleClosed, "disabled", statusFiltered || closedCount === 0 && !state.showClosed);
    setProp(state.toggleClosed, "title", statusFiltered ? "Turn off status filters to change closed-session visibility" : "");
    var maxPage = Math.max(0, Math.ceil(displayValid.length / ACTIVITY_PAGE_SIZE) - 1);
    state.page = Math.max(0, Math.min(state.page, maxPage));
    var start = state.page * ACTIVITY_PAGE_SIZE;
    var shown = displayValid.slice(start, start + ACTIVITY_PAGE_SIZE);
    var selectedStatuses = [[state.onlyOpen, "Open"], [state.onlyIdle, "Idle now"],
      [state.onlyWaiting, "Waiting for follow-up"], [state.onlyFailedTurns, "Failed turns"],
      [state.onlyFailed, "Failed / unavailable"],
      [state.onlyCancelled, "Cancelled"], [state.onlyClosed, "Closed / unavailable only"]].filter(function (row) { return row[0]; })
      .map(function (row) { return row[1]; });
    var pageSummary = revealOutsideFilters
      ? "Showing " + (start + 1) + "–" + (start + shown.length) + " of " + displayValid.length +
        " sessions · 1 revealed outside current filters"
      : valid.length > ACTIVITY_PAGE_SIZE
        ? "Showing " + (start + 1) + "–" + (start + shown.length) + " of " + valid.length + " matching sessions" +
          (valid.length === state.children.length ? "" : " (" + state.children.length + " total)")
        : "Showing " + valid.length + " of " + state.children.length + " sessions";
    var statusFilterText = selectedStatuses.length ? selectedStatuses.join(" or ") :
      state.showClosed ? "All statuses" : "Open and recovering sessions";
    var turnFilterEntry = state.filterRetainedTurnId
      ? retainedActivityIndex(state, history, recentTurnId, false, sourceRows).byTurn.get(state.filterRetainedTurnId) : null;
    var turnScopeLabels = [];
    if (state.currentTurnFilter.checked && turnId) turnScopeLabels.push("Current chat turn");
    if (state.lastTurnFilter.checked && lastTurnId) turnScopeLabels.push("Previous chat turn");
    if (state.recentTurnFilter.checked && recentTurnId) turnScopeLabels.push("Earlier ACP turn" +
      (recentTurnDistance ? " (" + recentTurnDistance + (recentTurnDistance === 1 ? " turn" : " turns") + " back)" : ""));
    var turnFilterText = turnScopeLabels.length ? turnScopeLabels.join(" or ") :
      state.filterRetainedTurnId ? (turnFilterEntry && turnFilterEntry.displayLabel ? turnFilterEntry.displayLabel : "Retained turn") :
      state.teamFilter.checked && turnId ? "Current-turn team" : state.panelOriginFilter.checked ? "ACP panel sessions" : "All retained";
    if (useResumedTurn)
      turnFilterText = scopeMatch ? turnFilterText + " or Resumed this turn" : "Resumed this turn";
    else if (useResumedHistory)
      turnFilterText = scopeMatch ? turnFilterText + " or Resumed sessions" : "Resumed sessions";
    // The strip stays a read-only summary: every primary scope is an explicit
    // neutral "Label value" pair instead of toggle-looking chip text, so the
    // selection is readable without relying on color or control affordances.
    var roleFilterText = state.allRoles.checked ? "All"
      : roles.length ? roles.map(function (role) { return roleNames[role] || "Unspecified"; }).join(", ") : "No roles selected";
    var filterEntries = [
      { kind: "count", text: state.hasSnapshot ? pageSummary : state.snapshotFailed ? "Session list unavailable" : "Loading sessions" },
      { kind: "status", label: "Status", value: statusFilterText }
    ];
    if (lastActivityFilter !== "any")
      filterEntries.push({ kind: "lastActivity", label: "Last activity", value: LAST_ACTIVITY_LABELS[lastActivityFilter] });
    filterEntries.push(
      { kind: "turn", label: "Turns", value: turnFilterText },
      { kind: "roles", label: "Roles", value: roleFilterText });
    if (!state.allAgents.checked) {
      filterEntries.push({ kind: "agents", label: "Agents", value: agents.length ? agents.map(function (kind) { return agentLabel(kind); }).join(", ") : "None selected" });
    }
    var groupLabels = [];
    if (state.groupStatus && state.groupStatus.checked) groupLabels.push("status");
    if (state.groupRole.checked) groupLabels.push("role");
    if (state.groupAgent.checked) groupLabels.push("agent");
    if (groupLabels.length) {
      filterEntries.push({ kind: "group", text: "Grouped by " + groupLabels.join(" → ") });
    }
    if (state.activeFilter.checked) filterEntries.push({ kind: "active", text: "Active now only" });
    if (state.storedOnly) filterEntries.push({ kind: "mode", text: savedActivityLabel(state) });
    filterEntries.push({ kind: "sort", label: "Sort", value: state.sort.value === "message" ? "Last message first" : state.sort.value === "activity" ? "Recent activity first" : "Active first" });
    if (state.hasSnapshot && !freshSnapshot(state)) filterEntries.push({ kind: "stale", text: "Activity snapshot stale" });
    var filterSummaryText = filterEntries.map(function (entry) {
      return entry.label ? entry.label + " " + entry.value : entry.text;
    }).join(" · ");
    if (state.filterSummaryKey !== filterSummaryText) {
      state.filterSummaryKey = filterSummaryText;
      var countChip = node("span", filterEntries[0].text);
      countChip.setAttribute("data-acp-filter-summary-count", "");
      countChip.setAttribute("data-acp-summary-kind", "count");
      var activeWrap = node("span");
      activeWrap.setAttribute("data-acp-filter-summary-items", "");
      for (var fi = 1; fi < filterEntries.length; fi++) {
        var sep = node("span", " · ");
        sep.setAttribute("data-acp-filter-separator", "");
        sep.setAttribute("aria-hidden", "true");
        var item = node("span");
        item.setAttribute("data-acp-filter-summary-item", "");
        item.setAttribute("data-acp-summary-kind", filterEntries[fi].kind);
        var entry = filterEntries[fi];
        if (entry.kind === "lastActivity" || entry.kind === "group" || entry.kind === "active" ||
            (entry.kind === "turn" && entry.value !== "All retained") ||
            (entry.kind === "status" && entry.value !== "All statuses") ||
            (entry.kind === "roles" && entry.value !== "All") || entry.kind === "agents") {
          item.setAttribute("data-acp-filter-emphasis", "");
        }
        if (filterEntries[fi].label) {
          var labelNode = node("span", filterEntries[fi].label);
          labelNode.setAttribute("data-acp-filter-summary-label", "");
          var valueNode = node("span", filterEntries[fi].value);
          valueNode.setAttribute("data-acp-filter-summary-value", "");
          item.append(labelNode, document.createTextNode(" "), valueNode);
        } else item.textContent = filterEntries[fi].text;
        activeWrap.append(sep, item);
      }
      state.filterSummary.replaceChildren(countChip, activeWrap);
    }
    var seen = new Set(), groupedCards = new Map(), visibleCards = [], cardsToRead = [];
    var placements = new Map([[state.cardsNode, []]]);
    function groupWithin(parent, keyParts, kind, mode, label, tone, status) {
      var key = JSON.stringify(keyParts), entry = groupedCards.get(key);
      if (!entry) {
        var group = sessionGroupFor(state, key, false);
        entry = { group: group, kind: kind, mode: mode, label: label, tone: tone, count: 0, statuses: new Map() };
        groupedCards.set(key, entry);
        placements.get(parent).push(group.element);
        placements.set(group.body, []);
      }
      entry.count++;
      if (status) {
        // Saved rows share one key but keep their distinct labels.
        var statusKey = status.key + ":" + status.label;
        var tally = entry.statuses.get(statusKey);
        if (tally) tally.count++;
        else entry.statuses.set(statusKey, { key: status.key, label: status.label, tone: status.tone, count: 1 });
      }
      return entry.group.body;
    }
    state.renderedCards = 0;
    state.rebuiltCards = 0;
    for (var i = 0; i < shown.length; i++) {
      var item = shown[i];
      if (seen.has(item.childId)) continue;
      seen.add(item.childId);
      state.renderedCards += 1;
      var card = state.cards.get(item.childId);
      if (!card) { card = createCard(state, item); state.cards.set(item.childId, card); }
      if (state.revealedOutsideFilters && state.revealedTargetCardId === item.childId) {
        card.element.setAttribute("data-acp-revealed-outside-filters", "");
      } else if (card.element.removeAttribute) card.element.removeAttribute("data-acp-revealed-outside-filters");
      var wasHidden = !state.cardsNode.contains(card.element);
      // Rebuilding a card is the expensive part of a large conversation, so a
      // quiet render only touches the cards whose rendered content changed.
      var signature = cardRenderSignature(state, item, viewSignature);
      if (quiet && card.renderSignature === signature) {
        card.data = item;
        // An open card's readiness is host-observed state: a quiet poll checks it
        // for staleness without asking the host again.
        if (card.element.open) refreshChildActions(state, card);
        // Observation-only polls do not rebuild the card, but relative elapsed
        // labels must still advance. Refresh only those text nodes.
        refreshCardElapsedLabels(card, item, state);
      } else {
        state.rebuiltCards += 1;
        updateCard(card, item, state);
        card.renderSignature = signature;
      }
      var parent = state.cardsNode, keyParts = [];
      var byStatus = !!(state.groupStatus && state.groupStatus.checked);
      var bucket = byStatus || state.groupRole.checked || state.groupAgent.checked
        ? authoritativeStatusBucket(item, state) : null;
      // Header pills follow the card badge and the activity header, which call
      // an idle or stale-idle open session waiting for follow-up.
      var headerStatus = bucket && (bucket.key === "idle" || bucket.key === "stale") &&
        !state.snapshotFailed && waitingForFollowUpSession(item, state)
        ? { key: "waiting", label: STATUS_GROUP_META.waiting.label, tone: STATUS_GROUP_META.waiting.tone }
        : bucket;
      if (byStatus) {
        keyParts = keyParts.concat(["status", bucket.key]);
        parent = groupWithin(parent, keyParts, bucket.key, "status", bucket.label, bucket.tone);
      }
      if (state.groupRole.checked) {
        var role = roleId(item);
        keyParts = keyParts.concat(["role", role]);
        parent = groupWithin(parent, keyParts, role, "role", null, null, headerStatus);
      }
      if (state.groupAgent.checked) {
        var agentKind = canonicalAgentKind(item.agentKind);
        keyParts = keyParts.concat(["agent", agentKind]);
        parent = groupWithin(parent, keyParts, agentKind, "agent", null, null, headerStatus);
      }
      placements.get(parent).push(card.element);
      visibleCards.push(card);
      // Only a new host list passes refreshOpenCards, so this is the row as listed.
      if (refreshOpenCards) card.listResumeRevision = resumeEvidenceRevision(item);
      if (card.element.open && (wasHidden || refreshOpenCards && (forceDetails || awaitingUncertainFollowUpReceipt(card) || needsCompactRead(card) || card.resumeUnconfirmed === true || card.loadedRevision !== detailRevision(item) ||
          !state.resumeChecking && !card.resuming && resumeRowChangedSinceRead(card) ||
          card.detailStoredOnly !== !taskAcpOn(state.taskId)))) {
        // A read that starts now already covers a change deferred while hidden.
        if (!card.reading) card.detailDeferredWhileHidden = false;
        cardsToRead.push(card);
      } else if (refreshOpenCards && card.followUpRefreshWanted && !card.sending && !card.reading) {
        cardsToRead.push(card);
      }
    }
    var visibleGroups = [];
    groupedCards.forEach(function (value) {
      updateSessionGroup(value.group, value.kind, value.count, value.mode, value.label, value.tone, value.statuses);
      visibleGroups.push(value.group);
    });
    placements.forEach(function (children, parent) {
      children.forEach(function (element, index) {
        var position = parent.children[index] || null;
        if (position !== element) parent.insertBefore(element, position);
      });
      var kept = new Set(children);
      Array.from(parent.children).forEach(function (element) {
        if (!kept.has(element)) parent.removeChild(element);
      });
    });
    queueCardReads(state, cardsToRead, forceDetails);
    // The placements map holds the card elements this render placed. The
    // render is over, so the map releases them: a closure that outlives the
    // render would otherwise keep this whole generation of cards alive.
    placements.clear();
    state.activityGroups.forEach(function (group, kind) {
      if (!groupedCards.has(kind) && group.element.parentNode) group.element.parentNode.removeChild(group.element);
    });
    // The compact expansion and the header counts describe every open
    // session in scope, including rows outside the current page.
    state.miniOpenRows = [];
    if (activityFreshness !== "unavailable") scoped.forEach(function (item) {
      var bucket = authoritativeStatusBucket(item, state);
      if (MINI_OPEN_STATUSES.has(bucket.key) && !(retainedFailedTurn(item) && !activeNow(item, state, true)))
        state.miniOpenRows.push({ item: item, bucket: bucket });
    });
    updateMiniRoleGroups(state);
    if (state.councilBand && typeof state.councilBand.syncLiveRows === "function") {
      state.councilBand.syncLiveRows();
    }
    state.visibleActivityCards = visibleCards;
    state.visibleActivityGroups = visibleGroups;
    state.groupByChanged = false;
    updateActivityToolbar(state);
    for (var pair of state.cards) {
      if (!seen.has(pair[0])) {
        var hiddenCard = pair[1];
        hiddenCard.element.remove();
        invalidateCardWalks(hiddenCard);
        // Facets control actions, but hiding a row does not discard its exact-check evidence.
        if ((state.resumeCandidateIds.has(pair[0]) && state.resumeDetails && state.resumeDetails.open) ||
            (state.resumeScopedCandidateIds.has(pair[0]) && hasPreservedResumeCardState(hiddenCard))) continue;
        if (hiddenCard.draft.value || hiddenCard.sending || hiddenCard.cancelling || hiddenCard.resumeUnconfirmed || hiddenCard.element.open) {
          hiddenCard.detailStale = true;
          hiddenCard.loadedRevision = null;
          hiddenCard.detail = null;
          hiddenCard.messages.replaceChildren();
          hiddenCard.ack.checked = false;
        } else {
          detachSlashMenu(hiddenCard);
          state.cards.delete(pair[0]);
        }
      }
    }
    state.older.disabled = start + shown.length >= displayValid.length;
    state.newer.disabled = state.page === 0;
    var pageCount = maxPage + 1;
    state.older.title = "Older sessions · page " + Math.min(pageCount, state.page + 2) + " of " + pageCount;
    state.newer.title = "Newer sessions · page " + Math.max(1, state.page) + " of " + pageCount;
    // The navigation states its own position, so it can be read without
    // hovering a tooltip to find out where it leads. The panel polls, so only
    // a real change is announced again.
    var pageStatusText = displayValid.length ? "Page " + (state.page + 1) + " of " + pageCount +
      " · Sessions " + (start + 1) + "–" + (start + shown.length) + " of " + displayValid.length : "";
    if (state.pageStatus.textContent !== pageStatusText) state.pageStatus.textContent = pageStatusText;
    setText(state.sessionValue, state.hasSnapshot ? displayValid.length + " session" + (displayValid.length === 1 ? "" : "s") :
      state.snapshotBusy ? "Waiting to retry…" : state.snapshotFailed ? "Unavailable" : "Loading…");
    if (state.hasSnapshot) state.sessionValue.setAttribute("data-acp-overview-count", "total");
    else state.sessionValue.removeAttribute("data-acp-overview-count");
    state.sessionRange.textContent = displayValid.length > ACTIVITY_PAGE_SIZE ? (start + 1) + "–" + (start + shown.length) + " of " + displayValid.length : "";
    state.sessionRange.hidden = displayValid.length <= ACTIVITY_PAGE_SIZE;
    var savedRunning = displayValid.filter(function (item) {
      return openSession(item) && savedConnectionUnverified(item, state);
    }).length;
    // The activity line reports counts that rarely move, so it is rebuilt only
    // when one of them moved. A poll that finds the same numbers leaves the
    // nodes it already has.
    var activitySignature = state.storedOnly ? "saved|" + savedActivityLabel(state)
      : !state.hasSnapshot ? "pending"
      : activityFreshness === "unavailable" ? "stale"
      : activityFreshness + "|" + displayValid.filter(function (item) { return activeNow(item, state, true); }).length +
        "|" + displayValid.filter(function (item) { return idleNow(item, state, true); }).length +
        "|" + savedRunning;
    if (state.sessionActivitySignature !== activitySignature) {
      state.sessionActivitySignature = activitySignature;
      if (state.storedOnly) state.sessionActivity.textContent = savedActivityLabel(state);
      else if (!state.hasSnapshot) state.sessionActivity.textContent = "Not reported";
      else if (activityFreshness === "unavailable") state.sessionActivity.textContent = "Live counts unavailable";
      else {
        var activeCount = displayValid.filter(function (item) { return activeNow(item, state, true); }).length;
        var idleCount = displayValid.filter(function (item) { return idleNow(item, state, true); }).length;
        var activeSpan = node("span", activeCount + " active");
        activeSpan.setAttribute("data-acp-overview-count", "active");
        var idleSpan = node("span", idleCount + " idle");
        idleSpan.setAttribute("data-acp-overview-count", "idle");
        state.sessionActivity.replaceChildren(activeSpan, document.createTextNode(" · "), idleSpan);
        if (activityFreshness === "last-known")
          state.sessionActivity.insertBefore(document.createTextNode("Last known · "), activeSpan);
        if (savedRunning) {
          var savedSpan = node("span", savedRunning + " saved");
          savedSpan.setAttribute("data-acp-overview-count", "saved");
          state.sessionActivity.append(document.createTextNode(" · "), savedSpan);
        }
      }
    }
    setText(state.snapshotTime, state.hasSnapshot ? (freshSnapshot(state) ? "Updated " : "Stale · last checked ") + readableTime(new Date(state.snapshotAt).toISOString()) : "");
    var listRefreshing = state.snapshotFailed && (state.snapshotBusy || state.snapshotRestored);
    setActivityStatus(state, listRefreshing ? (state.hasSnapshot
      ? "Session updates delayed · Showing the last known list. Retrying automatically."
      : "Waiting for the session list · Retrying automatically") :
      activityFreshness === "last-known" ? "Session updates delayed · Showing the last known list while refreshing." :
      state.snapshotFailed && state.hasSnapshot ? "ACP activity refresh failed: " + (state.snapshotError || "host did not confirm") + ". Showing the last known session list; statuses may be out of date. Retrying automatically." + (state.children.some(function (item) { return item.savedFallback === true; }) ? " Sessions missing from that list show saved status only." : "") : !state.hasSnapshot ? (state.snapshotFailed ? "Session activity unavailable" : "Loading activity…") : valid.length ? "" : state.onlyOpen || state.onlyIdle || state.onlyWaiting || state.onlyFailedTurns ?
      "No sessions matching the selected status filters" : state.onlyProblems ?
      "No " + (state.onlyFailed && state.onlyCancelled ? "failed, cancelled, or unavailable" : state.onlyCancelled ? "cancelled" : "failed or unavailable") + " sessions" + (state.panelOriginFilter.checked ? " created in the ACP panel" :
        state.recentTurnFilter.checked ? " in the most recent ACP turn" : state.lastTurnFilter.checked && lastTurnId ? " in the last turn" :
        state.currentTurnFilter.checked && turnId ? " in this turn" : "") : state.panelOriginFilter.checked ? "No sessions created in the ACP panel" :
      state.activeFilter.checked ? "No active sessions in the selected scope" :
      state.recentTurnFilter.checked ? "No sessions in the most recent ACP turn in loaded history" :
      state.lastTurnFilter.checked && lastTurnId ? "No sessions in the last turn" :
      state.teamFilter.checked && turnId ? "No role-assigned sessions in this turn" :
      roles.length !== Object.keys(state.roleInputs).length && agents.length !== Object.keys(state.agentInputs).length ? "No sessions for the selected roles or agents" :
      roles.length !== Object.keys(state.roleInputs).length ? "No sessions for the selected roles" :
      agents.length !== Object.keys(state.agentInputs).length ? "No sessions for the selected agents" :
      state.currentTurnFilter.checked && turnId ? "No sessions in this turn" : state.showClosed ? "No sessions" : "No open or recovering sessions", listRefreshing ? "warning" : state.snapshotFailed ? "error" : null);
    setProp(state.status, "title", listRefreshing ? state.snapshotError : "");
    setFlag(state.status, "hidden", !!valid.length && !state.snapshotFailed && activityFreshness !== "last-known");
    var pagingHidden = displayValid.length <= ACTIVITY_PAGE_SIZE;
    setFlag(state.older, "hidden", pagingHidden);
    setFlag(state.newer, "hidden", pagingHidden);
    setFlag(state.pageNav, "hidden", pagingHidden);
    var filtered = statusFiltered || !state.showClosed || state.activeFilter.checked || state.teamFilter.checked ||
      roles.length !== Object.keys(state.roleInputs).length ||
      agents.length !== Object.keys(state.agentInputs).length ||
      state.panelOriginFilter.checked || useResumedTurn || useResumedHistory || !!state.filterRetainedTurnId ||
      state.currentTurnFilter.checked && !!turnId || state.lastTurnFilter.checked && !!lastTurnId || state.recentTurnFilter.checked;
    // Resume artifacts can include the predecessor's totals. Until a route
    // proves per-child deltas, omit overlapping chains from aggregate sums.
    var overlappingUsage = new Set();
    valid.forEach(function (item) {
      if (item.resumedFromChildId && item.resumedFromChildId !== item.childId) {
        overlappingUsage.add(item.childId); overlappingUsage.add(item.resumedFromChildId);
      }
    });
    var overlappingChildren = valid.filter(function (item) { return overlappingUsage.has(item.childId); }).length;
    var reported = valid.filter(function (item) {
      return !overlappingUsage.has(item.childId) && typeof item.usageUsd === "number" && isFinite(item.usageUsd) && item.usageUsd >= 0 &&
        (item.usageSource === "provider-reported" || item.usageSource === "estimated");
    });
    var derivedEstimates = new Map(), reportedSet = new Set(reported);
    valid.forEach(function (item) {
      if (reportedSet.has(item) || overlappingUsage.has(item.childId)) return;
      var estimate = deepseekCostEstimate(item);
      if (estimate) derivedEstimates.set(item.childId, estimate);
    });
    var reportedTotal = reported.reduce(function (sum, item) { return sum + item.usageUsd; }, 0);
    var amount = filtered || derivedEstimates.size || overlappingChildren ? {
      knownUsd: reported.length + derivedEstimates.size ? reportedTotal + Array.from(derivedEstimates.values()).reduce(function (sum, item) { return sum + item.low; }, 0) : null,
      highUsd: reportedTotal + Array.from(derivedEstimates.values()).reduce(function (sum, item) { return sum + item.high; }, 0),
      reportedChildren: reported.filter(function (item) { return item.usageSource === "provider-reported"; }).length,
      estimatedChildren: reported.filter(function (item) { return item.usageSource === "estimated"; }).length + derivedEstimates.size,
      unreportedChildren: valid.length - reported.length - derivedEstimates.size - overlappingChildren,
      overlappingChildren: overlappingChildren,
      complete: valid.length > 0 && reported.length + derivedEstimates.size === valid.length &&
        valid.every(function (item) { return ["succeeded", "cancelled", "failed"].includes(item.status); })
    } : state.costSummary;
    var verifiedCost = amount && typeof amount === "object" &&
      typeof amount.knownUsd === "number" && isFinite(amount.knownUsd) && amount.knownUsd >= 0
      && Number.isInteger(amount.reportedChildren) && amount.reportedChildren + (amount.estimatedChildren || 0) > 0;
    setText(state.costLabel, amount && amount.estimatedChildren ? "Cost incl. estimates" : "Known cost");
    setText(state.costLine, verifiedCost ? "$" + amount.knownUsd.toFixed(4) +
      (amount.highUsd > amount.knownUsd ? "–$" + amount.highUsd.toFixed(4) : "") +
      (amount.estimatedChildren ? " estimated" : "") : "Not reported");
    var costLineTitle = amount && amount.estimatedChildren ? "Includes estimated costs; the provider dashboard has the actual bill." :
      "Known " + (filtered ? "filtered-session" : "all-task") + " ACP child cost";
    if (state.costLine.title !== costLineTitle) state.costLine.title = costLineTitle;
    setText(state.costCoverage, amount && typeof amount === "object"
      ? (Number.isInteger(amount.reportedChildren) ? amount.reportedChildren : "?") + " reported · " +
        (amount.estimatedChildren ? amount.estimatedChildren + " estimated · " : "") +
        (Number.isInteger(amount.unreportedChildren) ? amount.unreportedChildren : "?") +
        " not reported · " + (amount.overlappingChildren ? amount.overlappingChildren + " resumed measurements excluded (may overlap) · " : "") +
        (amount.complete === true ? (amount.estimatedChildren ? "Complete estimates for listed sessions" : "Complete for listed sessions") : "Incomplete")
      : "No verified total");
    state.costCoverage.hidden = !state.hasSnapshot;
    // Keep what the reader set before the rebuild: each card's open state and
    // the control that held focus, so a poll changes neither.
    var costFocus = costFocusTarget(state);
    state.costCards.forEach(function (card) { rememberCostCard(state, card.key, card.element.open === true); });
    // The breakdown keeps the DOM it has.
    //
    // Every card is rebuilt only when what that card shows has changed, so a
    // poll that finds the same cost, the same tokens, the same speed and the
    // same context leaves the cards alone: rebuilding them replaced a few
    // thousand nodes and laid the whole subtree out again, which stalled the
    // renderer on every poll while the numbers stayed exactly the same.
    state.costCards = [];
    var costRoleOn = state.groupRole.checked === true, costAgentOn = state.groupAgent.checked === true;
    // Group by role and Group by agent shape the breakdown as they shape the
    // session list: role first, then agent; either one alone; or one group of
    // every listed session when neither is on. Each group aggregates only its
    // own sessions, so its cost and count stay exact.
    var costAgentDescribe = function (parentKey) {
      return function (child) {
        var kind = canonicalAgentKind(child.agentKind);
        return { key: (parentKey ? parentKey + "/" : "") + "agent:" + kind, kind: "agent", agentKind: kind, label: null };
      };
    };
    var costRoleDescribe = function (child) {
      return { key: "role:" + roleId(child), kind: "role", agentKind: null, label: sessionRole(child) };
    };
    var costAllDescribe = function () {
      return { key: "all", kind: "all", agentKind: null,
        label: selectedModelCount < eligibleModels.size ? "Selected models" : "All sessions" };
    };
    var costGroupNameNode = function (shape) {
      if (shape.kind === "agent") return agentNameNode(shape.agentKind);
      var name = node("span", shape.label);
      name.setAttribute("data-acp-cost-group-name", shape.kind);
      return name;
    };
    var costAggregate = function (sessions, groupOf) {
      var grouped = new Map();
      for (var ci = 0; ci < sessions.length; ci++) {
        var child = sessions[ci];
        var costKey = groupOf(child);
        var group = grouped.get(costKey.key) || { describe: costKey, agentKind: costKey.agentKind, sessions: [],
          known: 0, unknown: 0, usd: 0, highUsd: 0, reportedUsd: 0, estimated: 0, children: 0,
          hasBuckets: false, inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
          cacheReadTokens: 0, cacheWriteTokens: 0, reportedChildren: 0, hasReported: false,
          inputChildren: 0, outputChildren: 0, reasoningChildren: 0, cacheReadChildren: 0, cacheWriteChildren: 0,
          hasInput: false, hasOutput: false, hasReasoning: false,
          hasCacheRead: false, hasCacheWrite: false, shareInputTokens: 0, shareCacheReadTokens: 0, shareCacheWriteTokens: 0,
          shareChildren: 0, hasShare: false,
          speedWeighted: 0, speedRequests: 0, speedEstimated: false, hasLiveTokens: false, hasLiveSpeed: false,
          nonReasoningSpeedWeighted: 0, nonReasoningSpeedRequests: 0,
          requestWeighted: 0, requestRequests: 0, queueWaitWeighted: 0, queueWaitRequests: 0,
          contextLatest: null, contextChildren: 0, timingModelKey: null };
        group.children++;
        var timingModel = costModelIdentity(child);
        var timingModelKey = timingModel.modelId ? timingModel.key : "";
        if (group.timingModelKey === null) group.timingModelKey = timingModelKey;
        else if (group.timingModelKey !== timingModelKey) group.timingModelKey = "";
        // The sessions behind this agent's aggregate. Each one gets its own
        // card, because two sessions of one agent can run different models and
        // pay different prices, and one aggregate cannot say which is which.
        group.sessions.push(child);
        if (overlappingUsage.has(child.childId)) {
          group.unknown++;
          grouped.set(costKey.key, group);
          continue;
        }
        if (typeof child.usageUsd === "number" && isFinite(child.usageUsd) && child.usageUsd >= 0 &&
            (child.usageSource === "provider-reported" || child.usageSource === "estimated")) {
          group.known++;
          if (child.usageSource === "estimated") group.estimated++;
          else group.reportedUsd += child.usageUsd;
          group.usd += child.usageUsd;
          group.highUsd += child.usageUsd;
        } else if (derivedEstimates.has(child.childId)) {
          var childEstimate = derivedEstimates.get(child.childId);
          group.known++; group.estimated++; group.usd += childEstimate.low; group.highUsd += childEstimate.high;
        } else group.unknown++;
        if (displayedTokens(child)) {
          var tokens = displayedTokens(child);
          if (currentUsage(child).tokensLive) group.hasLiveTokens = true;
          // A bucket the agent never reported stays absent. Adding it as zero
          // would claim a measured zero that never happened. Each bucket keeps
          // its own presence flag, so a group never reports a zero for a bucket
          // that none of its children reported. A count that is not a finite
          // non-negative number is not a measurement and is never summed.
          var count = function (value) {
            return typeof value === "number" && isFinite(value) && value >= 0 ? value : null;
          };
          var input = count(tokens.inputTokens);
          var output = count(tokens.outputTokens);
          var reasoning = count(tokens.reasoningTokens);
          var cacheRead = count(tokens.cacheReadTokens);
          var cacheWrite = count(tokens.cacheWriteTokens);
          var reported = count(tokens.agentReportedTokens);
          if (input !== null) { group.inputTokens += input; group.hasBuckets = true; group.hasInput = true; group.inputChildren++; }
          if (output !== null) { group.outputTokens += output; group.hasBuckets = true; group.hasOutput = true; group.outputChildren++; }
          if (reasoning !== null) { group.reasoningTokens += reasoning; group.hasBuckets = true; group.hasReasoning = true; group.reasoningChildren++; }
          if (cacheRead !== null) { group.cacheReadTokens += cacheRead; group.hasBuckets = true; group.hasCacheRead = true; group.cacheReadChildren++; }
          if (cacheWrite !== null) { group.cacheWriteTokens += cacheWrite; group.hasBuckets = true; group.hasCacheWrite = true; group.cacheWriteChildren++; }
          // The cache-read share is only meaningful over a prompt that reports
          // both sides, so it is pooled over those children alone rather than
          // over bucket sums that may come from different children.
          if (input !== null && cacheRead !== null) {
            group.shareInputTokens += input;
            group.shareCacheReadTokens += cacheRead;
            if (cacheWrite !== null) group.shareCacheWriteTokens += cacheWrite;
            group.shareChildren++;
            group.hasShare = true;
          }
          // Agent-reported values can describe different things per session;
          // count reporting children instead of adding incomparable values.
          if (reported !== null) { group.reportedChildren++; group.hasReported = true; }
        }
        // The pooled mean of the group's request rates is exact: every child's
        // mean is weighted by its own request count. The pooled median is not
        // derivable from per-child medians, so the group row reports the mean
        // and the sample size instead of a median nobody measured.
        var speed = displayedSpeed(child);
        if (speed && typeof speed.meanTokensPerSecond === "number" && isFinite(speed.meanTokensPerSecond) &&
            Number.isSafeInteger(speed.requestCount) && speed.requestCount > 0) {
          group.speedWeighted += speed.meanTokensPerSecond * speed.requestCount;
          group.speedRequests += speed.requestCount;
          // The non-reasoning rate is pooled over the children whose route
          // states how its reasoning count relates to its output count.
          if (typeof speed.meanNonReasoningTokensPerSecond === "number" && isFinite(speed.meanNonReasoningTokensPerSecond) &&
              Number.isSafeInteger(speed.nonReasoningRequestCount) && speed.nonReasoningRequestCount > 0) {
            group.nonReasoningSpeedWeighted += speed.meanNonReasoningTokensPerSecond * speed.nonReasoningRequestCount;
            group.nonReasoningSpeedRequests += speed.nonReasoningRequestCount;
          }
          if (currentUsage(child).speedLive) group.hasLiveSpeed = true;
          if (isEstimatedSpeedMethod(speed.method)) group.speedEstimated = true;
        }
        // The request durations this child completed. The pooled mean is exact:
        // every child's own mean is weighted by its own request count, so the
        // group mean is the mean over every request the agent ran, not the mean
        // of per-child means.
        var request = child.requestTiming;
        if (request && typeof request.meanTotalMs === "number" && isFinite(request.meanTotalMs) &&
            Number.isSafeInteger(request.requestCount) && request.requestCount > 0) {
          group.requestWeighted += request.meanTotalMs * request.requestCount;
          group.requestRequests += request.requestCount;
          // The host's own wait is pooled over the requests that carry the
          // split, so it is never divided by a request that could not be split.
          if (typeof request.meanQueueWaitMs === "number" && isFinite(request.meanQueueWaitMs) &&
              Number.isSafeInteger(request.queueWaitCount) && request.queueWaitCount > 0) {
            group.queueWaitWeighted += request.meanQueueWaitMs * request.queueWaitCount;
            group.queueWaitRequests += request.queueWaitCount;
          }
        }
        grouped.set(costKey.key, group);
      }
      // Aggregate context is only a single-session fact. A rendered aggregate
      // with more than one session must neither pool nor calculate it; every
      // included session card keeps its own context evidence instead.
      grouped.forEach(function (group) {
        if (group.sessions.length !== 1) return;
        var child = group.sessions[0];
        var card = state.cards && state.cards.get(child.childId);
        var context = currentSessionContext(child, card);
        var contextParts = contextWindowParts(context);
        if (contextParts === null) return;
        group.contextChildren = 1;
        var observed = typeof context.observedAt === "string" ? Date.parse(context.observedAt) : NaN;
        group.contextLatest = { observed: isFinite(observed) ? observed : -Infinity, parts: contextParts };
      });
      return grouped;
    };
    // The pooled row of an aggregate card: the measurements over its
    // sessions. The row is filled in place, so an aggregate that did not
    // change keeps the DOM it has.
    var costAggregateRow = function (group, costRow) {
      // The row is filled again from scratch, so the fields of the previous
      // aggregate do not stay behind and shift the layout slots.
      costRow.replaceChildren();
      // One-session aggregates keep the full cumulative grid. With more than
      // one session the context aggregate is absent, and known cost plus
      // reporting coverage move together into their own column instead of
      // sharing the agents/models column.
      var singleSession = group.sessions.length === 1;
      var showTiming = Boolean(group.timingModelKey);
      var identityField = group.describe.kind === "role" ? infoField("Role", group.describe.label)
        : group.describe.kind === "agent" ? infoField("Agent", "") : null;
      if (group.describe.kind === "agent") identityField.children[1].appendChild(agentNameNode(group.agentKind));
      var costField = infoField(group.estimated ? "Cost incl. estimates" : "Known cost", aggregateCostText(group));
      if (group.known) costField.children[1].setAttribute("data-acp-known-cost-value", "");
      // The most recent context evidence, with its source and coverage. It is
      // a single-session fact; multi-session groups never render this column.
      var contextField = singleSession ? infoField("Context", (function () {
        if (group.contextLatest === null) return "Not reported";
        var latest = group.contextLatest.parts;
        var aggLatest = latest ? Object.assign({}, latest, { occupancyPct: null, occupancyEstimated: false, share: null }) : null;
        var groups = contextWindowGroups(aggLatest);
        groups.push([{ text: group.contextChildren + " of " + group.children + " sessions with context data", color: null }]);
        return groupedNode(groups, "Not reported");
      })()) : null;
      costRow.append(...[identityField].filter(Boolean),
        infoField("Agents and models", costSummaryModels(group.sessions)), costField,
        infoField("Coverage", (group.known - group.estimated) + " reported · " +
          (group.estimated ? group.estimated + " estimated · " : "") + group.unknown + " not reported"),
        infoField(group.hasLiveTokens ? "Tokens (live)" : "Tokens", group.hasBuckets
          ? tokenUsageNode({
            inputTokens: group.hasInput ? group.inputTokens : null,
            outputTokens: group.hasOutput ? group.outputTokens : null,
            reasoningTokens: group.hasReasoning ? group.reasoningTokens : null,
            cacheReadTokens: group.hasCacheRead ? group.cacheReadTokens : null,
            cacheWriteTokens: group.hasCacheWrite ? group.cacheWriteTokens : null,
            // `null` suppresses the share when no child reported both sides;
            // `undefined` would fall back to the disjoint bucket sums.
            shareInputTokens: group.hasShare ? group.shareInputTokens : null,
            shareCacheReadTokens: group.hasShare ? group.shareCacheReadTokens : null,
            shareCacheWriteTokens: group.hasShare ? group.shareCacheWriteTokens : null,
            agentReportedTokens: null
          },
            // The prompt total is exact only when the three prompt buckets
            // cover the same children. Otherwise the sum would mix sets, and
            // the coverage column says which children reported what. The
            // session card shows the same total for a single session.
            group.hasInput && group.hasCacheRead && group.hasCacheWrite &&
            group.inputChildren === group.cacheReadChildren &&
            group.inputChildren === group.cacheWriteChildren)
          : group.hasReported ? group.reportedChildren + " children reported usage" : "Not reported"),
        // Each sum may cover a different set of children. Report coverage
        // for each displayed bucket instead of conflating those sets.
        (function () {
          var coverage = [], total = group.children;
          if (group.hasInput) coverage.push(["Input", group.inputChildren]);
          if (group.hasOutput) coverage.push(["Output", group.outputChildren]);
          if (group.hasReasoning) coverage.push(["Reasoning", group.reasoningChildren]);
          if (group.hasCacheRead) coverage.push(["Cache read", group.cacheReadChildren]);
          if (group.hasShare && group.shareInputTokens + group.shareCacheReadTokens > 0)
            coverage.push(["Cache share", group.shareChildren, "paired"]);
          if (group.hasCacheWrite && (group.cacheWriteTokens > 0 ||
              !(group.hasInput || group.hasOutput || group.hasReasoning || group.hasCacheRead)))
            coverage.push(["Cache write", group.cacheWriteChildren]);
          if (!group.hasBuckets && group.hasReported) coverage.push(["Reported", group.reportedChildren]);
          var values = node("span", coverage.length ? "" : "Not reported");
          values.setAttribute("data-acp-coverage-values", "");
          if (coverage.length) values.setAttribute("role", "list");
          coverage.forEach(function ([label, count, qualifier]) {
            var item = node("span");
            item.setAttribute("role", "listitem");
            var name = node("span", label + " ");
            name.setAttribute("data-acp-coverage-label", "");
            item.appendChild(name);
            var value = node("span");
            var countText = node("strong", count + "/" + total);
            countText.setAttribute("data-acp-coverage-count", "");
            value.appendChild(countText);
            if (qualifier) {
              var note = node("span", " " + qualifier);
              note.setAttribute("data-acp-coverage-qualifier", "");
              value.appendChild(note);
            }
            item.appendChild(value);
            values.appendChild(item);
          });
          var field = infoField("Token coverage", values);
          field.children[0].textContent = "Token coverage · sessions";
          field.title = "Number of displayed sessions reporting each token metric. Paired requires both input and cache values.";
          return field;
        })(),
        ...(showTiming ? [infoField(group.hasLiveSpeed ? "Speed (incl. reasoning) (Live)" : (group.speedEstimated ? "Speed (incl. reasoning) (estimated)" : "Speed (incl. reasoning)"), (function () {
          var pooled = group.speedRequests > 0
            ? formatSpeed(group.speedWeighted / group.speedRequests) : null;
          if (pooled === null) return "Not reported";
          // A combined card has a pooled average; it cannot infer a median
          // from the session summaries.
          var groups = [[{ text: "Average " + pooled, color: SPEED_COLOR }]];
          groups.push([{ text: String(group.speedRequests), color: SPEED_COLOR },
            { text: group.speedRequests === 1 ? " measurement" : " measurements", color: null }]);
          return groupedNode(groups, "Not reported");
        })()),
        // The time this agent's requests took, from the prompt the host sent
        // to the reply the agent returned. It is measured by the host for
        // every route, so it exists even where a broker measures no rate.
        infoField("Request time", (function () {
          if (group.requestRequests <= 0) return "Not reported";
          var groups = [[{ text: "mean " + formatDuration(group.requestWeighted / group.requestRequests), color: tokenMetricColors().requestTime }]];
          if (group.queueWaitRequests > 0) {
            groups.push([{ text: "mean host wait " + formatDuration(group.queueWaitWeighted / group.queueWaitRequests), color: null }]);
          }
          groups.push([{ text: group.requestRequests + (group.requestRequests === 1 ? " request" : " requests"), color: null }]);
          return groupedNode(groups, "Not reported");
        })())] : []),
        ...(contextField ? [contextField] : []));
      // Each measurement names its layout slot, and the row lists them in
      // reading order. The stylesheet places fields by these names, so a
      // field's position never depends on where it happens to be appended.
      var metricKeys = ["identity", "models", "cost", "coverage", "tokens", "token-coverage"];
      if (showTiming) metricKeys.push("speed", "request-time");
      if (singleSession) metricKeys.push("context");
      var metricFields = Array.from(costRow.children);
      if (!identityField) metricKeys = metricKeys.slice(1);
      metricFields.forEach(function (field, index) { field.setAttribute("data-acp-cost-metric", metricKeys[index]); });
      var fields = new Map(metricFields.map(function (field) {
        return [field.getAttribute("data-acp-cost-metric"), field];
      }));
      var panels = Object.entries(singleSession ? {
        cost: ["models", "cost", "coverage"], tokens: ["tokens", "token-coverage"],
        ...(showTiming ? { speed: ["speed", "request-time"] } : {}), context: ["context"]
      } : {
        models: ["models"], tokens: ["tokens", "token-coverage"],
        ...(showTiming ? { speed: ["speed", "request-time"] } : {}), cost: ["cost", "coverage"]
      }).map(function ([name, keys]) {
          var panel = node("div");
          panel.setAttribute("data-acp-cost-metric-panel", name);
          panel.append(...keys.map(function (key) { return fields.get(key); }));
          return panel;
        });
      costRow.replaceChildren(...(identityField ? [identityField] : []), ...panels);
      return costRow;
    };
    // The fingerprint of one aggregate: the pooled numbers it shows. The
    // sessions behind it are not named here, because the cards beneath the
    // aggregate carry their own fingerprints.
    var costGroupSignature = function (group) {
      var pooled = {};
      Object.keys(group).forEach(function (key) {
        if (key === "sessions") return;
        pooled[key] = group[key];
      });
      return stableText(pooled);
    };
    // The fingerprint of a set of aggregates, used by the Models panel.
    var costAggregateSignature = function (grouped) {
      var parts = [];
      grouped.forEach(function (group, key) {
        parts.push(key + "=" + costGroupSignature(group));
      });
      return parts.join("|");
    };
    // One aggregate card: the pooled numbers over its sessions, and the
    // sessions (or the nested agent groups) beneath it.
    //
    // The card keeps its DOM while neither the aggregate nor the sessions
    // beneath it changed. A session that kept its card is not moved, so a
    // poll that changed one session leaves the others untouched.
    var costGroupCard = function (group, children, hidden) {
      var card = costCardFor(state, group.describe.kind, group.describe.key);
      card.group = group;
      if (!card.element) {
        // The card is made once: its summary, the pooled row, and the items
        // container that holds the sessions beneath it.
        costCardElement(state, card);
        card.costRow = node("div");
        card.costRow.setAttribute("data-acp-cost-row", "");
        card.groupItems = node("div");
        card.groupItems.setAttribute("data-acp-cost-group-items", "");
        // The control that asks for the sessions of the group that are not
        // built yet. It is kept with the card, so the reader's choice does
        // not rebuild the group around it.
        card.moreRow = node("div");
        card.moreRow.setAttribute("data-acp-cost-more-row", "");
        card.moreButton = node("button");
        card.moreButton.type = "button";
        card.moreButton.setAttribute("data-acp-cost-more", "");
        card.moreRow.appendChild(card.moreButton);
        card.moreButton.addEventListener("click", function () {
          rememberCostGroupExpanded(state, card.key, !costGroupExpanded(state, card.key));
          renderPage(state);
        });
        card.grid = card.costRow;
        costCardApplyBody(card, [card.costRow, card.groupItems, card.moreRow]);
      }
      var aggregateSignature = costGroupSignature(group);
      if (card.aggregateSignature !== aggregateSignature) {
        card.aggregateSignature = aggregateSignature;
        costCardApplySummary(card, costAggregateHeader(group, costGroupNameNode(group.describe)));
        costAggregateRow(group, card.costRow);
      }
      var childSignature = children.map(function (child) { return child.key + "=" + child.signature; }).join(",");
      if (card.childSignature !== childSignature) {
        card.childSignature = childSignature;
        reconcileChildren(card.groupItems, children.map(function (child) { return child.element; }));
      }
      // The control names what is left of the group. It is only touched when
      // the label changes, so a poll that changed nothing leaves it alone.
      var moreLabel = hidden > 0 ? "Show " + hidden + " more sessions"
        : costGroupExpanded(state, card.key) && group.sessions.length > COST_SESSION_PAGE_SIZE
          ? "Show fewer sessions" : "";
      if (card.moreLabel !== moreLabel) {
        card.moreLabel = moreLabel;
        card.moreButton.textContent = moreLabel;
        card.moreRow.hidden = !moreLabel;
      }
      state.costCards.push(card);
      return card;
    };
    // The cards of one level of the breakdown.
    var renderCostGroups = function (grouped, nestAgents) {
      var cards = [];
      for (var pair of grouped) {
        var group = pair[1];
        // Nested agent aggregates only add information when the role holds
        // more than one session; a singleton role keeps its own aggregate
        // above the session card instead of duplicating it.
        var nestedGroups = nestAgents && group.describe.kind === "role" && group.sessions.length > 1
          ? costAggregate(group.sessions, costAgentDescribe(group.describe.key)) : null;
        var children = [];
        var hidden = 0;
        if (nestedGroups) {
          children = renderCostGroups(nestedGroups, false);
        } else {
          // Only the first sessions of a group are built. The rest wait
          // behind the group's "show more" control, so a conversation with
          // hundreds of sessions does not build hundreds of session cards.
          var shown = costGroupExpanded(state, group.describe.key)
            ? group.sessions : group.sessions.slice(0, COST_SESSION_PAGE_SIZE);
          hidden = group.sessions.length - shown.length;
          children = shown.map(function (child) { return costSessionCard(state, child); });
        }
        cards.push(costGroupCard(group, children, hidden));
      }
      return cards;
    };
    // The breakdown is only built while it is open.
    //
    // A collapsed breakdown is a few thousand nodes that nobody can see, and
    // a poll that rebuilt them spent its time on a panel that is closed. The
    // Models panel and the cards are rendered when the breakdown is opened,
    // and the open state of every card is remembered across polls, so the
    // reader finds the breakdown exactly as they left it.
    if (state.costDetails.open) {
      var eligibleModels = new Map();
      var selectedCostSessions = scoped.filter(function (child) {
        var model = costModelIdentity(child);
        eligibleModels.set(model.key, model);
        return !state.costStore.excludedModels.has(model.key);
      });
      var selectedModelCount = Array.from(eligibleModels.keys()).filter(function (key) {
        return !state.costStore.excludedModels.has(key);
      }).length;
      // The Models panel is rebuilt only when what it shows has changed.
      var costModelAggregates = state.costModels.open ? costAggregate(scoped, costModelIdentity) : null;
      var costModelsSignature = [
        state.costModels.open ? "open" : "closed",
        Array.from(state.costStore.excludedModels).sort().join(","),
        Array.from(eligibleModels.keys()).sort().join(","),
        costModelAggregates ? costAggregateSignature(costModelAggregates) : ""
      ].join("|");
      if (costModelsSignature !== state.costModelsSignature) {
        state.costModelsSignature = costModelsSignature;
        renderCostModels(state, eligibleModels, costModelAggregates, selectedModelCount);
      }
      // The cards of the breakdown. Each one keeps the DOM it already has
      // when what it shows has not changed, so the breakdown is not rebuilt
      // around it on every poll.
      var costCards = renderCostGroups(costAggregate(selectedCostSessions, costRoleOn ? costRoleDescribe : costAgentOn ? costAgentDescribe("") : costAllDescribe),
        costRoleOn && costAgentOn);
      var costElements = costCards.map(function (card) { return card.element; });
      if (eligibleModels.size > 0 && selectedModelCount === 0) {
        if (!state.costNoModelNote) state.costNoModelNote = node("p", "Select a model to show its session costs.");
        costElements.push(state.costNoModelNote);
      }
      reconcileChildren(state.agentCostLines, costElements);
      costRestoreFocus(state, costFocus);
      updateCostBreakdownToolbar(state);
    }
    // Summarize the same filtered rows as Sessions, before pagination.
    var activityBridge = bridge();
    var acpOff = activityBridge && !taskAcpOn(state.taskId);
    var failedTurnCount = 0;
    var failedTurns = new Map();
    var cancelledCount = 0;
    var closed = 0;
    if (state.hasSnapshot) valid.forEach(function (item) {
      if (retainedFailedTurn(item)) {
        if (!failedTurns.has(item.childId)) failedTurnCount++;
        failedTurns.set(item.childId, item);
      }
      else if (item.status === "cancelled") cancelledCount++;
      else if (closedOrUnavailableSession(item, state)) closed++;
    });
    updateMiniFailedTurns(state, Array.from(failedTurns.values()));
    // The counts come from the same open rows the expansion shows, so the
    // header and the expansion can never disagree.
    var activeRows = Number.isSafeInteger(state.miniActiveCount) ? state.miniActiveCount : 0;
    var waitingRows = Number.isSafeInteger(state.miniWaitingCount) ? state.miniWaitingCount : 0;
    var summaryBadges = [
      acpOff && ["problem", "ACP off"],
      // The collapsed row stays compact: counts only. A role, a model or a
      // session line belongs in the expansion, not in the header. The counts
      // come from the same open rows the expansion shows.
      activeRows > 0 && ["open", activeRows + " active"],
      waitingRows > 0 && ["waiting", waitingRows + " waiting for follow-up"],
      activityFreshness === "last-known" && (activeRows > 0 || waitingRows > 0) && ["problem", "Last known"],
      failedTurnCount > 0 && ["problem", failedTurnCount + (failedTurnCount === 1 ? " failed turn" : " failed turns")],

      cancelledCount > 0 && ["problem", cancelledCount + " cancelled"],
      closed > 0 && ["problem", closed + " closed"]
      // Pricing is not part of this header, visually or in its accessible
      // name. The cost breakdown below keeps the detailed accounting.
    ].filter(Boolean);
    var summarySignature = JSON.stringify(summaryBadges);
    if (state.summarySignature !== summarySignature) {
      var title = node("span", "ACP activity");
      title.setAttribute("data-acp-summary-kind", "title");
      state.summary.replaceChildren(title);
      var lower = node("span");
      lower.setAttribute("data-acp-summary-lower", "");
      if (summaryBadges.length) {
        var row = node("span");
        row.setAttribute("data-acp-summary-row", "counts");
        summaryBadges.forEach(function (badge) {
          var token = node("span", badge[1]);
          token.setAttribute("data-acp-summary-kind", badge[0]);
          row.appendChild(token);
        });
        lower.appendChild(row);
      }
      state.summary.setAttribute("aria-label", ["ACP activity"].concat(summaryBadges.map(function (badge) {
        return badge[1];
      })).join(", "));
      // The Workbench tab owns the full canvas for this activity, so the inline
      // row offers a way across.
      var workbenchHelper = globalThis.__codexLinuxAcpWorkbenchV1;
      if (!state.inWorkbench && workbenchHelper && typeof workbenchHelper.action === "function") {
        var summaryAction = node("span");
        summaryAction.setAttribute("data-acp-summary-action", "");
        var summaryActionNode = workbenchHelper.action("activity", state.taskId);
        if (summaryActionNode) {
          summaryActionNode.style.columnGap = "0";
          summaryAction.appendChild(summaryActionNode);
          lower.appendChild(summaryAction);
        }
      }
      if (lower.childElementCount) state.summary.appendChild(lower);
      state.summarySignature = summarySignature;
    }
    renderResumeSessions(state, lastTurnId, resumeRecentTurnId, resumeRecentTurnDistance, turnId, resumeRetainedInfo);
    updateActivityToolbar(state);
  }
  // Inline and Workbench share list evidence, never cards, drafts, grants or
  // action readiness. Keep the original observation time across remounts.
  var recentLists = new Map();
  var listSequence = 0;
  function rememberActivityList(state, host, sequence) {
    var previous = recentLists.get(state.taskId);
    if (previous && previous.sequence > sequence) return;
    recentLists.delete(state.taskId);
    if (!state.storedOnly && taskAcpOn(state.taskId)) {
      recentLists.set(state.taskId, { host: host, sequence: sequence, at: state.snapshotAt,
        children: state.children.slice() });
      while (recentLists.size > 8) recentLists.delete(recentLists.keys().next().value);
    }
  }
  function restoreActivityList(state) {
    var saved = recentLists.get(state.taskId);
    // The list can outlast its live counts, just as on a panel left open.
    // activityDisplayFreshness expires those independently using saved.at.
    if (!saved || saved.host !== bridge() || !taskAcpOn(state.taskId) ||
        state.hasSnapshot && saved.at <= state.snapshotAt) return;
    state.children = saved.children.filter(function (item) { return validChild(item, state.taskId); });
    state.snapshotAt = saved.at;
    state.hasSnapshot = true;
    state.snapshotFailed = true;
    state.snapshotRestored = true;
  }
  function noteSnapshotFailure(state, detail, code) {
    state.snapshotFailed = true;
    state.snapshotFailureEpoch = (state.snapshotFailureEpoch || 0) + 1;
    state.snapshotError = String(detail || "host did not confirm").slice(0, 512);
    state.snapshotBusy = code === "STORE_BUSY" || (!code && /(?:^|:\s*)Journal lock wait expired[.!]?$/i.test(state.snapshotError));
    if (state.snapshotBusy) restoreActivityList(state);
    else {
      recentLists.delete(state.taskId);
      state.snapshotHardFailureEpoch = (state.snapshotHardFailureEpoch || 0) + 1;
    }
    state.snapshotRestored = false;
    state.snapshotFailures = Math.min((state.snapshotFailures || 0) + 1, 6);
    // A queued poll can miss the short journal deadline during a send.
    // Keep trying at the working-session cadence instead of backing off to a minute.
    state.snapshotRetryAt = Date.now() + (state.snapshotBusy ? POLL_INTERVAL_MS :
      Math.min(60000, 3000 * Math.pow(2, state.snapshotFailures)));
    if (state.resumeGeneration) {
      state.resumeGeneration += 1;
      state.resumeSelection.clear();
      state.resumeCheckComplete = false;
      state.resumeCheckError = null;
    }
  }
  // A refresh that failed keeps the last known list on screen. Once a list has
  // been shown, ask the host once for the stored-only list of this task. The
  // host reads it through the store's own bounded lock wait, so one failed
  // refresh adds at most one bounded read. Only children that bind to this task
  // and are not already listed are added, as saved entries with no live status.
  function requestStoredFallback(state, taskId) {
    var host = bridge();
    if (!host || !taskAcpOn(state.taskId) || typeof host.list !== "function" ||
        !state.hasSnapshot || state.storedOnly || state.storedFallbackPending) return;
    var snapshotAt = state.snapshotAt, acpEpoch = state.acpEpoch;
    state.storedFallbackPending = true;
    Promise.resolve().then(function () {
      return host.list({ conversationId: taskId, storedFallback: true, ...(validResumeTurnId(state.turnId) ? { sourceTurnId: validResumeTurnId(state.turnId) } : {}) });
    }).then(function (result) {
      state.storedFallbackPending = false;
      // Apply only while the same failure still stands: a fresh success, a
      // different task or a closed panel makes the saved list stale.
      if (!active(state) || state.acpEpoch !== acpEpoch || !state.snapshotFailed ||
          state.snapshotAt !== snapshotAt || state.taskId !== taskId) return;
      if (!mergeStoredFallback(state, taskId, result)) return;
      // A reveal waiting on this list completes when its saved child has arrived.
      var reveal = state.pendingReveal;
      if (reveal && reveal.detail && reveal.detail.childId && reveal.turnId === state.turnId &&
          state.children.some(function (item) { return item.childId === reveal.detail.childId; })) {
        state.pendingReveal = null;
        revealChild(state, reveal.detail, true, { resume: reveal.resume === true });
        return;
      }
      renderPage(state);
    }, function () {
      state.storedFallbackPending = false;
    });
  }
  function mergeStoredFallback(state, taskId, result) {
    if (!result || result.storedOnly !== true || !Array.isArray(result.children)) return false;
    var current = Array.isArray(state.children) ? state.children : [];
    var known = new Set(current.map(function (item) { return item.childId; }));
    var added = [];
    result.children.forEach(function (item) {
      if (!validChild(item, taskId) || known.has(item.childId)) return;
      known.add(item.childId);
      added.push(Object.assign({}, item, { savedFallback: true }));
    });
    if (!added.length) return false;
    state.children = current.concat(added);
    return true;
  }
  // Both surfaces hear the same child events. Share only requests started
  // within the debounce window so an event never joins a pre-event read.
  var automaticLists = new Map();
  var ACTIVITY_DEBOUNCE_MS = 250;
  function scheduleActivityRefresh(state) {
    if (!active(state) || state.loading || state.activityRefreshTimer != null ||
        document.visibilityState !== "visible" || !(state.activityRefreshPending || state.snapshotBusy)) return;
    if (!isSurfaceVisible(state.root)) {
      state.wasHidden = true;
      return;
    }
    var delay = Math.max(ACTIVITY_DEBOUNCE_MS, (state.snapshotRetryAt || 0) - Date.now());
    state.activityRefreshTimer = setTimeout(function () {
      state.activityRefreshTimer = null;
      if (!active(state) || state.loading || document.visibilityState !== "visible") return;
      if (!isSurfaceVisible(state.root)) {
        state.wasHidden = true;
        state.activityRefreshPending = true;
        return;
      }
      if (Date.now() < (state.snapshotRetryAt || 0)) { scheduleActivityRefresh(state); return; }
      load(state, false, { quiet: true, automatic: true });
    }, delay);
  }
  function load(state, forceDetails, options) {
    if (forceDetails) state.refreshDetails = true;
    if (!active(state)) return Promise.resolve();
    if (state.loading) {
      if (!options?.quiet) state.reloadAfterLoad = true;
      return state.loadPromise || Promise.resolve();
    }
    var host = bridge();
    setFlag(state.refresh, "disabled", false);
    if (!host || typeof host.list !== "function") {
      noteSnapshotFailure(state);
      renderPage(state);
      if (!state.hasSnapshot) setActivityStatus(state, "ACP activity unavailable: host list is not connected.", "error");
      state.status.hidden = false;
      return Promise.resolve();
    }
    // A panel hears picker changes only while mounted, so its first load reads
    // the preferences again instead of trusting an earlier panel's copy.
    var rereadModelWait = !!forceDetails || !state.hasSnapshot;
    if (rereadModelWait || !modelWaitState.loaded || modelWaitState.error || modelWaitState.host !== host) loadModelWaitPreferences(rereadModelWait);
    state.activityRefreshPending = false;
    if (state.activityRefreshTimer != null) clearTimeout(state.activityRefreshTimer);
    state.activityRefreshTimer = null;
    state.loading = true;
    // A timer poll leaves Refresh alone: toggling it twice per poll lays out the
    // whole chat document twice. A click meanwhile queues a reload above.
    if (!(options?.quiet && options.automatic)) state.refresh.disabled = true;
    var enabledAtStart = taskAcpOn(state.taskId);
    var acpEpochAtStart = state.acpEpoch;
    var revealAtStart = state.pendingReveal;
    var verified = false, skipped = false, sequence;
    var taskAtStart = state.taskId;
    var loadPromise = Promise.resolve().then(function () {
      if (options?.canDispatch && !options.canDispatch()) { skipped = true; return; }
      // The host records what the previous poll cost this panel, so the
      // panel's own share of a poll is visible without opening DevTools.
      var report = state.panelTiming;
      var listStartedAt = Date.now();
      var sourceTurnId = validResumeTurnId(state.turnId);
      var key = options?.automatic && JSON.stringify([taskAtStart, sourceTurnId, enabledAtStart, acpEpochAtStart]);
      var shared = key && automaticLists.get(key);
      if (!shared || shared.host !== host || listStartedAt - shared.started >= ACTIVITY_DEBOUNCE_MS) {
        var request = { conversationId: taskAtStart, ...(sourceTurnId ? { sourceTurnId: sourceTurnId } : {}),
          ...(report ? { panelTiming: report } : {}) };
        shared = { host: host, started: listStartedAt, sequence: ++listSequence, reply: Promise.resolve(host.list(request)) };
        if (key) {
          automaticLists.set(key, shared);
          var release = function () { if (automaticLists.get(key) === shared) automaticLists.delete(key); };
          shared.reply.then(release, release);
        }
      }
      sequence = shared.sequence;
      return shared.reply.then(function (result) {
        state.panelListMs = Date.now() - listStartedAt;
        return result;
      });
    }).then(function (result) {
      if (skipped || !active(state)) return;
      if (acpEpochAtStart !== state.acpEpoch || enabledAtStart !== taskAcpOn(state.taskId)) { state.reloadAfterLoad = true; return; }
      if (!result || result.ok === false || result.error || !Array.isArray(result.children)) {
        var listError = result && typeof result.error === "string" && result.error || "host returned no verified list";
        noteSnapshotFailure(state, listError, result && result.code);
        renderPage(state);
        if (!state.hasSnapshot && !state.snapshotBusy) setActivityStatus(state, "ACP activity unavailable: " + state.snapshotError + ".", "error");
        state.status.hidden = false;
        if (state.hasSnapshot && !state.snapshotBusy) requestStoredFallback(state, taskAtStart);
        return;
      }
      state.storedOnly = result.storedOnly === true;
      state.children = result.children.filter(function (item) { return validChild(item, state.taskId); });
      var currentBranchIds = state.children
        .filter(function (item) { return item.targetMode === "current-branch"; })
        .map(function (item) { return item.childId; }).sort().join(",");
      if (currentBranchIds) {
        var grantFresh = options?.automatic === true && !panelBusy(state) &&
          state.grantEpoch === state.acpEpoch && state.grantChildrenKey === currentBranchIds &&
          state.grantAt && Date.now() - state.grantAt < 60000;
        if (!grantFresh) {
          state.grantEpoch = state.acpEpoch;
          state.grantChildrenKey = currentBranchIds;
          refreshGrantAgents(state);
        }
      }
      state.snapshotAt = Date.now();
      state.snapshotFailed = false;
      state.snapshotRestored = false;
      rememberActivityList(state, host, sequence);
      state.snapshotError = null;
      state.snapshotBusy = false;
      state.snapshotFailures = 0;
      state.snapshotRetryAt = 0;
      state.hasSnapshot = true;
      verified = true;
      // Task-scoped identity only. Native tool activity may retain a child ID
      // without its result payload, while this host list still knows the agent.
      // The title and role are the same ones this panel shows on the card, so a
      // chat tool row can name the session without re-deriving it from a prompt.
      var identities = new Map();
      state.children.forEach(function (item) {
        var identityRole = roleId(item);
        identities.set(item.childId, {
          agentKind: item.agentKind,
          label: item.label || null,
          title: visibleSessionPurpose(item.currentPurpose) || visibleSessionPurpose(item.label) || null,
          role: roleNames[identityRole] ? identityRole : null,
        });
      });
      var identityCache = globalThis.__codexLinuxAcpChildIdentity;
      if (!(identityCache instanceof Map)) identityCache = globalThis.__codexLinuxAcpChildIdentity = new Map();
      identityCache.set(state.taskId, identities);
      while (identityCache.size > 16) identityCache.delete(identityCache.keys().next().value);
      state.costSummary = result.costSummary || null;
      var refreshDetails = state.refreshDetails;
      state.refreshDetails = false;
      var renderStartedAt = Date.now();
      renderPage(state, refreshDetails, true, options);
      readDeferredCards(state);
      // Report the cost of this poll with the next one: how long the host
      // took, how long the render took, and how many cards were rebuilt.
      state.panelTiming = { renderMs: Date.now() - renderStartedAt,
        listMs: Number.isFinite(state.panelListMs) ? state.panelListMs : 0,
        cards: state.renderedCards || 0, rebuilt: state.rebuiltCards || 0 };
      loadTurnHistory(state, false, state.activityTurnHistory);
    }, function (error) {
      if (active(state)) {
        if (acpEpochAtStart !== state.acpEpoch) { state.reloadAfterLoad = true; return; }
        noteSnapshotFailure(state, error && error.message, error && error.code);
        renderPage(state);
        if (!state.hasSnapshot && !state.snapshotBusy) setActivityStatus(state, "ACP activity refresh failed: " +
          (error && error.message ? error.message : "host did not confirm"), "error");
        state.status.hidden = false;
        if (state.hasSnapshot && !state.snapshotBusy) requestStoredFallback(state, taskAtStart);
      }
    }).finally(function () {
      state.loading = false;
      setFlag(state.refresh, "disabled", false);
      if (state.loadPromise === loadPromise) state.loadPromise = null;
      if (state.reloadAfterLoad) { state.reloadAfterLoad = false; return load(state, false, { quiet: true }); }
      scheduleActivityRefresh(state);
      var reveal = state.pendingReveal;
      if (!reveal) return;
      if (!active(state) || reveal.turnId !== state.turnId) { state.pendingReveal = null; return; }
      // An older in-flight snapshot cannot satisfy a click that happened later.
      if (reveal !== revealAtStart) return load(state);
      // A failed refresh cannot answer the request. It stays pending for the next verified list, or for the saved fallback that finds this child.
      if (!verified) return;
      state.pendingReveal = null;
      revealChild(state, reveal.detail, true, { resume: reveal.resume === true });
    });
    state.loadPromise = loadPromise;
    return loadPromise;
  }
  function revealChild(state, detail, refreshed, options) {
    var index = detail.childId ? state.children.findIndex(function (item) { return item.childId === detail.childId; }) : 0;
    if (index < 0) {
      if (refreshed && options?.resume === true) {
        state.nativeStatus.textContent = "This session could not be opened in Activity, so it was not resumed.";
      }
      if (refreshed) { state.status.hidden = false; setActivityStatus(state, "Session is not in the refreshed ACP activity snapshot.", null); return; }
      state.pendingReveal = { detail: detail, turnId: state.turnId, resume: options?.resume === true };
      load(state);
      return;
    }
    // The page that shows this session is resolved inside renderPage, after
    // the list is sorted and filtered. Guessing here would land on the wrong
    // page and leave the requested session hidden.
    state.revealExceptionId = null;
    state.revealTargetId = detail.childId || null;
    state.page = 0;
    state.details.open = true;
    // The details live behind the second accordion, so it opens as well.
    if (state.moreDetails) state.moreDetails.open = true;
    if (state.sessionsSection) state.sessionsSection.open = true;
    renderPage(state);
    var card = detail.childId && state.cards.get(detail.childId);
    if (card) {
      for (var group = card.element.parentNode; group && group !== state.cardsNode; group = group.parentNode) {
        if (group.getAttribute && group.getAttribute("data-acp-session-group") !== null) {
          group.open = true;
          state.activityGroupOpen.set(group.getAttribute("data-acp-session-group"), true);
        }
      }
      card.element.open = true;
      card.heading.tabIndex = 0;
      card.heading.focus({ preventScroll: true });
      readOpenedCard(state, card);
    }
    var target = card && card.element.isConnected ? card.element : state.details;
    if (target.scrollIntoView) target.scrollIntoView({ block: "nearest" });
    if (card && options?.resume === true) resumeChild(state, card);
  }
  // A model name in a compact role row opens that one session in the Workbench
  // Activity tab. The request is held per chat, in this renderer only, so a
  // later click replaces an earlier one and another chat's tab never claims it.
  // It is never written to shared storage: the Workbench tab may live in another
  // window, and a session identifier has no place in storage a second window reads.
  // A tab in this renderer reveals it at once through the event below, or claims
  // it when it mounts within a short grace after the click. When no tab here took
  // it, the card offers an explicit "show it here" action instead, which works for
  // a longer while and then goes away. Nothing here writes a session id to the page
  // or a log.
  var WORKBENCH_CLAIM_GRACE_MS = 5000;
  var WORKBENCH_NOTICE_MS = 30000;
  var workbenchReveals = new Map();
  var workbenchRevealSerial = 0;
  // A request nobody claimed is dropped once its notice has expired, and any
  // other chat's expired request goes with it, so the map never accumulates.
  function pruneWorkbenchReveals() {
    var now = Date.now();
    workbenchReveals.forEach(function (pending, key) {
      if (now - pending.at > WORKBENCH_NOTICE_MS) {
        workbenchReveals.delete(key);
        if (pending.release) pending.release();
      }
    });
  }
  var miniOpenChildren = new WeakMap();
  function focusedMiniChild(host) {
    var focused = document.activeElement;
    if (!focused || typeof host.contains !== "function" || !host.contains(focused)) return null;
    return miniOpenChildren.get(focused) || null;
  }
  // A card header is a native summary, so it takes keyboard focus too. The focused one is
  // remembered by its card key ("role:<id>" or "failed"), and the failed card's own
  // "more failed" summary by the same key with more set. Nothing but the key is kept.
  function focusedMiniHead(host) {
    var focused = document.activeElement;
    if (!focused || typeof host.contains !== "function" || !host.contains(focused)) return null;
    if (String(focused.tagName).toLowerCase() !== "summary") return null;
    var owner = focused.parentNode;
    if (!owner || typeof owner.getAttribute !== "function") return null;
    var key = owner.getAttribute("data-acp-mini-card");
    if (typeof key === "string" && key) return focused.hasAttribute("data-acp-activity-mini-head") ? { key: key, more: false } : null;
    if (owner.hasAttribute("data-acp-failed-more") && owner.parentNode && typeof owner.parentNode.getAttribute === "function") {
      key = owner.parentNode.getAttribute("data-acp-mini-card");
      if (typeof key === "string" && key) return { key: key, more: true };
    }
    return null;
  }
  function claimWorkbenchReveal(state) {
    pruneWorkbenchReveals();
    var pending = workbenchReveals.get(state.taskId);
    // A request is claimable only once the Workbench confirmed the open. A tab that
    // mounts while the open is still in flight must not act on it: the open may yet
    // fail, and a failure cancels the request.
    if (!pending || pending.confirmed !== true) return;
    // A tab that mounts after the grace is not the one the click was meant for, and
    // leaves the request alone: the explicit offer on the card still works.
    if (Date.now() - pending.at > WORKBENCH_CLAIM_GRACE_MS || !active(state)) return;
    workbenchReveals.delete(state.taskId);
    if (pending.release) pending.release();
    revealChild(state, { childId: pending.childId, taskId: state.taskId }, false);
  }
  function showOpenError(state, helper, error) {
    if (!active(state) || !state.openError) return;
    var text = "The Workbench could not be opened for this session.";
    try {
      var described = helper && typeof helper.describe === "function" ? helper.describe(error) : "";
      if (typeof described === "string" && described) text = described;
    } catch (describeError) { }
    state.openError.textContent = text;
    state.openError.hidden = false;
    // The message sits in the card's own disclosure, never behind the nested
    // "Activity details" accordion. A card folded since the click opens, so the
    // failure is not left unseen.
    if (state.details && state.details.open !== true) state.details.open = true;
  }
  function clearOpenError(state) {
    if (!state.openError) return;
    state.openError.hidden = true;
    state.openError.textContent = "";
  }
  function hideOpenNotice(state) {
    if (state.openNotice) state.openNotice.hidden = true;
  }
  // The Workbench confirmed the open, but no tab in this window took the request.
  // The tab may be in another window, which cannot see it. The reader can show the
  // session here, once, for a while; the request itself stays in this closure.
  function offerLocalReveal(state, pending) {
    if (!active(state) || !state.openNotice) return;
    var taskId = state.taskId;
    pending.release = function () { hideOpenNotice(state); };
    state.openNoticeAction = function () {
      var current = workbenchReveals.get(taskId);
      hideOpenNotice(state);
      if (!current || current.serial !== pending.serial) return;
      workbenchReveals.delete(taskId);
      if (Date.now() - current.at > WORKBENCH_NOTICE_MS || !active(state)) return;
      revealChild(state, { childId: current.childId, taskId: taskId }, false);
    };
    state.openNotice.hidden = false;
  }
  function openSessionFromModel(state, item) {
    var childId = item && item.childId;
    // The row may be stale: the panel moved on or the session left this chat's list.
    if (!active(state) || typeof childId !== "string" || !childId ||
        !state.children.some(function (entry) { return entry.childId === childId; })) return Promise.resolve(false);
    var helper = globalThis.__codexLinuxAcpWorkbenchV1;
    if (state.inWorkbench || !helper || typeof helper.open !== "function") {
      // Already in the Workbench, or no Workbench in this window: show it here.
      revealChild(state, { childId: childId }, false);
      return Promise.resolve(true);
    }
    var taskId = state.taskId;
    var serial = ++workbenchRevealSerial;
    pruneWorkbenchReveals();
    var replaced = workbenchReveals.get(taskId);
    if (replaced && replaced.release) replaced.release();
    clearOpenError(state);
    hideOpenNotice(state);
    var pending = { childId: childId, serial: serial, at: Date.now(), confirmed: false, release: null };
    workbenchReveals.set(taskId, pending);
    var mine = function () {
      var current = workbenchReveals.get(taskId);
      return !!current && current.serial === serial;
    };
    var opened;
    try { opened = Promise.resolve(helper.open("activity", taskId)); } catch (error) { opened = Promise.reject(error); }
    return opened.then(function (result) {
      // A later click replaced this request, or the tab opened for another chat.
      if (!mine()) return false;
      if (result && typeof result.threadId === "string" && result.threadId !== taskId) {
        workbenchReveals.delete(taskId);
        return false;
      }
      pending.confirmed = true;
      pending.at = Date.now();
      var detail = { taskId: taskId, childId: childId, workbenchOnly: true, handled: false };
      document.dispatchEvent(new CustomEvent("codex-acp-reveal-child", { detail: detail }));
      if (detail.handled) {
        workbenchReveals.delete(taskId);
        return true;
      }
      // A tab that is not listening yet claims the request when it mounts here.
      // Otherwise the tab is elsewhere, so the reader may show the session here.
      offerLocalReveal(state, pending);
      return false;
    }, function (error) {
      // Only the request that is still current reports its failure. A rejection
      // from one a later click replaced says nothing about the later one.
      if (!mine()) return false;
      workbenchReveals.delete(taskId);
      showOpenError(state, helper, error);
      return false;
    });
  }
  // The Assignment history names a session only by an opaque key, the SHA-256
  // of [conversationId, childId]. It is matched against this conversation's own
  // sessions, and anything but exactly one match opens nothing. Opening reads
  // the card only; it never prompts or resumes, and it keeps the chosen filters.
  async function openSessionByKey(state, sessionKey, scope) {
    var subtle = globalThis.crypto?.subtle;
    if (!active(state) || scope?.conversationId !== state.taskId || !subtle ||
        typeof sessionKey !== "string" || !/^[0-9a-f]{64}$/.test(sessionKey)) return false;
    var ids = state.children.map(function (item) { return item.childId; })
      .filter(function (id) { return typeof id === "string" && id.length > 0 && id.length <= 256; });
    var keys = await Promise.all(ids.map(async function (id) {
      var digest = await subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([state.taskId, id])));
      return Array.from(new Uint8Array(digest), function (byte) { return byte.toString(16).padStart(2, "0"); }).join("");
    }));
    var matches = ids.filter(function (_, index) { return keys[index] === sessionKey; });
    // The panel may have moved on, or the list changed, while hashing.
    if (!active(state) || matches.length !== 1 ||
        state.children.filter(function (item) { return item.childId === matches[0]; }).length !== 1) return false;
    revealChild(state, { childId: matches[0] }, false);
    var card = state.cards.get(matches[0]);
    return !!(card && card.element.isConnected && card.element.open);
  }
  // A card's composer slash menu owns a document listener, so it is disposed
  // exactly when its card is: on panel teardown and on a discarded card. A
  // retained draft card keeps its menu, because the card can return to view
  // with its composer and draft intact.
  function detachSlashMenu(card) {
    var menu = card && card.slashMenu;
    if (menu && typeof menu.detach === "function") menu.detach();
  }
  function dispose(state) {
    if (!state.alive) return;
    if (state.details) rememberExpanded(state.preferenceKey, state.details.open);
    state.alive = false;
    if (state.councilBand && typeof state.councilBand.release === "function") {
      try { state.councilBand.release(); } catch (err) { }
      state.councilBand = null;
    }
    leavePoll(state);
    for (var card of state.cards.values()) detachSlashMenu(card);
    if (state.visibilityObserver) {
      try { state.visibilityObserver.disconnect(); } catch (err) { }
      state.visibilityObserver = null;
    }
    if (state.resizeObserver) {
      try { state.resizeObserver.disconnect(); } catch (err) { }
      state.resizeObserver = null;
    }
    if (state.activityRefreshTimer != null) clearTimeout(state.activityRefreshTimer);
    state.activityRefreshTimer = null;
    if (state.onVisibilityChange) document.removeEventListener("visibilitychange", state.onVisibilityChange);
    if (state.onChildChange) document.removeEventListener("codex-acp-child-change", state.onChildChange);
    if (state.onDraftChange) document.removeEventListener("codex-acp-draft-change", state.onDraftChange);
    if (state.onInventoryChange) document.removeEventListener("codex-acp-inventory-change", state.onInventoryChange);
    if (state.onModelWaitChange) document.removeEventListener("codex-acp-model-wait-change", state.onModelWaitChange);
    if (state.onTurnChange) document.removeEventListener("codex-acp-turn-change", state.onTurnChange);
    if (state.onRevealChild) document.removeEventListener("codex-acp-reveal-child", state.onRevealChild);
  }
  // Mounts keep their own filters and cards. A tick shares the list request
  // for the same chat and turn, then each mount renders the result once.
  // Manual and event-driven refreshes take their own snapshots.
  var pollers = new Set();
  var pollTimer = null;
  var pollTick = 0;
  var POLL_INTERVAL_MS = 3000;
  // A child change that arrived while the panel was hidden skipped the read an
  // open card needs. The list summary need not differ, so read it explicitly.
  function readDeferredCards(state) {
    if (!active(state)) return;
    // This runs right after a render, when asking for visibility flushes style
    // and layout for the whole document. Ask only if a read is waiting on it.
    var waiting = !!(state.cardReadQueue && state.cardReadQueue.size);
    state.cards.forEach(function (card) { if (card.detailDeferredWhileHidden) waiting = true; });
    if (!waiting || !isSurfaceVisible(state.root)) return;
    var deferred = [];
    state.cards.forEach(function (card) {
      if (!card.detailDeferredWhileHidden) return;
      // Without a live list the read would be refused, so keep it for the next one.
      if (card.element.open && !liveActivityCard(state, card)) return;
      card.detailDeferredWhileHidden = false;
      if (card.element.open) deferred.push(card);
    });
    queueCardReads(state, deferred, true, true);
  }
  function syncSurfaceVisibility(state, fromDocumentVisibility) {
    if (!active(state)) return;
    var visible = isSurfaceVisible(state.root);
    if (!visible) {
      state.wasHidden = true;
      if (state.activityRefreshTimer != null) {
        clearTimeout(state.activityRefreshTimer);
        state.activityRefreshTimer = null;
        state.activityRefreshPending = true;
      }
      if (state.councilBand && typeof state.councilBand.syncVisibility === "function") {
        state.councilBand.syncVisibility();
      }
      return;
    }
    var returned = state.wasHidden === true;
    state.wasHidden = false;
    if (!returned && !fromDocumentVisibility) return;
    var needsRender = state.hiddenRenderPending === true;
    state.hiddenRenderPending = false;
    var needsLoad = state.activityRefreshPending === true || state.hiddenPollSkipped === true ||
      (state.hasSnapshot && !freshSnapshot(state));
    state.hiddenPollSkipped = false;
    if (returned || fromDocumentVisibility) loadModelWaitPreferences(true);
    if (needsRender) renderPage(state, false, false, { quiet: true });
    if (needsLoad) {
      if (!state.loading && (!state.snapshotFailed || Date.now() >= (state.snapshotRetryAt || 0))) {
        load(state, false, { quiet: true });
      } else {
        state.activityRefreshPending = true;
        scheduleActivityRefresh(state);
      }
    } else if (state.snapshotBusy) {
      scheduleActivityRefresh(state);
    }
    // A load in progress reads these cards once its list has rendered.
    if (!state.snapshotBusy && !state.loading) readDeferredCards(state);
    if (state.councilBand && typeof state.councilBand.syncVisibility === "function") {
      state.councilBand.syncVisibility();
    }
  }
  function observeSurfaceVisibility(state) {
    var root = state.root;
    var doc = (root && root.ownerDocument) || (typeof document !== "undefined" ? document : null);
    var view = (doc && doc.defaultView) || (typeof window !== "undefined" ? window : null);
    var MutationObserverCtor = (view && view.MutationObserver) ||
      (typeof MutationObserver === "function" ? MutationObserver : null);
    if (typeof MutationObserverCtor === "function") {
      try {
        var mo = new MutationObserverCtor(function () {
          syncSurfaceVisibility(state, false);
        });
        for (var el = root; el && el !== doc; el = el.parentNode) {
          mo.observe(el, {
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
          syncSurfaceVisibility(state, false);
        });
        ro.observe(root);
        state.resizeObserver = ro;
      } catch (err) { state.resizeObserver = null; }
    }
    state.wasHidden = !isSurfaceVisible(root);
  }
  function pollMountedSurfaces() {
    pollTick += 1;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    var idleTick = pollTick % 4 === 0;
    pollers.forEach(function (state) {
      if (!active(state)) { dispose(state); return; }
      state.pollTick = pollTick;
      var due = panelBusy(state) || idleTick;
      var expiryDue = state.hasSnapshot && (state.renderedActivityFreshness !== activityDisplayFreshness(state) ||
          state.renderedActivityExpiry && Date.now() > state.renderedActivityExpiry);
      // Avoid walking ancestors with checkVisibility/getComputedStyle on non-due
      // idle ticks; MutationObserver and ResizeObserver track visibility changes.
      if (state.wasHidden) {
        state.hiddenPollSkipped = true;
        if (!due && !expiryDue) return;
      } else if (!due && !expiryDue) {
        return;
      }
      if (!isSurfaceVisible(state.root)) {
        state.wasHidden = true;
        if (due) state.hiddenPollSkipped = true;
        return;
      }
      if (state.wasHidden) {
        syncSurfaceVisibility(state, false);
        return;
      }
      // A conversation with no working session polls on the slow cadence; a
      // session that is actually working keeps the fast one.
      if (due && !state.loading &&
          (!state.snapshotFailed || Date.now() >= (state.snapshotRetryAt || 0))) {
        load(state, false, { quiet: true, automatic: true });
      }
      // A pending request has no result to paint. Repaint only when time
      // changes what the last observation may say, including expiry.
      if (expiryDue) {
        renderPage(state, false, false, { quiet: true });
      }
    });
  }
  function joinPoll(state) {
    pollers.add(state);
    if (pollTimer == null) pollTimer = setInterval(pollMountedSurfaces, POLL_INTERVAL_MS);
  }
  function leavePoll(state) {
    pollers.delete(state);
    if (pollTimer != null && pollers.size === 0) { clearInterval(pollTimer); pollTimer = null; }
  }
  function mount(root, taskId, entries, openPreview, surface) {
    // Disclosures and ordering belong to the placement, not the chat.
    var inWorkbench = surface === "workbench";
    var preferenceKey = (inWorkbench ? "workbench:" : "inline:") + taskId;
    var old = mounts.get(root);
    if (old && old.taskId === taskId && old.preferenceKey === preferenceKey && old.alive) {
      // The parent passes a new closure on every render; only gaining or losing
      // the capability changes what is drawn. Clicks read state.openPreview.
      var previewChanged = Boolean(old.openPreview) !== Boolean(openPreview);
      old.openPreview = openPreview;
      var turnChanged = syncTurn(old, entries);
      if (turnChanged || previewChanged || !old.hasSnapshot) renderPage(old);
      else renderPage(old, false, false, { quiet: true });
      return old.release;
    }
    if (old) dispose(old);
    root.replaceChildren();
    root.removeAttribute("data-acp-activity-draft");
    root.removeAttribute("data-acp-activity-details");
    root.setAttribute("data-acp-task-id", taskId);
    root.style.cssText = "display:block;max-width:100%;margin:6px 0;overflow-wrap:anywhere";
    var state = { root: root, taskId: taskId, preferenceKey: preferenceKey, inWorkbench: inWorkbench, alive: true, loading: false, openPreview: openPreview,
      cards: new Map(), children: [], page: 0, timer: null,
      grantAgents: null, grantState: "unknown", grantPending: false, grantAt: 0,
      activityGroups: new Map(), activityGroupOpen: new Map(), resumeGroups: new Map(),
      miniCardOpen: new Map(), miniCardEls: new Map(),
      resumeSelection: new Set(), resumeCandidateIds: new Set(), resumeScope: null,
      resumeAutoView: null,
      resumeScopeKey: null, resumeSelectedTurnId: null, resumeOlderTurnPage: 0,
      filterRetainedTurnId: null, filterOlderTurnPage: 0,
      resumeGeneration: 0, resumeScopeGeneration: 0, resumeChecking: false, resumeCheckComplete: false, resumeBatch: null,
      snapshotFailureEpoch: 0, resumeCandidatesById: new Map(),
      historyTurns: [], historyCursor: null, historyStarted: false, historyComplete: false,
      historyLoading: false, historyFailed: false, historyGeneration: 0 };
    state.acpWasEnabled = taskAcpOn(taskId);
    state.acpEpoch = 0;
    state.inventorySignature = null;
    state.onInventoryChange = function () {
      var enabled = taskAcpOn(taskId);
      if (active(state) && enabled !== state.acpWasEnabled) {
        state.acpWasEnabled = enabled;
        recentLists.delete(taskId);
        state.snapshotRestored = false;
        state.acpEpoch++;
        sharedReads.clear();
        state.resumeGeneration++;
        state.resumeScopeGeneration = (state.resumeScopeGeneration || 0) + 1;
        state.resumeCheckComplete = false;
        state.resumeCheckError = null;
        state.resumeUnchecked = null;
        state.inventorySignature = openCardInventorySignature(state);
        if (!enabled && state.hasSnapshot) state.storedOnly = true;
        if (enabled) {
          state.snapshotFailed = false;
          state.snapshotBusy = false;
          state.snapshotFailures = 0;
          state.snapshotRetryAt = 0;
          resetTurnHistory(state);
          loadTurnHistory(state);
        }
        if (state.loading) state.reloadAfterLoad = true;
        var epochReads = [];
        for (var card of state.cards.values()) {
          // The ACP epoch changed, so the walks this card started describe a
          // generation that no longer exists.
          invalidateCardWalks(card);
          // The saved copy stays on screen until the live list confirms the session.
          if (enabled && card.detailStoredOnly === true && !card.reading)
            card.readStatus.textContent = "Saved conversation · live status not verified yet";
          if (card.element.open) {
            card.detailStale = true; card.loadedRevision = null;
            if (!enabled || liveActivitySnapshot(state)) epochReads.push(card);
          } else refreshChildActions(state, card);
        }
        queueCardReads(state, epochReads, true, enabled);
        renderPage(state);
        load(state);
      } else if (active(state) && enabled) {
        loadModelWaitPreferences(true);
        // An adapter can become ready after the first activity snapshot. Only
        // a change relevant to an open card schedules a new snapshot.
        var signature = openCardInventorySignature(state);
        if (signature !== null && signature !== state.inventorySignature) {
          state.inventorySignature = signature;
          var hasOpenCard = false;
          state.cards.forEach(function (card) {
            if (card.element.open) { hasOpenCard = true; refreshChildActions(state, card); }
          });
          if (hasOpenCard && liveActivitySnapshot(state)) {
            state.activityRefreshPending = true;
            scheduleActivityRefresh(state);
          }
        }
      }
    };
    state.onChildChange = function (event) {
      if (!active(state)) return;
      var detail = event && event.detail;
      if (!detail || !detail.taskId || detail.taskId === taskId) {
        state.activityRefreshPending = true;
        if (!isSurfaceVisible(state.root)) {
          state.wasHidden = true;
          if (detail && detail.childId) {
            var hiddenCard = state.cards.get(detail.childId);
            if (hiddenCard && hiddenCard.element.open) hiddenCard.detailDeferredWhileHidden = true;
          }
          return;
        }
        scheduleActivityRefresh(state);
        if (state.snapshotBusy || state.loading) return;
        if (detail && detail.childId) {
          var specificCard = state.cards.get(detail.childId);
          if (specificCard && specificCard.element.open && liveActivityCard(state, specificCard)) {
            queueCardReads(state, [specificCard], true, true);
          }
        }
      }
    };
    state.onVisibilityChange = function () {
      if (!active(state)) return;
      if (document.visibilityState === "visible") {
        syncSurfaceVisibility(state, true);
      } else {
        syncSurfaceVisibility(state, false);
      }
    };
    state.onModelWaitChange = function (event) {
      var host = bridge();
      var detail = event && event.detail;
      // A failed picker read or save says nothing about the stored preferences,
      // so read them again rather than adopting that failure.
      if (detail && detail.available !== false && validModelWaitList(detail.models)) {
        adoptModelWaitHost(host);
        modelWaitState.generation += 1;
        modelWaitState.models = detail.models.map(function (item) {
          return { kind: item.kind, modelId: item.modelId };
        });
        modelWaitState.error = null;
        modelWaitState.loaded = true;
        if (active(state)) {
          if (isSurfaceVisible(state.root)) renderPage(state, undefined, undefined, { quiet: true });
          else { state.wasHidden = true; state.hiddenRenderPending = true; }
        }
        return;
      }
      if (active(state)) {
        if (isSurfaceVisible(state.root)) loadModelWaitPreferences(true);
        else { state.wasHidden = true; state.hiddenRenderPending = true; }
      }
    };
    state.onDraftChange = function () {
      if (!active(state)) return;
      if (!isSurfaceVisible(state.root)) {
        state.wasHidden = true;
        state.hiddenRenderPending = true;
        return;
      }
      // Typing and picker redraws fire this often. Closed cards show no
      // actions and recompute them when opened, and one pass per frame is enough.
      var refreshOpen = function () {
        state.draftRefreshQueued = false;
        if (!active(state)) return;
        for (var card of state.cards.values()) {
          if (card.element.open !== false) refreshChildActions(state, card);
        }
      };
      if (typeof requestAnimationFrame !== "function") return refreshOpen();
      if (state.draftRefreshQueued) return;
      state.draftRefreshQueued = true;
      requestAnimationFrame(refreshOpen);
    };
    state.onTurnChange = function (event) {
      if (active(state) && event.detail && event.detail.taskId === taskId) {
        state.page = 0;
        if (!isSurfaceVisible(state.root)) {
          state.wasHidden = true;
          state.hiddenRenderPending = true;
          return;
        }
        renderPage(state);
      }
    };
    state.onRevealChild = function (event) {
      var detail = event.detail;
      if (!active(state) || !detail || detail.taskId !== taskId) return;
      // A request for the Workbench tab is not for the compact band beside it.
      if (detail.workbenchOnly === true && !state.inWorkbench) return;
      detail.handled = true;
      state.pendingReveal = null;
      revealChild(state, detail, false);
    };
    document.addEventListener("codex-acp-reveal-child", state.onRevealChild);
    document.addEventListener("codex-acp-child-change", state.onChildChange);
    document.addEventListener("visibilitychange", state.onVisibilityChange);
    document.addEventListener("codex-acp-draft-change", state.onDraftChange);
    document.addEventListener("codex-acp-inventory-change", state.onInventoryChange);
    document.addEventListener("codex-acp-model-wait-change", state.onModelWaitChange);
    document.addEventListener("codex-acp-turn-change", state.onTurnChange);
    var collapsedSummaryCard = "[data-acp-task-id] :is(details[data-acp-session-card],details[data-acp-cost-card]:is([data-acp-cost-kind=session],[data-acp-cost-kind=combined])):not([open])";
    var scopedStyle = node("style", "[data-acp-task-id] button{font:inherit;min-height:32px;" +
      "padding:5px 10px;border:1px solid color-mix(in srgb,currentColor 26%,transparent);" +
      "border-radius:7px;background:color-mix(in srgb,currentColor 6%,Canvas);color:inherit;cursor:pointer}" +
      "[data-acp-task-id] [data-acp-message-action=copy]{--acp-action-accent:#29cdb7}" +
      "[data-acp-task-id] [data-acp-message-action=workbench]{--acp-action-accent:#ba83ff}" +
      "[data-acp-task-id] [data-acp-workbench-button]{border-radius:999px}" +
      "[data-acp-task-id] [data-acp-collapse-messages]{--acp-action-accent:#5ca9ff}" +
      "[data-acp-task-id] [data-acp-collapse-session]{--acp-action-accent:#ffaf55}" +
      "[data-acp-task-id] [data-acp-message-action],[data-acp-task-id] [data-acp-collapse-messages]," +
      "[data-acp-task-id] [data-acp-collapse-session]{color:color-mix(in srgb,var(--acp-action-accent) 76%,CanvasText);" +
      "border-color:color-mix(in srgb,var(--acp-action-accent) 65%,transparent);" +
      "background:color-mix(in srgb,var(--acp-action-accent) 12%,Canvas);font-weight:600}" +
      "[data-acp-task-id] [data-acp-message-action]:hover,[data-acp-task-id] [data-acp-collapse-messages]:hover," +
      "[data-acp-task-id] [data-acp-collapse-session]:hover{background:color-mix(in srgb,var(--acp-action-accent) 22%,Canvas)}" +
      "[data-acp-task-id] [data-acp-load-earlier]{--acp-action-accent:#5ca9ff}" +
      "[data-acp-task-id] [data-acp-load-all]{--acp-action-accent:#ba83ff}" +
      "[data-acp-task-id] :is([data-acp-load-earlier],[data-acp-load-all]){color:color-mix(in srgb,var(--acp-action-accent) 76%,CanvasText);border-color:color-mix(in srgb,var(--acp-action-accent) 65%,transparent);background:color-mix(in srgb,var(--acp-action-accent) 12%,Canvas);font-weight:600}" +
      "[data-acp-task-id] :is([data-acp-load-earlier],[data-acp-load-all]):hover{background:color-mix(in srgb,var(--acp-action-accent) 22%,Canvas)}" +
      "[data-acp-task-id] [data-acp-message-range]{color:color-mix(in srgb,#29cdb7 76%,CanvasText);font-weight:600}" +
      "[data-acp-task-id] [data-acp-followup-summary]{color:color-mix(in srgb,#ffaf55 76%,CanvasText);font-weight:650}" +
      "[data-acp-task-id] button:disabled{opacity:.5;cursor:not-allowed}" +
      "[data-acp-task-id] button:focus-visible,[data-acp-task-id] textarea:focus-visible,[data-acp-task-id] summary:focus-visible{" +
      "outline:2px solid Highlight;outline-offset:2px}" +
      "[data-acp-task-id] summary:focus-visible{outline:2px solid light-dark(#1d4ed8,#93c5fd);outline-offset:2px}" +
      "[data-acp-task-id] [data-acp-activity-mini]{display:grid;gap:6px;min-width:0;padding:8px 10px 2px}" +
      "[data-acp-task-id] [data-acp-activity-mini-groups]{display:grid;gap:6px;min-width:0}" +
      "[data-acp-task-id] [data-acp-activity-mini-group]{display:grid;gap:3px;min-width:0;padding:5px 9px;border-radius:9px;" +
      "border:1px solid color-mix(in srgb,var(--acp-mini-accent,#94a3b8) 55%,transparent);" +
      "background:color-mix(in srgb,var(--acp-mini-accent,#94a3b8) 8%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-mini-head]{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0}" +
      "[data-acp-task-id] [data-acp-activity-mini-role]{font-size:.78rem;color:color-mix(in srgb,var(--acp-mini-accent,#94a3b8) 82%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-activity-mini-count]{font-size:.72rem;color:color-mix(in srgb,CanvasText 60%,Canvas)}" +
      "[data-acp-task-id] [data-acp-activity-mini-items]{display:grid;gap:2px;margin:0;padding:0;list-style:none}" +
      // The live row keeps its model, its effort badge, its live rate and
      // its status badge in one line, and a dotted divider separates the
      // rows the way the cost breakdown separates its own.
      "[data-acp-task-id] [data-acp-activity-mini-row]{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;align-items:center;" +
      "gap:2px 8px;min-width:0;font-size:.74rem}" +
      "[data-acp-task-id] [data-acp-activity-mini-items]>[data-acp-activity-mini-row]+[data-acp-activity-mini-row]{border-top:1px dotted color-mix(in srgb,CanvasText 18%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-mini-model]{grid-column:1;min-width:0;overflow-wrap:anywhere;color:light-dark(#0369a1,#7dd3fc)}" +
      "[data-acp-task-id] [data-acp-activity-mini-open]{margin:0;padding:0;border:0;border-radius:3px;background:none;color:inherit;" +
      "font:inherit;text-align:start;overflow-wrap:anywhere;cursor:pointer;text-decoration:underline;text-decoration-color:transparent;" +
      "text-underline-offset:2px}" +
      "[data-acp-task-id] [data-acp-activity-mini-open]:hover{text-decoration-color:currentColor}" +
      "[data-acp-task-id] [data-acp-activity-mini-open]:focus-visible{outline:2px solid Highlight;outline-offset:2px;text-decoration-color:currentColor}" +
      "[data-acp-task-id] [data-acp-activity-mini-effort]{grid-column:2;justify-self:end;align-self:center;min-width:0;white-space:nowrap;font-size:.68rem;" +
      "color:color-mix(in srgb,CanvasText 68%,Canvas);padding:1px 7px;border-radius:999px;" +
      "border:1px solid color-mix(in srgb,CanvasText 20%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-mini-row]>[data-acp-session-tps]{grid-column:3;justify-self:end;white-space:nowrap;font-size:.68rem}" +
      "[data-acp-task-id] [data-acp-activity-mini-status]{grid-column:4;justify-self:end;white-space:nowrap;line-height:1.45;" +
      "padding:1px 8px;border-radius:999px;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);font-size:.68rem}" +
      "[data-acp-task-id] [data-acp-activity-mini-status][data-tone=working]{color:light-dark(#166534,#86efac);border-color:light-dark(#2a7a4b,#4ea670)}" +
      "[data-acp-task-id] [data-acp-activity-mini-status][data-tone=idle]{color:light-dark(#92400e,#fcd34d);border-color:light-dark(#d97706,#f59e0b)}" +
      "[data-acp-task-id] [data-acp-activity-mini-status][data-tone=starting]{color:light-dark(#0369a1,#7dd3fc);border-color:light-dark(#0284c7,#38bdf8)}" +
      "[data-acp-task-id] [data-acp-activity-mini-status][data-tone=recovering]{color:light-dark(#6d28d9,#c4b5fd);border-color:light-dark(#7c3aed,#a78bfa)}" +
      "[data-acp-task-id] [data-acp-activity-mini-empty]{margin:0;font-size:.78rem;color:color-mix(in srgb,CanvasText 62%,Canvas)}" +
      // The Activity details disclosure is the one box of the activity: its
      // summary is the header of that box and every section sits inside it, so
      // no summary is framed on its own.
      "[data-acp-task-id] [data-acp-activity-more]{margin:6px 10px 4px;padding:0;border:1px solid color-mix(in srgb,CanvasText 16%,transparent);" +
      "border-radius:12px;background:color-mix(in srgb,CanvasText 3%,Canvas);box-sizing:border-box}" +
      "[data-acp-task-id] [data-acp-activity-more]>summary{cursor:pointer;list-style-position:inside;margin:0;padding:11px 14px;" +
      "font-size:.78rem;font-weight:600;color:color-mix(in srgb,CanvasText 82%,Canvas);border:0;border-radius:0;background:transparent}" +
      "[data-acp-task-id] [data-acp-activity-more][open]>summary{border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent)}" +
      // The sections inside the box are separated by hairlines, not frames.
      "[data-acp-task-id] [data-acp-activity-body]{container-type:inline-size;display:grid;gap:0;margin:0;padding:0;" +
      "border:0;border-radius:0;background:transparent;font-size:13px;line-height:1.5}" +
      "[data-acp-task-id] [data-acp-section-title]{margin:0;font-size:13px;font-weight:700;line-height:1.4;color:CanvasText;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-section-title=overview]{margin-bottom:10px}" +
      "[data-acp-task-id] [data-acp-section-title=display]{flex:1 1 100%}" +
      "[data-acp-task-id] [data-acp-section-title=filters]{font-size:14px;color:color-mix(in srgb,#60a5fa 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-section-title=sessions]{margin-top:12px;padding:8px 12px;border-left:3px solid #2dd4bf;border-radius:6px;background:color-mix(in srgb,#2dd4bf 9%,Canvas);color:color-mix(in srgb,#2dd4bf 65%,CanvasText);font-size:14px}" +
      "[data-acp-task-id] [data-acp-overview]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;padding:0 0 14px;border-bottom:1px solid var(--border,color-mix(in srgb,currentColor 14%,transparent));font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-overview]>div{min-width:0;padding:10px 12px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:9px}" +
      "[data-acp-task-id] [data-acp-overview] [data-acp-info-field]>span{font-size:17px;line-height:24px;font-weight:500;min-height:24px}" +
      "[data-acp-task-id] [data-acp-info-field]{display:grid;align-content:start;gap:3px;min-width:0;overflow-wrap:anywhere;font-size:13px;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-info-field]>strong{font-size:11px;font-weight:600;color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "[data-acp-task-id] [data-acp-overview-count=total]{color:light-dark(#1d4ed8,#93c5fd)}" +
      "[data-acp-task-id] [data-acp-overview-count=active]{color:light-dark(#166534,#86efac);font-weight:600}" +
      "[data-acp-task-id] [data-acp-overview-count=idle]{color:light-dark(#92400e,#fcd34d)}" +
      "[data-acp-task-id] [data-acp-overview-count=saved]{color:light-dark(#6b21a8,#d8b4fe)}" +
      "[data-acp-task-id] [data-acp-overview] small{display:block;font-size:11px;margin-top:3px;color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "[data-acp-task-id] [data-acp-toolbar]{margin:0;padding:0 14px;min-width:0;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:10px;background:color-mix(in srgb,#60a5fa 5%,Canvas)}" +
      "[data-acp-task-id] [data-acp-toolbar]>summary{display:flex;align-items:center;gap:8px;min-width:0;padding:11px 0;cursor:pointer;list-style:none}" +
      "[data-acp-task-id] [data-acp-toolbar]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-toolbar]>summary::before{content:'▸';color:color-mix(in srgb,#60a5fa 70%,CanvasText);font-size:15px}" +
      "[data-acp-task-id] [data-acp-toolbar][open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-filter-content]{display:grid;gap:10px;min-width:0;padding:0 0 12px}" +
      "[data-acp-task-id] [data-acp-filter-content] [data-acp-activity-toolbar]{margin-top:0}" +
      "[data-acp-task-id] [data-acp-resume-explanation]{margin:0;color:color-mix(in srgb,CanvasText 75%,Canvas);font-size:12px;line-height:1.5}" +
      "[data-acp-task-id] [data-acp-activity-toolbar]{margin:0;padding:0}" +
      "[data-acp-task-id] [data-acp-activity-toolbar]{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;min-height:36px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:10px;background:color-mix(in srgb,CanvasText 3%,Canvas)}" +
      "[data-acp-task-id] [data-acp-activity-toolbar] button{min-height:30px;padding:4px 12px;font-size:12px}" +
      "[data-acp-task-id] button[data-acp-bulk-action=expand]{--acp-bulk-ink:light-dark(#1757a8,#a9d1ff);--acp-bulk-border:light-dark(#6194d2,#517cae);--acp-bulk-fill:light-dark(#edf5ff,#182a40)}" +
      "[data-acp-task-id] button[data-acp-bulk-action=collapse]{--acp-bulk-ink:light-dark(#6439a0,#dfcaff);--acp-bulk-border:light-dark(#9b7bc8,#8567ad);--acp-bulk-fill:light-dark(#f5efff,#2b213b)}" +
      "[data-acp-task-id] button[data-acp-bulk-action]:not(:disabled){color:var(--acp-bulk-ink);border-color:var(--acp-bulk-border);background:var(--acp-bulk-fill)}" +
      "[data-acp-task-id] button[data-acp-bulk-action]:not(:disabled):hover{background:color-mix(in srgb,var(--acp-bulk-ink) 12%,var(--acp-bulk-fill))}" +
      "[data-acp-task-id] [data-acp-activity-toolbar-status]{flex:1 1 18ch;min-width:0;text-align:end;font-size:12px;color:color-mix(in srgb,CanvasText 70%,Canvas);font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-session-groups],[data-acp-task-id] [data-acp-resume-groups]{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-width:0}" +
      "[data-acp-task-id] details[data-acp-session-group],[data-acp-task-id] details[data-acp-resume-agent-group]{min-width:0;border:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:12px;background:color-mix(in srgb,CanvasText 2.5%,Canvas)}" +
      "[data-acp-task-id] details[data-acp-session-group][open],[data-acp-task-id] details[data-acp-resume-agent-group][open]{background:color-mix(in srgb,CanvasText 4%,Canvas)}" +
      "[data-acp-task-id] [data-acp-session-group-summary],[data-acp-task-id] [data-acp-resume-agent-summary]{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;min-height:44px;padding:10px 14px;box-sizing:border-box;cursor:pointer;list-style:none;border-radius:12px;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-session-group-summary]::-webkit-details-marker,[data-acp-task-id] [data-acp-resume-agent-summary]::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-session-group-summary]::before,[data-acp-task-id] [data-acp-resume-agent-summary]::before{content:'';flex:none;width:6px;height:6px;margin-inline-end:2px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(-45deg);opacity:.7}" +
      "[data-acp-task-id] details[data-acp-session-group][open]>[data-acp-session-group-summary]::before,[data-acp-task-id] details[data-acp-resume-agent-group][open]>[data-acp-resume-agent-summary]::before{transform:rotate(45deg)}" +
      "[data-acp-task-id] details[data-acp-session-group][open]>[data-acp-session-group-summary]{border-radius:12px 12px 0 0;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent)}" +
      "[data-acp-task-id] [data-acp-session-group-summary] [data-acp-agent-name],[data-acp-task-id] [data-acp-resume-agent-summary] [data-acp-agent-name]{font-size:14px;font-weight:650;min-width:0;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-session-group-summary]>small,[data-acp-task-id] [data-acp-resume-agent-summary]>small{margin-inline-start:auto;color:color-mix(in srgb,CanvasText 68%,Canvas);font-size:12px;font-variant-numeric:tabular-nums}" +
      // The status pills take their own line under the title, past the chevron.
      "[data-acp-task-id] [data-acp-group-status-counts]{display:flex;flex-basis:100%;flex-wrap:wrap;gap:4px 6px;min-width:0;padding-inline-start:22px;box-sizing:border-box}" +
      "[data-acp-task-id] [data-acp-group-status-count]{display:inline-block;max-width:100%;min-width:0;box-sizing:border-box;padding:1.5px 8px;border:1px solid color-mix(in srgb,currentColor 38%,transparent);border-radius:11px;font-size:11.5px;line-height:1.35;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}" +
      // Waiting matches the cyan of the activity header's waiting pill.
      "[data-acp-task-id] [data-acp-session-group-summary] [data-acp-group-status-count=waiting]{color:color-mix(in srgb,#22d3ee 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-session-group-body]{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;padding:12px 14px 14px;min-width:0}" +
      "[data-acp-task-id] [data-acp-session-group-body]>[data-acp-session-card]{border-top:1px solid color-mix(in srgb,currentColor 12%,transparent)}" +
      "[data-acp-task-id] [data-acp-session-group-body]>[data-acp-session-group]{margin:4px 0}" +
      "[data-acp-task-id] [data-acp-session-group-summary]>[data-acp-role]{font-size:14px;font-weight:650}" +
      "[data-acp-task-id] [data-acp-group-by]{display:flex;gap:6px 8px;flex-wrap:wrap;min-width:0}" +
      // Keep the resume action visually distinct within the filters section.
      "[data-acp-task-id] [data-acp-resume-details]{margin:10px 0 0;padding:0 12px;border:1px solid color-mix(in srgb,#60a5fa 45%,CanvasText);border-radius:10px;background:color-mix(in srgb,#60a5fa 9%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-details][open]{background:color-mix(in srgb,#60a5fa 14%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-details]>summary{cursor:pointer;font-size:14px;font-weight:700;padding:11px 0;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-resume-details]>summary::before{content:'';display:inline-block;width:8px;height:8px;margin-inline-end:8px;border-radius:50%;background:#60a5fa;box-shadow:0 0 0 3px color-mix(in srgb,#60a5fa 25%,Canvas);vertical-align:middle}" +
      "[data-acp-task-id] [data-acp-resume-panel]{display:grid;gap:10px;padding:4px 0 12px;min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-controls]{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-width:0;background:transparent}" +
      "@container(min-width:980px){[data-acp-task-id] [data-acp-resume-controls]{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}" +
      "[data-acp-task-id] [data-acp-resume-filters]{grid-column:1/-1;min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-group-by]{display:grid;grid-template-columns:100px minmax(0,1fr);align-items:center;gap:10px;padding:9px 12px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:0 0 10px 10px;background:color-mix(in srgb,CanvasText 3%,Canvas);font-size:12px}" +
      "[data-acp-task-id] [data-acp-resume-group-by]>strong{color:CanvasText;font-size:12.5px;font-weight:650}" +
      "[data-acp-task-id] [data-acp-resume-group-choices]{display:flex;align-items:center;gap:8px;flex-wrap:wrap}" +
      "[data-acp-task-id] [data-acp-resume-group-by] label{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:4px 10px;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);border-radius:8px;background:Canvas;color:color-mix(in srgb,CanvasText 84%,Canvas);font-size:12px;font-weight:550;cursor:pointer;box-sizing:border-box}" +
      "[data-acp-task-id] [data-acp-resume-group-by] label:hover:not(:has(input:disabled)){border-color:color-mix(in srgb,#60a5fa 55%,CanvasText);background:color-mix(in srgb,#60a5fa 8%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-group-by] label:is(:has(input:checked),[data-acp-selected=true]){border-color:color-mix(in srgb,#60a5fa 78%,CanvasText);background:color-mix(in srgb,#60a5fa 18%,Canvas);color:CanvasText;font-weight:650;box-shadow:inset 0 0 0 1px color-mix(in srgb,#60a5fa 55%,transparent)}" +
      "[data-acp-task-id] [data-acp-resume-group-by] label:has(input:focus-visible),[data-acp-task-id] [data-acp-resume-scope] label:has(input:focus-visible),[data-acp-task-id] [data-acp-resume-choice]:has(input:focus-visible){outline:2px solid light-dark(#1757ba,#93c5fd);outline-offset:2px}" +
      "[data-acp-task-id] [data-acp-resume-scope] input:focus-visible,[data-acp-task-id] [data-acp-resume-group-by] input:focus-visible,[data-acp-task-id] [data-acp-resume-choice] input:focus-visible{outline:2px solid light-dark(#1757ba,#93c5fd);outline-offset:2px}" +
      "[data-acp-task-id] [data-acp-resume-check]:not(:disabled){color:#fff;background:light-dark(#1757ba,#2563eb);border-color:light-dark(#1757ba,#4d8dff);font-weight:650}" +
      "[data-acp-task-id] [data-acp-resume-check]:not(:disabled):hover{background:light-dark(#124797,#1d4ed8)}" +
      "[data-acp-task-id] :is([data-acp-resume-scope],[data-acp-resume-activity]){display:grid;align-content:start;gap:10px;min-width:0;padding:12px 14px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:10px;background:color-mix(in srgb,CanvasText 3%,Canvas)}" +
      // The scope choice and the group-by choice form one joined card: the
      // scope carries the rounded top, the group-by the rounded bottom.
      "[data-acp-task-id] [data-acp-resume-scope]{border-radius:10px 10px 0 0}" +
      "[data-acp-task-id] [data-acp-resume-scope-header]{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 10px;min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-scope-label]{font-size:13px;font-weight:700;letter-spacing:.01em;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-resume-scope-active]{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;border:1px solid color-mix(in srgb,#60a5fa 45%,CanvasText 20%);background:color-mix(in srgb,#60a5fa 14%,Canvas);color:CanvasText;font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-resume-scope-choices]{display:flex;align-items:stretch;gap:8px;flex-wrap:wrap;min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-scope] label{box-sizing:border-box;display:inline-flex;align-items:center;gap:7px;min-height:32px;max-width:100%;padding:5px 11px;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);border-radius:8px;background:Canvas;color:color-mix(in srgb,CanvasText 84%,Canvas);font-size:12px;font-weight:550;line-height:1.3;cursor:pointer;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-resume-scope] label input{margin:0;flex:none;accent-color:light-dark(#1757ba,#60a5fa)}" +
      "[data-acp-task-id] [data-acp-resume-scope] label:hover:not(:has(input:disabled)){border-color:color-mix(in srgb,#60a5fa 55%,CanvasText);background:color-mix(in srgb,#60a5fa 8%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-scope] label:is(:has(input:checked),[data-acp-selected=true]){border-color:color-mix(in srgb,#60a5fa 82%,CanvasText);background:color-mix(in srgb,#60a5fa 20%,Canvas);color:CanvasText;font-weight:650;box-shadow:inset 0 0 0 1px color-mix(in srgb,#60a5fa 65%,transparent)}" +
      "[data-acp-task-id] [data-acp-resume-scope] label:has(input:disabled),[data-acp-task-id] [data-acp-resume-group-by] label:has(input:disabled){opacity:.48;cursor:not-allowed}" +
      "[data-acp-task-id] [data-acp-resume-older-turns]{display:grid;gap:8px;padding:10px 12px;border:1px solid color-mix(in srgb,CanvasText 16%,transparent);border-radius:8px;background:color-mix(in srgb,Canvas 65%,color-mix(in srgb,CanvasText 4%,Canvas));font-size:12px}" +
      "[data-acp-task-id] [data-acp-resume-older-header]{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;color:CanvasText;font-weight:650;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-resume-older-title]{font-size:12.5px;font-weight:700;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-resume-older-count]{padding:2px 8px;border-radius:999px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);background:Canvas;color:CanvasText;font-size:11px;font-weight:650;font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-resume-no-turn-note]{font-weight:500;font-size:11.5px;color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-older-list]{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,175px),1fr));gap:6px 8px;align-items:stretch;min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-turn-option]{justify-content:flex-start;width:100%}" +
      "[data-acp-task-id] [data-acp-resume-turn-name]{min-width:0;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-resume-turn-count]{margin-inline-start:auto;flex:none;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,CanvasText 9%,Canvas);color:color-mix(in srgb,CanvasText 78%,Canvas);font-size:11px;font-weight:650;font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-resume-turn-option]:is(:has(input:checked),[data-acp-selected=true]) [data-acp-resume-turn-count]{background:light-dark(#1757ba,#60a5fa);color:light-dark(#fff,#081526)}" +
      "[data-acp-task-id] [data-acp-resume-older-pager]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding-top:8px;border-top:1px solid color-mix(in srgb,CanvasText 12%,transparent)}" +
      "[data-acp-task-id] [data-acp-resume-older-page-status]{font-size:11.5px;font-weight:600;color:color-mix(in srgb,CanvasText 78%,Canvas);font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-resume-older-pager-buttons]{display:flex;flex-wrap:wrap;gap:6px;align-items:center}" +
      "[data-acp-task-id] [data-acp-resume-older-pager] button{min-height:30px;padding:4px 10px;font-size:11.5px;font-weight:600}" +
      "[data-acp-task-id] [data-acp-resume-actions]{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;padding:9px 12px;border:1px solid color-mix(in srgb,#60a5fa 34%,CanvasText 18%);margin-top:10px;border-radius:10px;background:color-mix(in srgb,#60a5fa 8%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-actions]>button{white-space:nowrap;flex:0 1 auto;min-width:0;font-size:12px;padding:5px 10px}" +
      "@container(max-width:520px){[data-acp-task-id] [data-acp-resume-group-by]{grid-template-columns:minmax(0,1fr);gap:6px}}" +
      "@container(max-width:460px){[data-acp-task-id] [data-acp-resume-actions]{gap:5px;padding:7px 8px}[data-acp-task-id] [data-acp-resume-actions]>button{padding:5px 7px;font-size:11px}}" +
      "[data-acp-task-id] [data-acp-resume-status]{margin:4px 0;padding:7px 11px;border:1px solid color-mix(in srgb,CanvasText 18%,Canvas);border-left-width:3px;border-radius:8px;font-size:12px;line-height:1.5;color:color-mix(in srgb,CanvasText 78%,Canvas);overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-resume-agent-items]{display:grid;gap:6px;padding:0 10px 10px;min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-row]{display:grid;grid-template-columns:minmax(0,1fr) minmax(14ch,1.15fr) auto;align-items:center;gap:8px 12px;padding:9px 10px;border-top:1px solid color-mix(in srgb,currentColor 10%,transparent);min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-choice]{display:flex;align-items:flex-start;gap:8px;min-width:0;overflow-wrap:anywhere;font-size:12px;cursor:pointer;border-radius:6px}" +
      "[data-acp-task-id] [data-acp-resume-choice] input{margin-top:3px;flex:none;accent-color:light-dark(#1757ba,#60a5fa)}" +
      "[data-acp-task-id] [data-acp-resume-identity]{display:grid;gap:2px;min-width:0}" +
      "[data-acp-task-id] [data-acp-resume-identity]>small{color:color-mix(in srgb,CanvasText 68%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-name]{font-weight:600;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-resume-identity] [data-acp-role]{font-weight:700}" +
      "[data-acp-task-id] [data-acp-resume-groups]>[data-acp-resume-row]{border:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:10px}" +
      "[data-acp-task-id] [data-acp-resume-summary-scope]{color:light-dark(#175db8,#8ec5ff)}" +
      "[data-acp-task-id] [data-acp-resume-summary-age]{color:light-dark(#7140b7,#c3a7ff)}" +
      "[data-acp-task-id] [data-acp-resume-reason]{font-size:12px;line-height:1.45;color:color-mix(in srgb,CanvasText 76%,Canvas);overflow-wrap:anywhere}" +
      "[data-acp-task-id] button[data-acp-resume-error-copy]{margin-inline-start:4px;padding:0 4px;min-height:20px;vertical-align:middle}" +
      "[data-acp-task-id] [data-acp-resume-error-feedback]:not(:empty){margin-inline-start:4px;font-size:11px}" +
      "[data-acp-task-id] [data-acp-resume-severity=info]{color:light-dark(#1d4ed8,#93c5fd)}" +
      "[data-acp-task-id] [data-acp-resume-severity=warning]{color:light-dark(#985000,#ffc15c)}" +
      "[data-acp-task-id] [data-acp-resume-severity=error]{color:light-dark(#b91c1c,#ff7680)}" +
      "[data-acp-task-id] [data-acp-resume-status]:empty{display:none}" +
      "[data-acp-task-id] [data-acp-resume-status][data-acp-resume-severity=info]{border-color:light-dark(#1d4ed8,#93c5fd)}" +
      "[data-acp-task-id] [data-acp-resume-status][data-acp-resume-severity=warning]{border-color:light-dark(#985000,#ffc15c)}" +
      "[data-acp-task-id] [data-acp-resume-status][data-acp-resume-severity=error]{border-color:light-dark(#b91c1c,#ff7680)}" +
      "[data-acp-task-id] [data-acp-resume-severity=success]{color:light-dark(#137c3b,#6ee7a0)}" +
      "[data-acp-task-id] [data-acp-resume-block]{margin:0;padding:8px 12px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-left:3px solid color-mix(in srgb,CanvasText 45%,transparent);border-radius:10px;background:color-mix(in srgb,CanvasText 3%,Canvas);font-size:12px;line-height:1.5;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-resume-block][data-acp-resume-severity=info]{border-left-color:light-dark(#1d4ed8,#93c5fd)}" +
      "[data-acp-task-id] [data-acp-resume-block][data-acp-resume-severity=warning]{border-color:light-dark(#985000,#ffc15c);background:color-mix(in srgb,#f59e0b 9%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-block][data-acp-resume-severity=error]{border-left-color:light-dark(#b91c1c,#ff7680)}" +
      "[data-acp-task-id] [data-acp-resume-block][data-acp-resume-severity=success]{border-left-color:light-dark(#137c3b,#6ee7a0)}" +
      "[data-acp-task-id] [data-acp-resume-row-actions]{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap}" +
      "[data-acp-task-id] [data-acp-resume-row-check],[data-acp-task-id] [data-acp-resume-view]{min-height:30px;padding:4px 10px;font-size:12px;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-resume-row-check]:not(:disabled){font-weight:600;border-color:color-mix(in srgb,#60a5fa 65%,CanvasText 18%);background:color-mix(in srgb,#60a5fa 14%,Canvas);color:CanvasText}" +
      "[data-acp-task-id] [data-acp-resume-row-check]:not(:disabled):hover{background:color-mix(in srgb,#60a5fa 24%,Canvas)}" +
      "[data-acp-task-id] [data-acp-resume-row-check][data-acp-resume-row-action=retry]:not(:disabled){border-color:color-mix(in srgb,#f59e0b 65%,CanvasText 18%);background:color-mix(in srgb,#f59e0b 16%,Canvas);color:light-dark(#7c3a00,#ffd58a)}" +
      "[data-acp-task-id] [data-acp-resume-row-check][data-acp-resume-row-action=retry]:not(:disabled):hover{background:color-mix(in srgb,#f59e0b 26%,Canvas)}" +
      "@container(max-width:580px){[data-acp-task-id] [data-acp-resume-row]{grid-template-columns:minmax(0,1fr);gap:6px}" +
      "[data-acp-task-id] [data-acp-resume-reason]{grid-column:1;grid-row:2}" +
      "[data-acp-task-id] [data-acp-resume-row-actions]{grid-column:1;grid-row:3;justify-content:flex-start}}" +
      "[data-acp-task-id] :is([data-acp-filter-grid],[data-acp-resume-filters]){border:1px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:9px;overflow:hidden;background:color-mix(in srgb,CanvasText 1.5%,Canvas)}" +
      "[data-acp-task-id] [data-acp-filter-group]{display:grid;grid-template-columns:108px minmax(0,1fr);align-items:start;gap:8px 12px;padding:9px 12px;min-width:0}" +
      "[data-acp-task-id] [data-acp-filter-group]+[data-acp-filter-group]{border-top:1px solid color-mix(in srgb,currentColor 14%,transparent)}" +
      "[data-acp-task-id] [data-acp-filter-group]>strong{font-size:11px;line-height:1.35;padding-top:8px;letter-spacing:.01em;color:color-mix(in srgb,CanvasText 72%,Canvas);font-weight:650}" +
      "[data-acp-task-id] [data-acp-toolbar-row]{display:flex;align-items:center;gap:6px 8px;flex-wrap:wrap;min-width:0}" +
      "[data-acp-task-id] [data-acp-toolbar-row=scope]{display:grid;grid-template-columns:minmax(0,1fr);min-width:0}" +
      "[data-acp-task-id] [data-acp-toolbar-row=view]{display:contents}" +
      "[data-acp-task-id] [data-acp-toolbar-row=view]>[data-acp-filter-group]:first-child{border-top:1px solid color-mix(in srgb,currentColor 14%,transparent)}" +
      "[data-acp-task-id] [data-acp-toolbar-row=scope] [data-acp-scope-filters],[data-acp-task-id] [data-acp-toolbar-row=status]{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,205px),1fr));align-items:stretch;gap:6px 8px;width:100%;min-width:0}" +
      "[data-acp-task-id] [data-acp-scope-filters]>[data-acp-scope-label]{grid-column:1/-1;margin:2px 0 -2px;font-size:10.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:color-mix(in srgb,CanvasText 62%,Canvas)}" +
      "[data-acp-task-id] [data-acp-turn-scope-hint]{margin:2px 0 0;font-size:11px;line-height:1.45;color:color-mix(in srgb,CanvasText 72%,Canvas);max-width:96ch;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>button,[data-acp-task-id] [data-acp-toolbar-row=scope] [data-acp-scope-filters]>button{--acp-filter-accent:#60a5fa;width:100%;min-height:32px;height:auto;line-height:1.3;max-width:100%;min-width:0;box-sizing:border-box;white-space:normal;overflow-wrap:anywhere;font-variant-numeric:tabular-nums;font-size:11.5px;display:grid;grid-template-columns:14px minmax(0,1fr);align-items:center;gap:7px;text-align:left;padding:5px 8px;background:Canvas;color:color-mix(in srgb,CanvasText 75%,Canvas)}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>button::before,[data-acp-task-id] [data-acp-toolbar-row=scope] [data-acp-scope-filters]>button::before{content:'';width:14px;height:14px;box-sizing:border-box;border:1px solid currentColor;border-radius:3px;display:grid;place-items:center;font-size:11px;line-height:12px}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>[data-acp-session-filter=waiting]{--acp-filter-accent:#22d3ee}" +
      "[data-acp-task-id] [data-acp-session-filter=open]{--acp-filter-accent:#22c55e}" +
      "[data-acp-task-id] [data-acp-session-filter=idle]{--acp-filter-accent:#eab308}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>[data-acp-session-filter=failed-turns]{--acp-filter-accent:#f87171}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>button[aria-pressed=true],[data-acp-task-id] [data-acp-toolbar-row=scope] [data-acp-scope-filters]>button[aria-pressed=true]{border-color:color-mix(in srgb,var(--acp-filter-accent) 80%,CanvasText);background:color-mix(in srgb,var(--acp-filter-accent) 22%,Canvas);color:CanvasText;font-weight:600;box-shadow:inset 0 0 0 1px var(--acp-filter-accent)}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>button[aria-pressed=true]::before,[data-acp-task-id] [data-acp-toolbar-row=scope] [data-acp-scope-filters]>button[aria-pressed=true]::before{content:'\\2713';background:var(--acp-filter-accent);border-color:var(--acp-filter-accent);color:#111}" +
      // The active filter has an explicit state label and a real check mark;
      // a green dot in both states made the previous treatment ambiguous.
      "[data-acp-task-id] [data-acp-toolbar-row=status]>[data-acp-active-filter]{--acp-filter-accent:#22c55e;grid-template-columns:14px minmax(0,1fr) auto;font-weight:650;border-color:color-mix(in srgb,#22c55e 45%,CanvasText);background:Canvas;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-active-filter]>span:first-of-type{min-width:0;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-active-state]{font-size:11px;line-height:1;padding:3px 5px;border-radius:4px;background:color-mix(in srgb,CanvasText 10%,Canvas);color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>[data-acp-active-filter][aria-pressed=true]{background:color-mix(in srgb,#22c55e 26%,Canvas);border-color:#22c55e;box-shadow:inset 0 0 0 1px #22c55e}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>[data-acp-active-filter][aria-pressed=true]::before{content:'\\2713';background:#22c55e;border-color:#22c55e;color:#0b2e18}" +
      "[data-acp-task-id] [data-acp-active-filter][aria-pressed=true] [data-acp-active-state]{background:light-dark(#16803d,#86efac);color:light-dark(#fff,#12341c)}" +
      "[data-acp-task-id] [data-acp-copy-state=success]{color:light-dark(#13743c,#32d875);font-weight:600}" +
      "[data-acp-task-id] [data-acp-copy-state=error]{color:light-dark(#b91c1c,#ff626b);font-weight:600}" +
      "[data-acp-task-id] [data-acp-send-state=failed]{color:light-dark(#b91c1c,#ff626b);font-weight:600}" +
      "[data-acp-task-id] [data-acp-send-state=held],[data-acp-task-id] [data-acp-send-state=uncertain],[data-acp-task-id] [data-acp-send-state=pending]{color:light-dark(#9a5b00,#fbbf24);font-weight:600}" +
      "[data-acp-task-id] [data-acp-send-state=queued],[data-acp-task-id] [data-acp-send-state=sending]{color:light-dark(#5942ad,#bba4ff);font-weight:600}" +
      "[data-acp-task-id] [data-acp-send-state=delivered],[data-acp-task-id] [data-acp-send-state=reply]{color:light-dark(#13743c,#32d875);font-weight:600}" +
      "[data-acp-task-id] [data-acp-read-status][data-acp-read-state=ready]{color:light-dark(#13743c,#32d875)}" +
      "[data-acp-task-id] [data-acp-read-status][data-acp-read-state=pending]{color:light-dark(#9a5b00,#fbbf24)}" +
      "[data-acp-task-id] [data-acp-read-status][data-acp-read-state=stale]{color:light-dark(#9a5b00,#fbbf24)}" +
      "[data-acp-task-id] [data-acp-read-status][data-acp-read-state=failed]{color:light-dark(#b91c1c,#ff626b);font-weight:600}" +
      "[data-acp-task-id] [data-acp-preview-state=loading],[data-acp-task-id] [data-acp-preview-state=success]{color:light-dark(#13743c,#32d875);font-weight:600}" +
      "[data-acp-task-id] [data-acp-preview-state=error]{color:light-dark(#b91c1c,#ff626b);font-weight:600}" +
      "[data-acp-task-id] [data-acp-filter-summary]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin:0;padding:8px 10px;border:1px solid color-mix(in srgb,CanvasText 12%,transparent);border-radius:8px;background:color-mix(in srgb,CanvasText 2%,Canvas);color:color-mix(in srgb,CanvasText 82%,Canvas);font-size:12px;line-height:1.4;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-filter-summary-count]{font-weight:700;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,CanvasText 8%,Canvas);border:1px solid color-mix(in srgb,CanvasText 26%,transparent);color:CanvasText;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-filter-summary-items]{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;max-width:100%}" +
      "[data-acp-task-id] [data-acp-filter-separator]{display:none}" +
      "[data-acp-task-id] [data-acp-filter-summary] [data-acp-filter-summary-item]{display:inline-flex;flex-wrap:wrap;align-items:baseline;column-gap:6px;min-width:0;max-width:100%;padding:3px 8px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:6px;background:color-mix(in srgb,CanvasText 4%,Canvas);color:CanvasText;font-size:12px;white-space:normal;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-filter-summary] [data-acp-filter-summary-label]{color:inherit;font-weight:650;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-filter-summary] [data-acp-filter-summary-value]{font-weight:650}" +
      "[data-acp-task-id] [data-acp-filter-summary] [data-acp-filter-emphasis]{color:light-dark(#1e40af,#bfdbfe);border-color:color-mix(in srgb,#3b82f6 52%,Canvas);background:color-mix(in srgb,#3b82f6 12%,Canvas)}" +
      "[data-acp-task-id] [data-acp-filter-summary] [data-acp-filter-summary-item][data-acp-summary-kind=stale]{color:color-mix(in srgb,CanvasText 94%,Canvas);font-weight:600}" +
      "[data-acp-task-id] [data-acp-filter-group][hidden]{display:none}" +
      "[data-acp-task-id] [data-acp-filter-retained-turns]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0;font-size:11.5px}" +
      "[data-acp-task-id] [data-acp-retained-turns-label]{font-weight:600;color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "[data-acp-task-id] [data-acp-retained-turn-chip]{min-height:30px;padding:4px 9px;font-size:11.5px;line-height:1.25}" +
      "[data-acp-task-id] [data-acp-retained-turn-chip][aria-pressed=true]{border-color:color-mix(in srgb,#60a5fa 80%,CanvasText);background:color-mix(in srgb,#60a5fa 20%,Canvas);font-weight:650;box-shadow:inset 0 0 0 1px #60a5fa}" +
      "[data-acp-task-id] [data-acp-retained-turn-page]{min-height:30px;padding:4px 8px;font-size:11.5px;line-height:1.25}" +
      "[data-acp-task-id] [data-acp-toolbar] label{display:flex;align-items:center;gap:6px;font-size:11.5px;cursor:pointer;min-height:32px;max-width:100%}" +
      "[data-acp-task-id] [data-acp-toolbar] label:has(input:checked){color:CanvasText}" +
      "[data-acp-task-id] [data-acp-toolbar] label:has(input:disabled){opacity:.5;cursor:not-allowed}" +
      "[data-acp-task-id] [data-acp-toolbar] button{font-size:11.5px}" +
      "[data-acp-task-id] [data-acp-sort]{display:inline-flex;align-items:center;min-width:0;padding:0 10px;background:Canvas;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:7px}" +
      "[data-acp-task-id] [data-acp-sort] select{appearance:auto;font:inherit;min-width:16ch;max-width:100%;min-height:30px;background:Canvas;color:CanvasText;border:0;padding:3px 6px 3px 0;font-size:11.5px}" +
      "[data-acp-task-id] [data-acp-last-activity-filters]{display:grid;flex:1 1 auto;grid-template-columns:repeat(auto-fill,minmax(min(100%,205px),1fr));align-items:stretch;gap:6px 8px;min-width:0;width:100%}" +
      "[data-acp-task-id] [data-acp-last-activity-filters] label[data-acp-filter-chip]{--acp-filter-accent:#60a5fa;position:relative;box-sizing:border-box;display:grid;grid-template-columns:14px minmax(0,1fr);align-items:center;gap:7px;width:100%;min-height:32px;padding:5px 8px;border:1px solid color-mix(in srgb,CanvasText 22%,Canvas);border-radius:7px;background:Canvas;color:color-mix(in srgb,CanvasText 75%,Canvas);font-size:11.5px;line-height:1.3;cursor:pointer;text-align:left;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-last-activity-filters] label[data-acp-filter-chip]::before{content:'';width:14px;height:14px;box-sizing:border-box;border:1px solid currentColor;border-radius:3px;display:grid;place-items:center;font-size:11px;line-height:12px}" +
      "[data-acp-task-id] [data-acp-last-activity-filters] label[data-acp-filter-chip]:has(input:checked){border-color:color-mix(in srgb,var(--acp-filter-accent) 80%,CanvasText);background:color-mix(in srgb,var(--acp-filter-accent) 22%,Canvas);color:CanvasText;font-weight:600;box-shadow:inset 0 0 0 1px var(--acp-filter-accent)}" +
      "[data-acp-task-id] [data-acp-last-activity-filters] label[data-acp-filter-chip]:has(input:checked)::before{content:'\\2713';background:var(--acp-filter-accent);border-color:var(--acp-filter-accent);color:#111}" +
      "[data-acp-task-id] [data-acp-last-activity-filters] label[data-acp-filter-chip]:has(input:focus-visible){outline:2px solid Highlight;outline-offset:2px}" +
      "[data-acp-task-id] [data-acp-last-activity-filters] input{position:absolute;width:1px;height:1px;margin:0;clip-path:inset(50%);opacity:0;pointer-events:none}" +
      "[data-acp-task-id] [data-acp-role=investigator]{color:color-mix(in srgb,#22d3ee 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-role=planner]{color:color-mix(in srgb,#60a5fa 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-role=architect]{color:color-mix(in srgb,#c084fc 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-role=workhorse]{color:color-mix(in srgb,#4ade80 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-role=critic]{color:color-mix(in srgb,#fbbf24 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-role=code-reviewer]{color:color-mix(in srgb,#fb7185 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-agent-name]{font-weight:650;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-agent-kind=codex-acp],[data-acp-task-id] [data-acp-agent-kind=codex]{--acp-agent-accent:#60a5fa}" +
      "[data-acp-task-id] [data-acp-agent-kind=claude-code],[data-acp-task-id] [data-acp-agent-kind=claude]{--acp-agent-accent:#fb923c}" +
      "[data-acp-task-id] [data-acp-agent-kind=muse]{--acp-agent-accent:#a78bfa}" +
      "[data-acp-task-id] [data-acp-agent-kind=pi]{--acp-agent-accent:#22d3ee}" +
      "[data-acp-task-id] [data-acp-agent-kind=agy]{--acp-agent-accent:#2dd4bf}" +
      "[data-acp-task-id] [data-acp-agent-kind=grok-build]{--acp-agent-accent:#a3e635}" +
      "[data-acp-task-id] [data-acp-agent-kind=opencode]{--acp-agent-accent:#fb7185}" +
      "[data-acp-task-id] [data-acp-agent-kind=cursor]{--acp-agent-accent:#eab308}" +
      "[data-acp-task-id] [data-acp-agent-kind=deepseek]{--acp-agent-accent:#268bff}" +
      "[data-acp-task-id] [data-acp-agent-kind=mcode]{--acp-agent-accent:#c18aff}" +
      "[data-acp-task-id] [data-acp-agent-kind=mimo]{--acp-agent-accent:#ff87c2}" +
      "[data-acp-task-id] [data-acp-agent-kind=qwen-code]{--acp-agent-accent:#63e2c0}" +
      "[data-acp-task-id] [data-acp-agent-kind=vibe]{--acp-agent-accent:#a5b4fc}" +
      "[data-acp-task-id] [data-acp-facet-filters]{font-size:11.5px;min-width:0;margin:0}" +
      "[data-acp-task-id] [data-acp-facet-filters]>summary{display:inline-flex;align-items:center;gap:6px;cursor:pointer;list-style:none;width:fit-content;max-width:100%;padding:5px 10px;min-height:32px;box-sizing:border-box;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);border-radius:7px;background:Canvas;color:CanvasText;font-size:11.5px;font-weight:550}" +
      "[data-acp-role-filters]>summary,[data-acp-task-id] [data-acp-agent-filters]>summary{display:inline-flex;align-items:center;gap:6px;cursor:pointer;list-style:none;width:fit-content;max-width:100%;padding:5px 10px;min-height:32px;box-sizing:border-box;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);border-radius:7px;background:Canvas;color:CanvasText;font-size:11.5px;font-weight:550}" +
      "[data-acp-task-id] [data-acp-facet-filters]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-facet-filters]>summary::before{content:'▸';font-size:11px;opacity:.75}" +
      "[data-acp-task-id] [data-acp-facet-filters][open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-facet-filters] fieldset{border:0;padding:8px 0 2px;margin:0;display:flex;gap:6px 8px;flex-wrap:wrap}" +
      "[data-acp-task-id] [data-acp-facet-filters] label{display:flex;align-items:center;gap:6px;cursor:pointer}" +
      "[data-acp-task-id] [data-acp-filter-chip]{box-sizing:border-box;min-height:32px;padding:4px 10px;border:1px solid color-mix(in srgb,CanvasText 22%,Canvas);border-radius:7px;background:Canvas;font-size:11.5px;line-height:1.3;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-filter-chip]:has(input:checked){border-color:color-mix(in srgb,#60a5fa 65%,CanvasText);background:color-mix(in srgb,#60a5fa 14%,Canvas)}" +
      "[data-acp-task-id] [data-acp-filter-chip]:has(input:focus-visible){outline:2px solid Highlight;outline-offset:2px}" +
      "[data-acp-task-id] [data-acp-session-timing]{display:block;font-size:12px;font-weight:400;line-height:1.5;margin:4px 0 0;overflow-wrap:anywhere;color:color-mix(in srgb,CanvasText 75%,Canvas);font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-timing-state],[data-acp-task-id] [data-acp-timing-actor]{font-weight:600}" +
      "[data-acp-task-id] [data-acp-timing-state=working],[data-acp-task-id] [data-acp-timing-state=succeeded]{color:color-mix(in srgb,#22c55e 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-timing-state=recovering]{color:color-mix(in srgb,#a78bfa 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-timing-state=starting],[data-acp-task-id] [data-acp-timing-timestamp]{color:color-mix(in srgb,#22d3ee 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-timing-state=idle],[data-acp-task-id] [data-acp-timing-state=saved],[data-acp-task-id] [data-acp-timing-state=stale],[data-acp-task-id] [data-acp-timing-state=cancelling],[data-acp-task-id] [data-acp-timing-state=cancelled]{color:color-mix(in srgb,#eab308 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-timing-state=failed],[data-acp-task-id] [data-acp-timing-state=unavailable]{color:color-mix(in srgb,#ef4444 55%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-timing-actor=request]{color:color-mix(in srgb,#3b82f6 60%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-timing-actor=agent]{color:color-mix(in srgb,#a78bfa 60%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-snapshot-time]{display:block;font-size:11px;color:color-mix(in srgb,CanvasText 65%,Canvas);font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-failure-filter]{min-width:0;max-width:100%;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>[data-acp-failure-filter]{--acp-filter-accent:#f87171}" +
      "[data-acp-task-id] [data-acp-toolbar-row=status]>[data-acp-cancelled-filter]{--acp-filter-accent:#eab308}" +
      "[data-acp-task-id] [data-acp-toolbar] [data-acp-icon-button]{width:32px;height:32px;min-height:32px;flex:none;padding:0;font-size:16px;line-height:1}" +
      "[data-acp-task-id] [data-acp-session-shortcuts]{font-size:12px;margin:8px 0;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:8px;background:color-mix(in srgb,CanvasText 2%,Canvas)}" +
      "[data-acp-task-id] [data-acp-session-shortcuts]>summary{cursor:pointer;display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:8px 10px;list-style:none}" +
      "[data-acp-task-id] [data-acp-session-shortcuts]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-session-shortcuts]>summary::before{content:'▸';color:light-dark(#1d4ed8,#93c5fd)}" +
      "[data-acp-task-id] [data-acp-session-shortcuts][open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-shortcut-count]{font-weight:600;color:light-dark(#1d4ed8,#93c5fd)}" +
      "[data-acp-task-id] [data-acp-shortcut-hint]{margin-inline-start:auto;color:color-mix(in srgb,CanvasText 72%,Canvas)}" +
      "[data-acp-task-id] [data-acp-session-shortcuts]>:not(summary){margin-inline:10px}" +
      "[data-acp-task-id] [data-acp-shortcut-explanation]{margin:4px 0 2px;color:color-mix(in srgb,CanvasText 72%,Canvas);font-size:11.5px;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-session-links]{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:6px 0 12px}" +
      "[data-acp-task-id] [data-acp-session-links][hidden]{display:none}" +
      "[data-acp-task-id] [data-acp-activity-status]{font-size:13px;color:color-mix(in srgb,CanvasText 65%,Canvas);text-align:center;padding:26px 12px;margin:0;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-activity-status][data-acp-activity-severity=warning]{margin:8px 0;padding:8px 10px;border:1px solid color-mix(in srgb,#e8a23a 65%,transparent);border-radius:8px;background:color-mix(in srgb,#e8a23a 12%,Canvas);color:light-dark(#754200,#ffd17d);text-align:start;font-weight:600}" +
      "[data-acp-task-id] [data-acp-activity-status][data-acp-activity-severity=error]{margin:8px 12px;padding:5px 10px;border:1px solid light-dark(#b91c1c,#ff7680);border-radius:8px;background:color-mix(in srgb,currentColor 9%,Canvas);color:light-dark(#b91c1c,#ff7680);font-size:12px;font-weight:600;line-height:1.4;text-align:start}" +
      // Paging is a control for the session list, not another filter. It gets
      // its own frame beside the list, states the page it is on, and only the
      // available direction carries the accent, so the control the user can
      // act on is the one that stands out.
      "[data-acp-task-id] [data-acp-page-nav]{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;margin:2px 0 10px;padding:8px 12px;border:1px solid color-mix(in srgb,CanvasText 16%,transparent);border-radius:9px;background:color-mix(in srgb,CanvasText 3%,Canvas)}" +
      "[data-acp-task-id] [data-acp-page-nav][hidden]{display:none!important}" +
      "[data-acp-task-id] [data-acp-page-nav-status]{flex:1 1 20ch;min-width:0;font-size:12px;color:color-mix(in srgb,CanvasText 78%,Canvas);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-page-button]{min-height:34px;padding:5px 12px;font-size:12px;font-weight:600;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-page-button]:not(:disabled){border-color:color-mix(in srgb,#60a5fa 60%,CanvasText);background:color-mix(in srgb,#60a5fa 16%,Canvas);color:CanvasText;font-weight:650}" +
      "[data-acp-task-id] [data-acp-page-button][data-acp-page-direction=older]::after{content:'\\2192';font-size:13px;line-height:1;color:#60a5fa}" +
      "[data-acp-task-id] [data-acp-page-button][data-acp-page-direction=newer]::before{content:'\\2190';font-size:13px;line-height:1;color:#60a5fa}" +
      "[data-acp-task-id] [data-acp-page-button]:disabled{opacity:.7;border-color:color-mix(in srgb,CanvasText 16%,transparent);background:Canvas;color:color-mix(in srgb,CanvasText 50%,Canvas);cursor:not-allowed;box-shadow:none}" +
      "[data-acp-task-id] [data-acp-page-button]:disabled::before,[data-acp-task-id] [data-acp-page-button]:disabled::after{color:color-mix(in srgb,CanvasText 38%,Canvas)}" +
      "[data-acp-task-id] [data-acp-page-button]:focus-visible{outline:2px solid Highlight;outline-offset:2px;box-shadow:0 0 0 4px color-mix(in srgb,Highlight 22%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-footer]{display:flex;align-items:flex-start;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;padding-top:10px}" +
      "[data-acp-task-id] [data-acp-cost-details]{font-size:12px;min-width:0;flex:1 0 14ch}" +
      "[data-acp-task-id] [data-acp-cost-details]>summary{cursor:pointer;width:fit-content}" +
      "[data-acp-task-id] [data-acp-session-card]>summary{display:flex;align-items:flex-start;gap:8px;list-style:none}" +
      "[data-acp-task-id] [data-acp-session-card]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-session-card]>summary::before{content:'';flex:none;width:6px;height:6px;margin-block-start:.5em;margin-inline-start:2px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(-45deg);opacity:.7}" +
      "[data-acp-task-id] details[data-acp-session-card][open]>summary::before{transform:rotate(45deg);margin-block-start:.45em}" +
      "[data-acp-task-id] [data-acp-card-body]{display:grid;gap:4px;flex:1 1 auto;min-width:0}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-body]{grid-template-columns:minmax(0,1fr) fit-content(42%);grid-template-areas:'identity status' 'harness harness' 'timing timing';align-items:start}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-row=identity]{grid-area:identity;align-items:center}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-row=status]{grid-area:status;justify-content:flex-end;justify-self:end;text-align:right}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-status]{white-space:normal;overflow-wrap:anywhere}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-row=harness]{grid-area:harness}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-row=timing]{grid-area:timing}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-row=messages],[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-details]{display:none}" +
      "[data-acp-task-id] [data-acp-card-row]{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0;margin:0}" +
      "[data-acp-task-id] [data-acp-card-row=identity]{font-size:14px;font-weight:600;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-card-title]{font-weight:600}" +
      "[data-acp-task-id] [data-acp-card-row=status]{font-size:12px;font-weight:650;line-height:1.35}" +
      "[data-acp-task-id] [data-acp-card-row=status] [data-acp-card-status]{display:inline-flex;align-items:center;padding:1px 8px;border:1px solid color-mix(in srgb,currentColor 38%,transparent);border-radius:999px;font-size:11.5px;font-weight:700;background:color-mix(in srgb,currentColor 8%,Canvas)}" +
      "[data-acp-task-id] [data-acp-card-row=harness]{font-size:12.5px;line-height:1.4;color:color-mix(in srgb,CanvasText 80%,Canvas)}" +
      "[data-acp-task-id] [data-acp-card-row=harness]>:is([data-acp-session-model],[data-acp-session-tps])," +
      "[data-acp-task-id] details:not([open])>summary [data-acp-cost-card-row=harness]>:is([data-acp-cost-card-model],[data-acp-cost-card-tps]){" +
      "max-width:100%;padding:1px 6px;border:1px solid color-mix(in srgb,CanvasText 23%,transparent);border-radius:4px;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-session-tps]{font-weight:600;color:color-mix(in srgb,#f97316 70%,CanvasText);font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-session-tps][data-acp-tps-state=unreported]{font-weight:500;color:color-mix(in srgb,CanvasText 58%,Canvas)}" +
      "[data-acp-task-id] [data-acp-card-row=harness]>:is([data-acp-session-fast],[data-acp-session-slow])," +
      "[data-acp-task-id] details:not([open])>summary [data-acp-cost-card-row=harness]>:is([data-acp-cost-card-fast],[data-acp-cost-card-slow]){" +
      "max-width:100%;padding:1px 6px;border:1px solid color-mix(in srgb,currentColor 38%,transparent);border-radius:4px;background:color-mix(in srgb,currentColor 10%,Canvas);font-weight:600;overflow-wrap:anywhere}" +
      "[data-acp-task-id] :is([data-acp-session-fast],[data-acp-cost-card-fast]){color:light-dark(#166534,#86efac)}" +
      "[data-acp-task-id] :is([data-acp-session-slow],[data-acp-cost-card-slow]){color:light-dark(#5b21b6,#d4bbff)}" +
      "[data-acp-task-id] details[open]>summary [data-acp-cost-card-row=harness]>:is([data-acp-cost-card-fast],[data-acp-cost-card-slow]){font-weight:600}" +
      "[data-acp-task-id] [data-acp-card-row=timing]{display:flex;font-size:12px;font-weight:400;line-height:1.45;margin:0;padding-top:4px;border-top:1px solid color-mix(in srgb,CanvasText 10%,transparent);color:color-mix(in srgb,CanvasText 72%,Canvas);font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-card-row=messages]{grid-area:messages;font-size:12px;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-card-row=replacement]{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;line-height:1.4;color:color-mix(in srgb,#a78bfa 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-card-row=replacement] button{font-size:11.5px;padding:2px 8px;border-radius:6px;border:1px solid color-mix(in srgb,#a78bfa 65%,CanvasText);background:color-mix(in srgb,#a78bfa 12%,Canvas);color:inherit;cursor:pointer}" +
      "[data-acp-task-id] [data-acp-card-row=replacement] button:hover{background:color-mix(in srgb,#a78bfa 22%,Canvas)}" +
      "[data-acp-task-id] [data-acp-card-row=replacement] button:focus-visible{outline:2px solid Highlight;outline-offset:2px}" +
      "[data-acp-task-id] [data-acp-card-details]{color:color-mix(in srgb,#0d9488 62%,CanvasText);font-weight:650}" +
      "[data-acp-task-id] [data-acp-card-role],[data-acp-task-id] [data-acp-card-title],[data-acp-task-id] [data-acp-card-status]{min-width:0;max-width:100%;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-card-role]{flex:none;font-size:.8em;padding:2px 6px}" +
      "[data-acp-task-id] [data-acp-card-title],[data-acp-task-id] [data-acp-card-status]{flex:0 1 auto}" +
      "[data-acp-task-id] [data-acp-timing-time]{white-space:nowrap}" +
      "@container(max-width:560px){[data-acp-task-id] [data-acp-timing-time]{white-space:normal;overflow-wrap:anywhere}}" +
      "[data-acp-task-id] details[data-acp-session-card][open]>summary{padding:10px 12px;margin:0 0 10px;border-radius:8px;background:color-mix(in srgb,#a78bfa 7%,Canvas);border-bottom:1px solid color-mix(in srgb,#a78bfa 26%,CanvasText 14%)}" +
      "[data-acp-task-id] details[data-acp-session-card][open]>summary:focus-visible{outline:2px solid Highlight;outline-offset:2px}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-body]{grid-template-columns:minmax(0,1fr) minmax(0,auto);grid-template-areas:'identity status' 'harness harness' 'timing timing' 'messages messages';gap:6px 12px;align-items:start}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-row=identity]{grid-area:identity;align-items:center;gap:6px 8px}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-role]{line-height:1.2}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-title]{font-size:15.5px;font-weight:700;line-height:1.35;color:CanvasText}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-row=status]{grid-area:status;justify-self:end;align-self:start;justify-content:flex-end}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-row=harness]{grid-area:harness;font-size:12.5px}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-row=timing]{grid-area:timing;padding-top:6px}" +
      "@container(max-width:560px){[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-body]{grid-template-columns:minmax(0,1fr);grid-template-areas:'identity' 'status' 'harness' 'timing' 'messages';gap:5px}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-row=status]{justify-self:start;justify-content:flex-start}" +
      "[data-acp-task-id] details[data-acp-session-card][open] [data-acp-card-title]{font-size:14.5px}}" +
      "[data-acp-task-id] [data-acp-metrics-body]{--acp-timing-columns:minmax(0,1.55fr) minmax(0,1.25fr) minmax(0,1.2fr);--acp-timing-gap:16px;display:block;container-type:inline-size;margin:8px 0;border:1px solid var(--border,color-mix(in srgb,currentColor 18%,transparent));border-radius:10px;background:color-mix(in srgb,CanvasText 2%,Canvas);overflow:hidden}" +
      "[data-acp-task-id] [data-acp-session-details]{margin:8px 0;border:1px solid var(--border,color-mix(in srgb,currentColor 18%,transparent));border-radius:10px;background:color-mix(in srgb,CanvasText 2%,Canvas);overflow:hidden}" +
      "[data-acp-task-id] [data-acp-session-details-summary]{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;padding:9px 14px;cursor:pointer;list-style:none;font-size:12.5px;line-height:1.4;color:CanvasText;min-width:0}" +
      "[data-acp-task-id] [data-acp-session-details-summary]::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-session-details-summary]::before{content:'▸';flex:none;font-size:12px;line-height:1;color:color-mix(in srgb,#a78bfa 70%,CanvasText)}" +
      "[data-acp-task-id] details[data-acp-session-details][open]>[data-acp-session-details-summary]::before{content:'▾'}" +
      "[data-acp-task-id] details[data-acp-session-details][open]>[data-acp-session-details-summary]{border-bottom:1px solid var(--border,color-mix(in srgb,currentColor 16%,transparent));background:color-mix(in srgb,CanvasText 3%,Canvas)}" +
      "[data-acp-task-id] [data-acp-session-details-summary]:focus-visible{outline:2px solid Highlight;outline-offset:-2px}" +
      "[data-acp-task-id] [data-acp-session-details-title]{font-weight:650;flex:none}" +
      "[data-acp-task-id] [data-acp-session-details-note]{flex:1 1 18ch;min-width:0;color:color-mix(in srgb,CanvasText 70%,Canvas);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-session-details]>[data-acp-session-meta]{margin:0;border:0;border-radius:0;background:transparent}" +
      "[data-acp-task-id] [data-acp-session-card]>summary{font-size:13px;line-height:1.6;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-session-card],[data-acp-task-id] [data-acp-conversation],[data-acp-task-id] [data-acp-session-messages],[data-acp-task-id] [data-acp-message-card]{box-sizing:border-box;min-width:0;max-width:100%}" +
      "[data-acp-task-id] [data-acp-conversation]{margin:10px 0;padding:10px 12px;border:1px solid color-mix(in srgb,#60a5fa 32%,CanvasText 18%);border-radius:9px;background:color-mix(in srgb,#60a5fa 5%,Canvas)}" +
      "[data-acp-task-id] [data-acp-conversation]>summary{cursor:pointer;font-weight:600;line-height:1.5;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-message-title]{color:light-dark(#1d4ed8,#93c5fd);font-weight:700}" +
      "[data-acp-task-id] [data-acp-summary-part=host]{color:light-dark(#934600,#ffbc69)}" +
      "[data-acp-task-id] [data-acp-summary-part=agent]{color:light-dark(#6830a6,#d0a0ff)}" +
      "[data-acp-task-id] [data-acp-summary-part=last]{color:light-dark(#006e64,#56ddc5)}" +
      "[data-acp-task-id] [data-acp-summary-part=unknown]{color:light-dark(#596575,#aab6c6)}" +
      "[data-acp-task-id] [data-acp-message-body]{min-width:0;max-width:100%}" +
      "[data-acp-task-id] [data-acp-message-body] pre{max-width:100%;overflow:auto}" +
      "[data-acp-task-id] [data-acp-message-body] img{max-width:100%;height:auto}" +
      "[data-acp-task-id] [data-acp-session-links] button{max-width:100%;overflow-wrap:anywhere;text-align:left;font-size:12px;line-height:1.5;border-color:color-mix(in srgb,CanvasText 22%,Canvas);color:inherit}" +
      "[data-acp-task-id] [data-acp-diagnostics]{font-size:11px;color:color-mix(in srgb,CanvasText 65%,Canvas);margin:8px 0}" +
      "[data-acp-task-id] [data-acp-diagnostics]>summary{cursor:pointer}" +
      "[data-acp-task-id] [data-acp-diagnostics]>[data-acp-info-field]{margin-top:6px}" +
      "[data-acp-task-id] [data-acp-message-meta]{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr) minmax(0,1.7fr);gap:8px 12px;padding:8px 0;border-bottom:1px solid var(--border,color-mix(in srgb,currentColor 18%,transparent))}" +
      "[data-acp-task-id] [data-acp-read-status]{font-size:12px;color:color-mix(in srgb,CanvasText 65%,Canvas);margin:6px 0}" +
      "[data-acp-task-id] [data-acp-session-meta]{--acp-timing-columns:minmax(0,1.55fr) minmax(0,1.25fr) minmax(0,1.2fr);--acp-timing-gap:16px;display:block;container-type:inline-size;margin:8px 0;" +
      "border:1px solid var(--border,color-mix(in srgb,currentColor 18%,transparent));border-radius:10px;background:color-mix(in srgb,CanvasText 2%,Canvas);overflow:hidden}" +
      "[data-acp-task-id] [data-acp-session-row]{display:grid;grid-template-columns:var(--acp-timing-columns);gap:10px var(--acp-timing-gap);padding:12px 14px}" +
      "[data-acp-task-id] [data-acp-session-row=output]>[data-acp-session-field]{grid-column:1/-1}" +
      "[data-acp-task-id] [data-acp-output-path]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}" +
      "[data-acp-task-id] [data-acp-session-row=identity]{background:color-mix(in srgb,CanvasText 3%,Canvas)}" +
      "[data-acp-task-id] [data-acp-session-row=usage]{grid-template-columns:var(--acp-timing-columns)}" +
      "[data-acp-task-id] [data-acp-session-row=usage] [data-acp-usage-values]{display:flex;flex-direction:column;align-items:flex-start;gap:3px;min-width:0;max-width:100%}" +
      "[data-acp-task-id] [data-acp-session-row=usage] [data-acp-usage-value]{white-space:normal;overflow-wrap:anywhere;min-width:0;max-width:100%}" +
      "[data-acp-task-id] [data-acp-session-field=Requested] [data-acp-usage-values]{display:flex;flex-direction:column;align-items:flex-start;gap:3px;min-width:0;max-width:100%}" +
      "[data-acp-task-id] [data-acp-session-field=Requested] [data-acp-usage-value]{white-space:normal;overflow-wrap:anywhere;min-width:0;max-width:100%}" +
      "[data-acp-task-id] [data-acp-usage-values]{display:flex;flex-wrap:wrap;gap:4px 12px}" +
      "[data-acp-task-id] [data-acp-usage-value]{white-space:nowrap}" +
      // The request time is a list of measurements, one per line, like the
      // agent row. Inline text wraps into an unreadable run of fragments.
      "[data-acp-task-id] [data-acp-session-field='Request time']{grid-column:1/-1}" +
      "[data-acp-task-id] [data-acp-session-field='Request time'] [data-acp-usage-values]{display:flex;flex-direction:column;align-items:flex-start;gap:3px;min-width:0}" +
      "[data-acp-task-id] [data-acp-session-field='Request time'] [data-acp-usage-value]{max-width:100%;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-session-row]+[data-acp-session-row]{border-top:1px solid var(--border,color-mix(in srgb,currentColor 18%,transparent))}" +
      "[data-acp-task-id] [data-acp-session-field]{display:grid;align-content:start;gap:3px;min-width:0;overflow-wrap:anywhere;font-size:13px;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-session-field]>strong{font-size:11px;font-weight:650;letter-spacing:.025em;color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "@container(max-width:560px){[data-acp-task-id] [data-acp-session-row]{grid-template-columns:repeat(2,minmax(0,1fr))}" +
      "[data-acp-task-id] [data-acp-session-row=usage]{grid-template-columns:minmax(0,1fr)}" +
      "[data-acp-task-id] [data-acp-session-field=Requested],[data-acp-task-id] [data-acp-session-field=Path]{grid-column:1/-1}}" +
      "@container(max-width:560px){[data-acp-task-id] [data-acp-overview]{grid-template-columns:repeat(2,minmax(0,1fr))}" +
      "[data-acp-task-id] [data-acp-overview]>div:last-child{grid-column:1/-1}" +
      "[data-acp-task-id] [data-acp-filter-group]{grid-template-columns:minmax(0,1fr);gap:6px;padding:8px 10px}" +
      "[data-acp-task-id] [data-acp-filter-group]>strong{padding-top:0;line-height:1.3}" +
      "[data-acp-task-id] [data-acp-toolbar-row=scope] [data-acp-scope-filters],[data-acp-task-id] [data-acp-toolbar-row=status]{grid-template-columns:repeat(auto-fill,minmax(min(100%,185px),1fr))}" +
      "[data-acp-task-id] [data-acp-message-meta]{grid-template-columns:repeat(2,minmax(0,1fr))}" +
      "[data-acp-task-id] [data-acp-message-meta]>:last-child{grid-column:1/-1}}" +
      "@container(max-width:300px){[data-acp-task-id] [data-acp-toolbar-row=scope] [data-acp-scope-filters],[data-acp-task-id] [data-acp-toolbar-row=status]{grid-template-columns:minmax(0,1fr)}}" +
      // Official 26.915 resets every form control with
      // "input,textarea,select,optgroup{appearance:none}", so this panel's two
      // unclassed checkboxes lose their box and tick entirely. Same restore as
      // the dialog and turn-picker stylesheets, radios included.
      "[data-acp-task-id] input[type=checkbox],[data-acp-task-id] input[type=radio]{appearance:auto;border:initial;border-radius:initial;background-color:initial;flex:none;width:auto;height:auto;margin:0}" +
      "[data-acp-task-id] [data-acp-activity-footer] { align-items: flex-start; }\n" +
      "[data-acp-task-id] [data-acp-cost-details] { flex:1 1 100%; width:100%; min-width:0; font-size:13px; }\n" +
      "[data-acp-task-id] [data-acp-cost-details]>summary { width:auto; padding:8px 12px; border-left:3px solid #fbbf24; border-radius:6px; background:color-mix(in srgb,#fbbf24 9%,Canvas); color:color-mix(in srgb,#fbbf24 65%,CanvasText); font-size:14px; font-weight:700; }\n" +
      "[data-acp-task-id] [data-acp-cost-toolbar] { display:flex; flex-wrap:wrap; align-items:center; gap:8px 10px; min-height:40px; padding-block:8px; padding-inline:0; margin:0; border-top:1px solid color-mix(in srgb,CanvasText 15%,transparent); box-sizing:border-box; }\n" +
      "[data-acp-task-id] [data-acp-cost-toolbar] button { min-height:30px; padding:4px 12px; font-size:12px; }\n" +
      "[data-acp-task-id] [data-acp-cost-status] { flex:1 1 18ch; min-width:0; text-align:end; font-size:12px; font-variant-numeric:tabular-nums; color:color-mix(in srgb,CanvasText 70%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-cards] { display:grid; gap:10px; min-width:0; container-type:inline-size; container-name:acp-cost; }\n" +
      "[data-acp-task-id] details[data-acp-cost-card] { display:block; min-width:0; border:1px solid color-mix(in srgb,CanvasText 14%,transparent); border-radius:12px; background:color-mix(in srgb,CanvasText 2.5%,Canvas); }\n" +
      "[data-acp-task-id] details[data-acp-cost-card][open] { background:color-mix(in srgb,CanvasText 4%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-group-items] { display:grid; gap:10px; padding:12px var(--acp-cost-inset,14px) 14px; }\n" +
      "[data-acp-task-id] [data-acp-cost-controls]{min-width:0;margin:10px 0;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:12px;background:Canvas}" +
      "[data-acp-task-id] [data-acp-cost-models]>summary{padding:11px 14px;cursor:pointer;font-weight:650}" +
      "[data-acp-task-id] [data-acp-cost-model-rows]{display:grid;gap:6px;padding:0 14px 12px;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-rows] label{display:inline-flex;gap:8px;align-items:baseline;cursor:pointer;overflow-wrap:anywhere;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-row]{display:grid;gap:2px;padding:6px 8px;border:1px solid color-mix(in srgb,CanvasText 10%,transparent);border-radius:8px;background:Canvas;min-width:0;overflow-wrap:anywhere}" +
      "[data-acp-task-id] [data-acp-cost-model-row][data-acp-cost-model-selected=true]{background:color-mix(in srgb,light-dark(#1d4ed8,#68adff) 7%,Canvas);border-color:color-mix(in srgb,light-dark(#1d4ed8,#68adff) 35%,transparent)}" +
      "[data-acp-task-id] [data-acp-cost-model-row][data-acp-cost-model-selected=false]{background:color-mix(in srgb,CanvasText 2%,Canvas)}" +
      "[data-acp-task-id] [data-acp-cost-model-row]>div,[data-acp-task-id] [data-acp-cost-model-metrics]{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 10px;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-metrics],[data-acp-task-id] [data-acp-cost-model-rows]>small{color:color-mix(in srgb,CanvasText 72%,Canvas);font-size:.85em}" +
      "[data-acp-task-id] [data-acp-cost-model-name]{color:light-dark(#6b3cc4,#c9adff);font-weight:650;overflow-wrap:anywhere;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-row] [data-acp-agent-name]{color:light-dark(#1d4ed8,#68adff);font-weight:650;overflow-wrap:anywhere;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-sessions]{color:CanvasText;overflow-wrap:anywhere;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-cost]{font-variant-numeric:tabular-nums;overflow-wrap:anywhere;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-cost][data-acp-cost-model-reported=true]{color:color-mix(in srgb,#f59e0b 70%,CanvasText);font-weight:650}" +
      "[data-acp-task-id] [data-acp-cost-model-cost][data-acp-cost-model-reported=false]{color:color-mix(in srgb,CanvasText 58%,Canvas);font-weight:500}" +
      "[data-acp-task-id] [data-acp-cost-model-share]{font-variant-numeric:tabular-nums;overflow-wrap:anywhere;min-width:0}" +
      "[data-acp-task-id] [data-acp-cost-model-share=cost]{color:color-mix(in srgb,#f59e0b 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-cost-model-share=output]{color:color-mix(in srgb,#4ade80 65%,CanvasText)}" +
      "[data-acp-task-id] details[data-acp-cost-card][data-acp-cost-kind=session] { margin:0; }\n" +
      "[data-acp-task-id] details[data-acp-cost-card] [data-acp-info-field='Agent'],[data-acp-task-id] details[data-acp-cost-card] [data-acp-info-field='Session'] { display:none; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-summary] { display:flex; flex-wrap:wrap; align-items:center; gap:4px 12px; min-height:44px; padding:10px var(--acp-cost-inset,14px); box-sizing:border-box; cursor:pointer; list-style:none; border-radius:12px; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] details[data-acp-cost-card]:is([data-acp-cost-kind=session],[data-acp-cost-kind=combined])>[data-acp-cost-card-summary] { align-items:flex-start; flex-wrap:nowrap; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-summary]::-webkit-details-marker { display:none; }\n" +
      "[data-acp-task-id] [data-acp-cost-group-heading]{display:flex;flex:1 1 12rem;flex-wrap:wrap;align-items:baseline;min-width:0;gap:4px 10px}" +
      "[data-acp-task-id] [data-acp-cost-group-name]{font-size:14px;font-weight:700;line-height:1.35}" +
      "[data-acp-task-id] [data-acp-cost-group-heading] [data-acp-cost-card-detail]{font-size:11.5px;color:color-mix(in srgb,CanvasText 68%,Canvas);white-space:nowrap}" +
      "[data-acp-task-id] details[data-acp-cost-card][open]>summary:has(>[data-acp-cost-group-heading]){background:color-mix(in srgb,#3b82f6 7%,Canvas);border-radius:12px 12px 0 0;border-bottom:1px solid color-mix(in srgb,CanvasText 14%,transparent)}" +
      "[data-acp-task-id] [data-acp-cost-card-summary]::before { content:''; flex:none; width:6px; height:6px; margin-inline-end:2px; border-right:2px solid currentColor; border-bottom:2px solid currentColor; transform:rotate(-45deg); opacity:.7; }\n" +
      "[data-acp-task-id] details[data-acp-cost-card]:is([data-acp-cost-kind=session],[data-acp-cost-kind=combined])>[data-acp-cost-card-summary]::before { margin-block-start:.45em; }\n" +
      "[data-acp-task-id] details[data-acp-cost-card][open]>[data-acp-cost-card-summary]::before { transform:rotate(45deg); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-body]{display:grid;grid-template-columns:minmax(0,1fr) fit-content(42%);grid-template-areas:'identity status' 'harness harness' 'cost cost';gap:6px 12px;flex:1 1 auto;min-width:0;align-items:start}" +
      "[data-acp-task-id] [data-acp-cost-card-row=identity]{grid-area:identity;align-items:center}" +
      "[data-acp-task-id] [data-acp-cost-card-row=status]{grid-area:status;justify-self:end;justify-content:flex-end;text-align:right}" +
      "[data-acp-task-id] [data-acp-cost-card-row=harness]{grid-area:harness}" +
      "[data-acp-task-id] [data-acp-cost-card-row=cost]{grid-area:cost}" +
      "[data-acp-task-id] [data-acp-cost-card-row] { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 8px; min-width:0; margin:0; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-row=identity] { font-size:14px; font-weight:650; line-height:1.4; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-role] { font-size:.8em; font-weight:600; padding:2px 6px; border:1px solid currentColor; border-radius:4px; flex:none; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-row=harness] { font-size:12.5px; line-height:1.4; color:color-mix(in srgb,CanvasText 80%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-agent] { font-weight:650; color:CanvasText; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-model] { color:light-dark(#6b3cc4,#c9adff); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-tps] { font-weight:600; color:color-mix(in srgb,#f97316 70%,CanvasText); font-variant-numeric:tabular-nums; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-tps][data-acp-tps-state=unreported] { font-weight:500; color:color-mix(in srgb,CanvasText 58%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-row=cost] { padding-top:4px; border-top:1px solid color-mix(in srgb,CanvasText 10%,transparent); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-body] [data-acp-cost-card-cost] { margin-inline-start:0; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-title] { flex:0 1 auto; min-width:0; font-size:14px; font-weight:650; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-summary] [data-acp-agent-name] { font-size:14px; font-weight:650; min-width:0; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-detail] { flex:1 1 12ch; display:flex; flex-wrap:wrap; align-items:center; gap:4px 6px; min-width:0; font-size:12px; color:color-mix(in srgb,CanvasText 70%,Canvas); overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-task] { min-width:0; color:CanvasText; font-size:13px; font-weight:650; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-status] { display:inline-flex; align-items:center; max-width:100%; padding:2px 7px; border:1px solid color-mix(in srgb,currentColor 45%,transparent); border-radius:999px; font-size:11px; font-weight:700; line-height:1.3; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-status][data-acp-status-tone=active] { color:light-dark(#166534,#86efac); background:color-mix(in srgb,#22c55e 12%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-status][data-acp-status-tone=waiting] { color:light-dark(#92400e,#fcd34d); background:color-mix(in srgb,#f59e0b 12%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-status][data-acp-status-tone=failed] { color:light-dark(#991b1b,#fca5a5); background:color-mix(in srgb,#ef4444 12%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-status][data-acp-status-tone=complete] { color:light-dark(#1e40af,#93c5fd); background:color-mix(in srgb,#3b82f6 12%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-status][data-acp-status-tone=neutral] { color:color-mix(in srgb,CanvasText 75%,Canvas); background:color-mix(in srgb,CanvasText 6%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-cost] { margin-inline-start:auto; display:flex; flex-wrap:wrap; align-items:baseline; gap:0 8px; font-variant-numeric:tabular-nums; }\n" +
      "[data-acp-task-id] details[data-acp-cost-card]:not([data-acp-cost-kind=agent])[open]>[data-acp-cost-card-summary] :is([data-acp-cost-card-row=cost],[data-acp-cost-card-cost]) { display:none; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-cost-label] { font-size:11px; font-weight:600; letter-spacing:.035em; text-transform:uppercase; color:color-mix(in srgb,CanvasText 62%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-cost-value] { font-size:14px; font-weight:650; }\n" +
      "[data-acp-task-id] [data-acp-cost-card-cost='known'] [data-acp-cost-card-cost-value] { color:color-mix(in srgb,#f59e0b 70%,CanvasText); }\n" +
      "[data-acp-task-id] [data-acp-cost-card-cost='unreported'] [data-acp-cost-card-cost-value] { font-weight:500; color:color-mix(in srgb,CanvasText 65%,Canvas); }\n" +
      // Recalibrated collapsed summary readability across session cards and per-session Cost breakdown cards.
      collapsedSummaryCard + ">summary{font-size:13px;line-height:1.4;gap:7px}" +
      collapsedSummaryCard + ">summary::before{width:5.5px;height:5.5px;margin-block-start:.48em}" +
      "[data-acp-task-id] details[data-acp-session-card]:not([open]) [data-acp-card-body]{row-gap:6px;column-gap:10px}" +
      "[data-acp-task-id] details[data-acp-cost-card]:is([data-acp-cost-kind=session],[data-acp-cost-kind=combined]):not([open])>[data-acp-cost-card-summary]{padding:12px var(--acp-cost-inset,14px);min-height:92px}" +
      "[data-acp-task-id] details[data-acp-cost-card]:is([data-acp-cost-kind=session],[data-acp-cost-kind=combined]):not([open]) [data-acp-cost-card-body]{row-gap:6px;column-gap:10px}" +
      collapsedSummaryCard + " :is([data-acp-card-row],[data-acp-cost-card-row]){gap:2px 7px}" +
      collapsedSummaryCard + " :is([data-acp-card-row=identity],[data-acp-cost-card-row=identity]){font-size:13.5px;line-height:1.35}" +
      collapsedSummaryCard + " :is([data-acp-card-role],[data-acp-cost-card-role]){font-size:11px;line-height:1.25;padding:1px 6px}" +
      collapsedSummaryCard + " [data-acp-cost-card-task]{font-size:13px;line-height:1.35}" +
      collapsedSummaryCard + " :is([data-acp-card-row=status],[data-acp-cost-card-row=status]){font-size:11px;line-height:1.3}" +
      collapsedSummaryCard + " :is([data-acp-card-row=status] [data-acp-card-status],[data-acp-cost-card-row=status] [data-acp-cost-card-status]){padding:1.5px 7px;font-size:11px;line-height:1.25}" +
      collapsedSummaryCard + " :is([data-acp-card-row=harness],[data-acp-cost-card-row=harness]){font-size:12px;line-height:1.35}" +
      collapsedSummaryCard + " :is([data-acp-agent-name],[data-acp-cost-card-agent]){font-size:12px;line-height:1.35}" +
      collapsedSummaryCard + " :is([data-acp-session-model],[data-acp-session-tps],[data-acp-cost-card-model],[data-acp-cost-card-tps]){padding:1px 6px}" +
      collapsedSummaryCard + " [data-acp-card-row=timing]{font-size:11.5px;line-height:1.35;padding-top:4px}" +
      collapsedSummaryCard + " [data-acp-cost-card-row=cost]{padding-top:6px}" +
      collapsedSummaryCard + " [data-acp-cost-card-cost-label]{font-size:11px;line-height:1.3}" +
      collapsedSummaryCard + " [data-acp-cost-card-cost-value]{font-size:13.5px;line-height:1.3}" +
      "[data-acp-task-id] details[data-acp-cost-card] [data-acp-info-field]>* { min-width:0; max-width:100%; }\n" +
      "[data-acp-task-id] [data-acp-info-field=Context] [data-acp-usage-values] { display:flex; flex-direction:column; align-items:flex-start; gap:3px; min-width:0; }\n" +
      "[data-acp-task-id] [data-acp-info-field=Context] [data-acp-usage-value] { white-space:normal; overflow-wrap:anywhere; max-width:100%; }\n" +
      "[data-acp-task-id] details[data-acp-cost-card] [data-acp-session-id],[data-acp-task-id] details[data-acp-cost-card] [data-acp-provider-session-id] { display:inline-block; box-sizing:border-box; min-width:0; max-width:100%; white-space:normal; overflow-wrap:anywhere; }\n" +
      "@container(max-width:560px) {\n" +
      " [data-acp-task-id] [data-acp-cost-details] { --acp-cost-inset:12px; }\n" +
      " [data-acp-task-id] [data-acp-cost-group-items] { padding:10px var(--acp-cost-inset,12px) 12px; }\n" +
      "}\n" +
      "[data-acp-task-id] [data-acp-cost-row]{display:grid;grid-template-columns:repeat(var(--acp-cost-columns,4),minmax(0,1fr));gap:10px;align-items:stretch;padding:14px var(--acp-cost-inset,14px) 2px;margin:0;min-width:0;font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-cost-row]:not(:has(>[data-acp-cost-metric-panel=speed])){--acp-cost-columns:3}" +
      "[data-acp-task-id] [data-acp-cost-metric-panel]{display:flex;flex-direction:column;min-width:0;padding:13px 12px;gap:11px;overflow-wrap:anywhere;border:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:8px;background:color-mix(in srgb,CanvasText 3%,Canvas)}" +
      "[data-acp-task-id] [data-acp-cost-summary-models]{display:grid;gap:7px}" +
      "[data-acp-task-id] [data-acp-cost-kind=all] [data-acp-cost-summary-models]>div+div{position:relative}" +
      "[data-acp-task-id] [data-acp-cost-kind=all] [data-acp-cost-summary-models]>div+div::before{content:'';position:absolute;inset-inline:0;inset-block-start:-4px;border-top:1px solid color-mix(in srgb,CanvasText 13%,transparent)}" +
      "[data-acp-task-id] [data-acp-cost-summary-models] ul{display:grid;gap:2px;margin:2px 0 0;padding:0;list-style:none;font-size:12px}" +
      "[data-acp-task-id] [data-acp-cost-metric-panel]>[data-acp-info-field]+[data-acp-info-field]{padding-top:10px;border-top:1px solid color-mix(in srgb,CanvasText 13%,transparent)}" +
      "[data-acp-task-id] [data-acp-cost-row] [data-acp-info-field]>strong{font-size:11px;text-transform:uppercase;letter-spacing:.035em;color:color-mix(in srgb,CanvasText 68%,Canvas)}" +
      "[data-acp-task-id] [data-acp-cost-row] [data-acp-known-cost-value]{color:color-mix(in srgb,#f59e0b 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-cost-row] [data-acp-usage-values]{display:flex;flex-direction:column;align-items:flex-start;gap:3px}" +
      "[data-acp-task-id] [data-acp-cost-row] [data-acp-coverage-values]{display:grid;gap:3px}" +
      "[data-acp-task-id] [data-acp-cost-row] [data-acp-coverage-values]>[role=listitem]{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:2px 8px}" +
      "[data-acp-task-id] [data-acp-coverage-label]{color:CanvasText;font-weight:550}" +
      "[data-acp-task-id] [data-acp-coverage-count]{color:CanvasText;font-weight:750;font-variant-numeric:tabular-nums}" +
      "[data-acp-task-id] [data-acp-coverage-qualifier]{font-size:.9em}" +
      "[data-acp-task-id] [data-acp-cost-row]>[data-acp-cost-metric=identity]{grid-column:1/-1}" +
      "[data-acp-task-id] [data-acp-cost-row]>[data-acp-cost-metric=identity]>span{font-size:14px;font-weight:700}" +
      "[data-acp-task-id] [data-acp-cost-row] [data-acp-cost-metric=cost]>span{font-size:16px;font-weight:700}" +
      "[data-acp-task-id] [data-acp-cost-row] :is([data-acp-cost-metric=coverage],[data-acp-cost-metric=token-coverage]){font-size:12px;color:color-mix(in srgb,CanvasText 75%,Canvas)}" +
      "@container acp-cost (max-width:48rem){[data-acp-task-id] [data-acp-cost-row]{grid-template-columns:repeat(2,minmax(0,1fr))}}" +
      "@container acp-cost (max-width:26rem){[data-acp-task-id] [data-acp-cost-row]{grid-template-columns:minmax(0,1fr)}}" +
      // One card per session behind an agent's aggregate. It carries the model
      // that ran the session, so two sessions of one agent are told apart.
      "[data-acp-task-id] [data-acp-cost-session-row] {\n" +
      " --acp-timing-columns:minmax(0,1.55fr) minmax(0,1.25fr) minmax(0,1.2fr); display:grid; grid-template-columns:var(--acp-timing-columns);\n" +
      " grid-template-areas:'model mode cost' 'acp-id provider-id .' 'usage-divider usage-divider usage-divider' 'tokens speed .' 'request-time request-time request-time' 'context context context';\n" +
      " gap:10px 18px; padding:12px 14px 14px; border-top:1px solid color-mix(in srgb,CanvasText 12%,transparent); margin:0; min-width:0; font-variant-numeric:tabular-nums;\n" +
      "}\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field] { min-width:0; gap:4px; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]>strong { font-size:11px; text-transform:uppercase; letter-spacing:.035em; color:color-mix(in srgb,CanvasText 62%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(1) { grid-area:session; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(1)>span { font-size:14px; font-weight:650; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(2) { grid-area:model; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(3) { grid-area:cost; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(3)>span { font-size:14px; font-weight:650; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row] [data-acp-known-cost-value] { color:color-mix(in srgb,#f59e0b 70%,CanvasText); }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(4) { grid-area:tokens; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(5) { grid-area:speed; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(6) { grid-area:request-time; padding-top:2px; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(7) { grid-area:context; padding-top:2px; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(8) { grid-area:acp-id; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field]:nth-child(9) { grid-area:provider-id; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row]>[data-acp-info-field='Mode'] { grid-area:mode; }\n" +
      "[data-acp-task-id] [data-acp-cost-session-row] [data-acp-usage-values] { display:flex; flex-direction:column; align-items:flex-start; gap:3px; }\n" +
      "@container(max-width:560px) {\n" +
      " [data-acp-task-id] [data-acp-cost-session-row] { grid-template-columns:repeat(2,minmax(0,1fr)); grid-template-areas:'model mode' 'cost cost' 'acp-id provider-id' 'usage-divider usage-divider' 'tokens speed' 'request-time request-time' 'context context'; gap:9px 14px; padding:10px 12px 12px; }\n" +
      "}\n" +
      // The one card of an agent that ran a single session. It stands where
      // the aggregate and the session card stood, so it names the agent
      // beside the session and keeps the session's own measurements.
      "[data-acp-task-id] [data-acp-cost-combined-row] {\n" +
      " --acp-timing-columns:minmax(0,1.55fr) minmax(0,1.25fr) minmax(0,1.2fr); display:grid; grid-template-columns:var(--acp-timing-columns);\n" +
      " grid-template-areas:'model mode cost' 'acp-id provider-id .' 'usage-divider usage-divider usage-divider' 'tokens speed .' 'request-time request-time request-time' 'context context context';\n" +
      " gap:10px 18px; padding:12px 14px 14px; border-top:1px solid color-mix(in srgb,CanvasText 12%,transparent); margin:0; min-width:0; font-variant-numeric:tabular-nums;\n" +
      "}\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field] { min-width:0; gap:4px; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]>strong { font-size:11px; text-transform:uppercase; letter-spacing:.035em; color:color-mix(in srgb,CanvasText 62%,Canvas); }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(1) { grid-area:agent; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(1)>span { font-size:15px; font-weight:700; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(2) { grid-area:session; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(2)>span { font-size:14px; font-weight:650; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(3) { grid-area:model; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(4) { grid-area:cost; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(4)>span { font-size:14px; font-weight:650; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row] [data-acp-known-cost-value] { color:color-mix(in srgb,#f59e0b 70%,CanvasText); }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(5) { grid-area:tokens; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(6) { grid-area:speed; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(7) { grid-area:request-time; padding-top:2px; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(8) { grid-area:context; padding-top:2px; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(9) { grid-area:acp-id; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field]:nth-child(10) { grid-area:provider-id; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row]>[data-acp-info-field='Mode'] { grid-area:mode; }\n" +
      "[data-acp-task-id] [data-acp-cost-combined-row] [data-acp-usage-values] { display:flex; flex-direction:column; align-items:flex-start; gap:3px; }\n" +
      "@container(max-width:560px) {\n" +
      " [data-acp-task-id] [data-acp-cost-combined-row] { grid-template-columns:repeat(2,minmax(0,1fr)); grid-template-areas:'model mode' 'cost cost' 'acp-id provider-id' 'usage-divider usage-divider' 'tokens speed' 'request-time request-time' 'context context'; gap:9px 14px; padding:10px 12px 12px; }\n" +
      "}\n" +
      "[data-acp-task-id] [data-acp-request-timing-grid] { display:grid; grid-template-columns:var(--acp-timing-columns,repeat(3,minmax(0,1fr))); gap:12px var(--acp-timing-gap,18px); min-width:0; }\n" +
      "[data-acp-task-id] [data-acp-request-timing-cell] { display:flex; flex-direction:column; align-items:flex-start; gap:4px; min-width:0; overflow-wrap:anywhere; }\n" +
      "[data-acp-task-id] [data-acp-request-timing-cell] [data-acp-usage-values] { min-width:0; max-width:100%; }\n" +
      "[data-acp-task-id] [data-acp-request-timing-cell] [data-acp-usage-value] { white-space:normal; overflow-wrap:anywhere; min-width:0; max-width:100%; }\n" +
      "[data-acp-task-id] [data-acp-request-timing-cell]>strong { font-size:11px; color:color-mix(in srgb,CanvasText 62%,Canvas); }\n" +
      "[data-acp-task-id] :is([data-acp-cost-row],[data-acp-cost-session-row],[data-acp-cost-combined-row])::before { content:''; grid-area:usage-divider; border-top:1px solid color-mix(in srgb,CanvasText 16%,transparent); margin:0 -14px; }\n" +
      "[data-acp-task-id] :is([data-acp-cost-row],[data-acp-cost-session-row],[data-acp-cost-combined-row])>[data-acp-info-field][data-acp-info-field='Request time'],\n" +
      "[data-acp-task-id] :is([data-acp-cost-row],[data-acp-cost-session-row],[data-acp-cost-combined-row])>[data-acp-info-field][data-acp-info-field='Context'] { border-top:1px solid color-mix(in srgb,CanvasText 16%,transparent); margin:0 -14px; padding:10px 14px 0; }\n" +
      "@container(max-width:560px) {\n" +
      " [data-acp-task-id] [data-acp-request-timing-grid] { grid-template-columns:1fr; }\n" +
      " [data-acp-task-id] :is([data-acp-cost-row],[data-acp-cost-session-row],[data-acp-cost-combined-row])::before { margin:0 -12px; }\n" +
      " [data-acp-task-id] :is([data-acp-cost-row],[data-acp-cost-session-row],[data-acp-cost-combined-row])>[data-acp-info-field][data-acp-info-field='Request time'],\n" +
      " [data-acp-task-id] :is([data-acp-cost-row],[data-acp-cost-session-row],[data-acp-cost-combined-row])>[data-acp-info-field][data-acp-info-field='Context'] { margin:0 -12px; padding:10px 12px 0; }\n" +
      "}\n" +
      "[data-acp-task-id] [data-acp-cost-row]::before{content:none}\n" +
      "[data-acp-task-id] [data-acp-usage-values]>[data-acp-usage-value]+[data-acp-usage-value]{border-inline-start:1px solid color-mix(in srgb,CanvasText 16%,transparent);padding-inline-start:10px}" +
      "[data-acp-task-id] :is([data-acp-session-row=usage],[data-acp-session-field=Requested],[data-acp-session-field='Request time'],[data-acp-info-field=Context],[data-acp-cost-row],[data-acp-cost-session-row],[data-acp-cost-combined-row]) [data-acp-usage-values]>[data-acp-usage-value]+[data-acp-usage-value]{border-inline-start:0;padding-inline-start:0;padding-top:3px;border-top:1px dashed color-mix(in srgb,CanvasText 11%,transparent);width:100%}" +
      "[data-acp-task-id] [data-acp-coverage-values]>[role=listitem]+[role=listitem]{padding-top:3px;border-top:1px dashed color-mix(in srgb,CanvasText 11%,transparent);width:100%}" +
      "[data-acp-task-id] [data-acp-activity-details]{border-radius:12px}" +
      "[data-acp-task-id] [data-acp-activity-details]{--acp-activity-surface:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas))}" +
      "[data-acp-task-id] [data-acp-activity-details][open]{border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:12px;background:var(--acp-activity-surface)}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:4px 8px;padding:9px 14px;list-style:none;min-width:0;box-sizing:border-box}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary:has(>[data-acp-summary-lower]>[data-acp-summary-action]){padding-inline-end:8px}" +
      "[data-acp-task-id] [data-acp-activity-details]:not([open])>summary{border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:12px;background:var(--acp-activity-surface)}" +
      "[data-acp-task-id] [data-acp-activity-details][open]>summary{border-bottom:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:11px 11px 0 0;background:var(--acp-activity-surface)}" +
      "[data-acp-task-id] [data-acp-activity-details][open]>summary:focus-visible{outline-offset:-2px}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary:has(>[data-acp-summary-lower]>[data-acp-summary-action]:only-child){display:flex;flex-wrap:wrap}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary:has(>[data-acp-summary-lower]>[data-acp-summary-action]:only-child)>[data-acp-summary-lower]{margin-inline-start:auto}" +
      "[data-acp-task-id] [data-acp-summary-lower]{grid-column:2;display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0}" +
      "[data-acp-task-id] [data-acp-summary-lower]>[data-acp-summary-action]{display:inline-flex;min-width:0;margin-inline-start:auto}" +
      "[data-acp-task-id] [data-acp-summary-action] [data-acp-workbench-status]:not(:empty){margin-inline-start:6px}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary>[data-acp-summary-kind=title]{white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-summary-lower]>[data-acp-summary-row]{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;min-width:0;font-size:.9em}" +
      "[data-acp-task-id] [data-acp-summary-lower]>[data-acp-summary-row]>[data-acp-summary-kind]{display:inline-flex;flex:none;align-items:center;box-sizing:border-box;padding:1.5px 8px;border:1px solid color-mix(in srgb,currentColor 38%,transparent);border-radius:999px;background:transparent;font-size:11.5px;font-weight:600;line-height:1.3;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary::before{content:'▸';display:inline-block;color:color-mix(in srgb,#60a5fa 65%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-activity-details][open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-summary-kind=turn]{color:color-mix(in srgb,#60a5fa 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-summary-kind=open]{color:color-mix(in srgb,#4ade80 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-summary-kind=waiting]{color:color-mix(in srgb,#22d3ee 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-summary-kind=problem]{color:color-mix(in srgb,#fb7185 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-overview-section],[data-acp-task-id] [data-acp-sessions-section]{min-width:0;padding:14px;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;background:var(--acp-activity-surface,var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas)))}" +
      "[data-acp-task-id] [data-acp-overview]{padding:0;border:0}" +
      "[data-acp-task-id] [data-acp-toolbar]{margin:0;padding:0 14px}" +
      "[data-acp-task-id] [data-acp-resume-details]{margin:0;padding:0 14px;border-color:color-mix(in srgb,CanvasText 18%,transparent);background:var(--acp-activity-surface,var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas)))}" +
      "[data-acp-task-id] [data-acp-resume-details][open]{background:var(--acp-activity-surface,var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas)))}" +
      "[data-acp-task-id] [data-acp-resume-details]>summary::before{background:#a78bfa;box-shadow:0 0 0 3px color-mix(in srgb,#a78bfa 25%,Canvas)}" +
      "[data-acp-task-id] [data-acp-toolbar]{background:var(--acp-activity-surface,var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas)))}" +
      "[data-acp-task-id] [data-acp-section-title=filters],[data-acp-task-id] [data-acp-section-title=sessions]{margin:0;padding:0;border:0;background:transparent;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-toolbar]>summary::before{color:CanvasText}" +
      "[data-acp-task-id] [data-acp-sessions-section]{display:block;padding:0 14px}" +
      "[data-acp-task-id] [data-acp-sessions-section]>summary{display:flex;align-items:center;gap:8px;padding:11px 0;cursor:pointer;list-style:none;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-sessions-section]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-sessions-section]>summary::before{content:'▸'}" +
      "[data-acp-task-id] [data-acp-sessions-section][open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-sessions-content]{display:grid;gap:12px;padding-bottom:12px}" +
      "[data-acp-task-id] [data-acp-filter-summary]{margin:0}" +
      "[data-acp-task-id] [data-acp-session-group-body]{gap:10px;padding:12px 14px 14px}" +
      "@container(max-width:560px){[data-acp-task-id] [data-acp-session-group-body]{padding:10px 12px 12px}}" +
      "[data-acp-task-id] [data-acp-session-group-body]>[data-acp-session-card],[data-acp-task-id] [data-acp-session-card]{border:1px solid color-mix(in srgb,CanvasText 16%,transparent);border-radius:10px;padding:12px 14px;background:color-mix(in srgb,CanvasText 2%,Canvas)}" +
      "[data-acp-task-id] [data-acp-session-group-body]>details[data-acp-session-card]:not([open]),[data-acp-task-id] details[data-acp-session-card]:not([open]){padding:9px 12px}" +
      "[data-acp-task-id] [data-acp-session-card][open]{border-color:color-mix(in srgb,#a78bfa 65%,CanvasText 20%)}" +
      "[data-acp-task-id] [data-acp-session-card]>summary{list-style-position:inside}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-role=investigator]{border-color:color-mix(in srgb,#22d3ee 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-role=planner]{border-color:color-mix(in srgb,#60a5fa 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-role=architect]{border-color:color-mix(in srgb,#c084fc 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-role=workhorse]{border-color:color-mix(in srgb,#4ade80 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-role=critic]{border-color:color-mix(in srgb,#fbbf24 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-role=code-reviewer]{border-color:color-mix(in srgb,#fb7185 55%,transparent)}" +
      "[data-acp-task-id] [data-acp-status-group-label]{font-size:14px;font-weight:650}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=working],[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=succeeded]{border-color:color-mix(in srgb,#22c55e 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=recovering]{border-color:color-mix(in srgb,#a78bfa 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=starting]{border-color:color-mix(in srgb,#22d3ee 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=idle],[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=waiting],[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=cancelling],[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=cancelled],[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=stale],[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=saved]{border-color:color-mix(in srgb,#eab308 55%,transparent)}" +
      "[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=failed],[data-acp-task-id] details[data-acp-session-group][data-acp-group-status=unavailable]{border-color:color-mix(in srgb,#ef4444 55%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-footer]{padding-top:0}" +
      "[data-acp-task-id] [data-acp-cost-details]{--acp-cost-inset:14px;box-sizing:border-box;padding:0 14px;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;background:var(--acp-activity-surface,var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas)))}" +
      "[data-acp-task-id] [data-acp-cost-details][open]{padding:0 14px 12px}" +
      "[data-acp-task-id] [data-acp-cost-details]>summary{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;padding:11px 0;margin:0;border:0;border-radius:0;background:transparent;color:CanvasText;font-size:14px;font-weight:700;line-height:1.4;cursor:pointer;list-style:none}" +
      "[data-acp-task-id] [data-acp-cost-details]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-cost-details]>summary::before{content:'▸'}" +
      "[data-acp-task-id] [data-acp-cost-details][open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] details[data-acp-cost-card][open]{border-color:color-mix(in srgb,#60a5fa 55%,CanvasText 15%)}" +
      "[data-acp-task-id] details[data-acp-cost-card]:is([data-acp-cost-kind=session],[data-acp-cost-kind=combined])[open]{border-color:color-mix(in srgb,#fbbf24 60%,CanvasText 15%)}" +
      // Panel layout contract. The panel owns one gutter and one card frame for
      // every child section, including the Council sections that
      // council-activity-view.js mounts: they carry no outer margin and take
      // the full width. The heading shape is the Sessions heading.
      "[data-acp-task-id] [data-acp-activity-details]{--acp-gutter:16px;--acp-item-gap:10px;--acp-card-pad-x:14px;--acp-card-pad-y:11px;--acp-card-radius:12px;" +
      "--acp-card-border:1px solid color-mix(in srgb,CanvasText 15%,transparent);--acp-card-surface:var(--acp-activity-surface,Canvas)}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary{padding:var(--acp-card-pad-y) var(--acp-gutter)}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary:has(>[data-acp-summary-lower]>[data-acp-summary-action]){padding-inline-end:var(--acp-gutter)}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary>[data-acp-summary-kind=title]{font-weight:700}" +
      "[data-acp-task-id] [data-acp-activity-details]>summary::before{font-size:13px;font-weight:400;color:CanvasText}" +
      // Live role groups and the empty state sit on the gutter.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-mini]{gap:var(--acp-item-gap);padding:var(--acp-gutter) var(--acp-gutter) 0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-mini-groups]{gap:var(--acp-item-gap)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-mini-group]{gap:4px;padding:8px var(--acp-card-pad-x);border-radius:var(--acp-card-radius)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-mini-empty]{margin:0;padding:var(--acp-card-pad-y) var(--acp-card-pad-x);border:var(--acp-card-border);border-radius:var(--acp-card-radius);font-size:13px;line-height:1.4}" +
      // Council mount point: the panel spaces its sections, and an empty mount takes no room.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-council-activity-band]{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--acp-gutter);min-width:0;padding:var(--acp-gutter) var(--acp-gutter) 0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-council-activity-band]:not(:has(>:not(style))){display:none}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-council-history],[data-council-activity-view]){margin:0;width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding:0;overflow:hidden;border:var(--acp-card-border);border-radius:var(--acp-card-radius);background:var(--acp-card-surface)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-council-activity-view]:not(:has(>[data-council-overview],>[data-council-details])){padding:var(--acp-card-pad-y) var(--acp-card-pad-x)}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-council-overview],[data-council-details],[data-council-role-groups]){margin:0}" +
      // Activity details is one continuous box with the Sessions card's frame,
      // radius and inset. Its summary is the header, the sections follow on
      // hairlines, and the update time sits below the box, outside it.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-more]{margin:var(--acp-gutter) var(--acp-gutter) 8px;padding:0;border:var(--acp-card-border);border-radius:var(--acp-card-radius);background:var(--acp-card-surface);min-width:0}" +
      // The sessions accordion is framed like Activity details. Its own bottom
      // margin is zero so it never opens a gap above the next band.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-by-role]{margin:var(--acp-gutter) var(--acp-gutter) 0;padding:0;border:var(--acp-card-border);border-radius:var(--acp-card-radius);background:var(--acp-card-surface);min-width:0}" +
      // The header matches Activity details: the same type, padding and
      // disclosure triangle, a divider only while the accordion is open.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-by-role]>summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;box-sizing:border-box;margin:0;padding:var(--acp-card-pad-y) var(--acp-card-pad-x);list-style:none;border:0;border-radius:0;background:transparent;font-size:14px;font-weight:700;line-height:1.4;color:CanvasText;cursor:pointer}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-by-role][open]>summary{border-bottom:var(--acp-card-border)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-by-role]>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-by-role]>summary::before{content:'▸';display:inline-block;flex:none;width:auto;height:auto;margin:0;border:0;border-radius:0;background:none;box-shadow:none;transform:none;opacity:1;font-size:13px;font-weight:400;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-by-role][open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-body]{gap:0;padding:0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-body]>:is([data-acp-overview-section],[data-acp-toolbar],[data-acp-resume-details],[data-acp-sessions-section],[data-acp-activity-footer],[data-acp-diagnostics]){margin:0;padding-inline:var(--acp-card-pad-x);border:0;border-radius:0;background:transparent;min-width:0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-body]>[data-acp-overview-section]{padding-block:var(--acp-card-pad-y)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-body]>:is([data-acp-toolbar],[data-acp-resume-details],[data-acp-sessions-section],[data-acp-activity-footer],[data-acp-diagnostics]){border-top:var(--acp-card-border)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-body]>[data-acp-diagnostics]{padding:var(--acp-card-pad-y) 0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-cost-details]{margin:0;padding:0;border:0;border-radius:0;background:transparent}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-cost-details][open]{padding-bottom:var(--acp-card-pad-y)}" +
      // One section heading: size, weight, marker and padding.
      "[data-acp-task-id] [data-acp-activity-details] :is([data-acp-activity-more],[data-council-history],[data-council-overview],[data-council-details],[data-acp-toolbar],[data-acp-resume-details],[data-acp-sessions-section],[data-acp-cost-details])>summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;box-sizing:border-box;margin:0;list-style:none;font-size:14px;font-weight:700;line-height:1.4;color:CanvasText;cursor:pointer}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-acp-activity-more],[data-council-history],[data-council-overview],[data-council-details])>summary{padding:var(--acp-card-pad-y) var(--acp-card-pad-x)}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-acp-toolbar],[data-acp-resume-details],[data-acp-sessions-section],[data-acp-cost-details])>summary{padding:var(--acp-card-pad-y) 0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-more]>summary{border:0;border-radius:0;background:transparent}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-more][open]>summary{border-bottom:var(--acp-card-border)}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-acp-activity-more],[data-council-history],[data-council-overview],[data-council-details],[data-acp-toolbar],[data-acp-resume-details],[data-acp-sessions-section],[data-acp-cost-details],[data-acp-activity-body]>[data-acp-diagnostics])>summary::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-acp-activity-more],[data-council-history],[data-council-overview],[data-council-details],[data-acp-toolbar],[data-acp-resume-details],[data-acp-sessions-section],[data-acp-cost-details],[data-acp-activity-body]>[data-acp-diagnostics])>summary::before{content:'▸';display:inline-block;flex:none;width:auto;height:auto;margin:0;border:0;border-radius:0;background:none;box-shadow:none;transform:none;opacity:1;font-size:13px;font-weight:400;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-acp-activity-more],[data-council-history],[data-council-overview],[data-council-details],[data-acp-toolbar],[data-acp-resume-details],[data-acp-sessions-section],[data-acp-cost-details],[data-acp-activity-body]>[data-acp-diagnostics])[open]>summary::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-acp-section-title=overview],[data-acp-section-title=filters],[data-acp-section-title=sessions],[data-council-title],[data-council-overview-title],[data-council-history-title]){font-size:14px;font-weight:700;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-council-overview]>summary [data-council-title]{font-size:12px;font-weight:600;line-height:1.45}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-council-overview-body]>[data-council-details]>summary{padding:7px 10px;font-size:12px;font-weight:600;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-council-history-count]{margin:0}" +
      // Footer text and the quiet Diagnostics disclosure align with card text.
      "[data-acp-task-id] [data-acp-activity-details]>[data-acp-snapshot-time]{margin:0 var(--acp-gutter) var(--acp-gutter);padding-inline:var(--acp-card-pad-x)}" +
      "[data-acp-task-id] [data-acp-activity-details]>[data-acp-snapshot-time]:empty{display:none}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-body]>[data-acp-diagnostics]>summary{display:flex;align-items:center;gap:8px;padding-inline:15px;list-style:none;cursor:pointer}" +
      // Buttons and the count no longer touch the Sessions toolbar border.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-toolbar]{padding:8px 10px}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-council-history],[data-council-overview],[data-council-details])>summary{border-bottom:0;background:transparent}" +
      "[data-acp-task-id] [data-acp-activity-details] :is([data-council-overview],[data-council-details])[open]>summary{border-bottom:var(--acp-card-border)}" +
      // Status banners inside a section use the section inset, not a second one.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-status][data-acp-activity-severity]{margin-inline:0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-native-sessions]>strong+button{margin-inline-start:var(--acp-item-gap)}" +
      // Resume has a two-part title: keep it in text flow so a narrow panel
      // wraps the words and not the marker.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-resume-details]>summary{display:block}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-resume-details][data-acp-resume-details]>summary::before{margin-inline-end:8px}" +
      // Cards align at the top of each row and keep their content height.
      // Container queries let the Workbench and conversation each pick columns.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-by-role]>[data-acp-sessions-by-role-body]{container:acp-sessions/inline-size;min-width:0;padding:var(--acp-gutter)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid]{--acp-sessions-columns:1;display:grid;grid-template-columns:repeat(var(--acp-sessions-columns),minmax(0,22rem));align-items:start;gap:var(--acp-item-gap);min-width:0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] :is([data-acp-activity-mini],[data-acp-activity-mini-groups],[data-acp-activity-mini-failed]){display:contents}" +
      // Add a column only when each card has about 18rem of usable width.
      "@container acp-sessions (min-width:37rem){[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid]{--acp-sessions-columns:2}}" +
      "@container acp-sessions (min-width:56rem){[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid]{--acp-sessions-columns:3}}" +
      "@container acp-sessions (min-width:75rem){[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid]{--acp-sessions-columns:4}}" +
      // A three-role Workbench uses the full row at two and three columns.
      // Count only role cards; the failed-turn card occupies its own row.
      "@container acp-sessions (min-width:37rem){[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid=workbench]:has([data-acp-activity-mini-group]:nth-child(3):last-child){grid-template-columns:repeat(2,minmax(0,1fr))}}" +
      "@container acp-sessions (min-width:56rem){[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid=workbench]:has([data-acp-activity-mini-group]:nth-child(3):last-child){grid-template-columns:repeat(3,minmax(0,1fr))}}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-empty]{grid-column:1/-1}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] :is([data-acp-activity-mini-group],[data-acp-failed-card]){display:block;box-sizing:border-box;width:auto;min-width:0;max-width:none;padding:8px var(--acp-card-pad-x);border-radius:var(--acp-card-radius)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] :is([data-acp-activity-mini-group],[data-acp-failed-card]):not([open]){padding-block:4px}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] summary[data-acp-activity-mini-head]{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0;list-style:none;cursor:pointer}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] summary[data-acp-activity-mini-head]::-webkit-details-marker{display:none}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] summary[data-acp-activity-mini-head]::before{content:'▸';flex:none;font-size:.7rem;color:CanvasText}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [open]>summary[data-acp-activity-mini-head]::before{content:'▾'}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [open]>summary[data-acp-activity-mini-head]{margin-bottom:4px}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] summary[data-acp-activity-mini-head]:focus-visible{outline:2px solid Highlight;outline-offset:2px;border-radius:4px}" +
      // One session, one line, at every width. A role's rows share the list's
      // four columns, so each value lines up down the card. The model is the
      // only column that gives way, cut with an ellipsis down to a clickable
      // width; a list too narrow even then scrolls. The last column takes the
      // spare width, which keeps the dotted dividers full length.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-items]{display:grid;grid-template-columns:minmax(2rem,max-content) max-content max-content minmax(max-content,1fr);gap:2px 10px;overflow-x:auto;scrollbar-width:thin}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]{display:grid;grid-column:1/-1;grid-template-columns:subgrid;align-items:center;column-gap:10px;min-width:0;padding:2px 0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]>[data-acp-activity-mini-model]{min-width:0;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]>[data-acp-activity-mini-model]:not(:has(>button)),[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row] [data-acp-activity-mini-open]{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]>:is([data-acp-activity-mini-effort],[data-acp-session-tps],[data-acp-activity-mini-status]){justify-self:start}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]>[data-acp-activity-mini-no-speed]{grid-column:3;justify-self:start;font-size:.68rem;color:color-mix(in srgb,CanvasText 55%,Canvas)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]>:is([data-acp-activity-mini-effort],[data-acp-activity-mini-status]){padding-inline:5px}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-effort]:empty{display:none}" +
      // The ring is drawn inside the name, so the scrolling row cannot clip it.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row] [data-acp-activity-mini-open]:focus-visible{outline-offset:-2px}" +
      // A very narrow surface tightens the row. The text never goes under 12px.
      "@container acp-sessions (max-width:17rem){" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-items],[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]{column-gap:7px}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]>:is([data-acp-activity-mini-model],[data-acp-activity-mini-effort],[data-acp-session-tps],[data-acp-activity-mini-no-speed],[data-acp-activity-mini-status]){font-size:max(12px,.6rem)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-activity-mini-row]>:is([data-acp-activity-mini-effort],[data-acp-activity-mini-status]){padding-inline:3px}}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-open-error]{margin:var(--acp-gutter) var(--acp-gutter) 0;padding:8px var(--acp-card-pad-x);border:1px solid color-mix(in srgb,#fb7185 55%,transparent);border-radius:var(--acp-card-radius);background:color-mix(in srgb,#fb7185 8%,transparent);font-size:12px;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-open-error][hidden]{display:none}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-open-notice]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin:var(--acp-gutter) var(--acp-gutter) 0;padding:8px var(--acp-card-pad-x);border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:var(--acp-card-radius);font-size:12px;line-height:1.4}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-open-notice][hidden]{display:none}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-open-notice-show]{font:inherit;color:inherit;background:none;border:1px solid currentColor;border-radius:4px;padding:2px 8px;cursor:pointer}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-card]{border:1px solid color-mix(in srgb,#fb7185 55%,transparent);border-radius:var(--acp-card-radius);background:color-mix(in srgb,#fb7185 8%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-card] [data-acp-activity-mini-role]{color:color-mix(in srgb,#fb7185 70%,CanvasText)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-items]{display:grid;grid-template-columns:minmax(0,1fr);gap:2px;margin:0;padding:0;list-style:none}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-row]{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;min-width:0;padding:1px 0;font-size:.74rem}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-row]+[data-acp-failed-row]{border-top:1px dotted color-mix(in srgb,CanvasText 18%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-row]>:first-child{flex:0 0 auto}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-row]>[data-acp-activity-mini-model]{flex:1 1 6rem;min-width:0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-row]>[data-acp-activity-mini-status]{flex:0 0 auto;color:color-mix(in srgb,#fb7185 70%,CanvasText);border-color:color-mix(in srgb,#fb7185 45%,transparent)}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-more]>summary{cursor:pointer;font-size:.74rem;padding:3px 0}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-failed-more]>[data-acp-failed-items]{max-height:12rem;overflow:auto;padding-inline-end:4px}" +
      // The failed card spans the grid and takes its natural width. In one
      // track of the grid its count, role, model and status each broke apart.
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-failed-card]{grid-column:1/-1;justify-self:start;width:fit-content;max-width:100%}" +
      // With room, each session is one line. Every row has the same fixed role
      // and status tracks, so the visible and overflow lists line up. Narrower
      // surfaces keep the wrapping rows above.
      "@container acp-sessions (min-width:24rem){" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-failed-row]{display:grid;grid-template-columns:8em minmax(0,1fr) 6em;column-gap:12px}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-failed-row]>*{grid-column:auto;white-space:nowrap}" +
      "[data-acp-task-id] [data-acp-activity-details] [data-acp-sessions-grid] [data-acp-failed-row]>[data-acp-activity-mini-model]{white-space:normal}}" +
      // The mounted view is the card: its inner disclosure draws no second frame.
      "[data-acp-task-id] [data-acp-activity-details] [data-council-activity-view]>:is([data-council-overview],[data-council-details]){border:0;border-radius:0}" +
      "[data-acp-task-id] [hidden]{display:none!important}");
    state.details = node("details");
    state.details.setAttribute("data-acp-activity-details", "");
    state.details.open = expandedTasks.get(preferenceKey) === true;
    state.summary = node("summary", "ACP activity · loading…");
    state.summary.style.cssText = "cursor:pointer;font-weight:600;font-size:14px;line-height:1.5;overflow-wrap:anywhere";
    state.details.addEventListener("toggle", function () {
      if (active(state)) rememberExpanded(preferenceKey, state.details.open);
    });
    state.body = node("div");
    state.body.setAttribute("data-acp-activity-body", "");
    // The compact expansion. It is filled by the render pass, which is the only
    // place the live sessions and their status are known.
    state.miniExpansion = node("div");
    state.miniExpansion.setAttribute("data-acp-activity-mini", "");
    state.miniFailed = node("div");
    state.miniFailed.setAttribute("data-acp-activity-mini-failed", "");
    // One named, bordered accordion for the compact role groups and the failed
    // turns, drawn like its neighbour "Activity details". It starts open and
    // starts hidden until a render pass finds something to show.
    state.sessionsByRole = node("details");
    state.sessionsByRole.setAttribute("data-acp-sessions-by-role", "");
    state.sessionsByRole.open = true;
    state.sessionsByRole.hidden = true;
    var sessionsByRoleSummary = node("summary", "Sessions by role");
    sessionsByRoleSummary.setAttribute("data-acp-sessions-by-role-summary", "");
    // The two hosts group the cards without adding boxes to the grid.
    // The accordion body supplies the usable width for the column queries.
    state.sessionsGrid = node("div");
    state.sessionsGrid.setAttribute("data-acp-sessions-grid", inWorkbench ? "workbench" : "");
    state.sessionsGrid.append(state.miniExpansion, state.miniFailed);
    var sessionsByRoleBody = node("div");
    sessionsByRoleBody.setAttribute("data-acp-sessions-by-role-body", "");
    sessionsByRoleBody.appendChild(state.sessionsGrid);
    state.sessionsByRole.append(sessionsByRoleSummary, sessionsByRoleBody);
    // A failed Workbench open is reported here, outside the collapsed
    // "Activity details" disclosure, so the reader always sees it.
    state.openError = node("p");
    state.openError.setAttribute("role", "alert");
    state.openError.setAttribute("data-acp-open-error", "");
    state.openError.hidden = true;
    // The Workbench opened but this window's tab did not take the request, so the
    // reader may show the chosen session here. It holds no session identifier.
    state.openNotice = node("p");
    state.openNotice.setAttribute("role", "status");
    state.openNotice.setAttribute("data-acp-open-notice", "");
    state.openNotice.hidden = true;
    var openNoticeText = node("span", "The Workbench opened. If that session is not selected there, show it here.");
    var openNoticeShow = node("button", "Show session here");
    openNoticeShow.type = "button";
    openNoticeShow.setAttribute("data-acp-open-notice-show", "");
    openNoticeShow.addEventListener("click", function () {
      if (typeof state.openNoticeAction === "function") state.openNoticeAction();
      else hideOpenNotice(state);
    });
    state.openNotice.append(openNoticeText, openNoticeShow);
    state.status = node("p", "Loading ACP child activity…");
    state.status.setAttribute("role", "status");
    state.status.setAttribute("data-acp-activity-status", "");
    var overviewHeading = node("h3", "Activity overview");
    overviewHeading.setAttribute("data-acp-section-title", "overview");
    state.overview = node("div");
    state.overview.setAttribute("data-acp-overview", "");
    state.overview.title = "Latest host snapshot; status and cost may lag live activity.";
    var sessionField = infoField("Sessions", "Loading…"), turnField = infoField("Chat turn", "Not available"),
      costField = infoField("Known cost", "Not reported");
    state.sessionValue = sessionField.children[1];
    state.turnValue = turnField.children[1];
    state.costLabel = costField.children[0];
    state.costLine = costField.children[1];
    state.sessionRange = node("small");
    state.sessionRange.setAttribute("data-acp-session-range", "");
    state.sessionActivity = node("small");
    state.sessionActivity.setAttribute("data-acp-session-activity", "");
    state.costCoverage = node("small");
    var sessions = node("div"), turn = node("div"), costs = node("div");
    sessions.append(sessionField, state.sessionRange, state.sessionActivity);
    turn.appendChild(turnField);
    costs.append(costField, state.costCoverage);
    state.overview.append(sessions, turn, costs);
    state.activityToolbar = node("div");
    state.activityToolbar.setAttribute("data-acp-activity-toolbar", "");
    state.activityToolbar.setAttribute("role", "group");
    state.activityToolbar.setAttribute("aria-label", "ACP activity session controls");
    state.activityExpandAll = node("button", "Expand all");
    state.activityCollapseAll = node("button", "Collapse all");
    state.activityExpandAll.setAttribute("data-acp-bulk-action", "expand");
    state.activityCollapseAll.setAttribute("data-acp-bulk-action", "collapse");
    [state.activityExpandAll, state.activityCollapseAll].forEach(function (button) { button.type = "button"; });
    state.activityToolbarStatus = node("span");
    state.activityToolbarStatus.setAttribute("data-acp-activity-toolbar-status", "");
    state.activityToolbarStatus.setAttribute("role", "status");
    state.activityToolbar.append(state.activityExpandAll, state.activityCollapseAll, state.activityToolbarStatus);
    state.activityExpandAll.addEventListener("click", function () { setActivitySessionsOpen(state, true); });
    state.activityCollapseAll.addEventListener("click", function () { setActivitySessionsOpen(state, false); });
    state.resumeDetails = node("details");
    state.resumeDetails.setAttribute("data-acp-resume-details", "");
    state.resumeSummary = node("summary", "Resume sessions");
    state.resumePanel = node("div");
    state.resumePanel.setAttribute("data-acp-resume-panel", "");
    state.resumeScopeControls = node("div");
    state.resumeScopeControls.setAttribute("data-acp-resume-scope", "");
    state.resumeScopeControls.setAttribute("role", "group");
    state.resumeScopeControls.setAttribute("aria-label", "Resume scope");
    var resumeScopeHeader = node("div");
    resumeScopeHeader.setAttribute("data-acp-resume-scope-header", "");
    var resumeScopeLabel = node("strong", "Resume scope");
    resumeScopeLabel.setAttribute("data-acp-resume-scope-label", "");
    state.resumeScopeActive = node("span");
    state.resumeScopeActive.setAttribute("data-acp-resume-scope-active", "");
    resumeScopeHeader.append(resumeScopeLabel, state.resumeScopeActive);
    var resumeScopeChoices = node("div");
    resumeScopeChoices.setAttribute("data-acp-resume-scope-choices", "");
    state.resumeAllTurns = node("input");
    state.resumeAllTurns.type = "radio";
    state.resumeAllTurns.name = "acp-resume-scope-" + taskId;
    state.resumeAllTurns.value = "all";
    state.resumeAllTurns.setAttribute("aria-label", "Resume sessions across all retained turns, including sessions without a turn");
    state.resumeAllTurns.setAttribute("data-acp-resume-focus", "scope:all");
    var resumeAllTurnsLabel = node("label");
    resumeAllTurnsLabel.setAttribute("data-acp-resume-scope-choice", "all");
    resumeAllTurnsLabel.append(state.resumeAllTurns, node("span", "All retained turns"));
    resumeAllTurnsLabel.title = "Includes every retained session in all retained turns plus sessions without a turn";
    state.resumeLast = node("input");
    state.resumeLast.type = "radio";
    state.resumeLast.name = state.resumeAllTurns.name;
    state.resumeLast.value = "last";
    state.resumeLast.setAttribute("aria-label", "Resume sessions used in the previous completed turn");
    state.resumeLast.setAttribute("data-acp-resume-focus", "scope:last");
    var resumeLastLabel = node("label");
    resumeLastLabel.setAttribute("data-acp-resume-scope-choice", "last");
    resumeLastLabel.append(state.resumeLast, node("span", "Previous turn"));
    state.resumeRecent = node("input");
    state.resumeRecent.type = "radio";
    state.resumeRecent.name = state.resumeAllTurns.name;
    state.resumeRecent.value = "recent";
    state.resumeRecent.setAttribute("aria-label", "Resume sessions from the most recent earlier turn with ACP activity");
    state.resumeRecent.setAttribute("data-acp-resume-focus", "scope:recent");
    var resumeRecentLabel = node("label");
    resumeRecentLabel.setAttribute("data-acp-resume-scope-choice", "recent");
    resumeRecentLabel.append(state.resumeRecent, node("span", "Earlier ACP turn"));
    state.resumeCurrent = node("input");
    state.resumeCurrent.type = "radio";
    state.resumeCurrent.name = state.resumeAllTurns.name;
    state.resumeCurrent.value = "current";
    state.resumeCurrent.setAttribute("aria-label", "Resume sessions from the current turn");
    state.resumeCurrent.setAttribute("data-acp-resume-focus", "scope:current");
    var resumeCurrentLabel = node("label");
    resumeCurrentLabel.setAttribute("data-acp-resume-scope-choice", "current");
    resumeCurrentLabel.append(state.resumeCurrent, node("span", "Current turn"));
    resumeScopeChoices.append(resumeAllTurnsLabel, resumeCurrentLabel, resumeLastLabel, resumeRecentLabel);
    var resumeActivitySection = node("div");
    resumeActivitySection.setAttribute("data-acp-resume-activity", "");
    var resumeActivityLabel = node("strong", "Last activity");
    resumeActivityLabel.setAttribute("data-acp-resume-scope-label", "");
    var resumeActivity = node("div");
    resumeActivity.setAttribute("data-acp-last-activity-filters", "");
    resumeActivity.setAttribute("role", "radiogroup");
    resumeActivity.setAttribute("aria-label", "Resume sessions by last activity");
    var resumeActivityGroup = "acp-resume-activity-" + (++lastActivityGroupSequence);
    Object.keys(LAST_ACTIVITY_LABELS).forEach(function (value) {
      var input = node("input");
      input.type = "radio";
      input.name = resumeActivityGroup;
      input.value = value;
      input.checked = value === "any";
      var label = node("label");
      label.setAttribute("data-acp-filter-chip", "last-activity");
      label.append(input, document.createTextNode(LAST_ACTIVITY_LABELS[value]));
      input.addEventListener("change", function () {
        if (!input.checked) return;
        state.resumeLastActivity = value;
        renderPage(state);
      });
      resumeActivity.appendChild(label);
    });
    state.resumeScopeControls.append(resumeScopeHeader, resumeScopeChoices);
    resumeActivitySection.append(resumeActivityLabel, resumeActivity);
    state.resumeFilters = {};
    createSessionFacets(state, state.resumeFilters, true, function () { renderPage(state); });
    state.resumeSort = sessionSortControl("Sort resume sessions");
    state.resumeSort.addEventListener("change", function () { renderPage(state); });
    var resumeSortControl = node("span");
    resumeSortControl.setAttribute("data-acp-sort", "");
    resumeSortControl.appendChild(state.resumeSort);
    var resumeSortRow = node("div");
    resumeSortRow.setAttribute("data-acp-toolbar-row", "sort");
    resumeSortRow.appendChild(resumeSortControl);
    var resumeFilters = node("div");
    resumeFilters.setAttribute("data-acp-resume-filters", "");
    [["Roles", state.resumeFilters.roleFilters], ["Agents", state.resumeFilters.agentFilters],
      ["Sort", resumeSortRow]].forEach(function (row) {
      var field = node("div");
      field.setAttribute("data-acp-filter-group", "");
      field.append(node("strong", row[0]), row[1]);
      resumeFilters.appendChild(field);
    });
    var resumeGrouping = node("div");
    resumeGrouping.setAttribute("data-acp-resume-group-by", "");
    resumeGrouping.setAttribute("role", "group");
    resumeGrouping.setAttribute("aria-label", "Group resume sessions by");
    var resumeGroupChoices = node("div");
    resumeGroupChoices.setAttribute("data-acp-resume-group-choices", "");
    resumeGrouping.append(node("strong", "Group by"), resumeGroupChoices);
    [["resumeGroupRole", "Role", false], ["resumeGroupAgent", "Agent", true]].forEach(function (row) {
      var input = node("input"), label = node("label");
      input.type = "checkbox"; input.checked = row[2];
      input.setAttribute("aria-label", "Group resume sessions by " + row[1].toLowerCase());
      input.setAttribute("data-acp-resume-focus", "group:" + row[1].toLowerCase());
      label.setAttribute("data-acp-selected", row[2] ? "true" : "false");
      label.append(input, node("span", row[1]));
      state[row[0]] = input; resumeGroupChoices.appendChild(label);
      input.addEventListener("change", function () { renderPage(state); });
    });
    function chooseResumeScope(scope) {
      state.resumeScope = scope;
      state.resumeSelectedTurnId = null;
      state.resumeSelection.clear();
      state.resumeCheckComplete = false;
      state.resumeCheckError = null;
      state.resumeUnchecked = null;
      state.resumeGeneration++;
      state.resumeScopeGeneration = (state.resumeScopeGeneration || 0) + 1;
      renderPage(state);
    }
    state.resumeAllTurns.addEventListener("change", function () { if (state.resumeAllTurns.checked) chooseResumeScope("all"); });
    state.resumeLast.addEventListener("change", function () { if (state.resumeLast.checked) chooseResumeScope("last"); });
    state.resumeRecent.addEventListener("change", function () { if (state.resumeRecent.checked) chooseResumeScope("recent"); });
    state.resumeCurrent.addEventListener("change", function () { if (state.resumeCurrent.checked) chooseResumeScope("current"); });
    state.resumeCheck = node("button", "Check eligibility");
    state.resumeCheck.setAttribute("data-acp-resume-check", "");
    state.resumeSelected = node("button", "Resume selected");
    state.resumeSelected.setAttribute("data-acp-resume-selected", "");
    state.resumeAll = node("button", "Resume all");
    state.resumeAll.setAttribute("data-acp-resume-all", "");
    [state.resumeCheck, state.resumeSelected, state.resumeAll].forEach(function (button) { button.type = "button"; });
    var resumeActionsRow = node("div");
    resumeActionsRow.setAttribute("data-acp-resume-actions", "");
    resumeActionsRow.setAttribute("role", "group");
    resumeActionsRow.setAttribute("aria-label", "Resume session actions");
    resumeActionsRow.append(state.resumeCheck, state.resumeSelected, state.resumeAll);
    state.resumeControls = node("div");
    state.resumeControls.setAttribute("data-acp-resume-controls", "");
    state.resumeControls.append(state.resumeScopeControls, resumeActivitySection, resumeFilters, resumeGrouping, resumeActionsRow);
    state.resumeCheck.addEventListener("click", function () { checkResumeCandidates(state); });
    state.resumeSelected.addEventListener("click", function () { resumeCandidateBatch(state, true); });
    state.resumeAll.addEventListener("click", function () { resumeCandidateBatch(state, false); });
    state.resumeStatus = node("p");
    state.resumeStatus.setAttribute("data-acp-resume-status", "");
    state.resumeStatus.setAttribute("role", "status");
    state.resumeStatus.setAttribute("aria-live", "polite");
    state.resumeStatus.setAttribute("data-acp-resume-block", "");
    state.resumeGroupsNode = node("div");
    state.resumeGroupsNode.setAttribute("data-acp-resume-groups", "");
    var resumeExplanation = node("p",
      "Last activity, Roles, and Agents narrow the selected Resume scope. The main Sessions filters are separate.");
    resumeExplanation.setAttribute("data-acp-resume-explanation", "");
    // Find native session: only native sessions Desktop recorded for this
    // conversation's exact provider, project, and checkout are listed. Resume
    // reuses the exact recorded child's resume path; Branch is enabled only
    // when the host reports the complete verified read-only branch path.
    var nativeSection = node("div");
    nativeSection.setAttribute("data-acp-native-sessions", "");
    var nativeHeader = node("strong", "Find native session");
    state.nativeFind = node("button", "Find native session");
    state.nativeFind.type = "button";
    state.nativeFind.setAttribute("data-acp-native-find", "");
    state.nativeStatus = node("p");
    state.nativeStatus.setAttribute("data-acp-native-status", "");
    state.nativeStatus.setAttribute("role", "status");
    state.nativeStatus.textContent = "Find a native session recorded for this conversation's project and checkout.";
    state.nativeResults = node("div");
    state.nativeResults.setAttribute("data-acp-native-results", "");
    state.nativeMore = node("button", "Load more native sessions");
    state.nativeMore.type = "button";
    state.nativeMore.setAttribute("data-acp-native-more", "");
    state.nativeMore.hidden = true;
    nativeSection.append(nativeHeader, state.nativeFind, state.nativeStatus, state.nativeResults,
      state.nativeMore);
    // One click reads one page. The cursor stays opaque, and a gap seen on any
    // loaded page keeps its warning because a later page cannot fill it.
    var nativePaging = { cursor: null, shown: new Set(), held: false, unavailable: false, truncated: false };
    var findNativePage = function (cursor) {
      var host = bridge();
      if (!host || typeof host.findNativeSessions !== "function") {
        state.nativeStatus.textContent = "Native session history is unavailable in this host.";
        return;
      }
      state.nativeFind.disabled = true;
      state.nativeMore.disabled = true;
      state.nativeStatus.textContent = cursor === null
        ? "Finding native sessions…" : "Loading more native sessions…";
      var request = { conversationId: state.taskId, agentKind: "codex-acp" };
      if (cursor !== null) request.cursor = cursor;
      // A failed later page keeps the loaded rows and its cursor for a retry.
      var failed = function (reason) {
        state.nativeStatus.textContent = (cursor === null ? "Find failed: " : "Load more failed: ") + reason;
        if (cursor !== null) return;
        state.nativeResults.replaceChildren();
        nativePaging.cursor = null;
        state.nativeMore.hidden = true;
      };
      host.findNativeSessions(request).then(function (result) {
        if (!active(state)) return;
        state.nativeFind.disabled = false;
        state.nativeMore.disabled = false;
        if (!result || result.error || !Array.isArray(result.sessions)) {
          failed(result && result.error ? result.error : "the host did not return native sessions");
          return;
        }
        if (cursor === null) {
          state.nativeResults.replaceChildren();
          nativePaging.shown.clear();
          nativePaging.held = nativePaging.unavailable = nativePaging.truncated = false;
        }
        result.sessions.forEach(function (entry) {
          var shownKey = JSON.stringify([entry.childId, entry.sessionId]);
          if (nativePaging.shown.has(shownKey)) return;
          nativePaging.shown.add(shownKey);
          var row = node("div");
          row.setAttribute("data-acp-native-session", entry.sessionId);
          var label = node("span", (entry.title || entry.sessionId) + " · " + entry.provider + " · " + entry.checkout +
            (entry.updatedAt ? " · " + entry.updatedAt : ""));
          var resume = node("button", "Resume session");
          resume.type = "button";
          resume.setAttribute("data-acp-native-resume", entry.childId);
          // Resume is governed by the host admission on the row, not by
          // whether this child's card happens to be rendered on the current
          // page. A known local child is resolved from the conversation's
          // candidate or inventory snapshot and materialized on demand.
          if (entry.canResume) {
            resume.addEventListener("click", function () {
              var card = state.cards.get(entry.childId);
              if (!card) {
                var item = (state.resumeCandidatesById && state.resumeCandidatesById.get(entry.childId)) ||
                  (state.children || []).find(function (child) { return child.childId === entry.childId; }) || null;
                if (item) {
                  card = createCard(state, item);
                  state.cards.set(entry.childId, card);
                }
              }
              if (card) { resumeChild(state, card); return; }
              state.nativeStatus.textContent = "Opening this session in Activity to resume it.";
        revealChild(state, { childId: entry.childId }, false, { resume: true });
            });
          } else {
            resume.disabled = true;
            resume.title = "This session is not currently admitted for resume by the host.";
          }
          var branch = node("button", "Branch conversation");
          branch.type = "button";
          branch.setAttribute("data-acp-native-branch", entry.childId);
          // The host re-reads the recorded child and its verified home, so
          // no provider session ID is sent (or needed) for a branch.
          branch.disabled = !(entry.branch && entry.branch.available) ||
            typeof (bridge() || {}).branchNativeSession !== "function";
          if (entry.branch && entry.branch.reason) branch.title = entry.branch.reason;
          if (!branch.disabled) {
            branch.addEventListener("click", function () {
              var branchHost = bridge();
              if (!branchHost || typeof branchHost.branchNativeSession !== "function") {
                state.nativeStatus.textContent = "Native branching is unavailable in this host.";
                return;
              }
              branch.disabled = true;
              state.nativeStatus.textContent = "Branching native conversation…";
              branchHost.branchNativeSession({ conversationId: state.taskId,
                agentKind: "codex-acp", childId: entry.childId }).then(function (branched) {
                if (!active(state)) return;
                branch.disabled = false;
                if (!branched || branched.error || !branched.childId) {
                  state.nativeStatus.textContent = "Branch failed: " +
                    (branched && branched.error ? branched.error : "the host did not create a branch child");
                  return;
                }
                state.nativeStatus.textContent =
                  "Branch created as a new Activity session. Open it to continue the conversation.";
              }, function () {
                if (!active(state)) return;
                branch.disabled = false;
                state.nativeStatus.textContent = "Branch failed: the host did not create a branch child";
              });
            });
          }
          row.append(label, resume, branch);
          state.nativeResults.appendChild(row);
        });
        nativePaging.cursor = typeof result.nextCursor === "string" && result.nextCursor
          ? result.nextCursor : null;
        state.nativeMore.hidden = nativePaging.cursor === null;
        nativePaging.held = nativePaging.held || result.heldScopeCount > 0;
        nativePaging.unavailable = nativePaging.unavailable || result.unavailableHomeCount > 0;
        // The host caps one page at 128 rows and does not page the overflow.
        nativePaging.truncated = nativePaging.truncated ||
          (result.partial === true && result.sessions.length >= 128);
        var count = nativePaging.shown.size;
        state.nativeStatus.textContent = (count
          ? "Found " + count + " native session(s) for " + (result.provider || "codex-acp") + "."
          : nativePaging.cursor !== null
            ? "No native sessions on the pages loaded so far."
            : "No native sessions were found for this conversation's recorded scope.") +
          (nativePaging.held ? " Some scopes are held until their binding is verified." : "") +
          (result.partial || nativePaging.held || nativePaging.unavailable || nativePaging.truncated
            ? " Results are partial: " + (nativePaging.cursor !== null
              ? "more sessions or scopes remain beyond this page."
              : "some sessions or scopes could not be listed.") : "");
      }, function () {
        if (!active(state)) return;
        state.nativeFind.disabled = false;
        state.nativeMore.disabled = false;
        failed("the host did not return native sessions");
      });
    };
    state.nativeFind.addEventListener("click", function () { findNativePage(null); });
    state.nativeMore.addEventListener("click", function () {
      if (nativePaging.cursor !== null) findNativePage(nativePaging.cursor);
    });
    state.resumePanel.append(resumeExplanation, state.resumeControls, state.resumeStatus, state.resumeGroupsNode);
    state.resumePanel.append(nativeSection);
    state.resumeDetails.append(state.resumeSummary, state.resumePanel);
    state.resumeDetails.addEventListener("toggle", function () {
      if (active(state) && state.resumeDetails.open) renderPage(state);
    });
    state.costStore = costCardStoreFor(taskId);
    state.costCards = [];
    // The cards the breakdown holds, keyed by their key. A card keeps its DOM
    // across renders, so this map is what lets a poll leave a card alone.
    state.costCardIndex = new Map();
    // The fingerprint of the Models panel. A fresh panel has shown nothing
    // yet, so its first render builds the panel.
    state.costModelsSignature = null;
    state.agentCostLines = node("div");
    state.agentCostLines.id = "acp-cost-cards-" + (++costCardSequence);
    state.agentCostLines.setAttribute("data-acp-cost-cards", "");
    state.costToolbar = costBreakdownToolbar(state);
    state.costModels = node("details");
    state.costModels.setAttribute("data-acp-cost-models", "");
    state.costModelsSummary = node("summary", "Models");
    state.costModelRows = node("div");
    state.costModelRows.setAttribute("data-acp-cost-model-rows", "");
    state.costModels.append(state.costModelsSummary, state.costModelRows);
    state.costModels.addEventListener("toggle", function () {
      if (active(state) && state.costModels.open) renderPage(state);
    });
    state.costDetails = node("details");
    state.costDetails.setAttribute("data-acp-cost-details", "");
    var costControls = node("section");
    costControls.setAttribute("aria-label", "Cost breakdown controls");
    costControls.setAttribute("data-acp-cost-controls", "");
    costControls.append(state.costModels, state.costToolbar);
    state.costDetails.append(node("summary", "Cost breakdown"), costControls, state.agentCostLines);
    // Every outer open starts with all nested groups and cards collapsed,
    // even when their previous open state or the bulk default-open was true.
    // Within the open instance only explicit group/card toggles and the
    // Expand all / Collapse all buttons change nested opens, and polling
    // renders preserve those choices through the cost store.
    state.costDetails.addEventListener("toggle", function () {
      if (!state.costDetails.open) return;
      setCostCardsOpen(state, false);
      // The breakdown is built while it is open, so opening it renders it.
      if (active(state)) renderPage(state);
    });
    var currentTurnToggle = makeFilterToggle("Current chat turn", {
      scope: "turn", label: "Show only ACP sessions for the current turn",
      onToggle: function (holder) {
        if (holder.checked) {
          // Chat turns combine (OR); source scopes remain exclusive.
          state.panelOriginFilter.checked = false;
          state.teamFilter.checked = false;
          state.filterRetainedTurnId = null;
        }
        rememberCurrentTurnFilter(state);
        state.page = 0;
        renderPage(state);
      }
    });
    state.currentTurnFilter = currentTurnToggle.holder;
    state.currentTurnButton = currentTurnToggle.button;
    state.currentTurnButton.title = "Sessions started or followed up in the latest Codex turn";
    var lastTurnToggle = makeFilterToggle("Previous chat turn", {
      scope: "last", label: "Show only ACP sessions for the last turn",
      onToggle: function (holder) {
        if (holder.checked) {
          // Chat turns combine (OR); source scopes remain exclusive.
          state.panelOriginFilter.checked = false;
          state.teamFilter.checked = false;
          state.filterRetainedTurnId = null;
        }
        rememberCurrentTurnFilter(state);
        state.page = 0;
        renderPage(state);
      }
    });
    state.lastTurnFilter = lastTurnToggle.holder;
    state.lastTurnButton = lastTurnToggle.button;
    var recentTurnToggle = makeFilterToggle("Earlier ACP turn", {
      scope: "recent", label: "Show ACP sessions from the most recent earlier turn with activity",
      onToggle: function (holder) {
        if (holder.checked) {
          // Chat turns combine (OR); source scopes remain exclusive.
          state.panelOriginFilter.checked = false;
          state.teamFilter.checked = false;
          state.filterRetainedTurnId = null;
        }
        rememberCurrentTurnFilter(state);
        state.page = 0;
        renderPage(state);
      }
    });
    state.recentTurnFilter = recentTurnToggle.holder;
    state.recentTurnButton = recentTurnToggle.button;
    var panelOriginToggle = makeFilterToggle("ACP panel only", {
      scope: "panel", label: "Show only sessions created in the ACP panel",
      onToggle: function (holder) {
        if (holder.checked) {
          state.currentTurnFilter.checked = false;
          state.lastTurnFilter.checked = false;
          state.recentTurnFilter.checked = false;
          state.teamFilter.checked = false;
          state.filterRetainedTurnId = null;
        }
        rememberCurrentTurnFilter(state);
        state.page = 0;
        renderPage(state);
      }
    });
    state.panelOriginFilter = panelOriginToggle.holder;
    state.panelOriginButton = panelOriginToggle.button;
    var resumedToggle = makeFilterToggle("Resumed sessions", {
      scope: "resumed", label: "Resumed sessions. Combine with a turn or source to show both.",
      onToggle: function () {
        if (state.resumedFilter.checked) state.resumedTurnFilter.checked = false;
        rememberCurrentTurnFilter(state);
        state.page = 0;
        renderPage(state);
      }
    });
    state.resumedFilter = resumedToggle.holder;
    state.resumedButton = resumedToggle.button;
    state.resumedButton.title = "Sessions successfully reopened. Combine with a turn or source to show both; replaces Resumed this turn.";
    var resumedTurnToggle = makeFilterToggle("Resumed this turn", {
      scope: "resumed-turn", label: "Resumed this turn. Combine with a turn or source to show both.",
      onToggle: function () {
        if (state.resumedTurnFilter.checked) state.resumedFilter.checked = false;
        rememberCurrentTurnFilter(state);
        state.page = 0;
        renderPage(state);
      }
    });
    state.resumedTurnFilter = resumedTurnToggle.holder;
    state.resumedTurnButton = resumedTurnToggle.button;
    state.resumedTurnButton.title = "Sessions successfully resumed in the current parent turn. Combine with a turn or source to show both; replaces Resumed sessions.";
    var teamToggle = makeFilterToggle("Current-turn team", {
      scope: "team", label: "Show role-assigned sessions for the current turn",
      onToggle: function (holder) {
        if (holder.checked) {
          state.currentTurnFilter.checked = false;
          state.lastTurnFilter.checked = false;
          state.recentTurnFilter.checked = false;
          state.panelOriginFilter.checked = false;
          state.filterRetainedTurnId = null;
        }
        state.page = 0;
        rememberCurrentTurnFilter(state);
        renderPage(state);
      }
    });
    state.teamFilter = teamToggle.holder;
    state.teamButton = teamToggle.button;
    state.teamButton.title = "Host-recorded current role assignments, including reused idle sessions; not the next-send roster";
    var activeToggle = makeFilterToggle("Active now", {
      marker: "data-acp-active-filter", label: "Show only ACP sessions working now",
      onToggle: function () {
        state.page = 0;
        rememberCurrentTurnFilter(state);
        renderPage(state);
      }
    });
    state.activeFilter = activeToggle.holder;
    state.activeButton = activeToggle.button;
    state.activeButton.title = "A fresh host snapshot reports an in-flight prompt, startup, or cancellation";
    var groupBy = node("div");
    groupBy.setAttribute("data-acp-group-by", "");
    groupBy.setAttribute("role", "group");
    groupBy.setAttribute("aria-label", "Group sessions by");
    [["groupRole", "Role"], ["groupAgent", "Agent"], ["groupStatus", "Status"]].forEach(function (row) {
      var input = node("input"), label = node("label");
      input.type = "checkbox";
      input.checked = false;
      input.setAttribute("aria-label", "Group by " + row[1].toLowerCase());
      label.setAttribute("data-acp-filter-chip", "group");
      label.append(input, document.createTextNode(row[1]));
      state[row[0]] = input;
      groupBy.appendChild(label);
      input.addEventListener("change", function () {
        state.groupByChanged = true;
        rememberCurrentTurnFilter(state);
        renderPage(state);
      });
    });
    state.sort = sessionSortControl("Sort ACP sessions");
    state.sort.addEventListener("change", function () {
      state.reorderRequested = true;
      state.page = 0; rememberCurrentTurnFilter(state); renderPage(state);
    });
    // One visible choice list: the windows overlap, so the control is a native
    // radio group (single select) rendered with the same checklist treatment as
    // the other filters instead of a dropdown.
    state.lastActivityFilter = { value: "any" };
    state.lastActivityInputs = Object.create(null);
    var lastActivityFields = node("div");
    lastActivityFields.setAttribute("data-acp-last-activity-filters", "");
    lastActivityFields.setAttribute("role", "radiogroup");
    lastActivityFields.setAttribute("aria-label", "Last activity");
    // Native radios are grouped by document and name, so give each mounted
    // placement its own group even when both show the same task.
    var lastActivityGroup = "acp-last-activity-" + (++lastActivityGroupSequence);
    Object.keys(LAST_ACTIVITY_LABELS).forEach(function (value) {
      var input = node("input");
      input.type = "radio";
      input.name = lastActivityGroup;
      input.value = value;
      input.checked = value === "any";
      var label = node("label");
      label.setAttribute("data-acp-filter-chip", "last-activity");
      label.append(input, document.createTextNode(LAST_ACTIVITY_LABELS[value]));
      label.title = value === "older"
        ? "Strictly older than 24 hours; a session exactly 24 hours old stays in Last 24 hours"
        : value === "any"
          ? "Every session, including sessions with no recorded activity timestamp"
          : "Uses the latest recorded activity or terminal time; unknown timestamps only match Any time";
      state.lastActivityInputs[value] = input;
      lastActivityFields.appendChild(label);
      input.addEventListener("change", function () {
        if (!input.checked) return;
        state.lastActivityPreference = state.lastActivityFilter.value = value;
        state.page = 0;
        rememberCurrentTurnFilter(state);
        renderPage(state);
      });
    });
    var sortLabel = node("label"), sortControl = node("span");
    sortControl.setAttribute("data-acp-sort", "");
    sortControl.appendChild(state.sort); sortLabel.appendChild(sortControl);
    var lastActivityRow = node("div");
    lastActivityRow.setAttribute("data-acp-toolbar-row", "last-activity");
    lastActivityRow.append(lastActivityFields);
    createSessionFacets(state, state, false, function () {
      state.page = 0; rememberCurrentTurnFilter(state); renderPage(state);
    });
    state.snapshotTime = node("small");
    state.snapshotTime.setAttribute("data-acp-snapshot-time", "");
    state.currentTurnHint = node("nav");
    state.currentTurnHint.setAttribute("data-acp-session-links", "");
    state.currentTurnHint.setAttribute("aria-label", "Sessions in the selected chat-turn scope");
    state.shortcutDetails = node("details");
    state.shortcutDetails.open = false;
    state.shortcutDetails.setAttribute("data-acp-session-shortcuts", "");
    state.shortcutSummary = node("summary");
    state.shortcutCount = node("span");
    state.shortcutCount.setAttribute("data-acp-shortcut-count", "");
    var shortcutHint = node("span", "Jump to a session");
    shortcutHint.setAttribute("data-acp-shortcut-hint", "");
    state.shortcutSummary.append(node("strong", "Session shortcuts"), state.shortcutCount, shortcutHint);
    state.shortcutExplanation = node("p",
      "Jumps directly to that session card in the Sessions list below: preserves the current turn, status, role, agent, grouping, and sort selections; shows the target even when it falls outside the current filters; opens its page and group, expands the card, and loads its details.");
    state.shortcutExplanation.setAttribute("data-acp-shortcut-explanation", "");
    state.shortcutDetails.append(state.shortcutSummary, state.shortcutExplanation, state.currentTurnHint);
    state.turnDiagnostics = diagnostics([]);
    state.toggleDefaultStatus = node("button", "Open & recovering");
    state.toggleDefaultStatus.type = "button";
    state.toggleDefaultStatus.title = "Show verified open sessions and sessions with recovery in progress.";
    state.toggleDefaultStatus.addEventListener("click", function () {
      if (!state.showClosed || hasStatusFilters(state)) return;
      state.showClosed = false;
      rememberCurrentTurnFilter(state);
      state.page = 0;
      renderPage(state);
    });
    state.toggleClosed = node("button", "Show closed or unavailable sessions");
    state.toggleClosed.type = "button";
    state.toggleClosed.addEventListener("click", function () {
      state.showClosed = !state.showClosed;
      rememberCurrentTurnFilter(state);
      state.page = 0;
      renderPage(state);
    });
    [["toggleOpen", "Open", "onlyOpen", "open", "Open sessions without a failed latest turn, including startup and cancellation"],
      ["toggleIdle", "Idle now", "onlyIdle", "idle", "A fresh host observation confirms the open session is idle"],
      ["toggleWaiting", "Waiting for follow-up", "onlyWaiting", "waiting", "Open sessions whose latest saved turn is waiting; activity may be stale"],
      ["toggleFailedTurns", "Failed turns", "onlyFailedTurns", "failed-turns", "Sessions retained after a failed turn; narrower than Failed / unavailable"]]
      .forEach(function (row) {
        var button = state[row[0]] = node("button", row[1]);
        button.type = "button";
        button.setAttribute("data-acp-session-filter", row[3]);
        button.setAttribute("aria-label", "Filter " + row[1].toLowerCase() + " ACP sessions");
        button.title = row[4];
        button.addEventListener("click", function () {
          state[row[2]] = !state[row[2]];
          state.page = 0; rememberCurrentTurnFilter(state); renderPage(state);
        });
      });
    state.toggleProblems = node("button", "Failed / unavailable");
    state.toggleProblems.type = "button";
    state.toggleProblems.setAttribute("data-acp-failure-filter", "");
    state.toggleProblems.setAttribute("aria-label", "Filter failed or unavailable ACP sessions");
    state.toggleProblems.title = "Includes retained failed turns and sessions needing reconciliation";
    state.toggleProblems.addEventListener("click", function () {
      state.onlyFailed = !state.onlyFailed;
      state.onlyProblems = state.onlyFailed || state.onlyCancelled;
      state.page = 0;
      rememberCurrentTurnFilter(state);
      renderPage(state);
    });
    state.toggleClosedOnly = node("button", "Closed / unavailable only");
    state.toggleClosedOnly.type = "button";
    state.toggleClosedOnly.setAttribute("data-acp-closed-only-filter", "");
    state.toggleClosedOnly.title = "Show closed or unavailable sessions within the selected turn or source";
    state.toggleClosedOnly.addEventListener("click", function () {
      state.onlyClosed = !state.onlyClosed;
      state.page = 0;
      rememberCurrentTurnFilter(state);
      renderPage(state);
    });
    state.toggleCancelled = node("button", "Cancelled");
    state.toggleCancelled.type = "button";
    state.toggleCancelled.setAttribute("data-acp-cancelled-filter", "");
    state.toggleCancelled.setAttribute("aria-label", "Filter cancelled ACP sessions");
    state.toggleCancelled.title = "Show cancelled sessions within the selected turn or source";
    state.toggleCancelled.addEventListener("click", function () {
      state.onlyCancelled = !state.onlyCancelled;
      state.onlyProblems = state.onlyFailed || state.onlyCancelled;
      state.page = 0; rememberCurrentTurnFilter(state); renderPage(state);
    });
    state.refresh = iconButton("↻", "Refresh ACP activity");
    state.refresh.addEventListener("click", function () {
      resetTurnHistory(state);
      loadTurnHistory(state);
      // An explicit refresh re-verifies the host readiness of the open cards.
      // The owner asked for current evidence, not the cached verdict.
      Promise.resolve(load(state, true)).then(function () {
        if (!active(state)) return;
        state.cards.forEach(function (card) {
          if (card.element.open) refreshChildActions(state, card, false, true);
        });
      });
    });
    state.older = node("button", "Older sessions");
    state.older.type = "button";
    state.older.setAttribute("aria-label", "Older sessions");
    state.older.setAttribute("data-acp-page-button", "");
    state.older.setAttribute("data-acp-page-direction", "older");
    state.older.disabled = true;
    state.older.addEventListener("click", function () { state.page++; renderPage(state); });
    state.newer = node("button", "Newer sessions");
    state.newer.type = "button";
    state.newer.setAttribute("aria-label", "Newer sessions");
    state.newer.setAttribute("data-acp-page-button", "");
    state.newer.setAttribute("data-acp-page-direction", "newer");
    state.newer.disabled = true;
    state.newer.addEventListener("click", function () { state.page--; renderPage(state); });
    state.cardsNode = node("div");
    state.cardsNode.id = "acp-activity-sessions-" + (++activityGroupSequence);
    state.cardsNode.setAttribute("data-acp-session-groups", "");
    state.activityExpandAll.setAttribute("aria-controls", state.cardsNode.id);
    state.activityCollapseAll.setAttribute("aria-controls", state.cardsNode.id);
    // Paging is a control for the session list, not another filter, so it
    // gets its own group next to the list and says which page it is on.
    state.pageNav = node("div");
    state.pageNav.setAttribute("data-acp-page-nav", "");
    state.pageNav.setAttribute("role", "group");
    state.pageNav.setAttribute("aria-label", "Session page navigation");
    state.pageStatus = node("span");
    state.pageStatus.setAttribute("data-acp-page-nav-status", "");
    state.pageStatus.setAttribute("role", "status");
    state.pageStatus.setAttribute("aria-live", "polite");
    state.older.setAttribute("aria-controls", state.cardsNode.id);
    state.newer.setAttribute("aria-controls", state.cardsNode.id);
    state.pageNav.append(state.pageStatus, state.newer, state.older);
    state.toolbar = node("details");
    state.toolbar.open = false;
    state.toolbar.setAttribute("data-acp-toolbar", "");
    var scopeFilters = node("div"), scopeRow = node("div"), statusRow = node("div"), viewRow = node("div"),
      filterGrid = node("div"), footer = node("div");
    scopeFilters.setAttribute("data-acp-scope-filters", "");
    scopeFilters.setAttribute("role", "group");
    scopeFilters.setAttribute("aria-label", "Activity scope");
    var turnScopeLabel = node("span", "Chat turn");
    turnScopeLabel.setAttribute("data-acp-scope-label", "turn");
    var sourceScopeLabel = node("span", "Source");
    sourceScopeLabel.setAttribute("data-acp-scope-label", "source");
    scopeFilters.append(turnScopeLabel, state.currentTurnButton, state.lastTurnButton, state.recentTurnButton,
      sourceScopeLabel, state.teamButton, state.panelOriginButton, state.resumedButton, state.resumedTurnButton);
    state.turnScopeHint = node("p");
    state.turnScopeHint.setAttribute("data-acp-turn-scope-hint", "");
    scopeRow.setAttribute("data-acp-toolbar-row", "scope");
    scopeRow.append(scopeFilters, state.turnScopeHint);
    statusRow.setAttribute("data-acp-toolbar-row", "status");
    statusRow.setAttribute("role", "group");
    statusRow.setAttribute("aria-label", "Session status");
    statusRow.append(state.toggleDefaultStatus, state.toggleOpen, state.toggleIdle, state.toggleWaiting, state.toggleFailedTurns,
      state.toggleProblems, state.toggleCancelled, state.toggleClosedOnly, state.toggleClosed, state.activeButton);
    viewRow.setAttribute("data-acp-toolbar-row", "view");
    filterGrid.setAttribute("data-acp-filter-grid", "");
    [["Turn and source", scopeRow], ["Status", statusRow],
      ["Last activity", lastActivityRow]].forEach(function (row) {
      var group = node("div");
      group.setAttribute("data-acp-filter-group", "");
      group.append(node("strong", row[0]), row[1]);
      filterGrid.appendChild(group);
    });
    var sortRow = node("div");
    sortRow.setAttribute("data-acp-toolbar-row", "sort");
    sortRow.append(sortLabel, state.refresh);
    [["Roles", state.roleFilters], ["Agents", state.agentFilters], ["Group by", groupBy], ["Sort", sortRow]].forEach(function (row) {
      var group = node("div");
      group.setAttribute("data-acp-filter-group", "");
      group.append(node("strong", row[0]), row[1]);
      viewRow.appendChild(group);
    });
    filterGrid.appendChild(viewRow);
    state.filterSummary = node("p");
    state.filterSummary.setAttribute("data-acp-filter-summary", "");
    state.filterSummary.setAttribute("role", "status");
    state.filterSummary.setAttribute("aria-live", "polite");
    state.filterSummary.setAttribute("aria-atomic", "true");
    footer.setAttribute("data-acp-activity-footer", "");
    // The update time is not part of the box: it is appended below it.
    footer.append(state.costDetails);
    var filtersHeading = node("h3", "Session filters");
    filtersHeading.setAttribute("data-acp-section-title", "filters");
    var sessionsHeading = node("h3", "Sessions");
    sessionsHeading.setAttribute("data-acp-section-title", "sessions");
    var filtersSummary = node("summary"), filtersContent = node("div");
    filtersContent.setAttribute("data-acp-filter-content", "");
    filtersSummary.appendChild(filtersHeading);
    filtersContent.append(filterGrid);
    state.toolbar.append(filtersSummary, filtersContent);
    var overviewSection = node("section");
    overviewSection.setAttribute("data-acp-overview-section", "");
    overviewSection.append(overviewHeading, state.overview);
    var sessionsSection = node("details");
    state.sessionsSection = sessionsSection;
    sessionsSection.setAttribute("data-acp-sessions-section", "");
    sessionsSection.open = true;
    var sessionsSummary = node("summary"), sessionsContent = node("div");
    sessionsContent.setAttribute("data-acp-sessions-content", "");
    sessionsSummary.appendChild(sessionsHeading);
    sessionsContent.append(state.activityToolbar, state.filterSummary, state.shortcutDetails,
      state.pageNav, state.status, state.cardsNode);
    sessionsSection.append(sessionsSummary, sessionsContent);
    // The first expansion is the compact role groups; everything else stays
    // behind the second accordion. The Assignment history is never inline.
    state.body.append(overviewSection, state.toolbar, state.resumeDetails, sessionsSection, footer, state.turnDiagnostics);
    var moreDetails = node("details");
    moreDetails.setAttribute("data-acp-activity-more", "");
    var moreSummary = node("summary", "Activity details");
    moreSummary.setAttribute("data-acp-activity-more-summary", "");
    moreDetails.appendChild(moreSummary);
    moreDetails.appendChild(state.body);
    state.moreDetails = moreDetails;
    state.details.append(state.summary, state.sessionsByRole, state.openError, state.openNotice, moreDetails, state.snapshotTime);
    root.append(scopedStyle, node("style", miniRoleAccentCss()), state.details);
    // Phase 5B Council activity band: a narrow delegation to the read-only
    // view surface. It shares the activity disclosure, renders nothing on a
    // quiet direct lookup (B01), and its display events never dispatch work
    // (B11).
    var councilHost = globalThis.__codexLinuxAcpCouncilActivityView || null;
    if (councilHost && typeof councilHost.mountInlineBand === "function") {
      var councilBandRoot = node("div");
      councilBandRoot.setAttribute("data-acp-council-activity-band", "");
      state.details.insertBefore(councilBandRoot, moreDetails);
      // The Workbench Activity tab is the panel surface: it carries the
      // Assignment history and the active role groups. The inline seam stays
      // the concise band.
      var councilMount = inWorkbench && typeof councilHost.mountPanelAvailability === "function"
        ? councilHost.mountPanelAvailability : councilHost.mountInlineBand;
      state.councilBand = councilMount(councilBandRoot, {
        conversationId: taskId,
        host: globalThis.__codexLinuxAcpTaskUiBridge || null,
        doc: root.ownerDocument || document,
        surface: inWorkbench ? "workbench" : "inline",
        openSession: function (sessionKey, scope) { return openSessionByKey(state, sessionKey, scope); },
        // The live sessions are the only active evidence. The stored records
        // stay history.
        liveRows: function () {
          return (state.miniOpenRows || []).map(function (entry) {
            return {
              role: roleId(entry.item),
              model: entry.item.modelId || entry.item.observedModelId || null,
              status: miniLiveStatus(entry.bucket.key),
              live: true
            };
          });
        }
      });
    }
    state.release = function () { if (state.alive) dispose(state); };
    mounts.set(root, state);
    syncTurn(state, entries);
    restoreActivityList(state);
    renderPage(state);
    load(state, false, { automatic: true });
    state.pollTick = 0;
    observeSurfaceVisibility(state);
    joinPoll(state);
    // A Workbench tab that mounts after a model name was chosen claims that choice.
    if (inWorkbench) claimWorkbenchReveal(state);
    return state.release;
  }
  function mountDraft(root) {
    root.replaceChildren();
    root.setAttribute("data-acp-activity-draft", "");
    var details = node("details");
    details.setAttribute("data-acp-activity-details", "");
    details.open = true;
    details.style.cssText = "border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:12px;background:color-mix(in srgb,CanvasText 1.5%,Canvas)";
    var summary = node("summary", "ACP activity");
    summary.setAttribute("data-acp-summary-kind", "title");
    summary.setAttribute("aria-label", "ACP activity");
    summary.style.cssText = "display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap;min-width:0;box-sizing:border-box;cursor:pointer;font-weight:600;font-size:14px;line-height:1.5;padding:9px 14px;overflow-wrap:anywhere;list-style:none";
    details.appendChild(summary);
    var empty = node("p", "No ACP activity yet. Send your first message to create activity.");
    empty.setAttribute("data-acp-activity-empty", "");
    empty.setAttribute("role", "status");
    empty.style.cssText = "margin:0;padding:14px;font-size:13px";
    details.appendChild(empty);
    var helper = globalThis.__codexLinuxAcpWorkbenchV1;
    if (helper && typeof helper.action === "function") {
      var actionRow = helper.action("activity", null);
      if (actionRow) {
        try { actionRow.style.marginInlineStart = "auto"; } catch (_) {}
        summary.appendChild(actionRow);
      }
    }
    root.appendChild(details);
  }
  function Entry(props) {
    if (!props || typeof props.jsx !== "function") return null;
    if (typeof props.conversationId !== "string" || !props.conversationId) {
      return props.jsx("div", { ref: function (value) {
        if (value) mountDraft(value);
      }, children: null });
    }
    var root = null, taskId = props.conversationId;
    return props.jsx("div", { ref: function (value) {
      if (value) { root = value; mount(value, taskId, props.entries, props.openPreview); return; }
      var prior = root;
      root = null;
      Promise.resolve().then(function () {
        if (prior && !prior.isConnected) {
          var state = mounts.get(prior);
          if (state) dispose(state);
        }
      });
    }, children: null });
  }
  return { Entry: Entry, sessionDiagnostics: sessionDiagnostics, updateSendStatusOnDetail: updateSendStatusOnDetail,
    timingPolicy: { sessionActiveTimeParts: sessionActiveTimeParts },
    // The Workbench tab mounts this surface again, so the mount entry point is
    // part of the published surface.
    mount: mount,
    // The stored-conversation policy is exposed so it can be checked without a
    // DOM. The message order and the head-scoped completion are decisions,
    // not rendering.
    historyPolicy: { mergeMessages: mergeMessages, noteJournalHead: noteJournalHead,
      historyIsComplete: historyIsComplete, countKnownMessages: countKnownMessages,
      journalHeadId: journalHeadId, headSeqOf: headSeqOf, invalidateCardWalks: invalidateCardWalks,
      applyHistoryPage: applyHistoryPage, applyMessagePositions: applyMessagePositions,
      historyPageHead: historyPageHead, detailCompletesHistory: detailCompletesHistory,
      timingMatchesHead: timingMatchesHead, timingEvidence: deriveExactTimingEvidence },
    // Provider-free decision helpers for empty-result-follow-up activity.
    activityLabel: activityLabel,
    sessionCardStatusLabel: sessionCardStatusLabel,
    automaticFollowUpHelpers: { isEmptyResultFollowUp, automaticFollowUpState, emptyResultBadgeLabel, emptyResultActivityLabel } };
}

// Shared Home and existing-task composer control. Existing-task drafts use
// their exact task ID across composer remounts; a chat that has no ID yet
// uses the one new-chat draft slot until it is given one. Only an exact
// accepted thread/turn response can commit the frozen selection.

module.exports = {
  acpTaskInlineFactory,
};

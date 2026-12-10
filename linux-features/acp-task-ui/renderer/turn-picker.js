"use strict";

// The ACP council picker in the composer: the agent and role selection, the
// council shortcuts and the Next Send preview. The factory is injected into
// the bundle as it is, so it carries no imports and stays self-contained.

function acpTurnPickerFactory() {
  "use strict";
  // A chat with no thread ID has nothing stable to key its draft by. Keying
  // it by the upstream submit callback looked stable and is not: that
  // callback is rebuilt whenever one of the composer's own settings settles
  // or a turn starts, and every rebuild handed the composer an empty council.
  // The owner chose a council, the composer quietly re-keyed itself under
  // them, Send read the empty draft, and the first turn of the new chat was
  // granted nothing -- which every ACP tool call in it then reported as
  // "the owner did not enable an ACP agent for this Codex turn".
  var NEW_CHAT_DRAFT_KEY = {};
  var DRAFT_WORKBENCH_STORAGE_KEY = "codex-linux-acp-draft-workbench-v1";
  var writerTargetSequence = 0;
  // How long a council chosen with no thread ID in sight stays claimable by the
  // thread the chat turns out to have. Long enough to write a prompt and read
  // it back before sending; short enough that a council chosen and abandoned is
  // not still waiting to attach itself to whatever the owner opens next.
  var NEW_CHAT_HANDOVER_MS = 15 * 60 * 1000;
  var drafts = new WeakMap();
  var taskDrafts = new Map();
  var modelWaitState = { models: [], loaded: false, pending: false, refreshAfter: false, error: null };
  var autoCompactState = { decisions: [], loaded: false, pending: false, saving: false,
    refreshAfter: false, error: null, loadSerial: 0 };
  var wrappers = new WeakMap();
  var renderedKeys = new WeakMap();
  var homeNodes = new Set();
  var MAX_INACTIVE_TASK_DRAFTS = 16;
  var MAX_SAVED_ROLE_CHARS = 65536;
  var MAX_SAVED_AGENT_KINDS = 64;
  var DRAFT_CACHE_KEY = "codex-linux-acp-turn-picker-drafts-v1";
  var ROLE_DRAFT_PREFIX = "codex-linux-acp-role-preferences-v1:";
  var ACCESS_PREFERENCES_PREFIX = "codex-linux-acp-access-preferences-v1:";
  var DRAFT_CACHE_MS = 24 * 60 * 60 * 1000;
  var PRESET_CACHE_KEY = "codex-linux-acp-council-presets-v1";
  var PRIOR_GRANT_PREFIX = "codex-linux-acp-prior-grant-v1:";
  // Draft records reach localStorage without filesystem paths. The complete
  // record stays in this renderer's memory, so switching chats keeps every
  // choice; only a renderer restart has to rely on the path-free copy.
  var FOLDER_NOT_KEPT = "folder not retained";
  var retainedDraftRecords = new Map();
  function isFilesystemPath(value) { return typeof value === "string" && /^(?:\/|~\/|file:)/i.test(value); }
  // An equality marker for "the same project as before", so a restored draft can
  // be matched against the root the host supplies. It is a fingerprint, not a
  // secret, and grants nothing.
  function projectScopeOf(root) {
    return "scope1:" + [0x811c9dc5, 0x01000193].map(function (seed) {
      var hash = seed;
      for (var index = 0; index < root.length; index++) hash = Math.imul(hash ^ root.charCodeAt(index), 0x01000193);
      return (hash >>> 0).toString(16).padStart(8, "0");
    }).join("");
  }
  function savedProjectScopeIn(record) {
    return record && !record.projectRoot && typeof record.projectScope === "string" &&
      /^scope1:[0-9a-f]{16}$/.test(record.projectScope) ? record.projectScope : null;
  }
  // A council draft signature carries the project root as its first member.
  function replaceSignatureRoot(signature, matches, replacement) {
    try {
      var parts = JSON.parse(signature);
      if (!Array.isArray(parts) || !matches(parts[0])) return signature;
      parts[0] = replacement(parts[0]);
      return JSON.stringify(parts);
    } catch (_) { return signature; }
  }
  function withoutPaths(value, priorGrant) {
    if (typeof value === "string") {
      if (isFilesystemPath(value)) return undefined;
      if (!/^\s*[\[{]/.test(value)) return value;
      try {
        var nested = JSON.parse(value), cleaned = JSON.stringify(withoutPaths(nested, priorGrant));
        return cleaned === JSON.stringify(nested) ? value : cleaned;
      } catch (_) { return value; }
    }
    if (Array.isArray(value)) return value.map(function (item) {
      var kept = withoutPaths(item, priorGrant);
      return kept === undefined ? null : kept;
    });
    if (!value || typeof value !== "object") return value;
    var clean = {}, scope = null, withheld = [], withheldOutputs = [];
    Object.keys(value).forEach(function (name) {
      var item = value[name];
      if (isFilesystemPath(name)) return;
      if (name === "projectRoot" && isFilesystemPath(item)) { scope = projectScopeOf(item); return; }
      if (name === "projectCouncilSignature") item = replaceSignatureRoot(item, isFilesystemPath, projectScopeOf);
      if ((name === "assignedFolders" || name === "outputFolders") && Array.isArray(item)) {
        item.forEach(function (pair) {
          if (Array.isArray(pair) && typeof pair[0] === "string") (name === "outputFolders" ? withheldOutputs : withheld).push(pair[0]);
        });
        clean[name] = [];
        return;
      }
      // A previous-grant record keeps the fact that a folder was bound, so the
      // access comparison never silently reads it as the default workspace.
      if (name === "workspace" && item && isFilesystemPath(item.path)) {
        if (priorGrant) clean[name] = { path: FOLDER_NOT_KEPT, access: withoutPaths(item.access, priorGrant) };
        return;
      }
      if (priorGrant && name === "outputFolder" && (isFilesystemPath(item) || isFilesystemPath(item && item.path))) {
        clean[name] = FOLDER_NOT_KEPT;
        return;
      }
      var kept = withoutPaths(item, priorGrant);
      if (kept !== undefined) clean[name] = kept;
    });
    if (scope) { clean.projectRoot = null; clean.projectScope = scope; }
    // Never shortened: a dropped entry would release a held choice.
    if (withheld.length) clean.withheldFolders = Array.from(new Set(
      (Array.isArray(clean.withheldFolders) ? clean.withheldFolders : []).concat(withheld)));
    if (withheldOutputs.length) clean.withheldOutputs = Array.from(new Set(
      (Array.isArray(clean.withheldOutputs) ? clean.withheldOutputs : []).concat(withheldOutputs)));
    return clean;
  }
  // The persistable form of one record, or null when it cannot be proven clean.
  function pathFreeRecord(key, raw) {
    if (raw === "") return raw;
    try {
      var parsed = JSON.parse(raw), clean = JSON.stringify(withoutPaths(parsed, key.startsWith(PRIOR_GRANT_PREFIX)));
      if (typeof clean !== "string") return null;
      return clean === JSON.stringify(parsed) ? raw : clean;
    } catch (_) { return null; }
  }
  // The only route between ACP draft records and renderer storage. Reading a
  // record written by an earlier build rewrites it, or removes it when the
  // rewrite cannot be stored.
  function draftStorage() {
    var storage = globalThis.localStorage;
    if (!storage) return null;
    return {
      getItem: function (key) {
        var raw = storage.getItem(key), held = retainedDraftRecords.get(key);
        if (held && held.stored === raw) return held.full;
        if (typeof raw !== "string") return raw;
        var stored = pathFreeRecord(key, raw);
        if (stored === raw) return raw;
        try {
          if (stored === null) throw new Error("unreadable draft record");
          storage.setItem(key, stored);
        } catch (_) {
          stored = null;
          try { storage.removeItem(key); } catch (_) { return raw; }
        }
        retainedDraftRecords.set(key, { stored: stored, full: raw });
        return raw;
      },
      setItem: function (key, value) {
        var stored = pathFreeRecord(key, value);
        if (stored === null) throw new Error("draft record cannot be stored");
        storage.setItem(key, stored);
        retainedDraftRecords.set(key, { stored: stored, full: value });
      },
      removeItem: function (key) {
        retainedDraftRecords.delete(key);
        if (typeof storage.removeItem === "function") storage.removeItem(key);
      }
    };
  }
  // Scrub records left by earlier builds without waiting for their chat to open.
  // Only this picker's own keys are read or changed.
  function scrubStoredDraftPaths() {
    try {
      var storage = globalThis.localStorage, records = draftStorage();
      if (!records) return;
      var keys = new Set([DRAFT_CACHE_KEY, PRESET_CACHE_KEY]);
      for (var index = 0; index < (storage.length || 0); index++) {
        var key = storage.key(index);
        if (typeof key === "string" && [ROLE_DRAFT_PREFIX, ACCESS_PREFERENCES_PREFIX, PRIOR_GRANT_PREFIX]
          .some(function (prefix) { return key.startsWith(prefix); })) keys.add(key);
      }
      keys.forEach(function (key) { try { records.getItem(key); } catch (_) {} });
    } catch (_) { /* Each later read scrubs the record it touches. */ }
  }
  scrubStoredDraftPaths();
  var PANEL_VIEW_KEY = "codex-linux-acp-panel-view-v1";
  var COUNCIL_LAYOUT_KEY = "codex-linux-acp-council-layout-v1";
  var COUNCIL_LAYOUT_EVENT = "codex-acp-layout-change";
  var panelView = "default";
  try {
    if (globalThis.localStorage?.getItem(PANEL_VIEW_KEY) === "advanced") panelView = "advanced";
  } catch (_) {}
  // Workbench Sections display options. Each is remembered on its own; the
  // in-memory value keeps the choice for this window when storage is unavailable.
  var LEDGER_SECTIONS_OPTIONS = [
    { name: "grouped", label: "Grouped", title: "Group section links by category",
      key: "codex-linux-acp-sections-grouped-v1", initial: false },
    { name: "floating", label: "Floating", title: "Keep Sections above the scrolling panel",
      key: "codex-linux-acp-sections-floating-v1", initial: true },
  ];
  var ledgerSections = {};
  function applyStoredLedgerSection(option, raw) {
    ledgerSections[option.name] = raw === "true" || raw === "false" ? raw === "true" : option.initial;
  }
  LEDGER_SECTIONS_OPTIONS.forEach(function (option) {
    var raw = null;
    try { raw = globalThis.localStorage?.getItem(option.key); } catch (_) {}
    applyStoredLedgerSection(option, raw);
  });
  function normalizeCouncilLayout(value) {
    return value === "ledger" ? "ledger" : "classic";
  }
  function readStoredCouncilLayoutRaw() {
    try {
      var raw = globalThis.localStorage && typeof globalThis.localStorage.getItem === "function"
        ? globalThis.localStorage.getItem(COUNCIL_LAYOUT_KEY) : "";
      return raw === "ledger" || raw === "classic" ? raw : "";
    } catch (_) {
      return "";
    }
  }
  function writeStoredCouncilLayout(value) {
    var normalized = normalizeCouncilLayout(value);
    try {
      if (globalThis.localStorage && typeof globalThis.localStorage.setItem === "function") {
        globalThis.localStorage.setItem(COUNCIL_LAYOUT_KEY, normalized);
      }
    } catch (_) {}
    return normalized;
  }
  var councilLayout = normalizeCouncilLayout(readStoredCouncilLayoutRaw());
  var councilLayoutState = { loaded: false, pending: false, serial: 0 };
  var pendingLayoutAnnouncement = "";
  var pendingLayoutFocusNode = null;
  var layoutAnnouncers = new WeakMap();
  function announcerForNode(ownerNode) {
    var existing = ownerNode && layoutAnnouncers.get(ownerNode);
    if (existing) return existing;
    var region = el("div");
    region.setAttribute("data-acp-layout-live", "true");
    region.setAttribute("role", "status");
    region.setAttribute("aria-live", "polite");
    region.setAttribute("aria-atomic", "true");
    if (ownerNode) layoutAnnouncers.set(ownerNode, region);
    return region;
  }
  function applyLayoutAnnouncement(announcer, textValue) {
    if (!announcer) return;
    text(announcer, "");
    if (textValue) text(announcer, textValue);
  }
  function loadCouncilLayoutPreference(force) {
    if (councilLayoutState.pending) return;
    if (councilLayoutState.loaded && !force) return;
    var host = bridge();
    if (!host || typeof host.readAcpCouncilLayout !== "function") {
      councilLayoutState.loaded = true;
      return;
    }
    var requestSerial = ++councilLayoutState.serial;
    councilLayoutState.pending = true;
    Promise.resolve(host.readAcpCouncilLayout()).then(function (result) {
      councilLayoutState.pending = false;
      if (requestSerial !== councilLayoutState.serial) return;
      councilLayoutState.loaded = true;
      if (!result || result.ok === false || result.error ||
          (result.layout !== "classic" && result.layout !== "ledger")) return;
      var storedRaw = readStoredCouncilLayoutRaw();
      if (result.source === "default" && storedRaw) return;
      var next = normalizeCouncilLayout(result.layout);
      var changed = next !== councilLayout;
      councilLayout = next;
      writeStoredCouncilLayout(next);
      if (changed) renderMountedCouncils();
    }).catch(function () {
      councilLayoutState.pending = false;
      if (requestSerial === councilLayoutState.serial) councilLayoutState.loaded = true;
    });
  }
  function setCouncilLayout(next, options) {
    var normalized = normalizeCouncilLayout(next);
    var opts = options || {};
    var changed = normalized !== councilLayout;
    councilLayoutState.serial += 1;
    councilLayoutState.loaded = true;
    councilLayoutState.pending = false;
    councilLayout = normalized;
    writeStoredCouncilLayout(normalized);
    if (opts.announce !== false) {
      pendingLayoutAnnouncement = normalized === "ledger"
        ? "Switched to New ACP council layout in Composer and Workbench."
        : "Switched to Classic ACP council layout in Composer and Workbench.";
    }
    pendingLayoutFocusNode = opts.ownerNode || null;
    if (opts.broadcast !== false && typeof globalThis.dispatchEvent === "function" &&
        typeof globalThis.CustomEvent === "function") {
      try {
        globalThis.dispatchEvent(new globalThis.CustomEvent(COUNCIL_LAYOUT_EVENT, { detail: { layout: normalized } }));
      } catch (_) {}
    }
    var host = bridge();
    if (opts.persist !== false && host && typeof host.writeAcpCouncilLayout === "function") {
      var writeSerial = councilLayoutState.serial;
      Promise.resolve(host.writeAcpCouncilLayout({ layout: normalized })).then(function (result) {
        if (writeSerial !== councilLayoutState.serial) return;
        if (result && result.ok !== false && result.layout) {
          var saved = normalizeCouncilLayout(result.layout);
          if (saved !== councilLayout) {
            councilLayout = saved;
            writeStoredCouncilLayout(saved);
            renderMountedCouncils();
          }
        }
      }).catch(function () {});
    }
    if (changed || opts.forceRender) renderMountedCouncils();
    pendingLayoutAnnouncement = "";
    pendingLayoutFocusNode = null;
    return normalized;
  }
  function createClassicSwitchButton(ownerNode, compact) {
    var button = el("button");
    button.type = "button";
    button.setAttribute("data-acp-layout-switch", "to-ledger");
    button.setAttribute("data-acp-focus", "acp-layout-switch");
    button.setAttribute("data-focus-key", "acp-layout-switch");
    if (compact) button.setAttribute("data-acp-layout-compact", "true");
    button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-label", "New ACP council layout");
    button.title = "Switch to the New Ledger V2 ACP Agents layout across Composer and Workbench";
    var badge = el("span", "✦ New");
    badge.setAttribute("data-acp-layout-pill-badge", "true");
    var label = el("span", " · ACP council");
    label.setAttribute("data-acp-layout-pill-label", "true");
    button.appendChild(badge);
    button.appendChild(label);
    button.addEventListener("click", function (event) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      setCouncilLayout("ledger", { ownerNode: ownerNode });
    });
    return button;
  }
  function createNewLayoutBackControls(ownerNode, compact) {
    var wrap = el("div");
    wrap.setAttribute("data-acp-layout-controls", "new");
    if (compact) wrap.setAttribute("data-acp-layout-compact", "true");
    var badge = el("span", "✦ New");
    badge.setAttribute("data-acp-new-indicator", "true");
    badge.setAttribute("aria-hidden", "true");
    var backBtn = el("button", "Back to classic");
    backBtn.type = "button";
    backBtn.setAttribute("data-acp-layout-switch", "to-classic");
    backBtn.setAttribute("data-acp-focus", "acp-layout-switch");
    backBtn.setAttribute("data-focus-key", "acp-layout-switch");
    backBtn.setAttribute("aria-pressed", "true");
    backBtn.title = "Switch back to Classic ACP Agents layout across Composer and Workbench";
    backBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      setCouncilLayout("classic", { ownerNode: ownerNode });
    });
    wrap.appendChild(badge);
    wrap.appendChild(backBtn);
    return wrap;
  }
  function layoutSwitchCss() {
    return "[data-codex-acp-turn-picker] [data-acp-layout-live]{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}" +
      "[data-codex-acp-turn-picker] button[data-acp-layout-switch=\"to-ledger\"]{display:inline-flex;align-items:center;gap:2px;flex:none;max-width:100%;min-height:28px;padding:3px 11px;border-radius:999px;border:1.2px solid var(--acp-agent-card-border);background-color:light-dark(#fdf8ea,#211c10);background-image:none;color:light-dark(#7c520d,#ead086);font:inherit;font-size:11.5px;font-weight:650;line-height:1.25;white-space:nowrap;box-shadow:none;cursor:pointer}" +
      "[data-codex-acp-turn-picker] button[data-acp-layout-switch=\"to-ledger\"][data-acp-layout-compact=\"true\"]{min-height:26px;padding:2px 9px;font-size:11px}" +
      "[data-codex-acp-turn-picker] [data-acp-layout-pill-badge]{font-weight:700;color:light-dark(#8a5a10,#ecd07c)}" +
      "[data-codex-acp-turn-picker] [data-acp-layout-pill-label]{color:inherit}" +
      "[data-codex-acp-turn-picker] button[data-acp-layout-switch=\"to-ledger\"]:not(:disabled):hover{border-color:light-dark(#9a7122,#b3913e);background-color:light-dark(#faefc9,#2a2314);box-shadow:none}" +
      "[data-codex-acp-turn-picker] button[data-acp-layout-switch]:focus-visible{outline:2px solid light-dark(#1d4ed8,#7dd3fc);outline-offset:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-layout-controls=\"new\"]{display:inline-flex;align-items:center;gap:6px;flex:none;max-width:100%}" +
      "[data-codex-acp-turn-picker] [data-acp-new-indicator]{display:inline-flex;align-items:center;box-sizing:border-box;min-height:28px;padding:3px 10px;border-radius:999px;border:1.2px solid var(--acp-agent-card-border);background:light-dark(#fdf8ea,#211c10);color:light-dark(#7c520d,#ead086);font-size:11px;font-weight:650;line-height:1.25;white-space:nowrap}" +
      "[data-codex-acp-turn-picker] button[data-acp-layout-switch=\"to-classic\"]{display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:3px 10px;border-radius:999px;border:1.2px solid var(--acp-overview-subborder);background:var(--acp-overview-subbg);color:var(--acp-ink,CanvasText);font:inherit;font-size:11.5px;font-weight:600;line-height:1.25;white-space:nowrap;cursor:pointer}" +
      "[data-codex-acp-turn-picker] button[data-acp-layout-switch=\"to-classic\"]:not(:disabled):hover{border-color:light-dark(#2563eb,#60a5fa);color:light-dark(#1d4ed8,#bfdbfe)}" +
      "@media (prefers-reduced-motion:reduce){[data-codex-acp-turn-picker] button[data-acp-layout-switch=\"to-ledger\"]{transition:none}}";
  }
  var COUNCIL_CONFIG_COMMAND = "/opt/rosterloom/resources/cua_node/bin/node " +
    "/opt/rosterloom/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs";
  var COUNCIL_ACP_COMMAND = "/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp";
  var COUNCIL_INIT_COMMAND = COUNCIL_CONFIG_COMMAND + ' --init "$PWD"';
  var ACP_INSTALL_GUIDE_PATH = "/opt/rosterloom/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/ACP-INSTALL.md";
  var ACP_SETUP_PROMPT = "Set up ACP agents on this system for the first time. Follow the packaged install guide at " + ACP_INSTALL_GUIDE_PATH + ". " +
    "If this app is installed elsewhere, find the same guide under its app root and replace /opt/rosterloom in the guide's commands with that root. " +
    "List every supported ACP tool and whether its CLI and any required adapter are installed. " +
    "Install the missing supported CLI and adapter components in my user environment by following the guide. " +
    "Keep installed components, project settings, and version pins unchanged. " +
    "Guide me through any required login or subscription, and let me enter credentials and approve purchases myself. " +
    "Verify that each newly installed ACP runtime starts and responds over ACP without sending a provider prompt. " +
    "Report the tools that are ready, any missing prerequisites, skipped tools, and failures.";
  var ACP_UPDATE_PROMPT = "Use the packaged install guide to identify supported ACP adapters and CLIs already installed on this system. " +
    "Update only installed components that are out of date to the latest compatible releases. Skip missing components and report which ones were skipped. " +
    "Verify the installed version of each updated adapter and CLI, and check that each ACP runtime starts and responds over ACP. " +
    "Report the versions that pass and any failures. " +
    "Edit tested version pins and source install guides only if I separately request those edits and name the source checkout. Limit those edits to verified versions.";
  // Each jump names the Help topic it opens.
  var FIRST_TIME_SETUP_STEPS = [
    ["Install or update all supported ACP agents", "Copy a request from these topics and send it to your agent. These are messages, not terminal commands.",
      ["Set up ACP agents", "Update ACP agents"]],
    ["Initialize .codex-council", "Run this terminal command once from the project folder. It creates the project council and does not install agents. " +
      "The project config is config.jsonc. A config.jsonc.example ships for reference.",
      ["Set up a project council"]],
    ["Generate model-catalog.jsonc", "Enable your agents in the project council’s agents.json, then run this terminal command from the project folder.",
      ["Refresh the model catalog"]]
  ];
  var COUNCIL_COMMAND_HELP = [
    ["Set up a project council", COUNCIL_INIT_COMMAND,
      "Creates .codex-council, the install guide, and the first model catalog. Run once in a project without a council."],
    ["Refresh the ACP install guide", COUNCIL_CONFIG_COMMAND + ' --init --refresh-docs "$PWD"',
      "Replaces ACP-INSTALL.md with the guide shipped by this build. Review the diff if you track it in Git."],
    ["Refresh council role briefs", COUNCIL_CONFIG_COMMAND + ' --init --refresh-briefs "$PWD"',
      "Updates unchanged role guidance, preserves project edits, and reports conflicting files."],
    ["Refresh the model catalog", COUNCIL_ACP_COMMAND + ' council-catalog --project-root "$PWD"',
      "Updates the local list of models and reasoning options for enabled agents. Run after enabling an agent or updating its CLI or adapter."],
    ["Detect installed agents", COUNCIL_ACP_COMMAND + ' council-agents --project-root "$PWD"',
      "Fills missing entries in agents.json based on installed executables and preserves saved choices."],
    ["Validate council settings", COUNCIL_CONFIG_COMMAND + ' --check "$PWD"',
      "Checks the project roles, seats, and optional local overrides."],
    ["Validate seats against the catalog", COUNCIL_CONFIG_COMMAND + ' --check-catalog "$PWD"',
      "Checks configured models and reasoning options against the saved catalog."],
    ["Print a council template", COUNCIL_CONFIG_COMMAND + " --template",
      "Prints a starter configuration in the terminal. Add a catalog path to include its model references."]
  ];
  var memoryPresets = { favourite: null, previous: null };
  var INVENTORY_FRESH_MS = 5 * 60 * 60 * 1000;
  var MODEL_REFRESH_TIMEOUT_MS = 90 * 1000;
  // Successful catalogs stay quiet for five hours, including unoffered saved
  // choices. Failed attempts may retry only after that successful lease ends.
  var PI_INVENTORY_FRESH_MS = INVENTORY_FRESH_MS;
  var PI_WARM_MS = INVENTORY_FRESH_MS;
  var PI_RETRY_MS = 10 * 60 * 1000;
  var COMPOSITE_UNOFFERED_WARM_CAP = 3;
  var MAX_COUNCIL_CHOICES = 10;
  var MODEL_ACCENTS = [
    ["#b4233c", "#ff6b7a"], ["#176c3a", "#50e38a"], ["#743ac2", "#c18aff"],
    ["#00727d", "#55d9ed"], ["#9c4e0a", "#ffae66"], ["#274eb5", "#87a9ff"],
    ["#806300", "#f4d454"], ["#a1266b", "#ff87c2"], ["#3e6f13", "#b7df53"],
    ["#006b57", "#63e2c0"], ["#92450f", "#ffa58a"], ["#4641c2", "#a99aff"]
  ];
  var ROLE_ACCENTS = [
    ["#00727d", "#55d9ed"], ["#274eb5", "#87a9ff"], ["#743ac2", "#c18aff"],
    ["#176c3a", "#50e38a"], ["#806300", "#f4d454"], ["#b4233c", "#ff6b7a"]
  ];
  var AGENT_ACCENTS = {
    agy: ["#007a72", "#55d9ca"], claude: ["#9c4e0a", "#ffae66"],
    "claude-code": ["#9c4e0a", "#ffae66"], codex: ["#274eb5", "#87a9ff"],
    "codex-acp": ["#274eb5", "#87a9ff"], deepseek: ["#005dc4", "#55a8ff"],
    "grok-build": ["#3e6f13", "#b7df53"], mcode: ["#743ac2", "#c18aff"],
    mimo: ["#a1266b", "#ff87c2"], muse: ["#6243b4", "#a99aff"],
    opencode: ["#b4233c", "#ff6b7a"], pi: ["#00727d", "#55d9ed"],
    "qwen-code": ["#006b57", "#63e2c0"], cursor: ["#806300", "#f4d454"]
  };
  var inventoryLastAttemptAt = 0;
  var inventoryLastSuccessAt = 0;
  var inventoryLastObservedAt = 0;
  var inventoryInFlight = null;
  var inventoryTimer = null;
  var projectConfigTimer = null;
  var compositeWarmTimer = null;
  var compositeLastAttemptAt = new Map();
  var compositeUnofferedAttempts = new Map();
  var inventorySuspended = false;
  var inventoryError = null;
  // The Desktop host spaces background launches across all council surfaces.
  var autoDiscoveryInFlight = 0;
  var autoDiscoveryQueue = [];
  var startupRestoreWindow = false;
  var COUNCIL_ROLES = [["investigator", "Investigator"], ["planner", "Planner"],
    ["architect", "Architect"], ["workhorse", "Workhorse"], ["critic", "Critic"], ["code-reviewer", "Code reviewer"]];
  var HOST_DIAGNOSTICS = [
    ["host-resource-summary", "System resources", "Memory, CPU, load and run-directory capacity."],
    ["process-inventory", "Process activity", "Process names, IDs, ownership and resource usage; no arguments or environment."],
    ["lifecycle-timing", "Session timing", "Startup timing for the selected child session."],
    ["diagnostic-events", "Access events", "Bounded grant and dispatch events for this task."],
    ["network-health", "Network counters", "Interface names and aggregate byte counters."],
  ];
  var tooltipSerial = 0, tooltipPrefix = "codex-acp-tip-" + Math.random().toString(36).slice(2) + "-";
  var pickerInstanceId = tooltipPrefix.slice("codex-acp-tip-".length, -1);
  var pickerScopeSerial = 0;
  var pickerScopeTokens = new WeakMap();
  var activeRenderPickerToken = "";
  function pickerScopeToken(node) {
    if (!node || typeof node !== "object") return pickerInstanceId + "-shared";
    var token = pickerScopeTokens.get(node);
    if (!token) {
      token = pickerInstanceId + "-p" + (++pickerScopeSerial);
      pickerScopeTokens.set(node, token);
    }
    return token;
  }
  function pickerDisclosureId(prefix, serial) {
    var scope = activeRenderPickerToken || (pickerInstanceId + "-root");
    return prefix + "-" + scope + "-" + serial;
  }
  var accessDetailSerial = 0;
  var agentSettingsSerial = 0;
  var roleSettingsSerial = 0;
  var activeCouncilTooltip = null;
  var COPY_ICON = "⧉";
  function writeClipboardText(message, finish) {
    function fallback() {
      var focused = document.activeElement, field = el("textarea");
      field.value = message;
      field.style.cssText = "position:fixed;left:-10000px;top:-10000px";
      document.body.appendChild(field); field.select();
      var copied = false;
      try { copied = document.execCommand("copy") === true; } catch (_) {}
      field.remove();
      try { if (focused && focused.isConnected && focused.focus) focused.focus(); } catch (_) {}
      finish(copied);
    }
    try {
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
        Promise.resolve(navigator.clipboard.writeText(message)).then(function () { finish(true); }, fallback);
        return;
      }
    } catch (_) {}
    fallback();
  }
  function errorCopyButton(message) {
    var button = el("button", COPY_ICON);
    button.type = "button";
    button.setAttribute("data-acp-copy-error", "");
    button.setAttribute("aria-label", "Copy ACP error");
    button.title = "Copy error";
    button.addEventListener("click", function (event) {
      event.preventDefault(); event.stopPropagation();
      writeClipboardText(message, function (ok) {
        button.textContent = ok ? "✓" : "!";
        button.title = ok ? "Copied" : "Could not copy error";
        button.setAttribute("aria-label", button.title);
      });
    });
    return button;
  }

  function updatePanelView(panel) {
    panel.setAttribute("data-acp-panel-view", panelView);
    panel.querySelectorAll("[data-acp-view-choice]").forEach(function (button) {
      button.setAttribute("aria-pressed", String(button.getAttribute("data-acp-view-choice") === panelView));
    });
  }

  function panelViewControls(panel) {
    var group = el("fieldset");
    group.setAttribute("data-acp-access-group", "panel-view");
    var controls = el("div");
    controls.setAttribute("data-acp-view-controls", "");
    var segmented = el("div");
    segmented.setAttribute("data-acp-view-segmented", "");
    segmented.setAttribute("role", "group");
    segmented.setAttribute("aria-label", "View mode");
    var feedback = el("output");
    feedback.setAttribute("aria-live", "polite");
    [["default", "Default"], ["advanced", "Advanced"]].forEach(function (choice) {
      var button = el("button", choice[1]);
      button.type = "button";
      button.setAttribute("data-acp-view-choice", choice[0]);
      button.addEventListener("click", function () {
        panelView = choice[0];
        if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
          document.querySelectorAll("[data-acp-panel-view]").forEach(updatePanelView);
        } else {
          updatePanelView(panel);
        }
        feedback.textContent = "";
        if (councilLayout === "ledger") renderMountedCouncils();
      });
      segmented.appendChild(button);
    });
    controls.appendChild(segmented);
    var keep = el("button", "Keep current selection");
    keep.type = "button";
    keep.setAttribute("data-acp-view-save", "");
    keep.title = "Open ACP in this view by default";
    keep.addEventListener("click", function () {
      try {
        globalThis.localStorage.setItem(PANEL_VIEW_KEY, panelView);
        feedback.textContent = (panelView === "advanced" ? "Advanced" : "Default") + " saved as your default view.";
      } catch (_) {
        feedback.textContent = "Unable to save your default view.";
      }
    });
    controls.appendChild(keep);
    controls.appendChild(feedback);
    group.appendChild(el("legend", "Panel view"));
    group.appendChild(controls);
    panel.appendChild(group);
    updatePanelView(panel);
  }

  function syncComposerStatsCheckbox(input) {
    try {
      input.checked = globalThis.localStorage.getItem(input.getAttribute("data-acp-composer-stats-key")) === "true";
    } catch (err) { input.checked = false; }
  }

  function syncComposerStatsControls() {
    globalThis.document?.querySelectorAll?.("[data-acp-composer-stats-key]")
      .forEach(syncComposerStatsCheckbox);
  }

  function composerStatsControls(panel) {
    if (!globalThis.__codexLinuxStatsBar) return;
    var group = el("fieldset");
    group.setAttribute("data-acp-composer-stats", "");
    group.setAttribute("aria-label", "Composer stats");
    if (!panel.hasAttribute("data-acp-ledger-stats-content"))
      group.appendChild(el("legend", "Composer stats"));
    [
      ["codex-linux-show-composer-acp", "ACP Agents status badges"],
      ["codex-linux-show-composer-metrics", "Performance metrics"],
    ].forEach(function ([key, title]) {
      var label = el("label");
      var input = el("input");
      input.type = "checkbox";
      input.setAttribute("data-acp-composer-stats-key", key);
      input.setAttribute("data-acp-focus", key);
      syncComposerStatsCheckbox(input);
      input.addEventListener("change", function () {
        try { globalThis.localStorage.setItem(key, String(input.checked)); }
        catch (err) { syncComposerStatsCheckbox(input); return; }
        globalThis.dispatchEvent(new Event("codex-linux-composer-stats-change"));
      });
      label.append(input, el("span", title));
      group.appendChild(label);
    });
    panel.appendChild(group);
  }

  function projectCouncilNotice(state) {
    if (!state.projectRoot && !state.projectContextPending) {
      var projectless = el("div");
      projectless.setAttribute("role", "note");
      projectless.setAttribute("data-acp-project-council-notice", "");
      projectless.setAttribute("data-acp-projectless-notice", "");
      projectless.appendChild(el("strong", "Roles need a project"));
      projectless.appendChild(el("span", "Roles are disabled without a project. Unassigned selections are available now without roles. Choose a project, then run this in its folder."));
      var projectlessCommand = el("div");
      projectlessCommand.setAttribute("data-acp-council-setup-command", "");
      var projectlessCopy = el("button", "Copy command");
      projectlessCopy.type = "button";
      var projectlessStatus = el("output");
      projectlessStatus.setAttribute("aria-live", "polite");
      projectlessCopy.addEventListener("click", function () {
        writeClipboardText(COUNCIL_INIT_COMMAND, function (ok) {
          projectlessStatus.textContent = ok ? "Command copied." : "Could not copy. Select the command to copy it.";
        });
      });
      projectlessCommand.appendChild(el("code", COUNCIL_INIT_COMMAND));
      projectlessCommand.appendChild(projectlessCopy);
      projectless.appendChild(projectlessCommand);
      projectless.appendChild(projectlessStatus);
      return projectless;
    }
    if (!state.projectRoot || state.projectContextPending || state.councilPresenceRoot !== state.projectRoot ||
        (state.councilPresence !== false && !state.councilPresenceError)) return null;
    var failed = state.councilPresenceError === true;
    var notice = el("div");
    notice.setAttribute("role", failed ? "status" : "note");
    notice.setAttribute("data-acp-project-council-notice", "");
    notice.setAttribute(failed ? "data-acp-council-check-warning" : "data-acp-council-missing-warning", "");
    if (failed) {
      notice.appendChild(el("strong", "Could not check project council"));
      notice.appendChild(el("span", "Refresh council to retry checking this project's .codex-council. Agents can still work without roles."));
      return notice;
    }
    notice.appendChild(el("strong", "Set up project roles"));
    notice.appendChild(el("span", "Create .codex-council from this project's terminal, then choose Refresh council. Unassigned selections are available now."));
    var command = el("div");
    command.setAttribute("data-acp-council-setup-command", "");
    var copy = el("button", "Copy command");
    copy.type = "button";
    var status = el("output");
    status.setAttribute("aria-live", "polite");
    copy.addEventListener("click", function () {
      writeClipboardText(COUNCIL_INIT_COMMAND, function (ok) {
        status.textContent = ok ? "Command copied." : "Could not copy. Select the command to copy it.";
      });
    });
    command.appendChild(el("code", COUNCIL_INIT_COMMAND));
    command.appendChild(copy);
    notice.appendChild(command);
    notice.appendChild(status);
    return notice;
  }
  function hideCouncilTooltip() {
    var active = activeCouncilTooltip; activeCouncilTooltip = null;
    if (active && active.tooltip.matches(":popover-open")) active.tooltip.hidePopover();
  }
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("scroll", function (event) {
      var active = activeCouncilTooltip;
      if (active && !active.tooltip.contains(event.target)) {
        if (active.keyboardFocus() || active.owner.matches(":hover")) active.reposition();
        else hideCouncilTooltip();
      }
    }, true);
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && activeCouncilTooltip) {
        activeCouncilTooltip.owner.setAttribute("data-acp-tooltip-dismissed", "true"); hideCouncilTooltip();
      }
    }, true);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") hideCouncilTooltip();
      else {
        if (acpIsEnabled() && (!modelWaitState.loaded || !modelWaitState.error)) loadModelWaitPreferences();
        if (acpIsEnabled() && (!autoCompactState.loaded || !autoCompactState.error)) loadAutoCompactPreferences();
      }
    });
    if (document.defaultView) {
      document.defaultView.addEventListener("resize", hideCouncilTooltip);
      document.defaultView.addEventListener("blur", hideCouncilTooltip);
      document.defaultView.addEventListener("focus", function () {
        if (acpIsEnabled() && (!modelWaitState.loaded || !modelWaitState.error)) loadModelWaitPreferences();
        if (acpIsEnabled() && (!autoCompactState.loaded || !autoCompactState.error)) loadAutoCompactPreferences();
        var refreshed = new Set();
        function refreshOpenWorkspace(node, key) {
          var workspace = node.querySelector?.('[data-acp-workspace-accordion][data-acp-expanded="true"]');
          if (key && !refreshed.has(key) && workspace?.getClientRects?.().length) {
            refreshed.add(key);
            checkProjectBranch(key, true);
          }
        }
        homeNodes.forEach(function (node) { refreshOpenWorkspace(node, renderedKeys.get(node)); });
        taskDrafts.forEach(function (state, key) {
          state.composerNodes?.forEach(function (node) { refreshOpenWorkspace(node, key); });
        });
      });
    }
  }
  var AUTHOR_ROLES = ["planner", "architect", "critic"];
  // Stored councils may exceed the cap by four choices so the recovery warning can show them.
  function validSavedConfig(value, nested) {
    return value && (!value.alternatives || (!nested && Array.isArray(value.alternatives) &&
      value.alternatives.length <= MAX_COUNCIL_CHOICES + 3 && value.alternatives.every(function (entry) { return validSavedConfig(entry, true); }))) && typeof value.modelId === "string" && value.modelId.length <= 256 &&
      typeof value.effortId === "string" && value.effortId.length <= 128 &&
      (value.allowedReasoningEfforts === undefined || Array.isArray(value.allowedReasoningEfforts) &&
        value.allowedReasoningEfforts.length <= 32 &&
        new Set(value.allowedReasoningEfforts).size === value.allowedReasoningEfforts.length &&
        value.allowedReasoningEfforts.every(function (id) {
          return typeof id === "string" && id.length > 0 && id.length <= 256 &&
            id.trim() === id && !/[\u0000-\u001f\u007f]/.test(id);
        })) &&
      (value.effortAccess === undefined || typeof value.effortAccess === "string" && value.effortAccess.length <= 8192) &&
      (!value.providerId || (typeof value.providerId === "string" && value.providerId.length <= 64)) &&
      (!value.choiceId || (typeof value.choiceId === "string" && value.choiceId.length <= 64 && !/[\0\r\n]/.test(value.choiceId))) &&
      /^[0-9a-f]{64}$/.test(value.catalogRevision || "") &&
      /^[0-9a-f]{64}$/.test(value.runtimeRevision || "");
  }
  function modelSupportsFastMode(kind, model) {
    return !!(kind === "codex-acp" && model &&
      (model.supportsFastMode === true || (Array.isArray(model.fastModeOptions) && model.fastModeOptions.length > 0)));
  }
  var choiceIdSequence = 0;
  function nextChoiceId() { return "c" + (++choiceIdSequence); }
  function choiceStateKey(kind, choice) {
    if (!choice) return "";
    return choice.choiceId
      ? JSON.stringify([kind, choice.modelId || "", choice.effortId || "", choice.choiceId])
      : JSON.stringify([kind, choice.modelId || "", choice.effortId || ""]);
  }
  function ensureDistinctChoiceId(configs, kind, entry, selfIndex) {
    if (!entry || typeof entry !== "object") return entry;
    if (!entry.modelId) { delete entry.choiceId; return entry; }
    var existing = configs && configs.get(kind);
    var peers = existing ? [existing].concat(existing.alternatives || []).filter(function (_, idx) {
      return idx !== (selfIndex + 1);
    }) : [];
    var hasSameTuple = peers.some(function (peer) {
      return peer && peer.modelId === entry.modelId && (peer.effortId || "") === (entry.effortId || "");
    });
    if (!hasSameTuple) { delete entry.choiceId; return entry; }
    var usedKeys = new Set(peers.map(function (peer) { return choiceStateKey(kind, peer); }));
    while (usedKeys.has(choiceStateKey(kind, entry))) entry.choiceId = nextChoiceId();
    return entry;
  }
  function choiceCount(config) { return config && !config.noChoices ? 1 + (config.alternatives || []).length : 0; }
  function hasDuplicateChoice(config, state, kind) {
    if (!config) return false;
    var seen = new Set();
    return [config].concat(config.alternatives || []).some(function (entry) {
      if (!entry.modelId) return false;
      var accessKey = state && kind ? choiceStateKey(kind, entry) : "";
      var accessMode = state && accessKey && state.trustedHostChoices?.has(accessKey) ? "trusted-full-host" : "sandboxed";
      var targetMode = state && accessKey ? trustedHostTarget(state, accessKey) : "read-only";
      var key = JSON.stringify([entry.modelId, entry.effortId, accessMode, targetMode]);
      if (seen.has(key)) return true;
      seen.add(key); return false;
    });
  }
  function clearWriteChoice(state, kind, config) {
    if (!config) return;
    var key = choiceStateKey(kind, config);
    if (state.nativeWrites) state.nativeWrites.delete(key);
    if (state.toolNetworkDisabled) state.toolNetworkDisabled.delete(key);
    // Clean up after replacing the config so a matching choice keeps its opt-in.
    if (kind === "deepseek") pruneDeepSeekTeamworkChoices(state, state.configs.get(kind));
    if (state.writePreferences) state.writePreferences.delete(key);
  }
  function clearWriteAgent(state, kind) {
    var prefix = JSON.stringify([kind]).slice(0, -1) + ",";
    for (var writeKey of (state.nativeWrites || new Map()).keys()) {
      if (writeKey.startsWith(prefix)) state.nativeWrites.delete(writeKey);
    }
    for (var networkKey of (state.toolNetworkDisabled || new Map()).keys()) {
      if (networkKey.startsWith(prefix)) state.toolNetworkDisabled.delete(networkKey);
    }
    if (kind === "deepseek" && state.deepSeekTeamworkChoices.size) {
      state.deepSeekTeamworkChoices.clear();
      state.trustedHostEpoch += 1;
    }
    if (state.writePreferences) for (var savedKey of state.writePreferences.keys()) {
      if (savedKey.startsWith(prefix)) state.writePreferences.delete(savedKey);
    }
  }
  // One folder control per exact model and effort. The folder is the agent's
  // workspace; access is read-only by default. A chosen folder is a draft that
  // Send turns into a grant, and the host verifies it again before any launch.
  function renderAssignedFolder(state, key, agent, tupleKey, unavailableReason, render, signal) {
    var box = el("fieldset");
    box.setAttribute("data-acp-assigned-folder", "");
    box.setAttribute("data-acp-assigned-folder-key", tupleKey);
    var hostSelected = state.trustedHostChoices && state.trustedHostChoices.has(tupleKey);
    var heading = el("legend", "Workspace folder");
    heading.appendChild(createHelpButton("the workspace folder", hostSelected
      ? "Choose an existing folder to control where the agent starts, like changing folders in a terminal. The agent keeps your desktop account’s permissions and can work with other host paths that account can access."
      : "Use this when the sandbox needs files from a folder you already have. Choose it with the folder picker. Access starts read-only. Select Read and write if the agent supports it and you want edits in that folder.",
      "workspace-folder-help-" + tupleKey));
    if (!state.projectRoot && !unavailableReason) box.setAttribute("data-acp-workspace-folder-active", "");
    box.appendChild(heading);
    var assigned = assignedFolderFor(state, tupleKey);
    // Folders are chosen with the native picker; there is no typed field.
    var input = { value: assigned ? assigned.path : "", disabled: state.submitting === true || !!unavailableReason,
      label: "Existing folder", agentLabel: agent.label, focusId: tupleKey + ":workspace-path" };
    appendFolderLabel(box, input, "workspace");
    var hint = el("small", unavailableReason || (assigned
      ? (hostSelected ? "The agent starts in this folder with your account’s access."
        : "Choose whether the sandbox can edit this folder.")
      : state.projectRoot ? "Uses this project when no folder is selected." : "Choose an existing folder before Send."));
    hint.setAttribute("data-acp-assigned-folder-hint", "");
    if (unavailableReason) hint.setAttribute("data-acp-folder-disabled-reason", "");
    var clearValidation = renderFolderValidation(state, key, box, input, tupleKey, "workspace",
      function (value) {
        state.assignedFolders = state.assignedFolders || new Map();
        if (!value) { state.assignedFolders.delete(tupleKey); state.workspaceFolderDrafts?.delete(tupleKey); }
        else {
          var current = assignedFolderFor(state, tupleKey);
          state.assignedFolders.set(tupleKey, { path: value, access: current ? current.access : "read-only" });
          if (state.projectFolders) state.projectFolders.delete(tupleKey);
          // The Existing folder replaces any project subfolder choice, so its
          // status (and a still-pending project pick) must not survive it.
          if (state.folderValidations) state.folderValidations.delete("project:" + tupleKey);
        }
      }, render, signal);
    if (assigned) {
      var group = el("div");
      group.setAttribute("data-acp-assigned-access-group", "");
      var name = "codex-acp-assigned-access-" + (++writerTargetSequence);
      [["read-only", "Read-only (investigate)", agent.capabilities && agent.capabilities.readOnly === true],
        ["read-write", "Read and write", agent.capabilities && agent.capabilities.assignedFolderWriter === true]]
        .forEach(function (option) {
          var label2 = el("label"), radio = el("input");
          radio.type = "radio"; radio.name = name; radio.value = option[0];
          radio.checked = assigned.access === option[0];
          radio.disabled = state.submitting === true || !option[2];
          radio.setAttribute("data-acp-assigned-access", option[0]);
          radio.addEventListener("change", function () {
            if (radio.disabled || !radio.checked) return;
            state.assignedFolders.set(tupleKey, { path: assigned.path, access: option[0] });
            render(key); signal();
          });
          label2.appendChild(radio); label2.appendChild(el("span", option[1])); group.appendChild(label2);
        });
      box.appendChild(group);
    }
    if (folderChoiceRequired(state, tupleKey)) {
      var required = el("small", "This choice’s folder was not kept after a restart. Choose the folder again, " +
        "or choose the default workspace, before Send.");
      required.setAttribute("data-acp-severity", "warning");
      required.setAttribute("role", "alert");
      var useDefault = el("button", "Use the default workspace for this choice");
      useDefault.type = "button";
      useDefault.disabled = state.submitting === true;
      useDefault.setAttribute("data-acp-withheld-folder-default", tupleKey);
      useDefault.addEventListener("click", function () {
        if (useDefault.disabled) return;
        state.withheldFolders = state.withheldFolders.filter(function (held) { return held !== tupleKey; });
        state.withheldOutputs = (state.withheldOutputs || []).filter(function (held) { return held !== tupleKey; });
        state.note = ""; state.noteTone = "neutral";
        render(key); signal();
      });
      box.append(required, useDefault);
    } else {
      box.appendChild(hint);
    }
    return box;
  }
  // Folders are chosen with the native picker, never typed. The field only
  // displays the last successfully chosen path; a canceled or failed choice
  // leaves it untouched. A reply is dropped when its tuple or project changed
  // while the picker was open, so it cannot select a folder for another scope.
  // Subheading plus the chosen path as ordinary visible text, only once selected.
  function appendFolderLabel(box, field, kind) {
    var heading = el("div", field.label);
    heading.setAttribute("data-acp-folder-label", kind);
    box.appendChild(heading);
    if (field.value) {
      var shown = el("span", field.value);
      shown.setAttribute("data-acp-selected-folder", kind);
      box.appendChild(shown);
    }
  }
  function renderFolderValidation(state, key, box, input, tupleKey, kind, apply, render, signal) {
    state.folderValidations = state.folderValidations || new Map();
    var validationKey = kind + ":" + tupleKey;
    var initial = state.folderValidations.get(validationKey);
    var button = el("button", "Choose folder…");
    button.type = "button";
    button.setAttribute("data-acp-folder-choose", kind);
    if (input.focusId) button.setAttribute("data-acp-focus", input.focusId);
    button.setAttribute("aria-label", (kind === "workspace" ? "Choose workspace folder" : "Choose report output folder") +
      " for " + input.agentLabel);
    button.disabled = input.disabled || initial?.pending === true;
    var clearButton = el("button", "Clear");
    clearButton.type = "button";
    clearButton.setAttribute("data-acp-folder-clear", kind);
    clearButton.setAttribute("aria-label", (kind === "workspace" ? "Clear workspace folder" : "Clear report output folder") +
      " for " + input.agentLabel);
    clearButton.hidden = !input.value;
    clearButton.disabled = input.disabled || initial?.pending === true;
    var result = el("small", !input.disabled && initial ? initial.message : "");
    result.setAttribute("aria-live", "polite");
    result.setAttribute("data-acp-folder-validation-result", "");
    if (initial?.tone) result.setAttribute("data-acp-severity", initial.tone);
    function update(message, tone, pending) {
      // The draft always names the applied path, so Send never sees a typed value.
      var draft = { value: input.value, message: message, tone: tone, pending: pending === true };
      state.folderValidations.set(validationKey, draft);
      result.textContent = message;
      result.setAttribute("data-acp-severity", tone);
      button.disabled = input.disabled || draft.pending;
      clearButton.disabled = input.disabled || draft.pending;
      return draft;
    }
    function choose() {
      if (button.disabled) return;
      var host = bridge();
      if (typeof host?.chooseFolder !== "function") {
        update("The folder picker is unavailable on this host.", "error");
        return;
      }
      var root = state.projectRoot || null, current = input.value.trim() || null;
      var assigned = assignedFolderFor(state, tupleKey);
      var pending = update("Waiting for the folder choice…", "neutral", true);
      Promise.resolve().then(function () {
        return host.chooseFolder({ conversationId: key, kind: kind,
          workspace: assigned ? { path: assigned.path, access: assigned.access } : null,
          projectRoot: root, defaultPath: current });
      }).catch(function () { return { error: "The folder picker could not be opened." }; }).then(function (reply) {
        if (state.folderValidations.get(validationKey) !== pending) return;
        if ((state.projectRoot || null) !== root) { state.folderValidations.delete(validationKey); render(key); signal(); return; }
        if (reply && reply.canceled === true) {
          pending.message = "Folder choice canceled."; pending.tone = "neutral";
        } else if (reply && reply.canceled === false && reply.valid === true && reply.kind === kind &&
            typeof reply.path === "string" && reply.path.startsWith("/") && reply.path.length <= 4096 &&
            !/[\0\r\n]/.test(reply.path)) {
          apply(reply.path);
          pending.value = reply.path;
          pending.message = "Folder selected."; pending.tone = "success";
        } else {
          pending.message = reply && reply.error || "The folder could not be selected."; pending.tone = "error";
        }
        pending.pending = false;
        render(key); signal();
      });
    }
    button.addEventListener("click", choose);
    clearButton.addEventListener("click", function () {
      if (clearButton.disabled) return;
      apply("");
      state.folderValidations.delete(validationKey);
      render(key); signal();
    });
    var actions = el("div");
    actions.setAttribute("data-acp-folder-validation-actions", "");
    actions.append(button, clearButton, result);
    box.appendChild(actions);
    return function () { state.folderValidations.delete(validationKey); };
  }
  function checkoutDetailValue(value, copyLabel, copyFocusId) {
    var code = el("code", value);
    if (!copyFocusId) return code;
    var group = el("span");
    group.setAttribute("data-acp-checkout-copy-value", "");
    var copy = el("button", COPY_ICON);
    copy.type = "button";
    copy.setAttribute("aria-label", copyLabel);
    copy.setAttribute("data-acp-focus", copyFocusId);
    copy.setAttribute("data-acp-checkout-copy", "");
    copy.title = copyLabel;
    var status = el("output");
    status.setAttribute("role", "status");
    status.setAttribute("data-acp-checkout-copy-status", "");
    var copyAttempt = 0;
    var clearStatus;
    copy.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      var attempt = ++copyAttempt;
      clearTimeout(clearStatus);
      status.textContent = "";
      writeClipboardText(value, function (ok) {
        if (attempt !== copyAttempt) return;
        status.textContent = ok ? "Copied" : "Copy failed. Select the text to copy it.";
        if (ok) clearStatus = setTimeout(function () { status.textContent = ""; }, 2000);
      });
    });
    group.append(code, copy, status);
    return group;
  }
  function appendProjectCheckoutDetails(summary, state, branchLabel, copyFocusPrefix) {
    if (!state.projectRoot) return;
    var projectPath = el("span", "Project path ");
    projectPath.setAttribute("data-acp-checkout-path", "");
    projectPath.appendChild(checkoutDetailValue(state.projectRoot, "Copy project path",
      copyFocusPrefix && copyFocusPrefix + "-path"));
    summary.appendChild(projectPath);
    if (!branchLabel) return;
    var branchRow = el("span", branchLabel + " ");
    branchRow.setAttribute("data-acp-checkout-branch", "");
    // The branch is project metadata answered by Git alone. It never waits for
    // ACP, the council, agents or history, and each answer keeps its own name.
    var known = state.branchRoot === state.projectRoot ? state.branchStatus : null;
    var branch = known && state.projectBranch ? state.projectBranch : null;
    var presenceHost = bridge();
    var lookupAvailable = !!presenceHost && typeof presenceHost.projectCouncilPresence === "function";
    var shown = branch ? "known" : known === "detached" ? "detached" : known === "not-git" ? "not-git"
      : known === "unavailable" || !lookupAvailable ? "unavailable" : "pending";
    if (branch && state.branchStale === true) shown = "stale";
    branchRow.setAttribute("data-acp-checkout-branch-state", shown);
    branchRow.appendChild(checkoutDetailValue(branch || (shown === "detached" ? "Detached HEAD" :
      shown === "not-git" ? "Not a Git checkout" : shown === "pending" ? "Checking…" : "Unavailable"),
      "Copy source branch", branch && copyFocusPrefix && copyFocusPrefix + "-branch"));
    if (shown === "stale") {
      var staleNote = el("small", " last known · checking");
      staleNote.setAttribute("data-acp-checkout-branch-note", "");
      branchRow.appendChild(staleNote);
    }
    summary.appendChild(branchRow);
  }
  function appendWorkspacePaths(summary, workspacePath, outputPath, copyFocusPrefix, projectScope) {
    [["project", projectScope ? "Project folder " + projectScope.rel : "", projectScope && projectScope.path,
        "Copy project folder"],
      ["workspace", "Workspace folder", workspacePath, "Copy workspace folder"],
      ["report", "Separate report output", outputPath, "Copy separate report output folder"]].forEach(function (entry) {
      if (!entry[2]) return;
      var line = el("span");
      line.setAttribute("data-acp-choice-summary-path", entry[0]);
      line.appendChild(el("strong", entry[1]));
      var value = el("span");
      if (copyFocusPrefix) value.appendChild(checkoutDetailValue(entry[2], entry[3], copyFocusPrefix + "-" + entry[0]));
      else value.textContent = entry[2];
      line.appendChild(value);
      summary.appendChild(line);
    });
  }
  // A folder inside the active project, chosen with the native picker. It is an
  // alternative to an external workspace and never a fallback: an outside,
  // dotted or stale pick is refused and keeps the previous selection.
  function renderProjectFolder(state, key, agent, tupleKey, render, signal) {
    if (!state.projectRoot) return null;
    state.folderValidations = state.folderValidations || new Map();
    var validationKey = "project:" + tupleKey, initial = state.folderValidations.get(validationKey);
    var entry = projectFolderEntry(state, tupleKey), current = projectFolderCurrent(state, entry);
    var trusted = !!(state.trustedHostChoices && state.trustedHostChoices.has(tupleKey));
    var disabled = state.submitting === true;
    var box = el("fieldset");
    box.setAttribute("data-acp-project-folder", "");
    box.setAttribute("data-acp-project-folder-key", tupleKey);
    box.setAttribute("data-acp-project-folder-mode", trusted ? "trusted" : "sandboxed");
    if (disabled || initial?.pending === true) box.setAttribute("data-acp-project-folder-disabled", "");
    var legend = el("legend", "Folder inside this project");
    legend.appendChild(createHelpButton("project folder", trusted
      ? "Trusted full host starts the agent in the subfolder you choose, which makes it the working directory only. The process keeps the desktop account's access outside it, so this does not confine the agent. The folder must sit inside this project, and the choice is checked again at Send."
      : "The sandbox uses the subfolder you choose as its workspace and mounts only that folder, not the whole project. The folder must sit inside this project; a pick outside it is refused and keeps your previous choice. The choice is checked again at Send.",
      "project-folder-help-" + tupleKey, "How the project folder works"));
    box.appendChild(legend);
    var subheading = el("div", "Project subfolder");
    subheading.setAttribute("data-acp-folder-label", "project");
    box.appendChild(subheading);
    if (entry) {
      var relShown = el("span", entry.rel);
      relShown.setAttribute("data-acp-selected-folder", "project");
      box.appendChild(relShown);
    }
    if (entry && current) {
      var selected = el("small", "Selected path " + entry.root.replace(/\/$/, "") + "/" + entry.rel);
      selected.setAttribute("data-acp-project-folder-path", "");
      box.appendChild(selected);
    }
    var hint = el("small", !entry
      ? "Optional. Choose a folder inside this project to use as the workspace instead of the whole project."
      : !current ? "The project changed. Choose the subfolder again or clear it before Send."
        : trusted ? "The agent starts in this folder. Trusted full host is not limited to it."
          : "The sandbox uses this subfolder of the project as its workspace.");
    hint.setAttribute("data-acp-project-folder-hint", "");
    if (entry && !current) { hint.setAttribute("role", "alert"); hint.setAttribute("data-acp-severity", "warning"); }
    box.appendChild(hint);
    if (disabled) {
      var locked = el("small", "Locked while this Send is in progress.");
      locked.setAttribute("data-acp-project-folder-disabled-reason", "");
      box.appendChild(locked);
    }
    var button = el("button", "Choose project folder…");
    button.type = "button";
    button.setAttribute("data-acp-project-folder-choose", "");
    button.setAttribute("data-acp-focus", tupleKey + ":project-folder");
    button.setAttribute("aria-label", "Choose project folder for " + agent.label);
    button.disabled = disabled || initial?.pending === true;
    var clearButton = el("button", "Clear");
    clearButton.type = "button";
    clearButton.setAttribute("data-acp-project-folder-clear", "");
    clearButton.setAttribute("aria-label", "Clear project subfolder for " + agent.label);
    clearButton.hidden = !entry;
    clearButton.disabled = disabled || initial?.pending === true;
    var result = el("small", initial ? initial.message : "");
    result.setAttribute("aria-live", "polite");
    result.setAttribute("data-acp-project-folder-result", "");
    if (initial?.tone) result.setAttribute("data-acp-severity", initial.tone);
    function update(message, tone, pending) {
      var draft = { message: message, tone: tone, pending: pending === true };
      state.folderValidations.set(validationKey, draft);
      result.textContent = message;
      result.setAttribute("data-acp-severity", tone);
      button.disabled = disabled || draft.pending; clearButton.disabled = disabled || draft.pending;
      box.toggleAttribute("data-acp-project-folder-disabled", disabled || draft.pending);
      return draft;
    }
    button.addEventListener("click", function () {
      if (button.disabled) return;
      var host = bridge();
      if (typeof host?.chooseFolder !== "function") {
        update("The folder picker is unavailable on this host.", "error");
        return;
      }
      var root = state.projectRoot, start = entry && current ? root.replace(/\/$/, "") + "/" + entry.rel : root;
      var pending = update("Waiting for the folder choice…", "neutral", true);
      Promise.resolve().then(function () {
        return host.chooseFolder({ conversationId: key, kind: "workspace", workspace: null,
          projectRoot: root, defaultPath: start, projectFolder: true });
      }).catch(function () { return { error: "The folder picker could not be opened." }; }).then(function (reply) {
        if (state.folderValidations.get(validationKey) !== pending) return;
        // A reply for another project is dropped, never applied to this one.
        if (state.projectRoot !== root) { state.folderValidations.delete(validationKey); render(key); signal(); return; }
        if (reply && reply.canceled === true) {
          pending.message = "Folder choice canceled."; pending.tone = "neutral";
        } else if (reply && reply.canceled === false && reply.valid === true && reply.kind === "workspace" &&
            typeof reply.path === "string") {
          var rel = projectSubfolderRelative(root, reply.path);
          if (rel === null) {
            pending.message = "Choose a folder inside this project. The previous selection was kept.";
            pending.tone = "error";
          } else {
            state.projectFolders = state.projectFolders || new Map();
            state.projectFolders.set(tupleKey, { root: root, rel: rel });
            if (state.assignedFolders) state.assignedFolders.delete(tupleKey);
            state.workspaceFolderDrafts?.delete(tupleKey);
            state.folderValidations.delete("workspace:" + tupleKey);
            pending.message = "Project folder selected."; pending.tone = "success";
          }
        } else {
          pending.message = reply && reply.error || "The folder could not be selected."; pending.tone = "error";
        }
        pending.pending = false;
        render(key); signal();
      });
    });
    clearButton.addEventListener("click", function () {
      if (clearButton.disabled) return;
      if (state.projectFolders) state.projectFolders.delete(tupleKey);
      state.folderValidations.delete(validationKey);
      if (state.withheldFolders) state.withheldFolders = state.withheldFolders.filter(function (held) { return held !== tupleKey; });
      render(key); signal();
    });
    var actions = el("div");
    actions.setAttribute("data-acp-project-folder-actions", "");
    actions.append(button, clearButton, result);
    box.appendChild(actions);
    return box;
  }
  function renderOutputFolder(state, key, agent, tupleKey, unavailableReason, trustedHost, render, signal) {
    var box = el("fieldset");
    box.setAttribute("data-acp-output-folder", "");
    var heading = el("legend", "Separate report output");
    heading.appendChild(createHelpButton("separate report output", trustedHost
      ? "The output field creates an extra writable mount for a sandboxed session. Trusted full host already writes directly to host paths your desktop account can write. Give the agent an absolute report destination in your request, such as /home/you/Documents/report.md."
      : "Use this when you want reports in a known host folder while keeping the agent sandboxed. Choose an existing parent folder. Desktop creates a separate subfolder for this session and mounts it writable at /agent-output. The reports stay after the session ends.",
      "report-output-help-" + tupleKey));
    box.appendChild(heading);
    var input = { value: state.outputFolders && state.outputFolders.get(tupleKey) || "",
      disabled: state.submitting === true || !!unavailableReason, label: "Parent folder · optional",
      agentLabel: agent.label, focusId: tupleKey + ":output-path" };
    appendFolderLabel(box, input, "report");
    var hint = el("small", unavailableReason ||
      "Each session writes reports to its own subfolder at /agent-output. Reports stay after the session ends.");
    hint.setAttribute("data-acp-output-hint", "");
    if (unavailableReason) hint.setAttribute("data-acp-folder-disabled-reason", "");
    if (trustedHost && input.value) hint.appendChild(document.createTextNode(
      " This saved folder is used only with sandboxed access."));
    box.appendChild(hint);
    var clearValidation = renderFolderValidation(state, key, box, input, tupleKey, "report",
      function (value) {
        state.outputFolders = state.outputFolders || new Map();
        if (value) state.outputFolders.set(tupleKey, value);
        else state.outputFolders.delete(tupleKey);
      }, render, signal);
    if (unavailableReason && input.value) {
      var clear = el("button", "Clear saved output folder");
      clear.type = "button";
      clear.disabled = state.submitting === true;
      clear.addEventListener("click", function () {
        if (clear.disabled) return;
        state.outputFolders.delete(tupleKey);
        clearValidation();
        render(key); signal();
      });
      box.appendChild(clear);
    }
    return box;
  }
  function writerTargetFor(state, tupleKey) {
    return state.writerTargets && state.writerTargets.get(tupleKey) === "current-branch"
      ? "current-branch" : "isolated-worktree";
  }
  function savedWritePreferences(value) {
    return Array.isArray(value) ? value.slice(0, 64).filter(function (pair) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || pair[0].length > 1024 ||
          typeof pair[1] !== "boolean") return false;
      try {
        var tuple = JSON.parse(pair[0]);
        return Array.isArray(tuple) && (tuple.length === 3 || tuple.length === 4) && JSON.stringify(tuple) === pair[0] &&
          tuple.every(function (part) { return typeof part === "string" && part.length > 0 && part.length <= 256; });
      } catch (_) { return false; }
    }) : [];
  }
  function savedAccessEntries(value, allowedValue) {
    return Array.isArray(value) ? value.slice(0, 64).filter(function (pair) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || pair[0].length > 1024 ||
          !allowedValue(pair[1])) return false;
      try {
        var tuple = JSON.parse(pair[0]);
        return Array.isArray(tuple) && (tuple.length === 3 || tuple.length === 4) && JSON.stringify(tuple) === pair[0] &&
          typeof tuple[0] === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(tuple[0]) &&
          tuple.slice(1).every(function (part) { return typeof part === "string" && part.length > 0 &&
            part.length <= 256 && !/[\0\r\n]/.test(part); });
      } catch (_) { return false; }
    }) : [];
  }
  function savedWriterTargets(value) {
    return savedAccessEntries(value, function (target) { return target === "current-branch"; });
  }
  function savedAssignedFolders(value) {
    return Array.isArray(value) ? value.slice(0, 64).filter(function (pair) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || pair[0].length > 1024 ||
          !pair[1] || typeof pair[1] !== "object" || typeof pair[1].path !== "string" ||
          !pair[1].path.startsWith("/") || pair[1].path.length > 4096 || /[\0\r\n]/.test(pair[1].path) ||
          (pair[1].access !== "read-only" && pair[1].access !== "read-write")) return false;
      try {
        var tuple = JSON.parse(pair[0]);
        return Array.isArray(tuple) && (tuple.length === 3 || tuple.length === 4) && JSON.stringify(tuple) === pair[0];
      } catch (_) { return false; }
    }).map(function (pair) { return [pair[0], { path: pair[1].path, access: pair[1].access }]; }) : [];
  }
  // The folder bound to one exact model and effort, or null for the default workspace.
  function assignedFolderFor(state, tupleKey) {
    var entry = state.assignedFolders && state.assignedFolders.get(tupleKey);
    return entry && typeof entry.path === "string" && entry.path.length > 0 ? entry : null;
  }
  // The approved relative scope of a folder inside the project, or null. This is
  // a lexical check for the UI only; the host verifies the scope again. No dot
  // segments, empty segments, backslashes or control characters, and the path
  // must sit strictly below this exact project root.
  function projectSubfolderRelative(root, path) {
    if (typeof root !== "string" || typeof path !== "string") return null;
    var base = root.length > 1 && root.endsWith("/") ? root.slice(0, -1) : root;
    if (!base.startsWith("/") || base === "/" || !path.startsWith(base + "/")) return null;
    var rel = path.slice(base.length + 1);
    var relBytes = typeof TextEncoder === "function" ? new TextEncoder().encode(rel || "").length : (rel || "").length;
    if (!rel || relBytes > 512 || /[\\\0\r\n]/.test(rel)) return null;
    var relParts = rel.split("/");
    return relParts.length <= 32 && relParts.every(function (part) { return part && part !== "." && part !== ".." && part !== ".git"; }) ? rel : null;
  }
  function projectFolderEntry(state, tupleKey) {
    var entry = state.projectFolders && state.projectFolders.get(tupleKey);
    return entry && typeof entry.rel === "string" && entry.rel.length > 0 && typeof entry.root === "string" ? entry : null;
  }
  // A selection only counts for the project it was made in.
  function projectFolderCurrent(state, entry) {
    return !!entry && !!state.projectRoot && entry.root === state.projectRoot &&
      projectSubfolderRelative(entry.root, entry.root.replace(/\/$/, "") + "/" + entry.rel) === entry.rel;
  }
  function projectScopeLine(state, tupleKey) {
    var entry = projectFolderEntry(state, tupleKey);
    return projectFolderCurrent(state, entry)
      ? { rel: entry.rel, path: entry.root.replace(/\/$/, "") + "/" + entry.rel } : null;
  }
  // Folder choice for one choice card: a grant config carries the exact path and access.
  function withAssignedFolder(state, config, tupleKeyOverride) {
    var tupleKey = tupleKeyOverride || choiceStateKey(config.kind, config);
    var assigned = assignedFolderFor(state, tupleKey);
    if (assigned === null) {
      // An alternative to an external folder: the normalized relative scope only.
      var scope = projectScopeLine(state, tupleKey);
      return scope ? Object.assign({}, config, { projectFolder: scope.rel }) : config;
    }
    var bound = Object.assign({}, config, { workspace: { path: assigned.path, access: assigned.access } });
    if (assigned.access === "read-write") bound.targetMode = "current-branch";
    return bound;
  }
  function savedTrustedHostChoices(value) {
    return savedAccessEntries(value, function (route) { return typeof route === "string" && route.length > 0 &&
      route.length <= 256 && !/[\0\r\n]/.test(route); });
  }
  function savedOutputFolders(value) {
    return savedAccessEntries(value, function (path) { return typeof path === "string" && path.startsWith("/") &&
      path.length > 1 && path.length <= 4096 && !/[\0\r\n]/.test(path); });
  }
  function savedAccessPreferences(key) {
    if (typeof key !== "string" || !key || key.length > 256) return null;
    try {
      var storage = draftStorage(), raw = storage && storage.getItem(ACCESS_PREFERENCES_PREFIX + key);
      if (typeof raw !== "string" || raw.length > 65536) return null;
      var saved = JSON.parse(raw);
      if (!saved || saved.version !== 1 || (saved.projectRoot !== null &&
          (typeof saved.projectRoot !== "string" || !saved.projectRoot.startsWith("/") ||
           saved.projectRoot.length > 4096 || /[\0\r\n]/.test(saved.projectRoot)))) return null;
      return { projectRoot: saved.projectRoot, projectScope: savedProjectScopeIn(saved),
        withheldFolders: savedTupleKeys(saved.withheldFolders), withheldOutputs: savedTupleKeys(saved.withheldOutputs), writerTargets: savedWriterTargets(saved.writerTargets),
        trustedHostChoices: savedTrustedHostChoices(saved.trustedHostChoices),
        assignedFolders: savedAssignedFolders(saved.assignedFolders), outputFolders: savedOutputFolders(saved.outputFolders) };
    } catch (_) { return null; }
  }
  function savedTupleKeys(value) {
    return Array.isArray(value) ? value.filter(function (key) {
      return savedAccessEntries([[key, true]], function () { return true; }).length === 1;
    }) : [];
  }
  // A choice whose folder was not kept cannot dispatch until the owner validates
  // a folder for it again or chooses the default workspace.
  // Each withheld kind is released only by choosing that kind again, so picking a
  // report folder can never restore the whole-project workspace by itself.
  function workspaceChoiceRequired(state, tupleKey) {
    return !!state.withheldFolders && state.withheldFolders.includes(tupleKey) &&
      assignedFolderFor(state, tupleKey) === null && !projectFolderEntry(state, tupleKey);
  }
  function outputChoiceRequired(state, tupleKey) {
    // Choosing an existing workspace folder replaces the separate report option
    // (the picker offers them as alternatives), so it settles that hold too.
    return !!state.withheldOutputs && state.withheldOutputs.includes(tupleKey) &&
      assignedFolderFor(state, tupleKey) === null &&
      !(state.outputFolders && state.outputFolders.get(tupleKey));
  }
  function folderChoiceRequired(state, tupleKey) {
    return workspaceChoiceRequired(state, tupleKey) || outputChoiceRequired(state, tupleKey);
  }
  // A folder choice that did not survive a restart takes that choice's write and
  // host consent with it, so nothing moves to the default workspace unasked.
  function dropWithheldFolderConsent(state, tupleKeys, outputKeys) {
    outputKeys = Array.isArray(outputKeys) ? outputKeys : [];
    if (!tupleKeys.length && !outputKeys.length) return;
    state.withheldFolders = tupleKeys;
    state.withheldOutputs = outputKeys;
    tupleKeys = tupleKeys.concat(outputKeys.filter(function (key) { return !tupleKeys.includes(key); }));
    state.writePreferences = state.writePreferences || new Map();
    state.projectWriteOverrides = state.projectWriteOverrides || new Set();
    tupleKeys.forEach(function (tupleKey) {
      if (state.writerTargets) state.writerTargets.delete(tupleKey);
      state.trustedHostChoices.delete(tupleKey);
      state.writePreferences.set(tupleKey, false);
      state.projectWriteOverrides.add(tupleKey);
    });
    state.note = "Assigned and output folders are not kept after a restart. Send is held for those models until " +
      "you validate a folder again or choose the default workspace; their write and trusted-host choices were cleared.";
    state.noteTone = "warning";
  }
  // Reattach a restored draft to the project root the host just supplied.
  function bindSavedProject(state, root) {
    var scope = state.savedProjectScope, held = state.startupRestore;
    [state, held && held.saved].forEach(function (target) {
      if (target && target.projectCouncilSignature) target.projectCouncilSignature = replaceSignatureRoot(
        target.projectCouncilSignature, function (value) { return value === scope; }, function () { return root; });
    });
    if (held) held.projectRoot = root;
    state.projectRoot = root;
    if (state.projectRoleSeats || (held && held.saved)) state.projectRoleRoot = root;
    state.savedProjectScope = null;
  }
  // These are visible draft preferences, never a grant. Each Send still
  // prepares a fresh grant and checks the exact current target and route.
  function persistAccessPreferences(key, state) {
    var storage = draftStorage();
    if (typeof key !== "string" || !key || key.length > 256 || !storage) return;
    try {
      var saved = { version: 1, projectRoot: state.projectRoot,
        projectScope: state.projectRoot ? undefined : state.savedProjectScope || undefined,
        withheldFolders: (state.withheldFolders = (state.withheldFolders || []).filter(function (tupleKey) {
          return workspaceChoiceRequired(state, tupleKey);
        })).concat(Array.from(state.projectFolders ? state.projectFolders.keys() : []).filter(function (tupleKey) {
          // Only the marker survives a restart, never the folder, so the
          // owner must choose it again instead of silently getting the project.
          return !state.withheldFolders.includes(tupleKey);
        })),
        withheldOutputs: (state.withheldOutputs = (state.withheldOutputs || []).filter(function (tupleKey) {
          return outputChoiceRequired(state, tupleKey);
        })),
        writerTargets: savedWriterTargets(Array.from(state.writerTargets || [])),
        trustedHostChoices: savedTrustedHostChoices(Array.from(state.trustedHostChoices || [])),
        assignedFolders: savedAssignedFolders(Array.from(state.assignedFolders || [])),
        outputFolders: savedOutputFolders(Array.from(state.outputFolders || [])) };
      var value = JSON.stringify(saved);
      if (state.accessPreferencesPersisted === value) return;
      storage.setItem(ACCESS_PREFERENCES_PREFIX + key, value);
      state.accessPreferencesPersisted = value;
    } catch (_) { /* The current draft still retains its in-memory choices. */ }
  }
  function restoreWritePreferences(state, rows) {
    state.nativeWrites = state.nativeWrites || new Map();
    for (var pair of state.writePreferences || []) {
      var tuple = JSON.parse(pair[0]), agent = rows.find(function (row) { return row.kind === tuple[0]; });
      var config = agent && state.selected.has(agent.kind) && state.configs.get(agent.kind);
      var choice = config && [config].concat(config.alternatives || []).find(function (item) {
        return choiceStateKey(agent.kind, item) === pair[0] &&
          item.catalogRevision === agent.catalogRevision && item.runtimeRevision === agent.runtimeRevision;
      });
      if (pair[1] === true && agent && agent.eligible && agent.capabilities &&
          agent.capabilities.isolatedWorktree && choice) state.nativeWrites.set(pair[0], true);
      else state.nativeWrites.delete(pair[0]);
    }
  }
  function restoreProjectWrites(state, rows) {
    if (!state.projectWriteDefaults || state.projectWriteRoot !== state.projectRoot) return;
    state.nativeWrites = state.nativeWrites || new Map();
    for (var writeKey of state.projectWriteDefaults) {
      if (state.projectWriteOverrides && state.projectWriteOverrides.has(writeKey)) continue;
      var parts = JSON.parse(writeKey), agent = rows.find(function (row) { return row.kind === parts[0]; });
      var config = agent && state.selected.has(agent.kind) && state.configs.get(agent.kind);
      var choice = config && [config].concat(config.alternatives || []).find(function (entry) {
        return choiceStateKey(agent.kind, entry) === writeKey &&
          entry.catalogRevision === agent.catalogRevision && entry.runtimeRevision === agent.runtimeRevision;
      });
      if (agent && agent.eligible && agent.capabilities && agent.capabilities.isolatedWorktree && choice) {
        state.nativeWrites.set(writeKey, true);
        state.writePreferences = state.writePreferences || new Map();
        state.writePreferences.set(writeKey, true);
      } else state.nativeWrites.delete(writeKey);
    }
  }
  // Favourites and project seats may carry a portable access preference: process
  // mode and edit target only. Paths, branches, routes and grants always come
  // from the destination project and the current runtime.
  var UNRESOLVED_TRUSTED_ROUTE = "unresolved-trusted-full-host";
  function validChoiceAccess(access) {
    return !!access && ["sandboxed", "trusted-full-host"].includes(access.mode) &&
      ["read-only", "isolated-worktree", "current-branch"].includes(access.target);
  }
  function mapPresetChoices(pairs, change) {
    return pairs.map(function (pair) {
      if (!pair[1]) return pair;
      var config = change(pair[0], pair[1]);
      if (Array.isArray(config.alternatives)) config.alternatives = config.alternatives.map(function (choice) {
        return change(pair[0], choice);
      });
      return [pair[0], config];
    });
  }
  function configsWithAccess(state, pairs) {
    return mapPresetChoices(pairs, function (kind, choice) {
      var copy = Object.assign({}, choice), tupleKey = choiceStateKey(kind, choice);
      delete copy.access;
      delete copy.choiceId;
      // A folder choice is a local path, so that choice saves no access at all.
      if (optId(choice.modelId) && optId(choice.effortId) && assignedFolderFor(state, tupleKey) === null &&
          !projectFolderEntry(state, tupleKey) && !state.workspaceFolderDrafts?.has(tupleKey) &&
          !folderChoiceRequired(state, tupleKey)) {
        copy.access = { mode: state.trustedHostChoices?.has(tupleKey) ? "trusted-full-host" : "sandboxed",
          target: trustedHostTarget(state, tupleKey) };
      }
      return copy;
    });
  }
  // Send needs a reasoning effort and access is kept per model and effort, so
  // anything beyond the sandboxed read-only default cannot attach to an empty one.
  function accessNeedsEffort(effortId, access) {
    return effortId === "" && (access.mode !== "sandboxed" || access.target !== "read-only");
  }
  // Draft configs never carry access; the per-choice access controls own it.
  function splitChoiceAccess(pairs) {
    var declared = new Map(), unsupported = new Map(), seenTuples = new Set();
    var configs = mapPresetChoices(pairs, function (kind, choice) {
      var copy = Object.assign({}, choice);
      delete copy.choiceId;
      if (optId(copy.modelId)) {
        var baseKey = JSON.stringify([kind, copy.modelId, copy.effortId || ""]);
        if (seenTuples.has(baseKey)) copy.choiceId = nextChoiceId();
        else seenTuples.add(baseKey);
      }
      if (optId(copy.modelId) && typeof copy.effortId === "string" && validChoiceAccess(copy.access)) {
        var tupleKey = choiceStateKey(kind, copy);
        if (accessNeedsEffort(copy.effortId, copy.access)) unsupported.set(tupleKey, kind + " / " + copy.modelId);
        else declared.set(tupleKey, copy.access);
      }
      delete copy.access;
      return copy;
    });
    return { configs: configs, declared: declared, unsupported: unsupported };
  }
  // A choice whose declared access cannot be applied keeps no writer or trusted
  // target. It stays sandboxed read-only until the owner picks access for it.
  // Returns how many choices actually lost a writer or trusted target.
  function holdChoiceAccess(state, tupleKeys) {
    if (!tupleKeys.length) return 0;
    var lost = 0;
    state.nativeWrites = state.nativeWrites || new Map();
    state.writePreferences = state.writePreferences || new Map();
    state.writerTargets = state.writerTargets || new Map();
    state.projectWriteOverrides = state.projectWriteOverrides || new Set();
    state.trustedHostChoices = state.trustedHostChoices || new Map();
    tupleKeys.forEach(function (tupleKey) {
      if (state.trustedHostChoices.has(tupleKey) || trustedHostTarget(state, tupleKey) !== "read-only") lost += 1;
      var assigned = assignedFolderFor(state, tupleKey);
      if (assigned !== null && assigned.access === "read-write")
        state.assignedFolders.set(tupleKey, { path: assigned.path, access: "read-only" });
      state.trustedHostChoices.delete(tupleKey);
      state.writerTargets.delete(tupleKey);
      state.nativeWrites.delete(tupleKey);
      state.writePreferences.set(tupleKey, false);
      state.projectWriteOverrides.add(tupleKey);
    });
    if (lost) state.trustedHostEpoch += 1;
    return lost;
  }
  // Fill the same per-choice controls the owner uses. Eligibility, capability and
  // route checks stay with the existing restore, render and Send paths, so an
  // unsupported setting stays visible and held instead of becoming another one.
  function applyChoiceAccess(state, declared) {
    if (!declared.size) return;
    state.nativeWrites = state.nativeWrites || new Map();
    state.writePreferences = state.writePreferences || new Map();
    state.writerTargets = state.writerTargets || new Map();
    state.projectWriteOverrides = state.projectWriteOverrides || new Set();
    state.trustedHostChoices = state.trustedHostChoices || new Map();
    declared.forEach(function (access, tupleKey) {
      var trusted = access.mode === "trusted-full-host";
      state.assignedFolders?.delete(tupleKey);
      state.projectFolders?.delete(tupleKey);
      state.workspaceFolderDrafts?.delete(tupleKey);
      // A removed folder's validation record would still hold Send.
      state.folderValidations?.delete("workspace:" + tupleKey);
      state.folderValidations?.delete("project:" + tupleKey);
      if (trusted || access.target === "current-branch") {
        state.outputFolders?.delete(tupleKey);
        state.folderValidations?.delete("report:" + tupleKey);
      }
      state.nativeWrites.delete(tupleKey);
      state.writePreferences.set(tupleKey, access.target !== "read-only");
      if (access.target === "current-branch") state.writerTargets.set(tupleKey, access.target);
      else state.writerTargets.delete(tupleKey);
      state.projectWriteOverrides.add(tupleKey);
      if (!trusted) state.trustedHostChoices.delete(tupleKey);
      else {
        if (!state.trustedHostChoices.has(tupleKey)) state.trustedHostChoices.set(tupleKey, UNRESOLVED_TRUSTED_ROUTE);
        state.toolNetworkDisabled?.delete(tupleKey);
      }
    });
    state.trustedHostEpoch += 1;
  }
  // Pick this runtime's route for a saved trusted full host preference. Without
  // a single match the choice stays unavailable and Send stays blocked.
  function resolveTrustedHostRoutes(state) {
    trustedHostTuples(state).forEach(function (tuple) {
      if (state.trustedHostChoices?.get(tuple.key) !== UNRESOLVED_TRUSTED_ROUTE) return;
      var routes = trustedHostRouteCache.routes.filter(function (route) {
        return route.agentKind === tuple.agentKind && route.accessModes.includes("trusted-full-host") &&
          (tuple.agentKind !== "deepseek" ||
            (route.routeId === "deepseek-teamwork-trusted-host") === state.deepSeekTeamworkChoices.has(tuple.tupleKey || tuple.key));
      });
      var ready = routes.filter(function (route) {
        return route.selectable === true && route.launchState === "ready" &&
          routeSupportsTarget(route, trustedHostTarget(state, tuple.key));
      });
      var match = ready.length === 1 ? ready[0] : routes.length === 1 ? routes[0] : null;
      if (match) state.trustedHostChoices.set(tuple.key, match.routeId);
    });
  }
  function accessLoadNote(declared) {
    if (!declared.size) return "";
    var trusted = Array.from(declared.values()).some(function (access) { return access.mode === "trusted-full-host"; });
    return " Saved access settings were applied; review them before Send." + (trusted
      ? " Trusted full host choices run outside the sandbox with your desktop account's permissions." : "");
  }
  function setProjectWriteDefaults(state, result, preserveOverrides) {
    setProjectRoleDefaults(state, result);
    state.projectWriteDefaults = new Set(result.autoWorkhorseWrites === true ? result.defaults.filter(function (item) {
      // A seat declared read-only, or declared differently across roles, is
      // never selected by auto-writes.
      return item.accessConflict !== true && item.access?.target !== "read-only" &&
        Array.isArray(item.roles) && item.roles.some(function (role) {
        return role === 'workhorse' || AUTHOR_ROLES.includes(role);
      });
    }).map(function (item) { return JSON.stringify([item.kind, item.modelId, item.effortId]); }) : []);
    state.projectWriteRoot = state.projectRoot;
    if (!preserveOverrides || !state.projectWriteOverrides) state.projectWriteOverrides = new Set();
  }
  function validCouncilTurnPolicy(policy) {
    return policy && /^[0-9a-f]{64}$/.test(policy.revision || "") && COUNCIL_ROLES.every(function (role) {
      var block = policy.roles && policy.roles[role[0]];
      return block && Number.isSafeInteger(block.quorum) && block.quorum >= 0 &&
        Number.isSafeInteger(block.width) && block.width >= block.quorum &&
        Number.isSafeInteger(block.parallelAgents) && block.parallelAgents >= 1 && block.parallelAgents <= 64;
    });
  }
  function setProjectRoleDefaults(state, result) {
    // Roster metadata is display-only; exact host grants still own role access.
    var defaults = Array.isArray(result.defaults) ? result.defaults : [];
    var seats = Array.isArray(result.roleSeats) && result.roleSeats.length <= 384 ? result.roleSeats : [];
    state.projectRoleSeats = [];
    defaults.slice(0, 64).forEach(function (item, index) {
      COUNCIL_ROLES.forEach(function (role) {
        if (!item || !Array.isArray(item.roles) || !item.roles.includes(role[0])) return;
        var seat = seats.find(function (entry) { return entry && entry.role === role[0] &&
          entry.kind === item.kind && entry.modelId === item.modelId && entry.effortId === item.effortId; });
        state.projectRoleSeats.push({ role: role[0], kind: item.kind, modelId: item.modelId, effortId: item.effortId,
          rank: seat && Number.isSafeInteger(seat.rank) && seat.rank > 0 ? seat.rank : null,
          order: seat && Number.isSafeInteger(seat.order) && seat.order >= 0 ? seat.order : index });
      });
    });
    state.projectRoleRoot = state.projectRoot;
    var policy = result.turnPolicy;
    if (validCouncilTurnPolicy(policy)) {
      if (!state.councilPreferences || state.councilPreferences.revision !== policy.revision) {
        state.roleParallelCounts = null;
        resetRoleScope(state);
        state.councilPreferences = { version: 1, revision: policy.revision, rankWorkhorses: false, newPlanningTask: false, autoApprovePlans: false,
          selectedMembers: defaultCouncilMembers(state),
          parallelAgents: Object.fromEntries(COUNCIL_ROLES.map(function (role) {
            return [role[0], (state.projectRoleSeats || []).some(function (seat) { return seat.role === role[0]; })
              ? policy.roles[role[0]].parallelAgents : 0];
          })) };
      }
      state.turnPolicy = policy;
    } else { state.turnPolicy = null; state.councilPreferences = null;
      resetRoleScope(state);
    }
  }
  function defaultCouncilMembers(state) {
    return Object.fromEntries(COUNCIL_ROLES.map(function (role) { return [role[0], (state.projectRoleSeats || [])
      .filter(function (seat) { return seat.role === role[0]; }).map(function (seat) {
        return { kind: seat.kind, modelId: seat.modelId, effortId: seat.effortId };
      })]; }));
  }
  function roleMemberForChoice(state, kind, choice) {
    var key = choiceStateKey(kind, choice), folder = assignedFolderFor(state, key), scope = projectScopeLine(state, key);
    return { kind: kind, modelId: choice.modelId, effortId: choice.effortId,
      accessMode: state.trustedHostChoices?.has(key) ? "trusted-full-host" : "sandboxed",
      targetMode: trustedHostTarget(state, key),
      ...(folder ? { workspace: { path: folder.path, access: folder.access } } : {}),
      ...(!folder && scope ? { projectFolder: scope.rel } : {}) };
  }
  function roleMemberKey(member) {
    return JSON.stringify([member.kind, member.modelId, member.effortId, member.accessMode, member.targetMode,
      member.projectFolder, member.workspace?.path, member.workspace?.access]);
  }
  function sameRoleModel(member, choice) {
    return member.kind === choice.kind && member.modelId === choice.modelId && member.effortId === choice.effortId;
  }
  function roleMemberMatches(member, choice) {
    return sameRoleModel(member, choice) &&
      (member.accessMode === undefined || roleMemberKey(member) === roleMemberKey(choice));
  }
  function roleMemberSelected(state, role, choice) {
    var members = state.councilPreferences && state.councilPreferences.selectedMembers;
    if (!state.councilPreferences || members === undefined) return true;
    var config = state.configs.get(choice.kind);
    var legacyUnique = !config || [config].concat(config.alternatives || []).filter(function (entry) {
      return entry.modelId === choice.modelId && entry.effortId === choice.effortId;
    }).length <= 1;
    return !!members[role]?.some(function (member) {
      return (member.accessMode !== undefined || legacyUnique) && roleMemberMatches(member, choice);
    });
  }
  function turnConfigForSend(state, kind, config) {
    var preferences = state.councilPreferences, members = preferences && preferences.selectedMembers;
    if (!config || !members) return config;
    var assigned = [], active = [];
    COUNCIL_ROLES.forEach(function (entry) {
      var role = entry[0];
      var selected = members[role] || [];
      assigned.push(...selected);
      if (preferences.parallelAgents[role] > 0 && !mainOwnsRole(state, role)) active.push(...selected);
    });
    var kept = [config].concat(config.alternatives || []).filter(function (choice) {
      if (!choice.modelId || !choice.effortId) return true;
      // A checked agent's primary choice is independently selected in the
      // agent picker, even when the same tuple is saved for a dormant role.
      if (choice === config && catalog(state).allowed.has(kind)) return true;
      var member = roleMemberForChoice(state, kind, choice);
      return !assigned.some(function (entry) { return roleMemberMatches(entry, member); }) ||
        active.some(function (entry) { return roleMemberMatches(entry, member); });
    });
    if (!kept.length) return null;
    return Object.assign({}, kept[0], { alternatives: kept.slice(1) });
  }
  function selectedSendModelIds(config) {
    if (!config) return [];
    return Array.from(new Set([config].concat(config.alternatives || []).map(function (choice) {
      return choice && choice.modelId;
    }).filter(function (id) { return typeof id === "string" && id.length > 0; })));
  }
  function turnAgentKinds(state, states) {
    return Array.from(state.selected).filter(function (kind) {
      if (states && states[kind] !== "enabled") return false;
      var config = state.configs.get(kind);
      return !config || !!turnConfigForSend(state, kind, config);
    });
  }
  function turnChoiceKeys(state, states) {
    var keys = new Set();
    turnAgentKinds(state, states).forEach(function (kind) {
      var config = turnConfigForSend(state, kind, state.configs.get(kind));
      if (!config) return;
      [config].concat(config.alternatives || []).forEach(function (choice) {
        if (optId(choice.modelId) && optId(choice.effortId))
          keys.add(choiceStateKey(kind, choice));
      });
    });
    return keys;
  }
  function deepSeekPendingSendSelection(state, states) {
    return JSON.stringify(turnAgentKinds(state, states).map(function (kind) {
      var config = turnConfigForSend(state, kind, state.configs.get(kind));
      var choices = config ? [config].concat(config.alternatives || []) : [];
      return [kind, choices.map(function (choice) {
        var teamwork = kind === "deepseek" &&
          state.deepSeekTeamworkChoices.has(JSON.stringify([kind, choice.modelId, choice.effortId]));
        return [choice.modelId, choice.effortId, choice.providerId || null, teamwork];
      })];
    }));
  }
  function activeRoleSelectionProblems(state) {
    var preferences = state.councilPreferences;
    // Saved role settings are dormant when the owner sends without a council.
    if (!preferences || !state.turnPolicy || (!state.selected.size && !hasMainRoles(state))) return [];
    var selected = new Set();
    var states = catalog(state).agentStates;
    if (!turnAgentKinds(state, states).length && !hasMainRoles(state)) return [];
    state.selected.forEach(function (kind) {
      if (states && states[kind] !== "enabled") return;
      var config = turnConfigForSend(state, kind, state.configs.get(kind));
      if (!config) return;
      [config].concat(config.alternatives || []).forEach(function (choice) {
        selected.add(JSON.stringify([kind, choice.modelId, choice.effortId]));
      });
    });
    var problems = [];
    COUNCIL_ROLES.forEach(function (entry) {
      var role = entry[0];
      if (mainOwnsRole(state, role)) return;
      var enabled = preferences.parallelAgents[role] > 0;
      var explicit = preferences.selectedMembers !== undefined;
      var members = explicit ? preferences.selectedMembers[role] : (state.projectRoleSeats || []).filter(function (seat) {
        return seat.role === role;
      });
      // A saved role whose members were paused in this project is dormant.
      if (states && Array.isArray(members) && members.length && members.every(function (member) {
        return states[member.kind] !== "enabled";
      })) return;
      var hasSelected = Array.isArray(members) && members.some(function (member) {
        return selected.has(JSON.stringify([member.kind, member.modelId, member.effortId]));
      });
      // Members the current selection cannot grant are stale, not a missing choice.
      var allStale = !hasSelected && Array.isArray(members) && members.length > 0 && !!exactSelectedTuples(state);
      if (enabled && !hasSelected && !allStale) problems.push({ role: role, message: entry[1] +
        ' is enabled but no model is selected for it. Select a model or turn the role off.' });
    });
    return problems;
  }
  function mainOwnsRole(state, role) {
    return !!(state.councilPreferences && (state.councilPreferences.mainRoles || []).includes(role));
  }
  function hasMainRoles(state) {
    return COUNCIL_ROLES.some(function (entry) { return mainOwnsRole(state, entry[0]); });
  }
  function clearModelRoleSelections(state, kind, choice) {
    if (!state.councilPreferences || !choice) return;
    var latest = state.configs.get(kind);
    var matchingCount = latest ? [latest].concat(latest.alternatives || []).filter(function (entry) {
      return entry && entry.modelId === choice.modelId && entry.effortId === choice.effortId;
    }).length : 0;
    var exact = roleMemberForChoice(state, kind, choice);
    if (!state.councilPreferences.selectedMembers) state.councilPreferences.selectedMembers = defaultCouncilMembers(state);
    COUNCIL_ROLES.forEach(function (role) {
      state.councilPreferences.selectedMembers[role[0]] = state.councilPreferences.selectedMembers[role[0]].filter(function (member) {
        return (member.accessMode === undefined && matchingCount > 1) || !roleMemberMatches(member, exact);
      });
    });
  }
  function setMainRole(state, role, enabled) {
    var preferences = state.councilPreferences;
    var main = new Set(preferences.mainRoles || []);
    if (enabled) {
      main.add(role);
      if (!preferences.parallelAgents[role]) preferences.parallelAgents[role] = 1;
      if (role === 'planner') preferences.newPlanningTask = false;
    } else main.delete(role);
    preferences.mainRoles = COUNCIL_ROLES.map(function (entry) { return entry[0]; }).filter(function (name) { return main.has(name); });
  }
  function clearAgentRoleSelections(state, kind, disableEmpty) {
    if (!state.councilPreferences) return;
    if (!state.councilPreferences.selectedMembers) state.councilPreferences.selectedMembers = defaultCouncilMembers(state);
    COUNCIL_ROLES.forEach(function (role) {
      var before = state.councilPreferences.selectedMembers[role[0]];
      var remaining = before.filter(function (member) {
        return member.kind !== kind;
      });
      state.councilPreferences.selectedMembers[role[0]] = remaining;
      // Removing the last selected member must not leave an apparently active
      // role behind. Other members and an explicit Main owner stay intact.
      if (disableEmpty && before.length !== remaining.length && !mainOwnsRole(state, role[0]) &&
          !remaining.some(function (member) { return state.selected.has(member.kind); }))
        setRoleParallelCount(state, role[0], 0);
    });
  }
  function copyCouncilDraft(state) {
    function copy(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
    function copyMap(value) {
      return new Map(Array.from(value || [], function (pair) { return [pair[0], copy(pair[1])]; }));
    }
    return {
      selected: new Set(state.selected),
      configs: copyMap(state.configs),
      councilPreferences: copy(state.councilPreferences),
      roleParallelCounts: copy(state.roleParallelCounts),
      writePreferences: copyMap(state.writePreferences),
      projectWriteOverrides: new Set(state.projectWriteOverrides || []),
      writerTargets: copyMap(state.writerTargets),
      assignedFolders: copyMap(state.assignedFolders),
      outputFolders: copyMap(state.outputFolders),
      trustedHostChoices: copyMap(state.trustedHostChoices),
      toolNetworkDisabled: copyMap(state.toolNetworkDisabled),
      deepSeekTeamworkChoices: new Set(state.deepSeekTeamworkChoices),
    };
  }

  function onePromptDraft(state) {
    return state.councilSelectionScope === "turn" && state.taskCouncilDraft?.projectRoot === state.projectRoot
      ? state.taskCouncilDraft : null;
  }

  function resetRoleScope(state) {
    if (onePromptDraft(state)) return;
    state.councilSelectionScope = "task";
    state.taskCouncilPreferences = null;
    state.taskCouncilDraft = null;
  }

  function restoreTaskCouncilSelection(state) {
    if (state.councilSelectionScope !== "turn") return;
    var taskDraft = onePromptDraft(state);
    if (taskDraft) {
      var draft = taskDraft.selection;
      if (draft.councilPreferences?.revision !== state.turnPolicy?.revision) {
        // Role assignments cannot be reused across project policy revisions.
        draft = Object.assign({}, draft, {
          councilPreferences: null,
          roleParallelCounts: null,
        });
      }
      Object.assign(state, draft);
      state.trustedHostEpoch = (state.trustedHostEpoch || 0) + 1;
    } else if (!state.taskCouncilDraft && validSavedTurnPreferences(state.taskCouncilPreferences) && state.councilPreferences &&
        state.taskCouncilPreferences.revision === state.councilPreferences.revision)
      state.councilPreferences = JSON.parse(JSON.stringify(state.taskCouncilPreferences));
    state.taskCouncilDraft = null;
    state.taskCouncilPreferences = null;
    state.councilSelectionScope = "task";
  }
  function carryCouncilTurnSettings(source, target, carryApproval, carryTrustedHost) {
    if (target.projectRoot && target.projectRoot !== source.projectRoot) return;
    target.deepSeekTeamworkChoices = new Set(source.deepSeekTeamworkChoices);
    target.projectRoot = source.projectRoot;
    target.projectRoleRoot = source.projectRoleRoot;
    target.projectRoleSeats = source.projectRoleSeats && source.projectRoleSeats.map(function (seat) { return Object.assign({}, seat); });
    target.turnPolicy = source.turnPolicy;
    target.councilPreferences = source.councilPreferences && JSON.parse(JSON.stringify(source.councilPreferences));
    target.roleParallelCounts = source.roleParallelCounts && Object.assign({}, source.roleParallelCounts);
    if (carryApproval) target.autoApproval = source.autoApproval;
    target.councilSelectionScope = source.councilSelectionScope;
    target.taskCouncilPreferences = source.taskCouncilPreferences && JSON.parse(JSON.stringify(source.taskCouncilPreferences));
    var taskDraft = onePromptDraft(source);
    target.taskCouncilDraft = taskDraft ? { projectRoot: taskDraft.projectRoot, selection: copyCouncilDraft(taskDraft.selection) } : null;
    target.writePreferences = new Map(source.writePreferences || []);
    target.outputFolders = new Map(target.outputFolders || []);
    for (var outputChoice of source.outputFolders || []) {
      if (!target.outputFolders.has(outputChoice[0])) target.outputFolders.set(outputChoice[0], outputChoice[1]);
    }
    target.writerTargets = new Map(target.writerTargets || []);
    for (var targetChoice of source.writerTargets || []) {
      if (!target.writerTargets.has(targetChoice[0])) target.writerTargets.set(targetChoice[0], targetChoice[1]);
    }
    target.trustedHostChoices = new Map(target.trustedHostChoices || []);
    for (var hostChoice of carryTrustedHost ? source.trustedHostChoices || [] : []) {
      if (!target.trustedHostChoices.has(hostChoice[0])) {
        target.trustedHostChoices.set(hostChoice[0], hostChoice[1]);
        target.trustedHostEpoch = (target.trustedHostEpoch || 0) + 1;
      }
    }
    target.projectWriteDefaults = source.projectWriteDefaults && new Set(source.projectWriteDefaults);
    target.projectWriteRoot = source.projectWriteRoot;
    target.projectWriteOverrides = new Set(source.projectWriteOverrides || []);
  }
  function setRoleParallelCount(state, role, count) {
    var previous = state.councilPreferences.parallelAgents[role];
    if (previous > 0) {
      state.roleParallelCounts = state.roleParallelCounts || {};
      state.roleParallelCounts[role] = previous;
    }
    state.councilPreferences.parallelAgents[role] = count;
  }
  function authorWriteState(state, agent, choice) {
    var supported = agent && agent.eligible && agent.capabilities && agent.capabilities.isolatedWorktree &&
      choice.catalogRevision === agent.catalogRevision && choice.runtimeRevision === agent.runtimeRevision;
    if (!supported) return "unavailable";
    return state.nativeWrites && state.nativeWrites.get(choiceStateKey(agent.kind, choice)) === true
      ? "selected" : "not-selected";
  }
  function validSavedTurnPreferences(value) {
    return value && Object.keys(value).every(function (key) {
      return ["version", "revision", "rankWorkhorses", "newPlanningTask", "parallelAgents", "selectedMembers", "mainRoles", "autoApprovePlans"].includes(key);
    }) && value.version === 1 && /^[0-9a-f]{64}$/.test(value.revision || "") &&
      typeof value.rankWorkhorses === "boolean" &&
      (value.mainRoles === undefined || Array.isArray(value.mainRoles) && value.mainRoles.length <= COUNCIL_ROLES.length &&
        new Set(value.mainRoles).size === value.mainRoles.length && value.mainRoles.every(function (role) {
          return COUNCIL_ROLES.some(function (entry) { return entry[0] === role; }) && value.parallelAgents && value.parallelAgents[role] > 0;
        })) &&
      (value.newPlanningTask === undefined || typeof value.newPlanningTask === "boolean") &&
      (value.autoApprovePlans === undefined || typeof value.autoApprovePlans === "boolean") &&
      (value.selectedMembers === undefined || value.selectedMembers && !Array.isArray(value.selectedMembers) &&
        Object.keys(value.selectedMembers).length === COUNCIL_ROLES.length && COUNCIL_ROLES.every(function (role) {
          var members = value.selectedMembers[role[0]], keys = new Set();
          return Array.isArray(members) && members.length <= 64 && members.every(function (member) {
            if (!member || Object.keys(member).some(function (key) {
              return !["kind", "modelId", "effortId", "accessMode", "targetMode", "projectFolder", "workspace"].includes(key);
            }) || !["kind", "modelId", "effortId"].every(function (field) {
              return typeof member[field] === "string" && member[field].length > 0 && member[field].length <= 256;
            })) return false;
            var legacy = member.accessMode === undefined && member.targetMode === undefined;
            if (legacy ? member.projectFolder !== undefined || member.workspace !== undefined
              : !["sandboxed", "trusted-full-host"].includes(member.accessMode) ||
                !["read-only", "isolated-worktree", "current-branch"].includes(member.targetMode)) return false;
            if (member.projectFolder !== undefined && (typeof member.projectFolder !== "string" ||
                !member.projectFolder.length || member.projectFolder.length > 4096 || /[\0\r\n]/.test(member.projectFolder))) return false;
            if (member.workspace !== undefined && (member.projectFolder !== undefined || !member.workspace ||
                Object.keys(member.workspace).length !== 2 || typeof member.workspace.path !== "string" ||
                !member.workspace.path.length || member.workspace.path.length > 4096 || /[\0\r\n]/.test(member.workspace.path) ||
                !["read-only", "read-write"].includes(member.workspace.access))) return false;
            var key = roleMemberKey(member);
            if (keys.has(key)) return false; keys.add(key); return true;
          });
        })) &&
      value.parallelAgents && Object.keys(value.parallelAgents).length === COUNCIL_ROLES.length &&
      COUNCIL_ROLES.every(function (role) {
        var count = value.parallelAgents[role[0]];
        return Number.isSafeInteger(count) && count >= 0 && count <= 64;
      });
  }
  function savedPreferencesHaveNoMainRoles(value) {
    return !!value && (value.mainRoles === undefined || Array.isArray(value.mainRoles) && value.mainRoles.length === 0);
  }
  function savedPreferencesAreUnassigned(value) {
    return savedPreferencesHaveNoMainRoles(value) && value.parallelAgents && COUNCIL_ROLES.every(function (role) {
      return value.parallelAgents[role[0]] === 0;
    });
  }
  function canRequestNewPlanningTask(state, rows) {
    if (!state.councilPreferences || mainOwnsRole(state, 'planner') || state.councilPreferences.parallelAgents.planner <= 2 ||
        state.projectRoleRoot !== state.projectRoot || !Array.isArray(state.projectRoleSeats)) return false;
    var selected = new Set();
    var plannerMembers = state.councilPreferences.selectedMembers ? state.councilPreferences.selectedMembers.planner :
      state.projectRoleSeats.filter(function (seat) { return seat.role === 'planner'; });
    plannerMembers.forEach(function (seat) {
      if (!state.selected.has(seat.kind)) return;
      var agent = rows.find(function (row) { return row.kind === seat.kind; }), config = state.configs.get(seat.kind);
      var choice = config && [config].concat(config.alternatives || []).find(function (entry) {
        return entry.modelId === seat.modelId && entry.effortId === seat.effortId;
      });
      var model = agent && agent.modelOptions.find(function (entry) { return entry.id === seat.modelId; });
      if (agent && agent.eligible && choice && choice.catalogRevision === agent.catalogRevision &&
          choice.runtimeRevision === agent.runtimeRevision && model &&
          model.effortOptions.some(function (effort) { return effort.id === seat.effortId; }) &&
          !(agent.credentialExpiry && Date.parse(agent.credentialExpiry.expiresAt) <= Date.now()))
        selected.add(JSON.stringify([seat.kind, seat.modelId, seat.effortId]));
    });
    return selected.size > 2;
  }
  function normalizeCouncilPreferences(state, rows) {
    if (state.councilPreferences) {
      // Retain the field for older saved settings, without reviving ranking.
      state.councilPreferences.rankWorkhorses = false;
      state.councilPreferences.newPlanningTask =
        state.councilPreferences.newPlanningTask === true && canRequestNewPlanningTask(state, rows);
    }
  }
  function normalizedPreset(value, expire) {
    if (!value || !Number.isFinite(value.savedAt) || Date.now() < value.savedAt ||
        (expire && Date.now() - value.savedAt > DRAFT_CACHE_MS) ||
        !Array.isArray(value.selected) || !Array.isArray(value.configs)) return null;
    var selected = value.selected.filter(function (kind) {
      return typeof kind === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(kind);
    }).slice(0, MAX_SAVED_AGENT_KINDS);
    if (!selected.length) return null;
    var configs = value.configs.filter(function (pair) {
      return Array.isArray(pair) && selected.includes(pair[0]) && validSavedConfig(pair[1]);
    });
    var settings = value.turnSettings;
    if (settings && ((!savedProjectScopeIn(settings) && (typeof settings.projectRoot !== "string" ||
        settings.projectRoot.length > 4096 || !settings.projectRoot.startsWith("/") ||
        /[\0\r\n]/.test(settings.projectRoot))) || !settings.preferences ||
        !validSavedTurnPreferences(settings.preferences))) return null;
    var savedSettings = settings ? JSON.parse(JSON.stringify(settings)) : null;
    // A favourite or previous Send may restore choices, not this approval.
    if (savedSettings) savedSettings.preferences.autoApprovePlans = false;
    return configs.length === selected.length ? { savedAt: value.savedAt, selected: selected, configs: configs,
      ...(savedSettings ? { turnSettings: savedSettings } : {}) } : null;
  }
  function readPreset(kind) {
    if (kind !== "favourite" && kind !== "previous") return null;
    try {
      var storage = draftStorage(), raw = storage && storage.getItem(PRESET_CACHE_KEY);
      if (typeof raw === "string" && raw.length <= 65536) {
        var parsed = JSON.parse(raw);
        var preset = normalizedPreset(parsed && parsed[kind], false);
        if (preset) return preset;
      }
    } catch (_) { /* Use the in-memory preset when storage is unavailable. */ }
    return normalizedPreset(memoryPresets[kind], false);
  }
  function writePreset(kind, selected, configs, turnSettings) {
    var value = normalizedPreset({ savedAt: Date.now(), selected: selected, configs: configs, turnSettings: turnSettings }, false);
    if (!value) return false;
    memoryPresets[kind] = value;
    try {
      var storage = draftStorage();
      if (storage) {
        var raw = storage.getItem(PRESET_CACHE_KEY);
        var previous = typeof raw === "string" && raw.length <= 65536 ? JSON.parse(raw) : {};
        var stored = { favourite: normalizedPreset(previous?.favourite, false),
          previous: normalizedPreset(previous?.previous, false), [kind]: value };
        storage.setItem(PRESET_CACHE_KEY, JSON.stringify(stored));
      }
    } catch (_) { /* The current task still has its in-memory preset. */ }
    return true;
  }
  // The new-chat slot is handed to whichever thread ID the chat turns out to
  // have, and that hand-over is bounded in time by when the owner last chose.
  function armNewChatDraft(key, state) {
    if (key === NEW_CHAT_DRAFT_KEY) state.armedAt = Date.now();
  }
  // forSend projects the grant; favourites and previous-Send records keep the
  // saved editing defaults untrimmed.
  function savedTurnSettings(state, forSend) {
    normalizeCouncilPreferences(state, catalog(state).rows);
    if (!state.councilPreferences || !state.projectRoot) return null;
    var settings = JSON.parse(JSON.stringify({ projectRoot: state.projectRoot, preferences: state.councilPreferences }));
    settings.preferences.autoApprovePlans = state.autoApproval.enabled === true;
    if (forSend) projectLiveRoleMembers(state, settings.preferences);
    return settings;
  }
  // Every selected choice, including one with an empty reasoning effort.
  function draftChoiceKeys(state) {
    var keys = [];
    state.selected.forEach(function (kind) {
      var config = state.configs.get(kind);
      if (config) [config].concat(config.alternatives || []).forEach(function (choice) {
        keys.push(choiceStateKey(kind, choice));
      });
    });
    return keys;
  }
  // Every per-choice access control as it currently reads. Picking a runtime
  // route for a saved preference is not an edit, so the epoch tracks routes.
  function draftAccessSignature(state) {
    return [state.trustedHostEpoch || 0, draftChoiceKeys(state).sort().map(function (tupleKey) {
      return [tupleKey, state.trustedHostChoices?.has(tupleKey) === true, trustedHostTarget(state, tupleKey),
        assignedFolderFor(state, tupleKey), state.projectFolders?.get(tupleKey) || null,
        state.outputFolders?.get(tupleKey) || null, state.workspaceFolderDrafts?.has(tupleKey) === true,
        state.toolNetworkDisabled?.get(tupleKey) === true];
    })];
  }
  // What a late project favourite reply must not overwrite: choices, access,
  // role settings, a newer council load and Reset.
  function projectFavouriteDraft(state) {
    return JSON.stringify([councilDraftSignature(state), draftAccessSignature(state), state.councilPreferences || null,
      Array.from(state.writePreferences || []),
      state.councilLoadSeq || 0, state.councilResetEpoch]);
  }
  async function projectFavouriteAgentStates(state, host, root) {
    if (typeof host.readProjectAgentSettings !== "function") return catalog(state).agentStates ?? null;
    var deadline;
    try {
      var reply = await Promise.race([host.readProjectAgentSettings({ projectRoot: root }),
        new Promise(function (_, reject) {
          deadline = setTimeout(function () { reject(new Error("Project agent settings timed out. Try Use favourite again.")); }, 5000);
        })]);
      if (!reply?.agentStates || reply.error) throw new Error(reply?.error || "Project agent settings are unavailable");
      return reply.agentStates;
    } finally { clearTimeout(deadline); }
  }
  // Omit agents this project does not enable. A role that loses every explicit
  // member is off unless Main owns it. The saved file is not rewritten.
  function enabledProjectFavourite(saved, states, portable, currentPreferences) {
    var skipped = new Set();
    function enabled(kind) {
      if (!states || states[kind] === "enabled") return true;
      skipped.add(kind);
      return false;
    }
    var configs = saved.configs.filter(function (pair) { return enabled(pair[0]); });
    if (portable) configs = mapPresetChoices(configs, function (_, choice) {
      var copy = Object.assign({}, choice);
      delete copy.allowedReasoningEfforts;
      delete copy.effortAccess;
      return copy;
    });
    var preferences = saved.preferences ? JSON.parse(JSON.stringify(saved.preferences)) : null;
    if (portable && preferences) {
      // A favourite supplies role choices. The project supplies numeric limits.
      var active = preferences.enabledRoles;
      if (!active) {
        var selected = COUNCIL_ROLES.filter(function (entry) {
          return preferences.selectedMembers?.[entry[0]]?.length;
        });
        active = (selected.length ? selected : COUNCIL_ROLES.filter(function (entry) {
          return currentPreferences?.parallelAgents?.[entry[0]] > 0;
        })).map(function (entry) { return entry[0]; });
      }
      preferences.enabledRoles = Array.from(new Set(active.concat(preferences.mainRoles || [])));
    }
    var members = preferences && preferences.selectedMembers;
    if (members) COUNCIL_ROLES.forEach(function (entry) {
      var role = entry[0];
      if (!members[role]?.length) return;
      members[role] = members[role].filter(function (member) { return enabled(member.kind); });
      if (!members[role].length && !(preferences.mainRoles || []).includes(role)) {
        if (portable) preferences.enabledRoles = preferences.enabledRoles.filter(function (name) { return name !== role; });
        else preferences.parallelAgents[role] = 0;
      }
    });
    return { configs: configs, preferences: preferences, skipped: Array.from(skipped) };
  }
  async function useProjectFavourite(state, key, save, liveUpdate) {
    var host = bridge(), root = state.projectRoot;
    if (!root || !host || typeof host.projectCouncilFavourite !== "function" || state.projectFavouriteBusy) return;
    var settings = save ? savedTurnSettings(state) : null;
    var preset = save ? { version: 1, configs: configsWithAccess(state, Array.from(state.selected, function (kind) {
      return [kind, state.configs.get(kind)];
    })), preferences: settings ? {
      version: 1,
      enabledRoles: COUNCIL_ROLES.filter(function (entry) {
        return settings.preferences.parallelAgents[entry[0]] > 0;
      }).map(function (entry) { return entry[0]; }),
      mainRoles: settings.preferences.mainRoles,
      selectedMembers: settings.preferences.selectedMembers,
      newPlanningTask: settings.preferences.newPlanningTask,
    } : null } : undefined;
    state.projectFavouriteBusy = true;
    render(key);
    var originalDraft = projectFavouriteDraft(state);
    try {
      var reply = await host.projectCouncilFavourite({ projectRoot: root,
        conversationId: key === NEW_CHAT_DRAFT_KEY ? null : key, preset: preset });
      if (stateFor(key) !== state || state.projectRoot !== root) return;
      if (!reply || reply.error) throw new Error(reply?.error || "Project favourite is unavailable");
      if (reply.canceled) return;
      if (liveUpdate && reply.preset === null) throw new Error("The project favourite was removed. Your draft was kept.");
      if (save) {
        state.note = "Project favourite saved to .codex-council/config/favourite-council-config.jsonc.";
        state.noteTone = "success";
        return;
      }
      var fallback = reply.preset === null ? readPreset("favourite") : null;
      var source = reply.preset || fallback && { configs: fallback.configs,
        preferences: fallback.turnSettings?.preferences || null };
      var states = source ? await projectFavouriteAgentStates(state, host, root) : null;
      if (stateFor(key) !== state || state.projectRoot !== root || state.projectContextPending) return;
      if (originalDraft !== projectFavouriteDraft(state)) {
        state.note = "Council choices changed while loading. Use favourite again to replace the draft.";
        state.noteTone = "warning";
      } else if (!source) {
        state.note = "No favourite council has been saved.";
        state.noteTone = "warning";
      } else {
        var saved = enabledProjectFavourite(source, states, !fallback, state.councilPreferences);
        var rows = catalog(state).rows;
        var label = fallback ? "favourite" : "project favourite";
        var skipped = saved.skipped.map(function (kind) {
          return rows.find(function (row) { return row.kind === kind; })?.label || kind;
        }).join(", ");
        if (!saved.configs.length) {
          state.note = "No agent in the " + label + " is enabled in this project (skipped: " + skipped + "). Current choices were kept.";
          state.noteTone = "warning";
          return;
        }
        // The Desktop favourite keeps its own settings scope, so another
        // project's role settings are still not applied here.
        var settings = fallback && saved.preferences
          ? Object.assign({}, fallback.turnSettings, { preferences: saved.preferences })
          : null;
        var restored = normalizedPreset({ savedAt: Date.now(), selected: saved.configs.map(function (pair) { return pair[0]; }),
          configs: saved.configs, turnSettings: settings }, false);
        if (!restored) throw new Error((fallback ? "Desktop" : "Project") + " favourite contains invalid choices or role settings");
        if (!fallback) restored.projectPreferences = saved.preferences;
        if (skipped) restored.skippedNote = " Skipped agents not enabled here: " + skipped + ".";
        fillPreset(state, key, label, restored, liveUpdate);
        if (!fallback) {
          var filledChoices = councilDraftSignature(state);
          if (state.presetSettingsPromise) await state.presetSettingsPromise;
          if (state.projectRoot === root && !state.presetSettingsError && state.noteTone !== "error" &&
              filledChoices === councilDraftSignature(state))
            rememberProjectConfigSource(state, "favourite");
        }
      }
    } catch (error) {
      if (stateFor(key) !== state || state.projectRoot !== root) return;
      state.note = String(error?.message || "Project favourite request failed");
      state.noteTone = "error";
    } finally {
      state.projectFavouriteBusy = false;
      render(key);
      signal();
    }
  }

  // The exact kind/model/effort tuples a Send would grant, or null while the
  // inventory or a selected agent's choices are still loading. Null means
  // unknown: nothing may be retired or hidden on that basis.
  function exactSelectedTuples(state) {
    var list = catalog(state), states = list.agentStates, tuples = new Set();
    // Unknown or still-loading inventory keeps every saved member: a partial
    // agentStates map must never read as "these agents are disabled".
    var settled = list.inventoryReady === true && list.inventoryInitializing !== true &&
      !!states && typeof states === "object";
    if (!settled) return null;
    state.selected.forEach(function (kind) {
      if (!settled) return;
      if (states[kind] === undefined) { settled = false; return; }
      if (states[kind] !== "enabled") return;
      var raw = state.configs.get(kind);
      // Not loaded yet: unknown. Loaded but outside the allowed catalog or on an
      // off role: turnConfigForSend returns null and the agent grants nothing.
      if (!raw) { settled = false; return; }
      var config = turnConfigForSend(state, kind, raw);
      if (!config) return;
      [config].concat(config.alternatives || []).forEach(function (choice) {
        tuples.add(JSON.stringify([kind, choice.modelId, choice.effortId]));
      });
    });
    return settled ? tuples : null;
  }
  // Saved members that the current selection can actually grant. Members stay
  // in the saved draft (re-selecting restores them); only displays and the
  // Send projection use this list. Unknown inventory keeps every member.
  function liveRoleMembers(state, role, tuples) {
    var members = state.councilPreferences && state.councilPreferences.selectedMembers &&
      state.councilPreferences.selectedMembers[role] || [];
    tuples = tuples === undefined ? exactSelectedTuples(state) : tuples;
    return !tuples ? members : members.filter(function (member) {
      return tuples.has(JSON.stringify([member.kind, member.modelId, member.effortId]));
    });
  }
  // Trim stale members from the Send projection so the host sees only exact
  // selected tuples. A role that had members and lost them all is off for this
  // Send; a genuinely empty role and Main-owned roles are left as they are.
  function projectLiveRoleMembers(state, preferences) {
    var tuples = exactSelectedTuples(state), members = preferences.selectedMembers;
    if (!tuples || !members) return;
    COUNCIL_ROLES.forEach(function (entry) {
      var role = entry[0], list = members[role];
      if (!Array.isArray(list) || !list.length) return;
      var live = liveRoleMembers(state, role, tuples);
      if (live.length === list.length) return;
      members[role] = live;
      if (!live.length && !(preferences.mainRoles || []).includes(role) && preferences.parallelAgents)
        preferences.parallelAgents[role] = 0;
    });
  }
  function fillPreset(state, key, kind, savedPreset, liveUpdate) {
    var preset = savedPreset || readPreset(kind);
    if (!preset) return;
    var overflow = preset.configs.find(function (pair) { return choiceCount(pair[1]) > MAX_COUNCIL_CHOICES; });
    if (overflow) {
      state.note = "Saved " + kind + " council has more than ten choices for " + overflow[0] +
        ". Current choices were preserved; remove excess choices from a task draft before saving a new preset.";
      state.noteTone = "error";
      render(key); return;
    }
    var currentAccessChoices = liveUpdate ? new Set() : null;
    if (liveUpdate) {
      configsWithAccess(state, Array.from(state.configs)).forEach(function (pair) {
        if (!pair[1]) return;
        [pair[1]].concat(pair[1].alternatives || []).forEach(function (choice) {
          if (choice && validChoiceAccess(choice.access))
            currentAccessChoices.add(JSON.stringify([pair[0], choice.modelId, choice.effortId,
              choice.access.mode, choice.access.target]));
        });
      });
    }
    state.projectConfigSource = null;
    state.selected = new Set(preset.selected);
    var stored = splitChoiceAccess(preset.configs);
    var heldAccess = [];
    if (currentAccessChoices) for (var [tuple, access] of stored.declared) {
      if (access.mode === "sandboxed" && access.target === "read-only") continue;
      var parsedTuple = JSON.parse(tuple);
      if (currentAccessChoices.has(JSON.stringify([parsedTuple[0], parsedTuple[1], parsedTuple[2],
          access.mode, access.target]))) continue;
      stored.declared.delete(tuple);
      heldAccess.push(tuple);
    }
    if (heldAccess.length) preset.skippedNote = (preset.skippedNote || "") +
      " Use favourite to review changed write or full-host access.";
    state.configs = new Map(stored.configs);
    state.projectCouncilSignature = null;
    state.projectWriteDefaults = null;
    state.turnPolicy = null; state.councilPreferences = null;
    resetRoleScope(state);
    state.projectRoleSeats = null;
    state.presetSettingsError = null;
    var settingsSeq = state.presetSettingsSeq = (state.presetSettingsSeq || 0) + 1;
    if (state.nativeWrites) state.nativeWrites.clear();
    if (state.toolNetworkDisabled) state.toolNetworkDisabled.clear();
    if (state.deepSeekTeamworkChoices.size) state.trustedHostEpoch += 1;
    state.deepSeekTeamworkChoices.clear();
    if (state.writePreferences) state.writePreferences.clear();
    applyChoiceAccess(state, stored.declared);
    holdChoiceAccess(state, Array.from(stored.unsupported.keys()).concat(heldAccess));
    var unsupportedNote = stored.unsupported.size
      ? " Saved access needs a reasoning effort, so it was not applied to " +
        Array.from(stored.unsupported.values()).join(", ") + ". Choose an effort, then set access." : "";
    armNewChatDraft(key, state);
    state.note = "Filled from " + (kind === "previous" ? "previous Send" : kind) +
      ". Review current eligibility, model, and effort before Send." + accessLoadNote(stored.declared) +
      unsupportedNote + (preset.skippedNote || "");
    state.noteTone = stored.unsupported.size ? "warning" : "success";
    render(key);
    signal();
    if (preset.turnSettings && state.projectRoot &&
        savedProjectScopeIn(preset.turnSettings) === projectScopeOf(state.projectRoot))
      preset.turnSettings.projectRoot = state.projectRoot;
    if ((preset.turnSettings || preset.projectPreferences) && state.projectRoot &&
        !(state.councilPresenceRoot === state.projectRoot && state.councilPresence === false)) {
      var expectedDraft = councilDraftSignature(state), expectedRoot = state.projectRoot, timeout;
      var host = bridge();
      state.presetSettingsPromise = Promise.race([
        Promise.resolve().then(function () {
          if ((preset.turnSettings && preset.turnSettings.projectRoot !== expectedRoot) ||
              !host || typeof host.loadCouncilDefaults !== "function")
            throw new Error("Saved role settings need the same project and a current policy check");
          return host.loadCouncilDefaults({ projectRoot: expectedRoot });
        }),
        new Promise(function (_, reject) { timeout = setTimeout(function () { reject(new Error("Saved role policy check timed out")); }, 15000); })
      ]).then(function (result) {
        if (state.presetSettingsSeq !== settingsSeq || state.projectRoot !== expectedRoot) return;
        if (councilDraftSignature(state) !== expectedDraft) throw new Error("Draft changed during saved role policy check; load project council again");
        var portable = preset.projectPreferences;
        if (result?.loaded !== true)
          throw new Error(result?.error ? "Unable to load project council. " + result.error : "Desktop could not load the project council");
        if (!validCouncilTurnPolicy(result.turnPolicy))
          throw new Error("Desktop could not verify the project role policy. Use Load project council to refresh the settings");
        if (!portable && result.turnPolicy.revision !== preset.turnSettings.preferences.revision)
          throw new Error("The saved council uses a different role policy. Use Load project council to apply the current settings");
        setProjectRoleDefaults(state, result);
        var preferences;
        if (portable) {
          preferences = {
            version: 1, revision: state.turnPolicy.revision,
            mainRoles: portable.mainRoles, selectedMembers: portable.selectedMembers,
            newPlanningTask: portable.newPlanningTask === true,
            rankWorkhorses: false,
            parallelAgents: Object.fromEntries(COUNCIL_ROLES.map(function (entry) {
              var role = entry[0];
              return [role, portable.enabledRoles.includes(role) ? state.turnPolicy.roles[role].parallelAgents : 0];
            })),
          };
        } else {
          preferences = JSON.parse(JSON.stringify(preset.turnSettings.preferences));
          if (!COUNCIL_ROLES.every(function (entry) {
            var role = entry[0];
            return preferences.parallelAgents[role] <= state.turnPolicy.roles[role].parallelAgents;
          })) throw new Error("Saved role counts exceed current project limits");
        }
        state.councilPreferences = preferences;
        normalizeCouncilPreferences(state, catalog(state).rows);
        state.note = "Restored models and verified role settings. " +
          (stored.declared.size ? accessLoadNote(stored.declared).trim() : "Write consent remains off.") +
          (preset.skippedNote || "");
        state.noteTone = "success";
      }).catch(function (error) {
        if (state.presetSettingsSeq !== settingsSeq || state.projectRoot !== expectedRoot) return;
        state.presetSettingsError = error.message;
        state.turnPolicy = null; state.councilPreferences = null;
        resetRoleScope(state);
        state.note = error.message + ". Saved models remain; no access was granted.";
        state.noteTone = "error";
      }).finally(function () {
        clearTimeout(timeout);
        if (state.presetSettingsSeq !== settingsSeq) return;
        state.presetSettingsPromise = null;
        render(key); signal();
      });
      render(key);
    }
  }
  function persistTaskReset(key) {
    if (typeof key !== "string") return true;
    try {
      var storage = draftStorage();
      if (!storage) return true;
      var raw = storage.getItem(DRAFT_CACHE_KEY), entries = Object.create(null);
      if (raw != null) {
        if (typeof raw !== "string" || raw.length > 1048576) return false;
        var parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
        entries = Object.assign(entries, parsed);
      }
      // Persist the empty choice before changing the visible draft. If storage
      // is full or unavailable, reporting Reset as successful could revive an
      // older selected council after the renderer is recreated.
      entries[key] = { savedAt: Date.now(), selected: [], configs: [], blockHomeAdoption: true };
      var value = JSON.stringify(entries);
      if (value.length > 1048576) return false;
      // Clear the durable role choices as part of Reset too. Restore them if
      // writing the draft tombstone fails, so the UI never reports a reset
      // that could revive a former council after reload.
      var roleKey = ROLE_DRAFT_PREFIX + key, previousRole = storage.getItem(roleKey);
      storage.setItem(roleKey, "");
      try { storage.setItem(DRAFT_CACHE_KEY, value); }
      catch (error) { storage.setItem(roleKey, previousRole || ""); throw error; }
      // The tombstone is already durable; remove the empty per-chat key when
      // storage supports deletion so repeated resets do not accumulate keys.
      try { storage.removeItem(roleKey); } catch (_) {}
      return true;
    } catch (_) { return false; }
  }
  function resetCouncil(state, key, note) {
    if (!persistTaskReset(key)) {
      state.note = "Council reset could not be saved. Existing selections were kept; free local storage and try Reset again.";
      state.noteTone = "error"; render(key); return;
    }
    state.rolePersistenceError = false;
    state.startupRestore = null;
    state.presetSettingsSeq = (state.presetSettingsSeq || 0) + 1;
    state.presetSettingsPromise = null; state.presetSettingsError = null;
    state.pendingCustomRoleSettings = false;
    state.councilLoadInvalidated = true;
    state.councilStartupPending = false;
    // An explicit empty selection must not be repopulated on a later opt-in.
    state.blockHomeAdoption = true;
    if (typeof state.cancelCouncilLoad === "function") state.cancelCouncilLoad();
    state.selected.clear();
    state.configs.clear();
    // Reset still invalidates a prepared Send, even though diagnostics are no
    // longer a mutable council choice.
    state.councilResetEpoch += 1;
    if (state.trustedHostChoices && state.trustedHostChoices.size) {
      state.trustedHostChoices.clear();
      state.trustedHostEpoch += 1;
    }
    state.projectCouncilSignature = null;
    state.projectWriteDefaults = null;
    state.projectRoleSeats = null;
    state.turnPolicy = null; state.councilPreferences = null;
    resetRoleScope(state);
    state.councilLoadWarnings = null;
    state.armedAt = 0;
    if (state.nativeWrites) state.nativeWrites.clear();
    if (state.toolNetworkDisabled) state.toolNetworkDisabled.clear();
    state.deepSeekTeamworkChoices = new Set();
    if (state.writerTargets) state.writerTargets.clear();
    if (state.outputFolders) state.outputFolders.clear();
    if (state.writePreferences) state.writePreferences.clear();
    state.note = note;
    state.noteTone = "neutral";
    render(key);
    signal();
  }
  function readDraftCache() {
    try {
      var storage = draftStorage(), raw = storage && storage.getItem(DRAFT_CACHE_KEY);
      if (typeof raw !== "string" || raw.length > 1048576) return {};
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ?
        Object.assign(Object.create(null), parsed) : Object.create(null);
    } catch (_) { return {}; }
  }

  function bridge() {
    try {
      var value = globalThis.__codexLinuxAcpTaskUiBridge;
      return value && typeof value === "object" ? value : null;
    } catch (err) { return null; }
  }
  function acpIsEnabled(key) {
    var host = bridge();
    // Older hosts and test fixtures have no startup switch.
    if (!host) return true;
    if (typeof key === "string" && typeof host.acpEnabledForChat === "function") {
      return host.acpEnabledForChat(key) !== false;
    }
    if (key === NEW_CHAT_DRAFT_KEY && typeof host.acpAppWideEnabled === "boolean") {
      return host.acpEnabled !== false &&
        (host.acpAppWideEnabled || drafts.get(key)?.draftAcpEnabled === true);
    }
    return host.acpEnabled !== false;
  }
  function acpAppWideIsEnabled() {
    var host = bridge();
    return typeof host?.acpAppWideEnabled === "boolean" ? host.acpAppWideEnabled : acpIsEnabled();
  }
  function loadModelWaitPreferences() {
    var host = bridge();
    if (!host || typeof host.readModelWaitPreferences !== "function") return;
    if (modelWaitState.pending) { modelWaitState.refreshAfter = true; return; }
    modelWaitState.pending = true;
    // Disable controls during a refresh so a stale checkbox cannot race it.
    if (modelWaitState.loaded) renderMountedCouncils();
    boundedPlanApproval(function () { return host.readModelWaitPreferences(); }, "Slow-model preference check timed out").then(function (result) {
      if (!result || !Array.isArray(result.models)) throw new Error(result && result.error || "Unavailable");
      modelWaitState.models = result.models; modelWaitState.error = null;
    }).catch(function () { modelWaitState.error = "Slow-model preferences are unavailable."; })
      .finally(function () {
        modelWaitState.pending = false;
        // A transient/off/startup failure must not wedge valid durable
        // settings; keep the last models and allow retry until one succeeds.
        if (!modelWaitState.error) modelWaitState.loaded = true;
        if (modelWaitState.refreshAfter && !modelWaitState.error) {
          modelWaitState.refreshAfter = false; loadModelWaitPreferences();
        } else { modelWaitState.refreshAfter = false; renderMountedCouncils(); }
      });
  }
  // Shared effective values for the expanded settings and the collapsed summary.
  function fastModeSupported(model) {
    return !!(model && (model.supportsFastMode === true || (Array.isArray(model.fastModeOptions) && model.fastModeOptions.length > 0)));
  }
  function slowModelSelected(agent, modelId) {
    return modelWaitState.models.some(function (item) { return item.kind === agent.kind && item.modelId === modelId; });
  }
  // Compact On/Off summary for a choice card. A row appears only where the
  // expanded card renders the same setting, with the same gates and values.
  function choiceSettingsSummary(agent, entry) {
    var host = bridge();
    var modelId = entry && entry.modelId;
    if (!agent || !modelId) return null;
    var items = [];
    var selectedModel = (agent.modelOptions || []).find(function (model) { return model.id === modelId; });
    if (agent.kind === "codex-acp" && selectedModel && fastModeSupported(selectedModel)) {
      var fastOn = entry.fastMode === true;
      items.push({ key: "fast", label: "Fast mode", value: fastOn ? "On" : "Off", state: fastOn ? "on" : "off" });
    }
    if (host && typeof host.setModelWaitPreference === "function") {
      var slowOn = slowModelSelected(agent, modelId);
      items.push({ key: "slow", label: "Slow model", value: slowOn ? "On" : "Off", state: slowOn ? "on" : "off" });
    }
    if (host && typeof host.setAutoCompactPreference === "function") {
      var auto = autoCompactDecision(agent, modelId);
      var autoValue = auto.supported === false ? (auto.availability === "unknown" ? "No evidence" : "Unavailable")
        : auto.checked ? "On" : "Off";
      var autoState = auto.supported === false ? "unavailable" : auto.checked ? "on" : "off";
      items.push({ key: "auto-compact", label: "Auto-compact", value: autoValue, state: autoState });
    }
    if (!items.length) return null;
    var wrap = el("span");
    wrap.setAttribute("data-acp-choice-settings-summary", "");
    var settingsLabel = el("strong", "Model settings");
    settingsLabel.setAttribute("data-acp-choice-settings-label", "");
    wrap.appendChild(settingsLabel);
    items.forEach(function (item) {
      var chip = el("span", item.label + " " + item.value);
      chip.setAttribute("data-acp-choice-setting", item.key);
      chip.setAttribute("data-acp-choice-setting-state", item.state);
      wrap.appendChild(chip);
    });
    return wrap;
  }
  function modelWaitChoice(agent, modelId) {
    var host = bridge();
    if (!modelId || !host || typeof host.setModelWaitPreference !== "function") return null;
    var box = el("div"), label = el("label"), input = el("input"); input.type = "checkbox";
    box.setAttribute("data-acp-slow-model", "");
    input.setAttribute("aria-label", "Mark " + agent.label + " " + modelId + " as a slow model");
    input.checked = slowModelSelected(agent, modelId);
    box.setAttribute("data-acp-slow-selected", input.checked ? "true" : "false");
    input.disabled = !modelWaitState.loaded || modelWaitState.pending || !!modelWaitState.error;
    input.addEventListener("change", function () {
      if (!modelWaitState.loaded || modelWaitState.pending || modelWaitState.error) return;
      var slow = input.checked;
      modelWaitState.pending = true; renderMountedCouncils();
      boundedPlanApproval(function () { return host.setModelWaitPreference({ kind: agent.kind, modelId: modelId, slow: slow }); },
        "Slow-model preference update timed out")
        .then(function (result) {
          if (!result || !Array.isArray(result.models)) throw new Error(result && result.error || "Unavailable");
          modelWaitState.models = result.models; modelWaitState.error = null;
        }).catch(function () { modelWaitState.error = "Could not save the slow-model preference."; })
        .finally(function () {
          modelWaitState.pending = false;
          if (modelWaitState.refreshAfter && !modelWaitState.error) {
            modelWaitState.refreshAfter = false; loadModelWaitPreferences();
          } else {
            // A background refresh must not erase a failed save before the owner sees it.
            modelWaitState.refreshAfter = false; renderMountedCouncils();
          }
        });
    });
    var copy = el("span"); copy.setAttribute("data-acp-slow-copy", "");
    copy.append(el("strong", "Slow model"), el("small", "Longer wait · up to 30 minutes · returns when ready"));
    var slowState = el("span", input.checked ? "On" : "Off");
    slowState.setAttribute("data-acp-slow-state", ""); slowState.setAttribute("aria-hidden", "true");
    label.append(input, copy, slowState);
    box.appendChild(label);
    if (modelWaitState.error) {
      var slowError = el("div"); slowError.setAttribute("data-acp-slow-error", "");
      slowError.appendChild(el("small", modelWaitState.error));
      var retry = el("button", "Retry"); retry.type = "button";
      retry.addEventListener("click", function (event) { event.preventDefault(); loadModelWaitPreferences(); });
      slowError.appendChild(retry); box.appendChild(slowError);
    }
    return box;
  }
  function loadAutoCompactPreferences() {
    var host = bridge();
    if (!host || typeof host.readAutoCompactPreferences !== "function") return;
    if (autoCompactState.pending) { autoCompactState.refreshAfter = true; return; }
    autoCompactState.pending = true;
    // A completed save bumps loadSerial, so a read that started before that
    // save cannot restore the pre-save snapshot when it resolves afterwards.
    var loadSerial = ++autoCompactState.loadSerial;
    if (autoCompactState.loaded) renderMountedCouncils();
    boundedPlanApproval(function () { return host.readAutoCompactPreferences(); }, "Auto-compact preference check timed out").then(function (result) {
      if (!result || !Array.isArray(result.decisions)) throw new Error(result && result.error || "Unavailable");
      if (loadSerial !== autoCompactState.loadSerial) return;
      autoCompactState.decisions = result.decisions; autoCompactState.error = null;
    }).catch(function () {
      if (loadSerial !== autoCompactState.loadSerial) return;
      autoCompactState.error = "Auto-compact preferences are unavailable.";
    })
      .finally(function () {
        autoCompactState.pending = false;
        if (!autoCompactState.error) autoCompactState.loaded = true;
        if (autoCompactState.refreshAfter && !autoCompactState.error) {
          autoCompactState.refreshAfter = false; loadAutoCompactPreferences();
        } else { autoCompactState.refreshAfter = false; renderMountedCouncils(); }
      });
  }
  // The effective Auto-compact decision. The expanded card and the collapsed
  // choice summary both read it, so they always report the same value.
  function autoCompactDecision(agent, modelId) {
    var capability = agent && agent.capabilities && agent.capabilities.autoCompact &&
      typeof agent.capabilities.autoCompact === "object" ? agent.capabilities.autoCompact : null;
    var entry = null;
    if (capability && capability.models && typeof capability.models === "object" &&
        Object.prototype.hasOwnProperty.call(capability.models, modelId)) {
      entry = capability.models[modelId];
    }
    var supported = capability ? capability.supported === true : null;
    var availability = capability ? capability.availability : null;
    // The audited route basis decides the copy: provider-verified occupancy
    // schedules at the 35% high-water, while a route sampled from a
    // last-request estimate schedules at the labelled 40% best-effort
    // high-water. Never present the estimate as provider-verified context.
    var autoCompactBasis = capability && typeof capability.basis === "string" ? capability.basis : null;
    var verifiedOccupancyBasis = autoCompactBasis === "verified-occupancy";
    var estimateBasis = autoCompactBasis === "estimate";
    // The local decision list is authoritative after a save; the inventory
    // capability is a stable route projection, so a turn measurement, refresh
    // or restart cannot flip it.
    var localDecision = null;
    for (var index = 0; index < autoCompactState.decisions.length; index += 1) {
      var saved = autoCompactState.decisions[index];
      if (saved && saved.kind === agent.kind && saved.modelId === modelId &&
          typeof saved.enabled === "boolean") { localDecision = saved.enabled; break; }
    }
    var explicitDecision = localDecision !== null ? localDecision
      : entry && entry.decision === "opt-in" ? true
      : entry && entry.decision === "opt-out" ? false : null;
    var checked;
    if (supported === false) checked = false;
    else if (explicitDecision !== null) checked = explicitDecision;
    else if (entry) checked = entry.enabled === true;
    else if (capability) checked = supported === true && capability.defaultOn === true;
    else checked = autoCompactState.decisions.some(function (other) {
      return other && other.kind === agent.kind && other.modelId === modelId && other.enabled === true;
    });
    return { capability: capability, entry: entry, autoCompactBasis: autoCompactBasis,
      localDecision: localDecision, checked: checked, supported: supported, availability: availability,
      explicitDecision: explicitDecision, verifiedOccupancyBasis: verifiedOccupancyBasis, estimateBasis: estimateBasis };
  }
  function autoCompactChoice(agent, modelId) {
    var host = bridge();
    if (!modelId || !host || typeof host.setAutoCompactPreference !== "function") return null;
    var box = el("div"), label = el("label"), input = el("input"); input.type = "checkbox";
    box.setAttribute("data-acp-auto-compact", "");
    var decision = autoCompactDecision(agent, modelId);
    var capability = decision.capability, entry = decision.entry, autoCompactBasis = decision.autoCompactBasis,
      localDecision = decision.localDecision, supported = decision.supported, availability = decision.availability,
      checked = decision.checked, explicitDecision = decision.explicitDecision,
      verifiedOccupancyBasis = decision.verifiedOccupancyBasis, estimateBasis = decision.estimateBasis;
    box.setAttribute("data-acp-auto-compact-supported",
      supported === false ? "false" : supported === true ? "true" : "unknown");
    box.setAttribute("data-acp-auto-compact-decision",
      explicitDecision === true ? "opt-in" : explicitDecision === false ? "opt-out" : "absent");
    input.setAttribute("aria-label", "Enable auto-compact for " + agent.label + " " + modelId);
    input.setAttribute("data-acp-focus", "auto-compact:" + agent.kind + ":" + modelId);
    input.checked = checked;
    box.setAttribute("data-acp-auto-compact-selected", checked ? "true" : "false");
    // A background preference refresh never disables the checkbox; only an
    // initial load, an in-flight save, or unsupported support does.
    input.disabled = !autoCompactState.loaded || autoCompactState.saving || !!autoCompactState.error ||
      supported === false;
    input.addEventListener("change", function () {
      if (!autoCompactState.loaded || autoCompactState.saving || autoCompactState.error ||
          supported === false) return;
      var enabled = input.checked;
      // Keep this control mounted while saving so keyboard focus is never
      // dropped to the panel; the settle render restores it via
      // data-acp-focus once enabled again.
      autoCompactState.pending = true; autoCompactState.saving = true; input.disabled = true;
      box.setAttribute("data-acp-auto-compact-selected", enabled ? "true" : "false");
      box.setAttribute("data-acp-auto-compact-decision", enabled ? "opt-in" : "opt-out");
      boundedPlanApproval(function () { return host.setAutoCompactPreference({ kind: agent.kind, modelId: modelId, enabled: enabled }); },
        "Auto-compact preference update timed out")
        .then(function (result) {
          if (!result || !Array.isArray(result.decisions)) throw new Error(result && result.error || "Unavailable");
          autoCompactState.decisions = result.decisions; autoCompactState.error = null;
          // A preference read still in flight when this save completes is
          // stale; its captured serial no longer matches, so it is discarded.
          autoCompactState.loadSerial += 1;
        }).catch(function (error) {
          autoCompactState.error = error && error.message && error.message !== "Unavailable"
            ? error.message : "Could not save the auto-compact preference.";
        })
        .finally(function () {
          autoCompactState.pending = false; autoCompactState.saving = false;
          if (autoCompactState.refreshAfter && !autoCompactState.error) {
            autoCompactState.refreshAfter = false; loadAutoCompactPreferences();
          } else {
            autoCompactState.refreshAfter = false; renderMountedCouncils();
          }
        });
    });
    var copy = el("span"); copy.setAttribute("data-acp-auto-compact-copy", "");
    copy.append(el("strong", "Auto-compact"), el("small", verifiedOccupancyBasis
      ? "Queue /compact at 35% of provider-verified context for the next turn · default on for audited routes"
      : estimateBasis
        ? "Queue /compact from a labelled 40% last-request estimate for the next turn · default on for audited routes"
        : "Queue /compact when an audited route's context measurement passes its high-water · default on for audited routes"));
    var autoState = el("span", supported === false
      ? (availability === "unknown" ? "No evidence" : "Unavailable") : checked ? "On" : "Off");
    autoState.setAttribute("data-acp-auto-compact-state", ""); autoState.setAttribute("aria-hidden", "true");
    label.append(input, copy, autoState);
    box.appendChild(label);
    if (autoCompactState.loaded &&
        (supported === false || (supported === true && explicitDecision === null))) {
      var autoDetail = el("div"); autoDetail.setAttribute("data-acp-auto-compact-detail", "");
      autoDetail.setAttribute("data-acp-auto-compact-status",
        supported === false ? (availability || "unavailable") : "default-on");
      autoDetail.setAttribute("data-acp-auto-compact-basis", autoCompactBasis || "unknown");
      var autoReason = supported === false
        ? capability && typeof capability.reason === "string" && capability.reason
          ? capability.reason : "This agent does not report a context measurement the host can queue from."
        : checked
          ? verifiedOccupancyBasis
            ? "On by default for this audited route; scheduling uses provider-verified context at the 35% high-water."
            : estimateBasis
              ? "On by default for this audited route; scheduling uses a labelled last-request estimate at the 40% high-water."
              : "On by default for this audited route."
          : "Off by default for this audited route.";
      autoDetail.appendChild(el("small", autoReason));
      box.appendChild(autoDetail);
    }
    if (autoCompactState.error) {
      var autoError = el("div"); autoError.setAttribute("data-acp-auto-compact-error", "");
      autoError.appendChild(el("small", autoCompactState.error));
      var retry = el("button", "Retry"); retry.type = "button";
      retry.addEventListener("click", function (event) { event.preventDefault(); loadAutoCompactPreferences(); });
      autoError.appendChild(retry); box.appendChild(autoError);
    }
    return box;
  }
  function text(node, value) { node.textContent = value == null ? "" : String(value); }
  function deepSeekTeamworkKeys(config) {
    if (!config || config.noChoices) return [];
    return [config].concat(config.alternatives || []).filter(function (choice) {
      return choice.modelId && choice.effortId;
    }).map(function (choice) {
      return JSON.stringify(["deepseek", choice.modelId, choice.effortId]);
    });
  }
  function pruneDeepSeekTeamworkChoices(state, config) {
    var previousSize = state.deepSeekTeamworkChoices.size;
    if (!previousSize) return;
    var keys = deepSeekTeamworkKeys(config);
    for (var key of state.deepSeekTeamworkChoices) {
      if (!keys.includes(key)) state.deepSeekTeamworkChoices.delete(key);
    }
    if (state.deepSeekTeamworkChoices.size !== previousSize) state.trustedHostEpoch += 1;
  }
  function savedDeepSeekTeamworkChoices(entry, configs) {
    var config = new Map(configs).get("deepseek");
    if (!config || config.noChoices) return [];
    var keys = deepSeekTeamworkKeys(config);
    if (entry.deepSeekTeamworkChoices !== undefined) {
      if (!Array.isArray(entry.deepSeekTeamworkChoices)) return [];
      return keys.filter(function (key) { return entry.deepSeekTeamworkChoices.includes(key); });
    }
    // Older drafts saved one harness-wide flag. An exact choice can be restored
    // only when that draft had a single complete choice.
    return entry.deepSeekTeamwork === true && !(config.alternatives || []).length ? keys : [];
  }
  function cachedTaskDraft(key) {
    if (typeof key !== "string" || key.length > 256) return null;
    try {
      var entry = readDraftCache()[key];
      var storage = draftStorage(), roleRaw = storage && storage.getItem(ROLE_DRAFT_PREFIX + key), roleEntry = null;
      try { if (typeof roleRaw === "string" && roleRaw.length <= 1048576 && roleRaw) roleEntry = JSON.parse(roleRaw); } catch (_) {}
      if (roleEntry && Number.isFinite(roleEntry.savedAt) && roleEntry.savedAt <= Date.now() &&
          (!entry || !Number.isFinite(entry.savedAt) || Date.now() - entry.savedAt > DRAFT_CACHE_MS ||
            Date.now() < entry.savedAt || roleEntry.savedAt > entry.savedAt)) entry = roleEntry;
      else if (!entry || !Number.isFinite(entry.savedAt) || Date.now() - entry.savedAt > DRAFT_CACHE_MS || Date.now() < entry.savedAt) return null;
      if (!entry || !Number.isFinite(entry.savedAt) || Date.now() < entry.savedAt ||
          !Array.isArray(entry.selected) || !Array.isArray(entry.configs)) return null;
      var selected = entry.selected.filter(function (kind) { return typeof kind === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(kind); }).slice(0, MAX_SAVED_AGENT_KINDS);
      var configs = entry.configs.filter(function (pair) {
        var value = pair && pair[1];
        return Array.isArray(pair) && selected.includes(pair[0]) && validSavedConfig(value);
      });
      return { selected: selected, configs: configs, blockHomeAdoption: entry.blockHomeAdoption === true,
        deepSeekTeamworkChoices: savedDeepSeekTeamworkChoices(entry, configs),
        writePreferences: savedWritePreferences(entry.writePreferences),
        turnPolicy: entry.turnPolicy, councilPreferences: entry.councilPreferences,
        roleParallelCounts: entry.roleParallelCounts,
        councilSelectionScope: entry.councilSelectionScope, taskCouncilPreferences: entry.taskCouncilPreferences,
        projectRoot: typeof entry.projectRoot === "string" && entry.projectRoot.startsWith("/") && entry.projectRoot.length <= 4096 && !/[\0\r\n]/.test(entry.projectRoot) ? entry.projectRoot : null,
        projectScope: savedProjectScopeIn(entry),
        projectRoleSeats: Array.isArray(entry.projectRoleSeats) ? entry.projectRoleSeats.slice(0, 384) : [],
        projectCouncilSignature: typeof entry.projectCouncilSignature === "string" &&
          entry.projectCouncilSignature.length <= 65536 ? entry.projectCouncilSignature : null };
    } catch (_) { return null; }
  }
  function persistTaskDrafts() {
    try {
      var storage = draftStorage();
      if (!storage) return;
      var entries = readDraftCache();
      for (var savedKey of Object.keys(entries)) {
        var saved = entries[savedKey];
        if (savedKey.length > 256 || !saved || !Number.isFinite(saved.savedAt) ||
            Date.now() - saved.savedAt > DRAFT_CACHE_MS || Date.now() < saved.savedAt) delete entries[savedKey];
      }
      for (var pair of taskDrafts.entries()) {
        var key = pair[0], state = pair[1];
        if (key.length > 256) continue;
        if (state.startupRestore) {
          if (!startupSelectionChanged(state)) continue;
          state.startupRestore = null;
        }
        var liveState = state;
        var taskDraft = onePromptDraft(state);
        if (taskDraft) {
          // Save the underlying chat draft while the one-prompt override is open.
          state = Object.assign({}, state, taskDraft.selection, {
            councilSelectionScope: "task", taskCouncilPreferences: null,
          });
        }
        persistAccessPreferences(key, state);
        // Role/model choices persist until changed, independently of the
        // short-lived draft that carries per-turn write consent. Keep one
        // bounded record per task so visiting other chats cannot evict it.
        if (state.turnPolicy && state.councilPreferences) {
          var roleValue = JSON.stringify({ savedAt: Date.now(), blockHomeAdoption: state.blockHomeAdoption === true,
            selected: Array.from(state.selected).slice(0, MAX_SAVED_AGENT_KINDS),
            configs: Array.from(state.configs.entries()).slice(0, MAX_SAVED_AGENT_KINDS),
            turnPolicy: state.turnPolicy, councilPreferences: state.councilPreferences, roleParallelCounts: state.roleParallelCounts,
            councilSelectionScope: state.councilSelectionScope, taskCouncilPreferences: state.taskCouncilPreferences,
            projectRoot: state.projectRoot, projectScope: state.projectRoot ? undefined : state.savedProjectScope || undefined,
            projectRoleSeats: state.projectRoleSeats, deepSeekTeamworkChoices: Array.from(state.deepSeekTeamworkChoices),
            projectCouncilSignature: state.projectCouncilSignature, writePreferences: [] });
          var roleSaveFailed = false;
          try {
            if (roleValue.length > MAX_SAVED_ROLE_CHARS) throw new Error("role choices are too large");
            var roleKey = ROLE_DRAFT_PREFIX + key;
            storage.setItem(roleKey, roleValue);
          } catch (_) { roleSaveFailed = true; }
          if (liveState.rolePersistenceError !== roleSaveFailed) {
            liveState.rolePersistenceError = roleSaveFailed;
            (function (taskKey) { Promise.resolve().then(function () { render(taskKey); }); })(key);
          }
        }
        if (!state.selected.size && !state.blockHomeAdoption && !(state.turnPolicy && state.councilPreferences)) {
          delete entries[key]; continue;
        }
        entries[key] = { savedAt: Date.now(), selected: Array.from(state.selected).slice(0, MAX_SAVED_AGENT_KINDS),
          blockHomeAdoption: state.blockHomeAdoption === true,
          configs: Array.from(state.configs.entries()).slice(0, MAX_SAVED_AGENT_KINDS),
          turnPolicy: state.turnPolicy, councilPreferences: state.councilPreferences,
          roleParallelCounts: state.roleParallelCounts,
          councilSelectionScope: state.councilSelectionScope, taskCouncilPreferences: state.taskCouncilPreferences,
          projectRoot: state.projectRoot, projectScope: state.projectRoot ? undefined : state.savedProjectScope || undefined,
          projectRoleSeats: state.projectRoleSeats, deepSeekTeamworkChoices: Array.from(state.deepSeekTeamworkChoices),
          writePreferences: savedWritePreferences(Array.from(state.writePreferences || [])),
          projectCouncilSignature: state.projectCouncilSignature };
      }
      var recent = Object.keys(entries).sort(function (a, b) { return entries[b].savedAt - entries[a].savedAt; });
      for (var oldKey of recent.slice(MAX_INACTIVE_TASK_DRAFTS)) delete entries[oldKey];
      var value = JSON.stringify(entries);
      if (value.length <= 1048576) storage.setItem(DRAFT_CACHE_KEY, value);
    } catch (_) { /* Draft persistence must never block a prompt. */ }
  }
  function fastModeRow(input) {
    var row = el("label"), copy = el("span"), status = el("span", input.checked ? "On" : "Off");
    row.setAttribute("data-acp-fast-mode", "");
    row.setAttribute("data-acp-fast-selected", input.checked ? "true" : "false");
    copy.setAttribute("data-acp-fast-copy", "");
    copy.append(el("strong", "Fast mode"), el("small", "1.5× speed with higher usage"));
    status.setAttribute("data-acp-fast-state", "");
    status.setAttribute("aria-hidden", "true");
    row.append(input, copy, status);
    return row;
  }

  function councilDraftSignature(state) {
    function choice(config) {
      return [config.providerId, config.modelId, config.effortId, config.targetMode, config.fastMode === true,
        (config.alternatives || []).map(choice)];
    }
    return JSON.stringify([state.projectRoot, Array.from(state.selected).sort(),
      Array.from(state.configs).map(function (pair) { return [pair[0], choice(pair[1])]; })
        .sort(function (a, b) { return a[0].localeCompare(b[0]); })]);
  }
  function signal() {
    if (!acpIsEnabled()) {
      try { document.dispatchEvent(new Event("codex-acp-draft-change")); } catch (err) {}
      return;
    }
    for (var state of taskDrafts.values()) {
      if (state.startupRestore && startupSelectionChanged(state)) state.startupRestore = null;
      normalizeCouncilPreferences(state, catalog(state).rows);
      if ((state.loadingCouncil || state.councilStartupPending) && state.councilLoadDraft !== councilDraftSignature(state)) {
        state.councilLoadInvalidated = true;
        state.councilStartupPending = false;
      }
    }
    persistTaskDrafts();
    restoreStartupSelections();
    scheduleInventoryRefresh();
    try { document.dispatchEvent(new Event("codex-acp-draft-change")); } catch (err) {} }
  function el(tag, content) {
    var node = document.createElement(tag);
    if (content != null) text(node, content);
    return node;
  }
  function explainCouncilControl(node, description, control) {
    var tooltip = el("span", description), id = tooltipPrefix + (++tooltipSerial);
    tooltip.setAttribute("role", "tooltip"); tooltip.setAttribute("id", id);
    node.setAttribute("data-acp-tooltip", ""); node.setAttribute("aria-describedby", id);
    if (control) control.setAttribute("aria-describedby", id);
    if (!control) node.setAttribute("tabindex", "0");
    node.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        node.setAttribute("data-acp-tooltip-dismissed", "true");
        node.removeAttribute("data-acp-tooltip-open");
        if (activeCouncilTooltip && activeCouncilTooltip.owner === node) hideCouncilTooltip();
      }
    });
    for (var event of ["focusin", "mouseenter"]) node.addEventListener(event, function () {
      node.setAttribute("data-acp-tooltip-dismissed", "false");
    });
    if (typeof tooltip.showPopover === "function") {
      // Escape scroll/transform clipping without changing the upstream DOM.
      tooltip.setAttribute("popover", "manual");
      function keyboardFocus() { return node.matches(":focus-visible") || !!node.querySelector(":focus-visible"); }
      function show() {
        if (!node.isConnected || node.getAttribute("data-acp-tooltip-dismissed") === "true") return;
        if (activeCouncilTooltip && activeCouncilTooltip.tooltip !== tooltip) hideCouncilTooltip();
        var view = node.ownerDocument.defaultView;
        tooltip.style.left = "0px"; tooltip.style.top = "0px"; tooltip.style.width = "352px";
        tooltip.style.maxWidth = "none"; tooltip.style.maxHeight = "none";
        if (!tooltip.matches(":popover-open")) tooltip.showPopover();
        activeCouncilTooltip = { owner: node, tooltip: tooltip, keyboardFocus: keyboardFocus, reposition: show };
        var bounds = tooltip.getBoundingClientRect(), scale = bounds.width / tooltip.offsetWidth || 1;
        tooltip.style.width = Math.max(1, Math.min(352, (view.innerWidth - 16) / scale)) + "px";
        tooltip.style.maxHeight = Math.max(1, (view.innerHeight - 16) / scale) + "px";
        bounds = tooltip.getBoundingClientRect();
        var anchor = (control || node).getBoundingClientRect();
        var left = Math.max(8, Math.min(anchor.left, view.innerWidth - bounds.width - 8));
        var top = anchor.bottom + 6;
        if (top + bounds.height > view.innerHeight - 8) top = anchor.top - bounds.height - 6;
        top = Math.max(8, Math.min(top, view.innerHeight - bounds.height - 8));
        tooltip.style.left = left / scale + "px"; tooltip.style.top = top / scale + "px";
      }
      node.addEventListener("mouseenter", show);
      if (node.getAttribute("data-acp-council-hint") !== null || node.getAttribute("data-acp-member-info") !== null) node.addEventListener("click", function () {
        node.setAttribute("data-acp-tooltip-dismissed", "false"); show();
      });
      node.addEventListener("mouseleave", function () { if (!keyboardFocus()) hideCouncilTooltip(); });
      node.addEventListener("focusin", function () { if (keyboardFocus()) show(); });
      node.addEventListener("focusout", function (event) {
        if (!node.contains(event.relatedTarget) && !node.matches(":hover")) hideCouncilTooltip();
      });
    } else if (node.getAttribute("data-acp-council-hint") !== null || node.getAttribute("data-acp-member-info") !== null) {
      node.addEventListener("click", function () {
        if (node.getAttribute("data-acp-tooltip-open") === "true") node.removeAttribute("data-acp-tooltip-open");
        else { node.setAttribute("data-acp-tooltip-dismissed", "false"); node.setAttribute("data-acp-tooltip-open", "true"); }
      });
      node.addEventListener("focusout", function (event) {
        if (!node.contains(event.relatedTarget)) node.removeAttribute("data-acp-tooltip-open");
      });
    }
    node.appendChild(tooltip); return node;
  }
  var disclosureBodySerial = 0;
  function createHelpButton(label, description, focusId, ariaLabel) {
    var hint = el("button", "How it works");
    hint.type = "button";
    hint.setAttribute("aria-label", ariaLabel || ("How " + label + " works"));
    if (focusId) hint.setAttribute("data-acp-focus", focusId);
    hint.setAttribute("data-acp-council-hint", "");
    return explainCouncilControl(hint, description);
  }
  // App-wide availability: one visible switch in every scope (composer
  // row, header dialog, workbench copy all mount the same picker). It
  // uses the host's unscoped setAcpEnabled form, which sets the
  // process-wide ceiling without touching per-chat intents, grants, or
  // the draft setup action's draftOnly warm semantics.
  var APP_WIDE_ACP_HELP = "Turning this on makes ACP available by default. Chats you turned off stay off. Turning it off disables ACP and Autopilot across the app, and you can then enable ACP in individual chats. Saved council choices are kept. Access for a new prompt is granted on Send.";
  function createGlobalSwitch(host, originKey, consolidatedHelp) {
    var enabled = acpAppWideIsEnabled();
    var control = el("span");
    control.setAttribute("data-acp-global-control", "");
    var button = el("button", enabled ? "App-wide ACP · Turn off" : "App-wide ACP · Turn on");
    button.type = "button";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", enabled ? "true" : "false");
    button.setAttribute("aria-label", enabled ? "Turn off ACP app-wide" : "Turn on ACP app-wide");
    button.setAttribute("data-acp-global-switch", "");
    button.disabled = !host || typeof host.setAcpEnabled !== "function" || host.acpStartupPending === true;
    button.addEventListener("click", function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      if (event && event.preventDefault) event.preventDefault();
      changeAcpGlobal(!acpAppWideIsEnabled(), originKey);
    });
    control.appendChild(button);
    if (!consolidatedHelp) control.appendChild(createHelpButton("App-wide ACP", APP_WIDE_ACP_HELP, "global-switch-help"));
    return control;
  }
  function appendHelpRow(parent, label, description, focusId, ariaLabel) {
    var row = el("div");
    row.setAttribute("data-acp-help-row", "");
    row.appendChild(createHelpButton(label, description, focusId, ariaLabel));
    parent.appendChild(row);
    return row;
  }
  function createCollapsibleSection(options) {
    var expanded = options.expanded === true;
    var section = el("section");
    section.setAttribute("data-acp-disclosure-section", "");
    if (options.sectionAttr) section.setAttribute(options.sectionAttr, options.sectionVal == null ? "" : options.sectionVal);
    if (options.ariaLabel) section.setAttribute("aria-label", options.ariaLabel);
    section.setAttribute("data-acp-expanded", String(expanded));
    var header = el("div");
    header.setAttribute("data-acp-disclosure-header", "");
    if (options.headerAttr) header.setAttribute(options.headerAttr, "");
    var summary = el("div");
    summary.setAttribute("data-acp-disclosure-summary", "");
    if (options.summaryAttr) summary.setAttribute(options.summaryAttr, "");
    summary.appendChild(el("h3", options.title));
    if (options.countText) {
      var countSpan = el("span", options.countText);
      countSpan.setAttribute("data-acp-disclosure-count", "");
      if (options.countAttr) countSpan.setAttribute(options.countAttr, "");
      if (options.countState) countSpan.setAttribute("data-acp-count-state", options.countState);
      summary.appendChild(countSpan);
    }
    if (Array.isArray(options.badges)) options.badges.forEach(function (badge) { if (badge) summary.appendChild(badge); });
    if (options.help) summary.appendChild(createHelpButton(options.title, options.help.text, options.help.focusId, options.help.ariaLabel));
    header.appendChild(summary);
    var bodyId = pickerDisclosureId("codex-acp-disclosure", ++disclosureBodySerial);
    var toggle = el("button", expanded ? "Collapse" : "Expand");
    toggle.type = "button";
    toggle.setAttribute("data-acp-disclosure-toggle", "");
    if (options.toggleAttr) toggle.setAttribute(options.toggleAttr, options.toggleVal == null ? "" : options.toggleVal);
    if (options.toggleFocusId) toggle.setAttribute("data-acp-focus", options.toggleFocusId);
    toggle.setAttribute("aria-label", (expanded ? "Collapse " : "Expand ") + (options.toggleLabel || options.title));
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.setAttribute("aria-controls", bodyId);
    toggle.addEventListener("click", function () { options.onToggle(toggle.getAttribute("aria-expanded") !== "true"); });
    header.appendChild(toggle);
    section.appendChild(header);
    var body = options.bodyNode || el("div");
    body.id = bodyId;
    body.hidden = !expanded;
    body.setAttribute("data-acp-disclosure-body", "");
    if (options.bodyAttr) body.setAttribute(options.bodyAttr, options.bodyVal == null ? "" : options.bodyVal);
    section.appendChild(body);
    return { section: section, header: header, summary: summary, toggle: toggle, body: body,
      expandInPlace: function () {
        section.setAttribute("data-acp-expanded", "true");
        toggle.setAttribute("aria-expanded", "true");
        toggle.setAttribute("aria-label", "Collapse " + (options.toggleLabel || options.title));
        toggle.textContent = "Collapse";
        body.hidden = false;
      }
    };
  }
  // Topic buttons shared by council Help and Antigravity Auth help.
  function createHelpTopicNav(labelText, ariaLabel, focusPrefix, onOpen) {
    var nav = el("nav");
    nav.setAttribute("data-acp-help-jump-rail", "");
    nav.setAttribute("aria-label", ariaLabel);
    var navLabel = el("span", labelText);
    navLabel.setAttribute("data-acp-help-jump-label", "");
    var navList = el("div");
    navList.setAttribute("data-acp-help-jump-list", "");
    nav.append(navLabel, navList);
    var topics = [];
    function select(id) {
      topics.forEach(function (topic) {
        var selected = topic.id === id ? "true" : "false";
        topic.jump.setAttribute("aria-current", selected);
        topic.section.setAttribute("data-acp-help-selected", selected);
      });
    }
    function open(topic) {
      onOpen(topic.id);
      select(topic.id);
      scrollToJumpTarget(helpScroller(topic.section), topic.section);
      // The jump buttons scroll away with Help, so Tab continues from the topic.
      topic.heading.focus({ preventScroll: true });
    }
    function add(id, title, section, heading) {
      section.setAttribute("data-acp-help-topic", id);
      var jump = el("button", title);
      jump.type = "button";
      jump.setAttribute("data-acp-help-jump", id);
      jump.setAttribute("data-acp-focus", focusPrefix + "-jump-" + id);
      var topic = { id: id, title: title, jump: jump, section: section, heading: heading };
      jump.addEventListener("click", function () { open(topic); });
      navList.appendChild(jump);
      topics.push(topic);
    }
    function addSection(id, title) {
      var section = el("section");
      var heading = el("h4", title);
      heading.setAttribute("tabindex", "-1");
      heading.setAttribute("data-acp-focus", focusPrefix + "-topic-" + id);
      section.appendChild(heading);
      add(id, title, section, heading);
      return section;
    }
    return { nav: nav, topics: topics, select: select, open: open, add: add, addSection: addSection };
  }
  function createAgyAuthHelp(state) {
    var help = el("details");
    help.setAttribute("data-acp-agy-auth-help", "");
    help.open = state.agyAuthHelpOpen === true;
    help.addEventListener("toggle", function () { state.agyAuthHelpOpen = help.open; });
    var helpSummary = el("summary", "Auth help");
    helpSummary.setAttribute("data-acp-focus", "agy:auth-help");
    help.appendChild(helpSummary);
    var content = el("div");
    content.setAttribute("data-acp-agy-auth-content", "");
    content.appendChild(el("p", "Run the command for your access mode in a terminal and follow the sign-in prompts. Then check eligibility or refresh models."));

    var topicNav = createHelpTopicNav("Auth help topics", "Antigravity Auth help topics navigation", "agy:auth-help",
      function (id) { state.activeAgyAuthTopic = id; });
    content.appendChild(topicNav.nav);

    function appendCommandTopic(id, label, command, focusId) {
      var section = topicNav.addSection(id, label);
      appendCommandRow(section, label, command, focusId);
      content.appendChild(section);
    }
    function appendCommand(parent, label, command, focusId) {
      var line = el("div");
      line.appendChild(el("div", label));
      appendCommandRow(line, label, command, focusId);
      parent.appendChild(line);
    }
    function appendCommandRow(parent, label, command, focusId) {
      var commandRow = el("div");
      commandRow.setAttribute("data-acp-council-setup-command", "");
      commandRow.appendChild(el("code", command));
      commandRow.appendChild(createHelpCopyButton(command, "⧉", focusId, "Copy command for " + label));
      parent.appendChild(commandRow);
    }
    var connectCommand = "/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp agy-connect";
    appendCommandTopic("sandbox", "Sandbox profile terminal sign-in", connectCommand + " --terminal-login", "agy:copy-sandbox-login");
    appendCommandTopic("trusted-cli", "Trusted full host CLI terminal sign-in", connectCommand + " --terminal-login --trusted-host", "agy:copy-trusted-cli-login");
    appendCommandTopic("cli", "Normal CLI sign-in for model listing", "agy acp --login", "agy:copy-cli-login");
    appendCommandTopic("trusted-server", "Standalone ACP server on Trusted full host", connectCommand + " --trusted-host", "agy:copy-trusted-login");

    var how = el("details");
    how.open = state.agyAuthExplanationOpen === true;
    how.addEventListener("toggle", function () { state.agyAuthExplanationOpen = how.open; });
    var howSummary = el("summary", "How it works");
    howSummary.setAttribute("data-acp-focus", "agy:auth-explanation");
    how.appendChild(howSummary);
    var explanation = el("div");
    explanation.setAttribute("data-acp-agy-auth-content", "");
    explanation.appendChild(el("p", "Desktop sends tasks to Google’s official Antigravity runtime over ACP. That runtime uses your Antigravity account for model requests."));
    explanation.appendChild(el("p", "Sandboxed runs mount one dedicated Antigravity profile with write access so the official runtime can refresh its own login. Desktop leaves your regular CLI credential store alone and keeps each child’s conversations and logs separate."));
    explanation.appendChild(el("p", "Terminal sign-in runs Google’s official CLI as your desktop account and stores the login in the selected Sandboxed or Trusted full host profile."));
    explanation.appendChild(el("p", "Refresh models runs agy models with your normal CLI profile when the CLI is available. Standalone server model discovery uses the sandbox profile."));
    var terms = el("a", "Google Antigravity Terms of Service");
    terms.setAttribute("href", "https://antigravity.google/terms/");
    terms.setAttribute("target", "_blank");
    terms.setAttribute("rel", "noopener noreferrer");
    explanation.appendChild(terms);
    how.appendChild(explanation);
    content.appendChild(how);
    // A jump focuses the disclosure's own summary and leaves it open or closed.
    topicNav.add("how", "How it works", how, howSummary);
    var contributors = el("details");
    contributors.setAttribute("data-acp-agy-contributors", "");
    contributors.open = state.agyAuthContributorsOpen === true;
    contributors.addEventListener("toggle", function () { state.agyAuthContributorsOpen = contributors.open; });
    var contributorsSummary = el("summary", "Contributors");
    contributorsSummary.setAttribute("data-acp-focus", "agy:auth-contributors");
    var contributorCommands = el("div");
    contributorCommands.setAttribute("data-acp-agy-auth-content", "");
    appendCommand(contributorCommands, "Sandboxed Antigravity from the Desktop source checkout",
      "node scripts/acp/agy-owner-connect.mjs --terminal-login", "agy:copy-source-login");
    contributors.append(contributorsSummary, contributorCommands);
    content.appendChild(contributors);
    topicNav.add("contributors", "Contributors", contributors, contributorsSummary);
    topicNav.select(state.activeAgyAuthTopic || "sandbox");
    help.appendChild(content);
    return help;
  }
  function createHelpCopyButton(text, label, focusId, ariaLabel) {
    var feedback = el("span");
    feedback.setAttribute("data-acp-help-copy-feedback", "");
    var status = el("output");
    status.setAttribute("role", "status");
    var copy = el("button", label);
    copy.type = "button";
    if (ariaLabel) {
      copy.setAttribute("aria-label", ariaLabel);
      copy.title = ariaLabel;
    }
    copy.setAttribute("data-acp-focus", focusId);
    copy.addEventListener("click", function () {
      writeClipboardText(text, function (ok) {
        status.textContent = ok ? "Copied to clipboard." : "Copy failed. Select the text to copy it.";
      });
    });
    feedback.append(copy, status);
    return feedback;
  }

  function createCouncilCommandHelp(state) {
    var content = el("div");
    content.setAttribute("data-acp-council-command-help", "");
    var firstTime = el("section");
    firstTime.setAttribute("data-acp-help-first-time", "");
    firstTime.appendChild(el("h4", "First-time setup"));
    var steps = el("ol");
    steps.setAttribute("data-acp-help-steps", "");
    FIRST_TIME_SETUP_STEPS.forEach(function (entry, index) {
      var step = el("li");
      step.append(el("strong", entry[0]), el("p", entry[1]));
      var links = el("div");
      links.setAttribute("data-acp-help-jump-list", "");
      entry[2].forEach(function (title, linkIndex) {
        var link = el("button", title);
        link.type = "button";
        link.setAttribute("data-acp-help-step-jump", "");
        link.setAttribute("data-acp-focus", "council-help-step-" + index + "-" + linkIndex);
        link.setAttribute("aria-label", "Go to " + title);
        link.addEventListener("click", function () {
          topicNav.open(topicNav.topics.find(function (topic) { return topic.title === title; }));
        });
        links.appendChild(link);
      });
      step.appendChild(links);
      steps.appendChild(step);
    });
    firstTime.appendChild(steps);
    content.appendChild(firstTime);
    var topicNav = createHelpTopicNav("Help topics", "Help topics navigation", "council-help",
      function (id) { state.activeHelpTopic = id; });
    content.appendChild(topicNav.nav);
    function addTopic(id, title) {
      var section = topicNav.addSection(id, title);
      content.appendChild(section);
      return section;
    }
    function addCopyRow(section, tagName, value, label, focusId, ariaLabel) {
      var row = el("div");
      row.setAttribute("data-acp-council-setup-command", "");
      row.append(el(tagName, value), createHelpCopyButton(value, label, focusId, ariaLabel));
      section.appendChild(row);
    }

    var setup = addTopic("setup", "Set up ACP agents");
    setup.appendChild(el("p", "New to ACP agents? Start with the packaged install guide. It lists the supported tools and how to install them."));
    addCopyRow(setup, "code", ACP_INSTALL_GUIDE_PATH, "Copy guide path", "council-help-copy-setup-guide", "Copy guide path for first-time setup");
    setup.appendChild(el("p", "Send this message to your agent to install missing ACP tools and check that they start."));
    addCopyRow(setup, "p", ACP_SETUP_PROMPT, "Copy setup request", "council-help-copy-setup");

    var update = addTopic("update", "Update ACP agents");
    update.setAttribute("data-acp-update-help", "");
    update.appendChild(el("p", "Check the packaged install guide for the CLI and adapter versions tested with this build."));
    addCopyRow(update, "code", ACP_INSTALL_GUIDE_PATH, "Copy guide path", "council-help-copy-guide");
    update.appendChild(el("p", "Send this message to your agent to update the ACP tools already installed on this system."));
    addCopyRow(update, "p", ACP_UPDATE_PROMPT, "Copy update request", "council-help-copy-update");

    content.appendChild(el("p", "Run these commands from the project folder in a terminal."));
    COUNCIL_COMMAND_HELP.forEach(function (entry, index) {
      var section = addTopic("command-" + index, entry[0]);
      section.appendChild(el("p", entry[2]));
      addCopyRow(section, "code", entry[1], "Copy command", "council-help-copy-" + index,
        "Copy command for " + entry[0].toLowerCase());
    });

    var files = addTopic("council-files", "Council files");
    files.appendChild(el("p", "These files live in .codex-council/ in the project folder. " +
      "They steer which agents, models and instructions the council uses; they never install tools or grant access. " +
      "The copy paths below match a flat council. Organized councils keep settings in config/, role briefs in roles/, and the install guide in setup/."));
    function addFileRow(file, description, focusSuffix) {
      files.appendChild(el("p", description));
      addCopyRow(files, "code", file, "Copy path", "council-help-copy-file-" + focusSuffix,
        "Copy path for " + file);
    }
    addFileRow(".codex-council/config/config.jsonc",
      "Choose each role's agents, models and reasoning effort.", "config");
    addFileRow(".codex-council/config/role-policy.jsonc",
      "Set quorum, width, parallel agents and automatic Workhorse write selection for this project.", "role-policy");
    addFileRow(".codex-council/config.jsonc.example",
      "config.jsonc.example is the starter configuration kept for reference. " +
      "\u201cRefresh the ACP install guide\u201d restores it when it is missing.", "example");
    addFileRow(".codex-council/agents.json",
      "agents.json enables agents for this project: enabled, disabled or paused. \u201cDetect installed agents\u201d " +
      "fills entries you have not set and preserves saved choices; \u201cSet up ACP agents\u201d installs missing tools " +
      "from the install guide.", "agents");
    addFileRow(".codex-council/model-catalog.jsonc",
      "model-catalog.jsonc is the generated snapshot of model IDs and reasoning options for the agents enabled in " +
      "agents.json, and it stays gitignored. \u201cRefresh the model catalog\u201d replaces it; " +
      "\u201cValidate seats against the catalog\u201d compares your seats to it.", "catalog");
    addFileRow(".codex-council/orchestrator.md",
      "orchestrator.md, the role briefs (investigator, planner, architect, workhorse, critic, code-reviewer), " +
      "principles.md and references/ are the instructions each council seat follows; edit them freely. " +
      "\u201cRefresh council role briefs\u201d updates unchanged copies, keeps project edits and reports conflicts.", "briefs");
    addFileRow(".codex-council/ACP-INSTALL.md",
      "ACP-INSTALL.md is the install guide for supported ACP tools and their tested versions. " +
      "\u201cRefresh the ACP install guide\u201d replaces it with the copy shipped by this build.", "install");
    addFileRow(".codex-council/.brief-baselines.json",
      ".brief-baselines.json records the shipped brief versions so \u201cRefresh council role briefs\u201d can tell " +
      "project edits from untouched files. The refresh tools maintain it.", "baselines");
    files.appendChild(el("p", "Initialization also writes README.md, local.jsonc.example and a .gitignore that keeps " +
      "local.jsonc and the model catalog out of version control. Put personal overrides in local.jsonc."));

    topicNav.select(state.activeHelpTopic || "setup");
    return content;
  }
  // Classic scrolls its details element, New its section list, and the
  // Workbench copy its host pane. Never scroll anything further out.
  function helpScroller(node) {
    var mount = node.closest?.("[data-codex-acp-turn-picker]");
    var limit = mount && mount.parentElement;
    for (var parent = node.parentElement; parent; parent = parent.parentElement) {
      var overflow = globalThis.getComputedStyle?.(parent)?.overflowY;
      if ((overflow === "auto" || overflow === "scroll") && parent.scrollHeight > parent.clientHeight) return parent;
      if (parent === limit) return null;
    }
    return null;
  }
  function scrollToJumpTarget(scrollBody, targetNode) {
    if (!targetNode?.getBoundingClientRect || !scrollBody?.getBoundingClientRect) return;
    var viewportTop = scrollBody.getBoundingClientRect().top;
    var sectionGap = Number.parseFloat(globalThis.getComputedStyle?.(scrollBody)?.scrollPaddingBlockStart) || 12;
    // Client rectangles include CSS zoom, but scroll offsets and padding do not.
    var zoom = scrollBody.currentCSSZoom || 1;
    var offset = (targetNode.getBoundingClientRect().top - viewportTop) / zoom - (scrollBody.clientTop || 0) - sectionGap;
    // A fractional pixel can remain after the browser quantizes scrollTop.
    if (Math.abs(offset) >= 1) scrollBody.scrollTop += offset;
  }
  function createEligibilityErrors(errors) {
    if (!errors.length) return el("p", "No eligibility errors.");
    var content = el("ul");
    content.setAttribute("data-acp-eligibility-error-list", "");
    var guideSuffix = " See ACP-INSTALL.md (" + ACP_INSTALL_GUIDE_PATH + ") for install and version requirements.";
    errors.forEach(function (error) {
      var row = el("li");
      row.setAttribute("data-acp-severity", "error");
      row.appendChild(el("h4", "Error · " + error.label));
      var message = String(error.message);
      var labelPrefix = error.label + ": ";
      if (message.startsWith(labelPrefix)) message = message.slice(labelPrefix.length);
      if (message.endsWith(guideSuffix)) message = message.slice(0, -guideSuffix.length);
      row.appendChild(el("p", message));
      content.appendChild(row);
    });
    return content;
  }
  function validPlanApprovalRevision(value) {
    return typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
  }
  function boundedPlanApproval(operation, message, timeoutMs) {
    var timer;
    return Promise.race([Promise.resolve().then(operation), new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error(message || "Automatic approval check timed out")); }, timeoutMs || 10000);
    })]).finally(function () { clearTimeout(timer); });
  }
  function newPlanApprovalOperation() {
    if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== "function")
      throw new Error("Secure operation identity is unavailable");
    var bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, function (value) { return value.toString(16).padStart(2, "0"); }).join("");
  }
  function beginApprovalOperation(control) {
    control.pendingOperations = (control.pendingOperations || 0) + 1; control.pending = true;
  }
  function endApprovalOperation(control) {
    control.pendingOperations = Math.max(0, (control.pendingOperations || 1) - 1);
    control.pending = control.pendingOperations > 0;
  }
  async function approvalRevision(host, taskId, control) {
    if (validPlanApprovalRevision(control.revision)) return control.revision;
    if (!host || typeof host.readPlanAutoApproval !== "function") throw new Error("Automatic approval status is unavailable");
    var read = await boundedPlanApproval(function () { return host.readPlanAutoApproval({ conversationId: taskId }); });
    if (!read || read.available !== true || !validPlanApprovalRevision(read.revision))
      throw new Error("Automatic approval status is unavailable");
    return read.revision;
  }
  function stateFor(key) {
    var store = typeof key === "string" ? taskDrafts : drafts;
    var state = store.get(key);
    var created = !state;
    if (!state) {
      state = { selected: new Set(), configs: new Map(), councilResetEpoch: 0,
        trustedHostChoices: new Map(), toolNetworkDisabled: new Map(), deepSeekTeamworkChoices: new Set(), trustedHostEpoch: 0, assignedFolders: new Map(), outputFolders: new Map(),
        nodes: new Set(), composerNodes: new Set(), openByNode: new WeakMap(), workspaceDetails: new Map(), note: "", noteTone: "neutral", grant: null, grantedAccessSignature: null, autoApproval: { enabled: false, epoch: 0, pending: false, loadPromise: null }, autopilot: { enabled: false, allowAll: false, includeUnstarted: false, choices: [], revision: null, pending: false, loaded: false, error: null }, refreshing: false, loadingCouncil: false, projectRoot: null, projectCouncilSignature: null, loadingModels: new Set(), autoModelRefreshAttempted: new Set(), openCodeProviderChecks: new Map(), loadingAuth: new Set(), loadingAuthSettings: new Set(), expandedAgents: new Set(), roleRosterOpen: false, autopilotChoicesOpen: false, currentAccessDetailsOpen: false, agentRosterOpen: true, activeLedgerSection: null, inFlight: 0, pendingDetach: 0, armedAt: 0, lastObservedPriorGrant: null };
      if (typeof key === "string" && !state.lastObservedPriorGrant) {
        try {
          var priorStorage = draftStorage();
          if (priorStorage) {
            var savedPrior = priorStorage.getItem(PRIOR_GRANT_PREFIX + key);
            if (savedPrior) state.lastObservedPriorGrant = JSON.parse(savedPrior);
          }
        } catch (_) {}
      }
      var cached = cachedTaskDraft(key);
      var accessPreferences = savedAccessPreferences(key);
      if (accessPreferences && (!cached || (cached.projectRoot === accessPreferences.projectRoot &&
          cached.projectScope === accessPreferences.projectScope))) {
        state.projectRoot = accessPreferences.projectRoot;
        state.savedProjectScope = accessPreferences.projectScope;
        state.writerTargets = new Map(accessPreferences.writerTargets);
        state.trustedHostChoices = new Map(accessPreferences.trustedHostChoices);
        state.assignedFolders = new Map(accessPreferences.assignedFolders || []);
        state.outputFolders = new Map(accessPreferences.outputFolders || []);
      }
      if (cached) { state.selected = new Set(cached.selected); state.configs = new Map(cached.configs);
        state.deepSeekTeamworkChoices = new Set(cached.deepSeekTeamworkChoices);
        state.blockHomeAdoption = cached.blockHomeAdoption;
        state.projectRoot = cached.projectRoot;
        state.savedProjectScope = cached.projectScope;
        state.writePreferences = new Map(cached.writePreferences);
        state.projectWriteOverrides = new Set(cached.writePreferences.map(function (pair) { return pair[0]; }));
        if (cached.turnPolicy && cached.councilPreferences) {
          state.projectRoot = cached.projectRoot;
          setProjectRoleDefaults(state, { turnPolicy: cached.turnPolicy });
          state.projectRoleSeats = cached.projectRoleSeats.filter(function (seat) { return seat && COUNCIL_ROLES.some(function (role) { return role[0] === seat.role; }); });
          var savedPreferences = cached.councilPreferences;
          if (state.turnPolicy && validSavedTurnPreferences(savedPreferences) && savedPreferences.revision === state.turnPolicy.revision &&
              COUNCIL_ROLES.every(function (role) {
                var count = savedPreferences.parallelAgents && savedPreferences.parallelAgents[role[0]];
                return Number.isSafeInteger(count) && count >= 0 && count <= state.turnPolicy.roles[role[0]].parallelAgents;
              })) {
            state.councilPreferences = savedPreferences;
            if (cached.roleParallelCounts && typeof cached.roleParallelCounts === 'object' && !Array.isArray(cached.roleParallelCounts)) {
              state.roleParallelCounts = Object.fromEntries(COUNCIL_ROLES.filter(function (role) {
                var count = cached.roleParallelCounts[role[0]];
                return Number.isSafeInteger(count) && count > 0 && count <= state.turnPolicy.roles[role[0]].parallelAgents;
              }).map(function (role) { return [role[0], cached.roleParallelCounts[role[0]]]; }));
            }
            if (cached.councilSelectionScope === "turn" && validSavedTurnPreferences(cached.taskCouncilPreferences) &&
                cached.taskCouncilPreferences.revision === savedPreferences.revision && COUNCIL_ROLES.every(function (role) {
                  return cached.taskCouncilPreferences.parallelAgents[role[0]] <= state.turnPolicy.roles[role[0]].parallelAgents;
                })) {
              // Legacy role caches could record "turn" without the one-prompt
              // draft. The saved task council is the durable chat selection;
              // the turn field was only a transient override. Restore the task
              // record before normalizing the scope so the override does not
              // silently become the next chat council.
              var taskPreferences = cached.taskCouncilPreferences;
              state.councilPreferences = JSON.parse(JSON.stringify(taskPreferences));
              state.roleParallelCounts = Object.fromEntries(COUNCIL_ROLES.filter(function (role) {
                var count = taskPreferences.parallelAgents[role[0]];
                return Number.isSafeInteger(count) && count > 0;
              }).map(function (role) { return [role[0], taskPreferences.parallelAgents[role[0]]]; }));
              state.councilSelectionScope = "task";
              state.taskCouncilPreferences = null;
            }
          }
          else {
            state.turnPolicy = null; state.councilPreferences = null;
    state.councilSelectionScope = "task"; state.taskCouncilPreferences = null;
            if ((state.projectRoot || state.savedProjectScope) && !savedPreferencesAreUnassigned(savedPreferences) &&
                (state.selected.size || !savedPreferencesHaveNoMainRoles(savedPreferences))) {
              state.presetSettingsError = "Saved role settings are invalid; load project council again or Reset";
              state.note = state.presetSettingsError; state.noteTone = "error";
            }
          }
        }
        state.projectCouncilSignature = cached.projectCouncilSignature;
        if (accessPreferences) dropWithheldFolderConsent(state, accessPreferences.withheldFolders, accessPreferences.withheldOutputs);
        if (startupRestoreWindow) holdStartupSelection(state, null); }
      else if (accessPreferences) dropWithheldFolderConsent(state, accessPreferences.withheldFolders, accessPreferences.withheldOutputs);
    }
    if (store === taskDrafts && store.has(key)) store.delete(key);
    store.set(key, state);
    if (created && typeof key === "string" && acpIsEnabled(key)) loadTaskApproval(key, state);
    if (created && typeof key === "string" && acpIsEnabled(key)) loadTaskAutopilot(key, state);
    if (store === taskDrafts) pruneTaskDrafts();
    return state;
  }
  function loadTaskApproval(key, state) {
    if (typeof key !== "string" || !acpIsEnabled(key) || state.autoApproval.loadPromise) return;
    var control = state.autoApproval, host = bridge();
    if (host && typeof host.readPlanAutoApproval === "function") {
      control.pending = true;
      control.loadPromise = boundedPlanApproval(function () { return host.readPlanAutoApproval({ conversationId: key }); })
        .then(function (result) {
          if (state.autoApproval !== control) return;
          var confirmed = !!result && result.available === true && typeof result.enabled === "boolean" && validPlanApprovalRevision(result.revision);
          control.enabled = confirmed && result.enabled === true;
          control.revision = confirmed ? result.revision : null;
          control.revocationUnconfirmed = !confirmed;
          control.readUnconfirmed = !confirmed;
          if (control.enabled) { control.persistedTaskId = key; control.nextSendNotice = "unknown"; }
        }).catch(function () { control.enabled = false; control.revocationUnconfirmed = true; control.readUnconfirmed = true; }).finally(function () {
          control.pending = false; control.loadPromise = null;
          if (state.autoApproval === control) { render(key); signal(); }
        });
    } else { control.revocationUnconfirmed = true; control.readUnconfirmed = true; }
  }
  function loadTaskAutopilot(key, state, preserveError) {
    var control = state.autopilot, host = bridge();
    if (typeof key !== "string" || !acpIsEnabled(key) || !host || typeof host.readAutopilotMode !== "function") return;
    if (control.pending) { control.refreshAfter = true; return; }
    var epoch = control.epoch || 0;
    control.pending = true;
    boundedPlanApproval(function () { return host.readAutopilotMode({ conversationId: key }); }, "Autopilot status timed out")
      .then(function (value) {
        if ((control.epoch || 0) !== epoch) return;
        if (!value || typeof value.enabled !== "boolean" || typeof value.allowAll !== "boolean" ||
            !validPlanApprovalRevision(value.revision) || !Array.isArray(value.choices))
          throw new Error(value && value.error || "the host did not confirm Autopilot status");
        // A read that follows the owner's own change confirms that change. A later
        // read that drops Select all, with agents still listed, reports a lapse.
        var lapsed = !control.changeInFlight && control.allowAll === true && value.allowAll === false &&
          value.enabled === true && value.choices.length > 0;
        control.enabled = value.enabled; control.allowAll = value.allowAll; control.includeUnstarted = value.includeUnstarted === true;
        control.allowAllLapsed = value.enabled === true && value.allowAll === false && (lapsed || control.allowAllLapsed === true);
        control.revision = value.revision; control.choices = value.choices;
        if (!preserveError) control.error = null;
      }).catch(function (error) { if ((control.epoch || 0) === epoch) control.error = error.message || "Autopilot status is unavailable"; })
      .finally(function () {
        if ((control.epoch || 0) !== epoch) return;
        control.pending = false; control.loaded = true; control.changeInFlight = false;
        if (control.refreshAfter) { control.refreshAfter = false; loadTaskAutopilot(key, state); }
        render(key); signal();
      });
  }
  function setTaskAutopilot(key, state, enabled, allowAll, choices, includeUnstarted) {
    var control = state.autopilot, host = bridge();
    if (control.pending && enabled) { render(key); return; }
    if (!host || typeof host.setAutopilotMode !== "function" || enabled && !validPlanApprovalRevision(control.revision)) {
      // A refused press re-renders the confirmed state, so no native checkbox keeps an unconfirmed check.
      control.error = !host || typeof host.setAutopilotMode !== "function"
        ? "Autopilot changes are unavailable from this host."
        : "Autopilot status is not confirmed yet. Refresh Autopilot status first.";
      render(key);
      return;
    }
    var epoch = control.epoch = (control.epoch || 0) + 1, expectedRevision = control.revision;
    // Only the host read below confirms a change; until then the controls show the confirmed state.
    control.changeInFlight = true; control.allowAllLapsed = false;
    control.pending = true; control.error = null;
    render(key);
    boundedPlanApproval(function () { return host.setAutopilotMode({ conversationId: key,
      enabled: enabled, allowAll: allowAll, includeUnstarted: enabled &&
        (includeUnstarted === undefined ? control.includeUnstarted : includeUnstarted), choices: choices, expectedRevision: expectedRevision }); },
      "Autopilot change timed out")
      .then(function (result) {
        if (control.epoch !== epoch) return;
        if (!result || typeof result.enabled !== "boolean" || !validPlanApprovalRevision(result.revision))
          throw new Error(result && result.error || "the host did not confirm the change");
        control.enabled = result.enabled; control.revision = result.revision;
        if (result.conflict) control.error = "Autopilot choices changed; review the refreshed selection.";
      }).catch(function (error) { if (control.epoch === epoch) control.error = "Could not confirm the Autopilot change: " + error.message; })
      .finally(function () {
        if (control.epoch !== epoch) return;
        control.pending = false;
        // A timed-out change may still have reached the host. Re-read rather
        // than presenting an unconfirmed checkbox state as a revocation.
        loadTaskAutopilot(key, state, control.error !== null); render(key); signal();
      });
  }
  // Copy for Select all states only what the host last reported; it never implies approval.
  function autopilotAllHint(control, checked) {
    var count = control.choices.length, listed = count === 1 ? "1 listed agent" : count + " listed agents";
    var unstarted = control.includeUnstarted ? ", including agents that have not started" : "";
    if (control.pending) return "Waiting for the host to confirm the Autopilot change.";
    if (!count) return control.includeUnstarted ? "The latest grant lists no agents to approve."
      : "No live agent is listed. Selecting this lists the latest grant's agents for review first.";
    if (control.allowAllLapsed && !checked) return "Eligible agents changed, so Select all was cleared. Select all again to cover the listed agents.";
    return checked ? "Covers " + listed + unstarted + ". Unchecking clears every selection." : "Covers " + listed + unstarted + " when checked.";
  }
  function autopilotPanel(state, key) {
    var host = bridge(), control = state.autopilot;
    if (typeof key !== "string" || !host || typeof host.readAutopilotMode !== "function") return null;
    var box = el("fieldset"); box.setAttribute("data-acp-autopilot", "");
    var legend = el("legend", "ACP Autopilot");
    legend.appendChild(createHelpButton("ACP Autopilot",
      "Lets the orchestrator coordinate selected live sessions using their existing workspace and process access. Turning Autopilot on or toggling choices starts no unstarted agents and widens no permissions.",
      "autopilot-help"));
    box.appendChild(legend);
    var label = el("label"), toggle = el("input"); toggle.type = "checkbox";
    toggle.checked = control.enabled === true; toggle.disabled = control.pending || !validPlanApprovalRevision(control.revision);
    toggle.setAttribute("data-acp-autopilot-toggle", ""); toggle.setAttribute("aria-label", "Enable ACP Autopilot");
    toggle.addEventListener("change", function () {
      setTaskAutopilot(key, state, toggle.checked, control.allowAll,
        control.choices.filter(function (item) { return item.selected; }).map(function (item) {
          return { kind: item.kind, modelId: item.modelId, effortId: item.effortId };
        }));
    });
    label.setAttribute("data-acp-autopilot-master", "");
    label.append(toggle, el("span", "Let the orchestrator control selected live sessions")); box.appendChild(label);
    if (control.enabled) {
      var scopeOptions = el("div");
      scopeOptions.setAttribute("data-acp-autopilot-options", "");
      var includeLabel = el("label"), include = el("input"); include.type = "checkbox";
      include.checked = control.includeUnstarted; include.disabled = control.pending;
      include.setAttribute("data-acp-autopilot-include-unstarted", "");
      include.addEventListener("change", function () {
        var chosen = control.choices.filter(function (item) {
          return item.selected && (include.checked || item.liveSessionCount > 0);
        }).map(function (item) { return { kind: item.kind, modelId: item.modelId, effortId: item.effortId }; });
        // Show newly eligible agents before allowing Select all to approve them.
        setTaskAutopilot(key, state, true, false, chosen, include.checked);
      });
      includeLabel.append(include, el("span", "Include agents from the latest grant that have not started yet"));
      scopeOptions.appendChild(includeLabel);
      var allLabel = el("label"), all = el("input"); all.type = "checkbox";
      // Only the host-confirmed state is drawn; a pending change never shows a checked box.
      all.checked = control.allowAll;
      // With no live agent listed and unstarted agents hidden, the first press only lists the grant's agents for review.
      all.disabled = control.pending || (!control.choices.length && control.includeUnstarted); all.setAttribute("data-acp-autopilot-all", "");
      all.addEventListener("change", function () {
        var reveal = !control.choices.length && !control.includeUnstarted;
        setTaskAutopilot(key, state, true, reveal ? false : all.checked, [], reveal ? true : undefined);
      });
      var allBody = el("span"), allText = el("span", "All eligible agents from the latest grant");
      var allHint = el("small", autopilotAllHint(control, all.checked));
      allHint.setAttribute("data-acp-autopilot-all-hint", "");
      if (control.allowAllLapsed && !all.checked) allHint.setAttribute("data-acp-severity", "warning");
      allBody.append(allText, allHint);
      allLabel.setAttribute("data-acp-autopilot-scope", "all"); allLabel.setAttribute("data-acp-checked", String(all.checked));
      allLabel.append(all, allBody); scopeOptions.appendChild(allLabel);
      box.appendChild(scopeOptions);
      var selectedChoices = control.choices.filter(function (item) { return control.allowAll || item.selected; }).length;
      var liveChoices = control.choices.filter(function (item) { return (item.liveSessionCount || 0) > 0; }).length;
      var trustedChoicesCount = control.choices.filter(function (item) { return item.accessMode === "trusted-full-host"; }).length;
      var rosterBadges = [];
      if (trustedChoicesCount > 0) {
        var trustedSummary = el("span", "⚠ " + trustedChoicesCount + " trusted full host");
        trustedSummary.setAttribute("data-acp-disclosure-warning", "");
        trustedSummary.setAttribute("data-acp-autopilot-warning-summary", "");
        trustedSummary.setAttribute("data-acp-severity", "warning");
        rosterBadges.push(trustedSummary);
      }
      var autopilotRoster = createCollapsibleSection({
        sectionAttr: "data-acp-autopilot-roster",
        headerAttr: "data-acp-autopilot-roster-header",
        title: "Live session selection",
        countText: control.choices.length
          ? selectedChoices + " of " + control.choices.length + " selected · " + liveChoices + " live"
          : "0 listed",
        countState: selectedChoices ? "selected" : "inactive",
        badges: rosterBadges,
        help: {
          text: "Lists eligible sessions from the latest grant so you can allow or revoke Autopilot per session choice without changing access modes.",
          focusId: "autopilot-roster-help"
        },
        toggleAttr: "data-acp-autopilot-choices-toggle",
        toggleFocusId: "autopilot-choices-toggle",
        toggleLabel: "live session selection",
        expanded: state.autopilotChoicesOpen === true,
        onToggle: function (nextOpen) { state.autopilotChoicesOpen = nextOpen; render(key, null, true); }
      });
      // The badge is in the disclosure summary now, so the array must not keep
      // that node referenced for the rest of the render.
      rosterBadges.length = 0;
      control.choices.forEach(function (choice) {
        var option = el("label"), checkbox = el("input"); checkbox.type = "checkbox";
        checkbox.checked = choice.selected; checkbox.disabled = control.pending || control.allowAll;
        checkbox.setAttribute("data-acp-autopilot-choice", JSON.stringify([choice.kind, choice.modelId, choice.effortId]));
        checkbox.addEventListener("change", function () {
          var chosen = control.choices.filter(function (item) { return item === choice ? checkbox.checked : item.selected; })
            .map(function (item) { return { kind: item.kind, modelId: item.modelId, effortId: item.effortId }; });
          setTaskAutopilot(key, state, true, false, chosen);
        });
        var info = el("span"); info.setAttribute("data-acp-autopilot-identity", "");
        function addPart(kind, value, separator) {
          if (separator) info.appendChild(document.createTextNode(separator));
          var part = el("span", value); part.setAttribute("data-acp-autopilot-part", kind);
          info.appendChild(part);
        }
        addPart("agent", choice.kind, "");
        addPart("model", choice.modelId, " · ");
        addPart("effort", choice.effortId, " / ");
        if (choice.kind === "deepseek")
          addPart("teamwork", choice.deepSeekTeamwork === true ? "Teamwork" : "Standard", " · ");
        addPart("workspace", choice.targetMode, " · ");
        addPart(choice.accessMode === "trusted-full-host" ? "warning" : "access",
          choice.accessMode === "trusted-full-host" ? "trusted full host" : "ordinary access", " · ");
        if (choice.toolNetworkDisabled) addPart("network", "network disabled", " · ");
        if (Number.isSafeInteger(choice.liveSessionCount)) addPart("sessions", choice.liveSessionCount === 0 ? "not started" :
          choice.liveSessionCount + (choice.liveSessionCount === 1 ? " live session" : " live sessions"), " · ");
        option.append(checkbox, info); autopilotRoster.body.appendChild(option);
      });
      if (!control.choices.length) autopilotRoster.body.appendChild(el("small", control.includeUnstarted ?
        "No agents are available from the latest grant." : "No live sessions match the latest grant."));
      var refreshChoices = el("button", "Refresh agent selection"); refreshChoices.type = "button";
      refreshChoices.setAttribute("data-acp-focus", "autopilot-refresh-choices");
      refreshChoices.disabled = control.pending;
      refreshChoices.addEventListener("click", function () { loadTaskAutopilot(key, state); });
      var rosterActions = el("div");
      rosterActions.setAttribute("data-acp-autopilot-roster-actions", "");
      rosterActions.append(refreshChoices, autopilotRoster.toggle);
      autopilotRoster.header.replaceChildren(autopilotRoster.summary, rosterActions);
      box.appendChild(autopilotRoster.section);
    }
    box.appendChild(el("small", "Preselected agents become available to Autopilot when their sessions start under an ACP grant. Autopilot controls live sessions using their existing workspace and access. Turning ACP off in this chat turns Autopilot off in this chat only. It resets when this host stops."));
    if (control.pending) {
      var pending = el("small", "Checking Autopilot…"); pending.setAttribute("role", "status"); box.appendChild(pending);
      var stop = el("button", "Turn Autopilot off"); stop.type = "button";
      stop.setAttribute("data-acp-autopilot-stop", "");
      stop.addEventListener("click", function () { setTaskAutopilot(key, state, false, false, []); });
      box.appendChild(stop);
    }
    if (control.error) {
      var error = el("small", control.error); error.setAttribute("role", "alert"); error.setAttribute("data-acp-severity", "error"); box.appendChild(error);
      box.appendChild(errorCopyButton(control.error));
      var refresh = el("button", "Refresh Autopilot status"); refresh.type = "button"; refresh.disabled = control.pending;
      refresh.addEventListener("click", function () { loadTaskAutopilot(key, state); }); box.appendChild(refresh);
    }
    return box;
  }
  function pruneTaskDrafts() {
    var inactiveKept = 0;
    for (var entry of Array.from(taskDrafts.entries()).reverse()) {
      var state = entry[1];
      if (state.nodes.size || state.composerNodes.size || state.inFlight || state.pendingDetach || state.preSubmitFlight || state.preSendApprovalRead ||
          state.autoApproval.pending || state.autoApproval.loadPromise || state.autoApproval.enablePromise || state.autopilot.pending ||
          state.autoApproval.revocationUnconfirmed && state.autoApproval.touched ||
          state.pendingFirstSend && state.pendingFirstSend.inFlight > 0 || (state.grant && !state.grant.revoked)) continue;
      if (++inactiveKept > MAX_INACTIVE_TASK_DRAFTS) taskDrafts.delete(entry[0]);
    }
  }
  function pickerModels(kind, models) {
    return Array.isArray(models) ? models.slice() : [];
  }
  function catalog(state) {
    var host = bridge();
    var scoped = !!(state && host && typeof host.agentInventoryForProject === "function");
    var snapshot = scoped ? host.agentInventoryForProject(state.projectRoot) : null;
    var eligible = scoped ? snapshot && Array.isArray(snapshot.eligibleAgents) ? snapshot.eligibleAgents : [] :
      host && Array.isArray(host.eligibleAgents) ? host.eligibleAgents : [];
    var all = scoped ? snapshot && Array.isArray(snapshot.agents) ? snapshot.agents : [] :
      host && Array.isArray(host.agents) ? host.agents : [];
    var allowed = new Set();
    for (var i = 0; i < eligible.length; i++)
      if (eligible[i] && typeof eligible[i].kind === "string") allowed.add(eligible[i].kind);
    var rows = [];
    var seen = new Set();
    for (var j = 0; j < all.length; j++) {
      var item = all[j];
      if (!item || typeof item.kind !== "string" || !item.kind || typeof item.label !== "string" || !item.label || seen.has(item.kind)) continue;
      seen.add(item.kind);
      var options = pickerModels(item.kind, item.modelOptions);
      var revised = typeof item.catalogRevision === "string" && /^[0-9a-f]{64}$/.test(item.catalogRevision) &&
        typeof item.runtimeRevision === "string" && /^[0-9a-f]{64}$/.test(item.runtimeRevision);
      rows.push({ kind: item.kind, label: item.label, pausePolicy: item.pausePolicy, eligible: item.eligible === true && allowed.has(item.kind) && revised && options.some(function (model) { return Array.isArray(model.effortOptions) && model.effortOptions.length > 0; }), status: item.status, reason: item.reason, projectlessCheckRequired: item.projectlessCheckRequired, projectlessBlocked: item.projectlessBlocked, evaluated: item.evaluated, writeState: item.writeState, ownerConnect: item.ownerConnect, expectedVersion: item.expectedVersion, installedVersion: item.installedVersion, expectedCliVersion: item.expectedCliVersion, cliInstalledVersion: item.cliInstalledVersion, expectedServerVersion: item.expectedServerVersion, serverInstalledVersion: item.serverInstalledVersion, capabilities: item.capabilities, modelOptions: options, availableModelCatalog: pickerModels(item.kind, item.availableModelCatalog), availableProviderCatalog: Array.isArray(item.availableProviderCatalog) ? item.availableProviderCatalog : [], availableModelCatalogObservedAt: item.availableModelCatalogObservedAt, modelDiscovery: item.modelDiscovery, catalogRefreshedAtMs: item.catalogRefreshedAtMs, catalogRevision: item.catalogRevision, runtimeRevision: item.runtimeRevision, credentialExpiry: credentialDeadline(item.credentialExpiry), authRefresh: authRefreshState(item.authRefresh) });
    }
    for (var k = 0; k < eligible.length; k++) {
      var agent = eligible[k];
      if (!agent || typeof agent.kind !== "string" || !agent.kind || typeof agent.label !== "string" || !agent.label || seen.has(agent.kind)) continue;
      seen.add(agent.kind);
      rows.push({ kind: agent.kind, label: agent.label, eligible: false, status: "unavailable",
        reason: "Model and reasoning options are unavailable from an admitted ACP session.",
        modelOptions: [], availableModelCatalog: [], availableProviderCatalog: [],
        capabilities: null, credentialExpiry: null, authRefresh: null });
    }
    if (state) rows.forEach(function (agent) {
      var config = state.configs.get(agent.kind);
      if (!config || !agent.eligible || !agent.modelOptions.length) return;
      [config].concat(config.alternatives || []).forEach(function (choice) {
        if (!Array.isArray(choice.allowedReasoningEfforts)) return;
        var model = agent.modelOptions.find(function (item) { return item.id === choice.modelId; });
        var retained = choice.effortAccess === reasoningEffortAccess(state, agent.kind, choice)
          ? advertisedAdditionalEfforts(agent, model, choice) : [];
        if (retained.length !== choice.allowedReasoningEfforts.length) choice.allowedReasoningEfforts = retained;
      });
    });
    return { rows: rows, allowed: new Set(rows.filter(function (row) { return row.eligible; }).map(function (row) { return row.kind; })),
      host: host, agentStates: scoped ? snapshot && snapshot.agentStates : host && host.agentStates,
      inventoryReady: scoped ? !!(snapshot && snapshot.ready) : host && host.agentInventoryReady,
      inventoryInitializing: scoped ? !snapshot || snapshot.initializing : host && host.agentInventoryInitializing,
      unavailable: scoped ? snapshot && snapshot.unavailableReason : host && typeof host.unavailableReason === "string" ? host.unavailableReason : null };
  }
  function activateAgentProject(state, host) {
    if (state && !state.projectContextPending && host && typeof host.setAgentProjectRoot === "function")
      host.setAgentProjectRoot(state.projectRoot);
  }
  function visibleCouncil() {
    if (!acpIsEnabled() || typeof document === "undefined" || document.visibilityState === "hidden") return false;
    var states = Array.from(taskDrafts.entries()).concat(Array.from(homeNodes).length ? [[NEW_CHAT_DRAFT_KEY, drafts.get(NEW_CHAT_DRAFT_KEY)]] : []);
    return states.some(function (entry) {
      var key = entry[0], state = entry[1];
      if (typeof key === "string" && !acpIsEnabled(key)) return false;
      return state && state.selected.size && Array.from(state.nodes).some(function (node) { return node.isConnected; });
    });
  }
  function projectConfigVisible(key, state) {
    return acpIsEnabled(key) && state?.projectRoot && !state.projectContextPending &&
      document.visibilityState !== "hidden" && Array.from(state.nodes).some(function (node) {
        return node.isConnected && (state.openByNode?.get(node) ?? state.councilOpen) === true;
      });
  }
  function rememberProjectConfigSource(state, kind) {
    state.projectConfigSource = { kind: kind, root: state.projectRoot, draft: projectFavouriteDraft(state) };
  }
  function retireProjectWriteDefaults(state, previous, current) {
    for (var tuple of previous || []) {
      if (current?.has(tuple) || state.projectWriteOverrides?.has(tuple)) continue;
      state.nativeWrites?.delete(tuple);
      state.writePreferences?.delete(tuple);
    }
  }
  function applyLiveCouncilPolicy(state, result) {
    var previous = state.turnPolicy, preferences = state.councilPreferences;
    if (state.projectWriteRoot === state.projectRoot) {
      var oldWrites = state.projectWriteDefaults;
      setProjectWriteDefaults(state, result, true);
      retireProjectWriteDefaults(state, oldWrites, state.projectWriteDefaults);
    } else {
      setProjectRoleDefaults(state, result);
    }
    if (!previous || !preferences) {
      for (var [role] of COUNCIL_ROLES) {
        state.councilPreferences.parallelAgents[role] = 0;
        state.councilPreferences.selectedMembers[role] = [];
      }
      return;
    }
    if (previous.revision === state.turnPolicy.revision) return;
    var parallel = Object.fromEntries(COUNCIL_ROLES.map(function (entry) {
      var role = entry[0], count = preferences.parallelAgents[role];
      var next = state.turnPolicy.roles[role].parallelAgents;
      return [role, count === previous.roles[role].parallelAgents ? next : Math.min(count, next)];
    }));
    state.councilPreferences = Object.assign({}, preferences, { revision: state.turnPolicy.revision, parallelAgents: parallel });
    normalizeCouncilPreferences(state, catalog(state).rows);
  }
  async function refreshProjectConfig(key, state, host) {
    var root = state.projectRoot;
    function available() {
      return state.projectRoot === root && projectConfigVisible(key, state) && !state.submitting &&
        !state.loadingCouncil && !state.projectFavouriteBusy && !state.presetSettingsPromise;
    }
    if (!available() || state.projectConfigProbe === root) return;
    state.projectConfigProbe = root;
    try {
      var status = await host.projectCouncilPresence({ projectRoot: root, checkFiles: true });
      if (!available() || !status || (status.present !== false && !status.councilFiles)) return;
      var prior = state.projectConfigSnapshot;
      if (prior?.root !== root) prior = null;
      var files = status.councilFiles;
      if (prior && prior.present === status.present &&
          prior.files?.roster === files?.roster && prior.files?.policy === files?.policy &&
          prior.files?.favourite === files?.favourite) return;
      if (!status.present) {
        state.projectConfigSnapshot = { root: root, present: false };
        if (prior?.present) {
          state.councilPresenceRoot = root; state.councilPresence = false;
          discardMissingCouncilSettings(state);
          retireProjectWriteDefaults(state, state.projectWriteDefaults, null);
          state.projectWriteDefaults = null; state.projectWriteRoot = null;
          render(key); signal();
        }
        return;
      }
      var source = state.projectConfigSource;
      function follows(kind) {
        return source?.kind === kind && source.root === root && source.draft === projectFavouriteDraft(state);
      }
      if (prior?.files && prior.files.favourite !== files.favourite && follows("favourite")) {
        state.projectConfigSnapshot = { root: root, present: true, files: files };
        await useProjectFavourite(state, key, false, true);
        return;
      }
      if (prior?.files && prior.files.roster === files.roster && prior.files.policy === files.policy) {
        state.projectConfigSnapshot = { root: root, present: true, files: files };
        return;
      }
      var result = await host.loadCouncilDefaults({ projectRoot: root });
      if (!available()) return;
      state.projectConfigSnapshot = { root: root, present: true, files: files };
      if (result?.loaded !== true || !validCouncilTurnPolicy(result.turnPolicy))
        throw new Error(result?.error || "Desktop could not verify the project role policy");
      state.councilPresenceRoot = root; state.councilPresence = true; state.councilPresenceError = false;
      if (prior?.files && prior.files.roster !== files.roster && follows("project")) {
        await loadProjectCouncil(key, false, true, result);
        return;
      }
      var followed = follows("project") || follows("favourite");
      applyLiveCouncilPolicy(state, result);
      if (followed) rememberProjectConfigSource(state, source.kind);
      if (state.projectConfigNotice && state.note === state.projectConfigNotice) {
        state.note = ""; state.noteTone = "neutral";
      }
      state.projectConfigNotice = null;
      render(key); signal();
    } catch (error) {
      if (!available()) return;
      state.projectConfigNotice = "Unable to refresh project council. " + error.message;
      state.note = state.projectConfigNotice;
      state.noteTone = "error";
      render(key); signal();
    } finally {
      if (state.projectConfigProbe === root) state.projectConfigProbe = null;
    }
  }
  function scheduleProjectConfigRefresh() {
    var host = bridge();
    function states() {
      return Array.from(taskDrafts.entries()).concat(homeNodes.size ? [[NEW_CHAT_DRAFT_KEY, drafts.get(NEW_CHAT_DRAFT_KEY)]] : []);
    }
    var active = typeof document !== "undefined" && host && typeof host.projectCouncilPresence === "function" &&
      typeof host.loadCouncilDefaults === "function" && states().some(function (entry) {
        return projectConfigVisible(entry[0], entry[1]);
      });
    if (!active) {
      if (projectConfigTimer !== null) clearTimeout(projectConfigTimer);
      projectConfigTimer = null;
      return;
    }
    if (projectConfigTimer !== null) return;
    projectConfigTimer = setTimeout(function () {
      projectConfigTimer = null;
      for (var [key, state] of states()) {
        if (projectConfigVisible(key, state)) void refreshProjectConfig(key, state, host);
      }
      scheduleProjectConfigRefresh();
    }, 1500);
    projectConfigTimer?.unref?.();
  }
  function inventoryFreshMs() {
    var states = Array.from(taskDrafts.values()).concat(Array.from(homeNodes).length ? [drafts.get(NEW_CHAT_DRAFT_KEY)] : []);
    return states.some(function (state) {
      return state && state.selected.has("pi") && Array.from(state.nodes).some(function (node) { return node.isConnected; });
    }) ? PI_INVENTORY_FRESH_MS : INVENTORY_FRESH_MS;
  }
  function renderMountedCouncils() {
    var keys = Array.from(taskDrafts.entries()).filter(function (entry) {
      return Array.from(entry[1].nodes).some(function (node) { return node.isConnected; });
    }).map(function (entry) { return entry[0]; });
    var home = drafts.get(NEW_CHAT_DRAFT_KEY);
    if (home && Array.from(home.nodes).some(function (node) { return node.isConnected; })) keys.push(NEW_CHAT_DRAFT_KEY);
    for (var key of keys) render(key);
  }
  function inventoryFailure(host) {
    if (typeof host.unavailableReason === "string" && host.unavailableReason) return host.unavailableReason;
    // The host reports a timed-out adapter as an ineligible row. Keep the
    // other council choices warm and let that row show its own retry reason.
    return null;
  }
  function noteLoadedInventory() {
    var host = bridge();
    if (inventoryLastSuccessAt || !host || host.agentInventoryReady !== true) return;
    var error = inventoryFailure(host);
    if (error) { inventoryError = error; inventorySuspended = true; return; }
    var observedAt = host.agentInventoryObservedAtMs;
    if (Number.isFinite(observedAt) && observedAt > 0) inventoryLastObservedAt = observedAt;
    // Real bridge rows carry the time of their last full inventory. Older
    // bridges and simple host mocks lack it; use mount time for those only.
    inventoryLastSuccessAt = inventoryLastAttemptAt =
      Number.isFinite(observedAt) && observedAt > 0 && observedAt <= Date.now() ? observedAt : Date.now();
  }
  function modelDiscoveryInFlight() {
    var home = drafts.get(NEW_CHAT_DRAFT_KEY);
    return Array.from(taskDrafts.values()).concat(home ? [home] : []).some(function (state) {
      return state.loadingModels.size > 0;
    });
  }
  function scheduleInventoryRefresh() {
    scheduleProjectConfigRefresh();
    if (inventoryTimer !== null) { clearTimeout(inventoryTimer); inventoryTimer = null; }
    if (!acpIsEnabled()) {
      if (compositeWarmTimer !== null) { clearTimeout(compositeWarmTimer); compositeWarmTimer = null; }
      return;
    }
    scheduleCompositeWarmRefresh();
    // A background inventory supersedes per-kind discovery responses. Wait
    // for those flights instead of discarding a slow Pi/OpenCode catalog.
    if (!visibleCouncil() || inventorySuspended || inventoryInFlight || modelDiscoveryInFlight()) return;
    // Initial bridge loading has its own request. Do not start a second full
    // inventory before that request has produced a usable first snapshot.
    if (!bridge() || bridge().agentInventoryReady !== true) return;
    noteLoadedInventory();
    if (inventorySuspended) return;
    var lastCheckAt = Math.max(inventoryLastAttemptAt, inventoryLastSuccessAt);
    var dueAt = lastCheckAt ? lastCheckAt + inventoryFreshMs() : Date.now();
    inventoryTimer = setTimeout(function () {
      inventoryTimer = null;
      if (visibleCouncil()) refreshInventory("automatic").catch(function () { /* Visible status explains the pause. */ });
    }, Math.max(0, dueAt - Date.now()));
    if (inventoryTimer && typeof inventoryTimer.unref === "function") inventoryTimer.unref();
  }
  function refreshInventory(source) {
    if (inventoryInFlight) return inventoryInFlight;
    if (source === "automatic" && modelDiscoveryInFlight()) return Promise.resolve();
    var host = bridge();
    if (!host || typeof host.refreshEligibleAgents !== "function") return Promise.reject(new Error("ACP host bridge is unavailable"));
    if (inventorySuspended && source !== "manual") return Promise.reject(new Error("Automatic council checks are paused after a failed readiness check. Use Refresh council to retry."));
    if (source !== "manual" && inventoryLastSuccessAt > 0 &&
        Date.now() >= inventoryLastSuccessAt && Date.now() - inventoryLastSuccessAt < INVENTORY_FRESH_MS)
      return Promise.resolve();
    inventoryLastAttemptAt = Date.now();
    if (inventoryTimer !== null) { clearTimeout(inventoryTimer); inventoryTimer = null; }
    inventoryInFlight = Promise.resolve().then(function () { return host.refreshEligibleAgents(source === "manual" ? { force: true } : { refresh: true }); }).then(function () {
      // The bridge resolves with its old list even when the host times out.
      // Its error and per-agent timeout statuses are the actual result.
      var error = inventoryFailure(host);
      if (error) throw new Error(error);
      inventoryLastSuccessAt = Date.now();
      if (Number.isFinite(host.agentInventoryObservedAtMs)) inventoryLastObservedAt = host.agentInventoryObservedAtMs;
      inventoryError = null;
      inventorySuspended = false;
    }).catch(function (error) {
      inventoryError = error && error.message ? error.message : "ACP inventory refresh failed";
      inventorySuspended = true;
      throw error;
    }).finally(function () {
      inventoryInFlight = null;
      renderMountedCouncils();
      scheduleInventoryRefresh();
    });
    renderMountedCouncils();
    return inventoryInFlight;
  }
  function openCodeProviderKey(state, providerId) {
    return JSON.stringify([state.projectRoot, providerId]);
  }
  function setOpenCodeProviderCheck(state, providerId, status) {
    if (!providerId) return false;
    state.openCodeProviderChecks = state.openCodeProviderChecks || new Map();
    var key = openCodeProviderKey(state, providerId);
    if (state.openCodeProviderChecks.get(key) === (status || undefined)) return false;
    if (status) state.openCodeProviderChecks.set(key, status);
    else state.openCodeProviderChecks.delete(key);
    return true;
  }
  function openCodeProviderStatus(state, providerId) {
    return state.openCodeProviderChecks?.get(openCodeProviderKey(state, providerId));
  }
  function selectedOpenCodeProviders(state) {
    var config = state.configs.get("opencode");
    if (!config || config.noChoices) return [];
    return Array.from(new Set([config].concat(config.alternatives || []).map(function (choice) {
      return choice && (choice.providerId || (typeof choice.modelId === "string" ? choice.modelId.split("/")[0] : ""));
    }).filter(Boolean)));
  }
  function settleOpenCodeProviderChecks(state, providers, outcome) {
    var agent = catalog(state).rows.find(function (row) { return row.kind === "opencode"; });
    providers.forEach(function (providerId) {
      var callable = agent && agent.modelOptions.some(function (model) {
        return typeof model.id === "string" && model.id.split("/")[0] === providerId;
      });
      setOpenCodeProviderCheck(state, providerId,
        outcome === "error" ? "error" : outcome === "delayed" ? "delayed" : callable ? null : "empty");
    });
  }
  function savedOpenCodeProviderToCheck(agent, choice) {
    if (agent.kind !== "opencode" || typeof choice?.modelId !== "string" || !choice.modelId.includes("/")) return "";
    var providerId = choice.modelId.split("/")[0], prefix = providerId + "/";
    if (agent.modelOptions.some(function (model) { return model.id.startsWith(prefix); })) return "";
    return agent.availableModelCatalog.some(function (model) { return model.id.startsWith(prefix); }) ? providerId : "";
  }
  function openCodeProviderStatusNote(state, providerId, savedChoice) {
    var status = openCodeProviderStatus(state, providerId);
    var text, tone;
    if (status === "checking") {
      text = "Checking provider models; this may take a moment."; tone = "warning";
    } else if (status === "queued") {
      text = "Provider model check is pending; this may take a moment."; tone = "warning";
    } else if (status === "delayed") {
      text = "Provider model check was delayed. Refresh models to retry."; tone = "warning";
    } else if (status === "error") {
      text = "Provider model check failed. Refresh models to retry."; tone = "error";
    } else if (status === "empty") {
      text = "No callable ACP models for this provider. Choose another provider or refresh models."; tone = "warning";
    } else if (savedChoice) {
      text = "Checking the saved model with OpenCode."; tone = "warning";
    } else return null;
    var note = el("small", text);
    note.setAttribute("data-acp-provider-status", "");
    note.setAttribute("role", "status");
    note.setAttribute("aria-live", "polite");
    note.setAttribute("data-acp-severity", tone);
    return note;
  }
  function openCodeProviderLabel(state, id, callable) {
    if (callable) return id;
    var status = openCodeProviderStatus(state, id);
    if (status === "checking") return id + " · Checking models…";
    if (status === "queued") return id + " · Check pending…";
    if (status === "delayed") return id + " · Check delayed";
    if (status === "error") return id + " · Model check failed";
    if (status === "empty") return id + " · No models available";
    return id + " · Select to check models";
  }
  function checkMissingOpenCodeProvider(key, agent, providerId) {
    var state = stateFor(key);
    if (!providerId || !agent || agent.modelOptions.some(function (model) {
      return typeof model.id === "string" && model.id.startsWith(providerId + "/");
    })) {
      setOpenCodeProviderCheck(state, providerId, null);
      return;
    }
    // The first listed model is the representative used when the host builds
    // the provider route. Refresh that exact route instead of probing siblings.
    var model = agent.availableModelCatalog.find(function (entry) {
      return typeof entry.id === "string" && entry.id.startsWith(providerId + "/");
    });
    if (!model) return;
    var providerKey = openCodeProviderKey(state, providerId);
    state.openCodeCheckedProviders = state.openCodeCheckedProviders || new Set();
    if (state.loadingModels.has("opencode")) {
      if (state.openCodeProviderCheck === providerId) {
        if (setOpenCodeProviderCheck(state, providerId, "checking")) { render(key); signal(); }
        return;
      }
      if (state.openCodeCheckedProviders.has(providerKey)) return;
      if (state.queuedOpenCodeProvider !== providerId) {
        setOpenCodeProviderCheck(state, state.queuedOpenCodeProvider, null);
        state.queuedOpenCodeProvider = providerId;
      }
      if (setOpenCodeProviderCheck(state, providerId, "queued")) { render(key); signal(); }
      return;
    }
    if (state.openCodeCheckedProviders.has(providerKey)) return;
    state.openCodeCheckedProviders.add(providerKey);
    setOpenCodeProviderCheck(state, providerId, "checking");
    loadModels(key, "opencode", false, false, model.id);
  }
  function checkDisplayedOpenCodeProvider(key, agent, anchor, providerId = anchor.value) {
    var state = stateFor(key), projectRoot = state.projectRoot, host = bridge();
    var providerKey = openCodeProviderKey(state, providerId);
    if (!providerId || openCodeProviderStatus(state, providerId) ||
        typeof host?.refreshAgentModels !== "function" ||
        ('agentProjectRoot' in host && host.agentProjectRoot !== projectRoot) ||
        (!state.loadingModels.has("opencode") && state.openCodeCheckedProviders?.has(providerKey)) ||
        agent.modelOptions.some(function (model) { return typeof model.id === "string" && model.id.startsWith(providerId + "/"); })) return;
    // Restoring a provider does not fire a select change event.
    Promise.resolve().then(function () {
      if (!anchor.isConnected || anchor.closest?.("[hidden]") || state.projectRoot !== projectRoot ||
          ('agentProjectRoot' in host && host.agentProjectRoot !== projectRoot) || openCodeProviderStatus(state, providerId) ||
          (!state.loadingModels.has("opencode") && state.openCodeCheckedProviders?.has(providerKey))) return;
      checkMissingOpenCodeProvider(key, agent, providerId);
    });
  }
  async function refreshBackgroundModels(host, projectRoot, attempt, stillNeeded) {
    while ((!('agentProjectRoot' in host) || host.agentProjectRoot === projectRoot) && stillNeeded()) {
      var result = await attempt();
      if (!(result && result.retryAfterMs > 0)) return result;
      await new Promise(function (resolve) { setTimeout(resolve, result.retryAfterMs); });
    }
    return { superseded: true };
  }
  function loadModels(key, kind, auto, manual, selectedModelId, warm) {
    var state = stateFor(key), host = bridge();
    if (auto && host && 'agentProjectRoot' in host && host.agentProjectRoot !== state.projectRoot) {
      state.autoModelRefreshAttempted.delete(kind); autoDiscoveryInFlight--; pumpAutoDiscovery(); return;
    }
    if (!auto) activateAgentProject(state, host);
    if (state.loadingModels.has(kind) || !host || typeof host.refreshAgentModels !== "function") {
      if (auto) { state.autoModelRefreshAttempted.delete(kind); autoDiscoveryInFlight--; pumpAutoDiscovery(); }
      return;
    }
    compositeLastAttemptAt.set(modelAttemptKey(state, kind), Date.now());
    state.loadingModels.add(kind);
    var openCodeProjectRoot = state.projectRoot;
    var openCodeOutcome = "error";
    if (kind === "opencode") {
      state.openCodeProviderCheck = selectedModelId ? selectedModelId.split("/")[0] : null;
      // A broad refresh can return as soon as any provider is ready. Only
      // a targeted refresh supplies an outcome for a particular provider.
      state.openCodeProvidersInFlight = new Set(state.openCodeProviderCheck ? [state.openCodeProviderCheck] : []);
      state.openCodeCheckedProviders = state.openCodeCheckedProviders || new Set();
      if (manual === true && !state.openCodeProviderCheck) {
        selectedOpenCodeProviders(state).forEach(function (providerId) {
          state.openCodeCheckedProviders.delete(openCodeProviderKey(state, providerId));
          setOpenCodeProviderCheck(state, providerId, null);
        });
      }
      state.openCodeProvidersInFlight.forEach(function (providerId) {
        state.openCodeCheckedProviders.add(openCodeProviderKey(state, providerId));
        setOpenCodeProviderCheck(state, providerId, "checking");
      });
    }
    state.note = "Loading live model and reasoning options for " + kind + "…";
    state.noteTone = "warning";
    render(key);
    signal();
    var timedOut = false;
    Promise.resolve().then(function () {
      var background = auto === true || warm === true;
      var request = { kind: kind, automatic: manual !== true, background: background };
      if (selectedModelId) request.modelIds = [selectedModelId];
      function attempt() {
        var timeoutId;
        var timeout = new Promise(function (resolve, reject) {
          timeoutId = setTimeout(function () {
            timedOut = true;
            reject(new Error("Model refresh timed out for " + kind + " after " +
              Math.round(MODEL_REFRESH_TIMEOUT_MS / 1000) + " seconds; saved choices kept."));
          }, MODEL_REFRESH_TIMEOUT_MS);
        });
        return Promise.race([host.refreshAgentModels(request), timeout])
          .finally(function () { clearTimeout(timeoutId); });
      }
      return background ? refreshBackgroundModels(host, state.projectRoot, attempt, function () {
        return Array.from(state.nodes).some(function (node) { return node.isConnected; });
      }) : attempt();
    }).then(function (result) {
      // A failed, delayed, or timed-out attempt re-arms eager discovery so a
      // later panel refresh retries within the per-kind cooldown. Manual
      // refresh paths call loadModels directly and never consult this set.
      if (timedOut) { openCodeOutcome = "delayed"; state.autoModelRefreshAttempted.delete(kind); return; }
      if (result && result.superseded === true) {
        openCodeOutcome = "superseded";
        if (auto) state.autoModelRefreshAttempted.delete(kind);
        state.note = ""; state.noteTone = "neutral"; return;
      }
      if (result && result.cached === true) {
        openCodeOutcome = result.fresh === true ? "checked" : "delayed";
        if (result.fresh === true) { state.note = ""; state.noteTone = "neutral"; return; }
        state.note = "Model refresh delayed for " + kind + ". Saved choices remain available; Send checks current runtime availability.";
        state.noteTone = "warning";
        state.autoModelRefreshAttempted.delete(kind);
        return;
      }
      if (!result || result.refreshed !== true) state.autoModelRefreshAttempted.delete(kind);
      if (result && result.refreshed === true) {
        openCodeOutcome = "checked";
        inventoryLastSuccessAt = Date.now();
      }
      state.noteTone = result && result.refreshed === true ? "success" : "error";
      state.note = result && result.refreshed === true ? (state.selected.has(kind) ? "Model options loaded for " + kind + ". Existing choices stay selected if still offered; review before sending." : "Model options loaded for " + kind + ". No agent is selected.") :
        "Model options unavailable for " + kind + ": " + (result && result.error ? result.error : "host did not confirm");
    }, function (error) {
      state.autoModelRefreshAttempted.delete(kind);
      if (timedOut) {
        openCodeOutcome = "delayed";
        state.note = "Model refresh timed out for " + kind + "; saved choices kept and Send rechecks runtime availability.";
        state.noteTone = "warning";
        return;
      }
      state.note = "Model refresh failed: " + (error && error.message ? error.message : "unknown error");
      state.noteTone = "error";
    }).then(function () {
      state.loadingModels.delete(kind);
      var queuedOpenCodeProvider;
      if (kind === "opencode") {
        var providers = state.openCodeProvidersInFlight || new Set();
        if (state.projectRoot === openCodeProjectRoot && openCodeOutcome !== "superseded") {
          settleOpenCodeProviderChecks(state, providers, openCodeOutcome);
        } else {
          providers.forEach(function (providerId) {
            var providerKey = JSON.stringify([openCodeProjectRoot, providerId]);
            state.openCodeProviderChecks?.delete(providerKey);
            state.openCodeCheckedProviders?.delete(providerKey);
          });
        }
        queuedOpenCodeProvider = state.queuedOpenCodeProvider;
        state.queuedOpenCodeProvider = null;
        state.openCodeProviderCheck = null;
        state.openCodeProvidersInFlight = null;
      }
      render(key);
      signal();
      if (auto) { autoDiscoveryInFlight--; pumpAutoDiscovery(); }
      if (queuedOpenCodeProvider) {
        var agent = catalog(state).rows.find(function (row) { return row.kind === "opencode"; });
        checkMissingOpenCodeProvider(key, agent, queuedOpenCodeProvider);
      }
      restoreStartupSelections();
      scheduleInventoryRefresh();
    });
  }
  function needsModelDiscovery(agent) {
    return agent.status === "model-discovery-required" ||
      agent.status === "readiness-check-timed-out";
  }
  function needsAgentRetry(agent) {
    return agent && !(agent.pausePolicy && agent.pausePolicy.scope === 'all') &&
      agent.status !== 'startup-pending' &&
      (!agent.eligible || agent.writeState === 'unavailable' || agent.writeState === 'needs-refresh');
  }
  function projectChecksEligibilityOnDemand(state) {
    return !!state.projectRoot && !state.projectContextPending &&
      state.councilPresenceRoot === state.projectRoot && state.councilPresence === true;
  }
  function retryAgent(key, kind, checkEligibility) {
    var state = stateFor(key), host = bridge();
    if (state.loadingModels.has(kind) || !host || typeof host.retryAgent !== 'function') return Promise.resolve(false);
    var projectRoot = state.projectRoot;
    if (checkEligibility) {
      if (!state.projectRoot || state.projectContextPending) return Promise.resolve(false);
      state.checkingEligibility ||= new Set();
      state.checkingEligibility.add(kind);
    }
    state.loadingModels.add(kind);
    var failure = checkEligibility ? 'Could not confirm eligibility for ' : 'Could not restore ';
    state.note = (checkEligibility ? 'Checking eligibility for ' : 'Retrying ') + kind + '…';
    state.noteTone = 'warning'; render(key);
    return Promise.resolve().then(function () {
      if (stateFor(key) !== state || state.projectRoot !== projectRoot || state.projectContextPending)
        return { superseded: true };
      activateAgentProject(state, host);
      return host.retryAgent({ kind: kind });
    }).then(function (result) {
      if (result?.superseded || stateFor(key) !== state || state.projectRoot !== projectRoot) return false;
      var ok = result && result.refreshed === true;
      if (ok && (kind === 'grok-build' || kind === 'mcode')) {
        refreshTrustedHostRoutes(true).then(renderMountedCouncils);
      }
      state.note = ok ? kind + ' is ready.' : failure + kind + ': ' + (result && result.error || 'readiness was not confirmed');
      state.noteTone = ok ? 'success' : 'error';
      return ok;
    }, function (error) {
      if (stateFor(key) !== state || state.projectRoot !== projectRoot) return false;
      state.note = failure + kind + ': ' + (error && error.message || 'unknown error');
      state.noteTone = 'error'; return false;
    }).then(function (ok) {
      if (checkEligibility) state.checkingEligibility.delete(kind);
      state.loadingModels.delete(kind); render(key); signal();
      if (!checkEligibility) scheduleInventoryRefresh();
      return ok;
    });
  }
  function checkProjectlessEligibility(key, kind) {
    var state = stateFor(key), host = bridge();
    if (state.loadingModels.has(kind) || !host || typeof host.checkProjectlessAgent !== 'function') return Promise.resolve(false);
    activateAgentProject(state, host);
    state.checkingEligibility ||= new Set();
    state.eligibilityErrors ||= new Map();
    state.checkingEligibility.add(kind);
    state.eligibilityErrors.delete(kind);
    function failCheck(message) {
      state.eligibilityErrors.set(kind, message || "Eligibility was not confirmed.");
      state.note = "Check the Errors section.";
      state.noteTone = "warning";
      return false;
    }
    state.loadingModels.add(kind);
    state.note = ""; state.noteTone = "status"; render(key, null, true); signal();
    return Promise.resolve().then(function () {
      // Single-kind explicit check: verifies installed CLI and, where
      // applicable, separate adapter. Does not launch all adapters or fetch
      // all model catalogs. Success enables the card for model discovery;
      // missing/outdated stays unselectable with ACP-INSTALL.md guidance.
      var method = typeof host.checkProjectlessAgentWithRefresh === 'function' ? 'checkProjectlessAgentWithRefresh' : 'checkProjectlessAgent';
      return host[method]({ kind: kind, projectRoot: null });
    }).then(function (result) {
      var ok = result && result.ok === true;
      var ev = result && result.json ? result.json.evaluated : null;
      if (!ok || (ev && (ev.blocked || !ev.eligible))) {
        return failCheck(ev?.reason || result?.error);
      } else if (ev && ev.versionState === 'newer-advisory') {
        state.note = ev.reason || (kind + ' is ready (advisory for newer version).');
        state.noteTone = 'success';
        // After an advisory pass, trigger the normal model discovery for
        // this single kind so Send can follow through with live models.
        if (ev.eligible) {
          setTimeout(function() { if (state.selected.has(kind)) loadModels(key, kind, false, false); }, 50);
        }
      } else if (ok) {
        state.note = kind + ' passed projectless eligibility. Select its model and effort.';
        state.noteTone = 'success';
        // If the check already warmed the catalog, inventory is fresh; if
        // it only passed version gating, queue the single-kind model load.
        var agent = result.json?.agent;
        if (agent && agent.status === 'model-discovery-required' && state.selected.has(kind)) {
          setTimeout(function() { loadModels(key, kind, false, false); }, 50);
        }
      }
      return ok;
    }, function (error) {
      return failCheck(error?.message);
    }).then(function (ok) {
      state.checkingEligibility.delete(kind);
      state.loadingModels.delete(kind);
      // The host inventory for projectless already encodes the check result
      // so the next render reflects eligibility gating and the ACP-INSTALL
      // guidance. No other adapter is launched by this path.
      render(key, null, true); signal(); scheduleInventoryRefresh();
      return ok;
    });
  }
  async function retryUnhealthyAgents(key, kinds) {
    var queue = kinds.slice(), successes = 0;
    async function worker() {
      while (queue.length) if (await retryAgent(key, queue.shift())) successes++;
    }
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
    var state = stateFor(key);
    state.note = successes + ' of ' + kinds.length + ' agents are ready after retry.';
    state.noteTone = successes === kinds.length ? 'success' : 'warning'; render(key); signal();
  }
  function pumpAutoDiscovery() {
    while (autoDiscoveryQueue.length) {
      var next = autoDiscoveryQueue.shift();
      var state = stateFor(next.key);
      var mounted = Array.from(state.nodes).some(function (node) { return node.isConnected; });
      var list = catalog(state);
      var agent = list.rows.find(function (row) { return row.kind === next.kind; });
      // Drop stale queue entries: unmounted drafts, manually covered kinds,
      // and rows that no longer wait on discovery. A failed attempt re-arms
      // itself for a later panel refresh instead of requeueing here.
      if (!mounted || projectChecksEligibilityOnDemand(state) ||
          !state.selected.has(next.kind) || state.loadingModels.has(next.kind) ||
          state.autoModelRefreshAttempted.has(next.kind) ||
          !agent || agent.status !== "model-discovery-required" ||
          !list.host || typeof list.host.refreshAgentModels !== "function") continue;
      if (modelAutoRefreshCoolingDown(next.kind, state)) continue;
      state.autoModelRefreshAttempted.add(next.kind);
      autoDiscoveryInFlight++;
      loadModels(next.key, next.kind, true);
    }
  }
  function modelAttemptKey(state, kind) {
    return JSON.stringify([state && state.projectRoot || null, kind]);
  }
  function modelAutoRefreshCoolingDown(kind, state) {
    var agent = catalog(state).rows.find(function (row) { return row.kind === kind; });
    var observedAt = modelCatalogRefreshedAt(agent);
    if (Number.isFinite(observedAt) && Date.now() >= observedAt && Date.now() - observedAt < INVENTORY_FRESH_MS) return true;
    var attempted = compositeLastAttemptAt.get(modelAttemptKey(state, kind));
    if (!Number.isFinite(attempted)) return false;
    var windowMs = kind === "pi" ? PI_WARM_MS : INVENTORY_FRESH_MS;
    return Date.now() - attempted < windowMs;
  }
  function modelCatalogRefreshedAt(agent) {
    return agent && Number.isFinite(agent.catalogRefreshedAtMs) ? agent.catalogRefreshedAtMs :
      Date.parse(agent && agent.modelDiscovery && agent.modelDiscovery.observedAt);
  }
  function refreshPendingModels(key) {
    var state = stateFor(key);
    if (projectChecksEligibilityOnDemand(state)) return;
    var list = catalog(state);
    if (!list.host || typeof list.host.refreshAgentModels !== "function") return;
    // Warm catalogs for restored selections. Unselected agents wait for owner
    // interaction, even before the active project's context resolves.
    var pending = list.rows.filter(function (agent) {
      return state.selected.has(agent.kind) &&
        agent.status === "model-discovery-required" &&
        !state.loadingModels.has(agent.kind) && !state.autoModelRefreshAttempted.has(agent.kind) &&
        !modelAutoRefreshCoolingDown(agent.kind, state) &&
        !autoDiscoveryQueue.some(function (entry) { return entry.key === key && entry.kind === agent.kind; });
    });
    for (var i = 0; i < pending.length; i++) {
      autoDiscoveryQueue.push({ key: key, kind: pending[i].kind });
    }
    pumpAutoDiscovery();
  }
  function compositeWarmCandidates() {
    if (!visibleCouncil() || inventorySuspended) return [];
    var states = Array.from(taskDrafts.entries());
    var home = drafts.get(NEW_CHAT_DRAFT_KEY);
    if (home) states.push([NEW_CHAT_DRAFT_KEY, home]);
    var seen = new Set(), candidates = [];
    for (var pair of states) {
      var key = pair[0], state = pair[1];
      if (projectChecksEligibilityOnDemand(state)) continue;
      if (!Array.from(state.nodes).some(function (node) { return node.isConnected; })) continue;
      var listing = catalog(state);
      if (!listing.host || typeof listing.host.refreshAgentModels !== "function") continue;
      if ('agentProjectRoot' in listing.host && state.projectRoot !== listing.host.agentProjectRoot) continue;
      for (var kind of ["pi", "opencode"]) {
        var attemptKey = modelAttemptKey(state, kind);
        if (seen.has(attemptKey) || !state.selected.has(kind) || state.loadingModels.has(kind)) continue;
        var choice = state.configs.get(kind);
        var agent = listing.rows.find(function (row) { return row.kind === kind; });
        if (!choice || !agent || !(agent.eligible || agent.status === "model-discovery-required")) continue;
        seen.add(attemptKey);
        var observedAt = modelCatalogRefreshedAt(agent);
        var model = agent.modelOptions.find(function (entry) { return entry.id === choice.modelId; });
        // An unfinished preference is not a vanished pair. Reuse its ready
        // catalog until expiry while the owner chooses a model and effort.
        var unavailable = !!(choice.modelId && choice.effortId) &&
          (!model || !model.effortOptions.some(function (entry) { return entry.id === choice.effortId; }));
        var choiceSig = attemptKey + "␟" + (choice.providerId || "") + "␟" + (choice.modelId || "") + "␟" + (choice.effortId || "");
        // A choice the catalog durably cannot offer (no admitted route, effort
        // unavailable) parks after bounded warm attempts instead of spinning
        // forever; the row already explains the dead end honestly. A changed
        // choice carries a new signature and re-arms automatically.
        if (unavailable && (compositeUnofferedAttempts.get(choiceSig) || 0) >= COMPOSITE_UNOFFERED_WARM_CAP) continue;
        if (!unavailable) compositeUnofferedAttempts.delete(choiceSig);
        var warmMs = kind === "pi" ? PI_WARM_MS : INVENTORY_FRESH_MS;
        var retryMs = kind === "pi" ? PI_RETRY_MS : INVENTORY_FRESH_MS;
        var due = Number.isFinite(observedAt) ? observedAt + warmMs : Date.now();
        var attempted = compositeLastAttemptAt.get(attemptKey);
        if (Number.isFinite(attempted) && (unavailable || !Number.isFinite(observedAt) || observedAt < attempted))
          due = Math.max(due, attempted + retryMs);
        candidates.push({ key: key, kind: kind, due: due, unoffered: unavailable, choiceSig: choiceSig });
      }
    }
    return candidates;
  }
  function scheduleCompositeWarmRefresh() {
    if (compositeWarmTimer !== null) { clearTimeout(compositeWarmTimer); compositeWarmTimer = null; }
    var candidates = compositeWarmCandidates();
    if (!candidates.length) return;
    var due = Math.min.apply(null, candidates.map(function (entry) { return entry.due; }));
    compositeWarmTimer = setTimeout(function () {
      compositeWarmTimer = null;
      if (!visibleCouncil()) return;
      var now = Date.now();
      for (var entry of compositeWarmCandidates()) {
        if (entry.due <= now) {
          if (entry.unoffered) compositeUnofferedAttempts.set(entry.choiceSig,
            (compositeUnofferedAttempts.get(entry.choiceSig) || 0) + 1);
          loadModels(entry.key, entry.kind, false, false, null, true);
        }
      }
      scheduleCompositeWarmRefresh();
    }, Math.max(0, due - Date.now()));
    if (compositeWarmTimer && typeof compositeWarmTimer.unref === "function") compositeWarmTimer.unref();
  }
  function projectCouncilError(reason) {
    var message = typeof reason === "string" && reason.trim() ? reason.trim() : "the host did not explain why";
    return "Project council was not loaded: " + message.replace(/\s+/g, " ").slice(0, 900) +
      ". Your current council selection was not changed.";
  }
  function clearRoleSettingsError(state) {
    var error = state.presetSettingsError;
    if (error && state.noteTone === "error" &&
        (state.note === error || state.note === error + ". Saved models remain; no access was granted.")) {
      state.note = ""; state.noteTone = "neutral";
    }
    state.presetSettingsError = null;
  }
  function discardMissingCouncilSettings(state) {
    clearRoleSettingsError(state);
    state.pendingCustomRoleSettings = false;
    state.turnPolicy = null; state.councilPreferences = null; state.projectRoleSeats = null;
    state.projectCouncilSignature = null; state.roleParallelCounts = null;
    resetRoleScope(state);
  }
  // Last host-verified source branch per project, kept across app restarts as
  // an advisory display value only. The key is an opaque digest of the root, so
  // no filesystem path reaches storage; the host never receives this value and
  // every lookup still replaces it.
  var PROJECT_BRANCH_KEY = "codex-linux-acp-project-branch-v1", PROJECT_BRANCH_MAX = 32;
  function projectRootDigest(root) {
    var a = 0x811c9dc5, b = 0x9747b28c;
    for (var i = 0; i < root.length; i++) {
      var c = root.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193) >>> 0; b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
    }
    return a.toString(16) + b.toString(16) + root.length.toString(16);
  }
  function readProjectBranches() {
    try {
      var parsed = JSON.parse(globalThis.localStorage.getItem(PROJECT_BRANCH_KEY));
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(function (entry) {
        return Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string" &&
          entry[1].length > 0 && entry[1].length <= 200 && !/[\u0000-\u001f]/.test(entry[1]);
      }).slice(-PROJECT_BRANCH_MAX);
    } catch (_) { return []; }
  }
  var projectBranchCache = {
    get: function (root) {
      var digest = projectRootDigest(root), found = readProjectBranches().find(function (entry) {
        return entry[0] === digest;
      });
      return found ? found[1] : null;
    },
    set: function (root, branch) {
      var digest = projectRootDigest(root), entries = readProjectBranches().filter(function (entry) {
        return entry[0] !== digest;
      });
      if (branch) entries.push([digest, branch]);
      try { globalThis.localStorage.setItem(PROJECT_BRANCH_KEY, JSON.stringify({ v: 1,
        entries: entries.slice(-PROJECT_BRANCH_MAX) })); } catch (_) {}
    },
  };
  // Apply one Git answer for this exact project. While a lookup is pending the
  // verified last-known branch shows as stale; once it fails it reads Unavailable.
  function applyProjectBranch(state, root, result) {
    var git = result.gitCheckout === true;
    var named = typeof result.projectBranch === "string" && result.projectBranch.length > 0;
    var status = !git ? "not-git" : result.branchState === "detached" ? "detached"
      : named && result.branchState !== "unavailable" ? "known" : "unavailable";
    state.branchRoot = root; state.projectGitCheckout = git; state.branchStale = false;
    state.projectBranch = status === "known" ? result.projectBranch : null;
    state.branchStatus = status;
    // A Git failure keeps the last verified branch for the next start; any other
    // host answer replaces it, so a moved or detached HEAD never resurfaces stale.
    if (result.branchState !== "unavailable") projectBranchCache.set(root, state.projectBranch);
  }
  function checkProjectBranch(key, force) {
    var state = stateFor(key), host = bridge(), root = state.projectRoot;
    if (!root || state.projectContextPending || !host || typeof host.projectCouncilPresence !== "function") return;
    if (!force && state.branchRoot === root && (state.branchStatus === "known" || state.branchLookupPending)) return;
    var seq = state.branchSeq = (state.branchSeq || 0) + 1;
    if (state.branchRoot !== root) {
      // The last verified answer for this exact project shows immediately as
      // last known; another project's answer is never reused.
      var cached = projectBranchCache.get(root);
      state.branchRoot = root; state.projectBranch = cached || null; state.projectGitCheckout = !!cached;
      state.branchStatus = cached ? "known" : "pending"; state.branchStale = !!cached;
    } else if (state.projectBranch) state.branchStale = true;
    else state.branchStatus = "pending";
    state.branchLookupPending = true;
    var timer = null, settled = false;
    function finish(apply) {
      if (settled || state.branchSeq !== seq || state.projectRoot !== root) return;
      settled = true; state.branchLookupPending = false;
      if (timer !== null) clearTimeout(timer);
      apply(); render(key); signal();
    }
    function failed() {
      // A lookup that fails never keeps showing an unverified branch.
      finish(function () { state.projectBranch = null; state.branchStale = false; state.branchStatus = "unavailable"; });
    }
    if (typeof setTimeout === "function") timer = setTimeout(failed, 8000);
    Promise.resolve().then(function () { return host.projectCouncilPresence({ projectRoot: root }); }).then(function (result) {
      if (!result || typeof result.present !== "boolean") throw new Error("Project branch could not be checked");
      finish(function () { applyProjectBranch(state, root, result); });
    }).catch(failed);
  }
  function checkProjectCouncilPresence(key, force) {
    var state = stateFor(key), host = bridge(), root = state.projectRoot;
    if (!root || state.projectContextPending || !host || typeof host.projectCouncilPresence !== 'function') return;
    if (!force && state.councilPresenceRoot === root) return;
    var seq = state.councilPresenceSeq = (state.councilPresenceSeq || 0) + 1;
    if (state.councilPresenceRoot !== root) {
    }
    state.councilPresenceRoot = root; state.councilPresence = null; state.councilPresenceError = false;
    Promise.resolve().then(function () { return host.projectCouncilPresence({ projectRoot: root }); }).then(function (result) {
      if (state.councilPresenceSeq !== seq || state.projectRoot !== root) return;
      if (state.projectContextPending) { state.councilPresenceRoot = null; return; }
      if (!result || typeof result.present !== 'boolean') throw new Error('Council presence could not be checked');
      state.councilPresence = result.present;
      applyProjectBranch(state, root, result);
      if (!result.present) {
        // A vanished project council cannot continue to provide roles. Keep
        // the selected agents and their independently chosen access modes.
        state.presetSettingsSeq = (state.presetSettingsSeq || 0) + 1;
        state.presetSettingsPromise = null; state.optionalRoleSettingsPromise = null;
        discardMissingCouncilSettings(state);
        if (state.startupRestore && state.startupRestore.saved)
          discardMissingCouncilSettings(state.startupRestore.saved);
      } else if (acpIsEnabled(key)) {
        // Reopened chats can already have models selected. Hydrate the role
        // editor even if the owner never clicks an agent in this mount.
        loadCustomRoleSettings(key);
      }
      render(key); signal();
    }).catch(function () {
      if (state.councilPresenceSeq !== seq || state.projectRoot !== root) return;
      if (state.projectContextPending) { state.councilPresenceRoot = null; return; }
      state.councilPresenceError = true;
      render(key); signal();
    });
  }
  function loadCustomRoleSettings(key, explicit) {
    var state = stateFor(key), host = bridge();
    if (state.councilPresenceRoot === state.projectRoot && (state.councilPresence === false || state.councilPresenceError)) return;
    if (state.turnPolicy || state.presetSettingsPromise) {
      state.pendingCustomRoleSettings = false;
      return;
    }
    if (state.loadingCouncil || !state.projectRoot || state.projectContextPending) {
      state.pendingCustomRoleSettings = true;
      return;
    }
    if (!host || typeof host.loadCouncilDefaults !== 'function') return;
    state.pendingCustomRoleSettings = false;
    var root = state.projectRoot, seq = state.presetSettingsSeq = (state.presetSettingsSeq || 0) + 1, deadline;
    state.presetSettingsError = null;
    state.presetSettingsPromise = Promise.race([
      Promise.resolve().then(function () { return host.loadCouncilDefaults({ projectRoot: root }); }),
      new Promise(function (_, reject) { deadline = setTimeout(function () { reject(new Error('Role settings timed out; try Enable role controls again')); }, 90000); })
    ]).then(function (result) {
      if (state.presetSettingsSeq !== seq || state.projectRoot !== root || state.projectContextPending) return;
      if (!result || result.loaded !== true) throw new Error(result && result.error ? result.error :
        'The host did not confirm the project role policy');
      // Import authority limits, never the roster or its write consent. Model edits may continue while loading.
      var previousPreferences = state.councilPreferences;
      setProjectRoleDefaults(state, result);
      if (!state.turnPolicy || !state.councilPreferences) throw new Error('The host returned no usable role policy');
      if (state.councilPreferences !== previousPreferences) {
        COUNCIL_ROLES.forEach(function (role) {
          state.councilPreferences.selectedMembers[role[0]] = [];
          state.councilPreferences.parallelAgents[role[0]] = 0;
        });
      }
    }).catch(function (error) {
      if (state.presetSettingsSeq !== seq || state.projectRoot !== root) return;
      // Role controls are optional. Failure to load them must not prevent
      // selected, unassigned agents from being sent.
      state.presetSettingsError = null;
      if (explicit) { state.note = 'Role controls are unavailable: ' + error.message; state.noteTone = 'warning'; }
    }).then(function () {
      clearTimeout(deadline);
      if (state.presetSettingsSeq !== seq) return;
      state.presetSettingsPromise = null;
      state.optionalRoleSettingsPromise = null;
      render(key); signal();
    });
    state.optionalRoleSettingsPromise = explicit ? null : state.presetSettingsPromise;
    render(key); signal();
  }
  function loadProjectCouncil(key, automatic, refreshRetry, liveResult) {
    var state = stateFor(key), host = bridge();
    if (state.loadingCouncil) return;
    if (!automatic && !liveResult) activateAgentProject(state, host);
    state.presetSettingsSeq = (state.presetSettingsSeq || 0) + 1;
    state.presetSettingsPromise = null; state.presetSettingsError = null;
    if (!automatic) state.pendingCustomRoleSettings = false;
    if (!state.projectRoot || state.projectContextPending) {
      state.note = projectCouncilError(state.projectContextPending ? "waiting for project metadata" :
        "this task does not expose a local project checkout");
      state.noteTone = "error";
      render(key);
      signal();
      return;
    }
    if (!host || typeof host.loadCouncilDefaults !== "function") {
      state.note = projectCouncilError("this Desktop runtime has no project-council import route");
      state.noteTone = "error";
      render(key);
      signal();
      return;
    }
    var requestedProjectRoot = state.projectRoot;
    var loadSeq = state.councilLoadSeq = (state.councilLoadSeq || 0) + 1;
    state.councilLoadDraft = councilDraftSignature(state);
    var liveDraft = liveResult && projectFavouriteDraft(state);
    state.councilLoadInvalidated = false;
    state.councilStartupPending = false;
    var active = true, deadline, expireLoad, cancelLoad, automaticIntent = false, waitingInventory = null, waitingModels = null,
      deferredInventory = null, deferredModels = false, discoveryKindsInFlight = [], startupDeferred = false, councilModelLoads = new Set();
    function assertCurrentLoad() {
      if (!active || state.councilLoadSeq !== loadSeq) throw new Error("this council load has expired; try again");
      if (state.projectContextPending || state.projectRoot !== requestedProjectRoot) throw new Error("the task project changed while its council was loading; load the current project council again");
      if (state.councilLoadInvalidated || state.councilLoadDraft !== councilDraftSignature(state))
        throw new Error("your council choices changed while loading; load again to replace them");
      if (liveDraft && liveDraft !== projectFavouriteDraft(state))
        throw new Error("Your council draft changed while refreshing. Current choices were kept");
    }
    state.loadingCouncil = true;
    state.councilLoadWarnings = null;
    if (!automatic) { state.note = "Loading project council preferences…"; state.noteTone = "warning"; }
    render(key);
    signal();
    state.councilLoadPromise = Promise.race([Promise.resolve().then(function () {
      return liveResult || host.loadCouncilDefaults({ projectRoot: requestedProjectRoot });
    }).then(async function (result) {
      assertCurrentLoad();
      if (state.projectRoot !== requestedProjectRoot) {
        throw new Error("the task project changed while its council was loading; load the current project council again");
      }
      if (!result || result.loaded !== true) {
        throw new Error(result && result.error ? result.error : "the host did not confirm the project council");
      }
      if (!Array.isArray(result.defaults)) throw new Error("the host returned an invalid council declaration");
      if (automatic && result.autoWorkhorseWrites !== true) { assertCurrentLoad(); setProjectRoleDefaults(state, result); return; }
      automaticIntent = result.autoWorkhorseWrites === true;
      var defaults = result.defaults;
      if (defaults.length > 64) throw new Error("project council exceeds 64 model/effort pairs");
      if (!defaults.length && !liveResult) throw new Error("The project council config.jsonc defines no agent seats");
      var seen = new Map();
      for (var i = 0; i < defaults.length; i++) {
        var item = defaults[i];
        if (!item || typeof item.kind !== "string" || typeof item.modelId !== "string" ||
            typeof item.effortId !== "string") throw new Error("the host returned an invalid council tuple");
        var tupleKey = JSON.stringify([item.kind, item.modelId, item.effortId]);
        if (seen.has(tupleKey)) continue;
        seen.set(tupleKey, item);
      }
      defaults = Array.from(seen.values());
      var tupleCounts = new Map();
      defaults.forEach(function (item) {
        var count = (tupleCounts.get(item.kind) || 0) + 1;
        if (count > MAX_COUNCIL_CHOICES) throw new Error(item.kind + " exceeds ten model/effort pairs");
        tupleCounts.set(item.kind, count);
      });
      if (defaults.length > 64) throw new Error("project council exceeds 64 model/effort pairs");
      // An explicit inventory check owns availability until it settles.
      if (!liveResult && (host.agentInventoryPending === true || host.agentInventoryReady === false) &&
          typeof host.refreshEligibleAgents === "function") {
        waitingInventory = host.refreshEligibleAgents({ waitForCompletion: true });
        await waitingInventory;
        waitingInventory = null;
        assertCurrentLoad();
        // Model discovery has its own bounded wait; cold router startup must
        // not consume it before the first catalog is available.
        clearTimeout(deadline);
        deadline = setTimeout(expireLoad, 90000);
      }
      else if (!liveResult && inventoryInFlight) await inventoryInFlight;
      assertCurrentLoad();
      var before = catalog(state);
      var discoveryFailures = new Map();
      var discoveryKinds = new Set();
      var needsDiscovery = defaults.filter(function (item) {
        if (liveResult) return false;
        var row = before.rows.find(function (agent) { return agent.kind === item.kind; });
        if (!row || row.eligible || !needsModelDiscovery(row) || discoveryKinds.has(item.kind)) return false;
        // A timed-out runtime check is not a missing model catalog. Keep the
        // owner's retry control, but do not start another probe on each mount.
        if (automatic && row.status === "readiness-check-timed-out") return false;
        discoveryKinds.add(item.kind); return true;
      });
      if (needsDiscovery.length) {
        discoveryKindsInFlight = needsDiscovery.map(function (item) { return item.kind; });
        state.note = "Loading project model choices…";
        state.noteTone = "warning";
        render(key);
        if (typeof host.refreshAgentModels !== "function") {
          needsDiscovery.forEach(function (item) { discoveryFailures.set(item.kind, "live model discovery is unavailable"); });
        }
        waitingModels = Promise.all(needsDiscovery.map(function (item) {
          if (discoveryFailures.has(item.kind)) return { error: discoveryFailures.get(item.kind) };
          var alreadyLoading = state.loadingModels.has(item.kind);
          if (!alreadyLoading) councilModelLoads.add(item.kind);
          state.loadingModels.add(item.kind);
          render(key);
          return refreshBackgroundModels(host, requestedProjectRoot, function () {
            return host.refreshAgentModels({ kind: item.kind, automatic: true, background: true });
          }, function () {
            return state.councilLoadSeq === loadSeq && !state.councilLoadInvalidated;
          })
            .catch(function (error) { return { error: (error && error.message) || "model discovery failed" }; })
            .finally(function () {
              if (councilModelLoads.delete(item.kind)) state.loadingModels.delete(item.kind);
            });
        }));
        var refreshed = await waitingModels;
        waitingModels = null;
        for (var r = 0; r < refreshed.length; r++) {
          var discovered = catalog(state).rows.find(function (row) { return row.kind === needsDiscovery[r].kind; });
          if (!discovered || !discovered.eligible) {
            discoveryFailures.set(needsDiscovery[r].kind, "model discovery failed: " +
              (refreshed[r] && refreshed[r].error ? refreshed[r].error : discovered && discovered.reason || "host did not confirm"));
          }
        }
      }
      assertCurrentLoad();
      if (automatic && state.selected.size) {
        setProjectWriteDefaults(state, result, true);
        restoreProjectWrites(state, catalog(state).rows);
        return;
      }
      var live = catalog(state), selected = new Set(), configs = new Map(), skipped = [];
      var declared = new Map(), conflicts = [], unsupported = [], heldAccess = 0;
      for (var d = 0; d < defaults.length; d++) {
        var choice = defaults[d];
        var agent = live.rows.find(function (row) { return row.kind === choice.kind; });
        if (!agent || !agent.eligible) {
          skipped.push({ choice: choice, reason: discoveryFailures.get(choice.kind) || agent && agent.reason || "agent is not currently available" });
          continue;
        }
        var model = agent.modelOptions.find(function (entry) { return entry.id === choice.modelId; });
        if (!model) {
          skipped.push({ choice: choice, reason: "model is not in the current live catalog; refresh models or update the project council" });
          continue;
        }
        if (!model.effortOptions.some(function (entry) { return entry.id === choice.effortId; })) {
          skipped.push({ choice: choice, reason: "reasoning effort is not offered for this model" });
          continue;
        }
        selected.add(choice.kind);
        if (choice.accessConflict === true) conflicts.push(choice);
        else if (validChoiceAccess(choice.access)) {
          if (accessNeedsEffort(choice.effortId, choice.access)) unsupported.push(choice);
          else declared.set(JSON.stringify([choice.kind, choice.modelId, choice.effortId]), choice.access);
        }
        var tuple = { providerId: choice.kind === "opencode" ? choice.modelId.split("/")[0] : "",
          modelId: choice.modelId, effortId: choice.effortId,
          catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision };
        var primary = configs.get(choice.kind);
        if (!primary) configs.set(choice.kind, tuple);
        else {
          var alternatives = (primary.alternatives || []).concat([tuple]);
          if (alternatives.length >= MAX_COUNCIL_CHOICES) throw new Error(choice.kind + " exceeds ten model/effort pairs");
          configs.set(choice.kind, Object.assign({}, primary, { alternatives: alternatives }));
        }
      }
      state.councilLoadWarnings = skipped.map(function (entry) {
        return entry.choice.kind + " / " + entry.choice.modelId + " / " + entry.choice.effortId + ": " + entry.reason;
      }).concat(conflicts.map(function (choice) {
        return choice.kind + " / " + choice.modelId + " / " + choice.effortId +
          ": roles declare different access, so none was applied; choose it for this choice";
      }), unsupported.map(function (choice) {
        return choice.kind + " / " + choice.modelId +
          ": access needs a reasoning effort, so it was not applied; choose an effort, then set access";
      }));
      if (!selected.size && (defaults.length || !liveResult)) throw new Error("no configured choices are currently available. " + state.councilLoadWarnings.join("; "));
      // Every successful click replaces the draft with the latest project
      // declaration. Manual overrides remain possible, and clicking this
      // button again deliberately resets those overrides.
      // A refresh retry is not that click, so read the owner's access first.
      var previous = new Set(), kept = new Map();
      if (refreshRetry) {
        previous = new Set(trustedHostTuples(state).map(function (tuple) { return tuple.key; }));
        kept = splitChoiceAccess(configsWithAccess(state, Array.from(state.configs))).declared;
      }
      state.selected = selected;
      state.configs = configs;
      pruneDeepSeekTeamworkChoices(state, automatic ? configs.get("deepseek") : null);
      state.projectCouncilSignature = councilDraftSignature(state);
      state.roleMemberEditors = new Set();
      if (state.nativeWrites) state.nativeWrites.clear();
      if (state.toolNetworkDisabled) state.toolNetworkDisabled.clear();
      if (!automatic && state.writePreferences) state.writePreferences.clear();
      if (!automatic) {
        state.councilPreferences = null; state.roleParallelCounts = null;
        resetRoleScope(state);
      }
      setProjectWriteDefaults(state, result, automatic === true);
      // An automatic load or refresh retry never goes past what auto-writes
      // already selects. Other settings need the owner's own load.
      if (automatic || refreshRetry) declared.forEach(function (access, tupleKey) {
        if (previous.has(tupleKey)) {
          // Keep what the draft shows, including a folder choice.
          if (kept.has(tupleKey)) declared.set(tupleKey, kept.get(tupleKey));
          else declared.delete(tupleKey);
          return;
        }
        if (access.mode === "sandboxed" && (access.target === "read-only" ||
            access.target === "isolated-worktree" && state.projectWriteDefaults.has(tupleKey))) return;
        declared.delete(tupleKey);
        heldAccess += 1;
      });
      // Conflicting or unsupported access leaves the choice read-only. A refresh
      // retry keeps what the owner picked after first seeing that.
      var unresolved = conflicts.concat(unsupported).map(function (choice) {
        return JSON.stringify([choice.kind, choice.modelId, choice.effortId]);
      });
      var held = unresolved.filter(function (tupleKey) {
        if (!refreshRetry || !previous.has(tupleKey) || !state.heldChoiceAccess?.has(tupleKey)) return true;
        if (kept.has(tupleKey)) declared.set(tupleKey, kept.get(tupleKey));
        return false;
      });
      state.heldChoiceAccess = new Set(unresolved);
      applyChoiceAccess(state, declared);
      holdChoiceAccess(state, held);
      restoreWritePreferences(state, live.rows);
      restoreProjectWrites(state, live.rows);
      armNewChatDraft(key, state);
      state.note = "Loaded " + selected.size + " agent choice(s) from this project's council. " +
        (skipped.length ? "Skipped " + skipped.length + " unavailable choice(s). " : "") +
        "Review or override them before Send; no ACP access was granted." + accessLoadNote(declared) +
        (heldAccess ? " Load project council yourself to apply " + heldAccess + " held access setting(s)." : "") +
        (conflicts.length ? " " + conflicts.length + " choice(s) have conflicting access across roles." : "") +
        (unsupported.length ? " " + unsupported.length + " choice(s) have access that needs a reasoning effort." : "");
      state.noteTone = skipped.length || conflicts.length || unsupported.length || heldAccess ? "warning" : "success";
      rememberProjectConfigSource(state, "project");
    }), new Promise(function (_, reject) {
      expireLoad = function () {
        active = false;
        if (waitingModels || waitingInventory && host.agentInventoryPending === true) {
          startupDeferred = true;
          state.councilStartupPending = true;
          deferredInventory = waitingModels || waitingInventory;
          deferredModels = Boolean(waitingModels);
          // The bridge still owns startup. Resume this exact unchanged draft
          // once it settles, rather than launching another inventory on timeout.
          reject(new Error(waitingModels
            ? "Project model discovery is still running; the council will load automatically when it finishes"
            : "ACP startup is still checking agents; the project council will load automatically when it finishes"));
        } else reject(new Error("the host did not finish loading within 90 seconds; try again"));
      };
      deadline = setTimeout(expireLoad, 90000);
    }), new Promise(function (resolve) {
      cancelLoad = function () { active = false; resolve(); };
      state.cancelCouncilLoad = cancelLoad;
    })]).catch(function (error) {
      if (state.councilLoadSeq !== loadSeq || key === NEW_CHAT_DRAFT_KEY && state.projectRoot === null) return;
      if (!automatic || automaticIntent) {
        state.note = startupDeferred ? error.message : projectCouncilError(error && error.message ? error.message : "unknown error");
        state.noteTone = startupDeferred ? "warning" : "error";
      }
    }).then(function () {
      active = false;
      clearTimeout(deadline);
      if (state.cancelCouncilLoad === cancelLoad) state.cancelCouncilLoad = null;
      councilModelLoads.forEach(function (kind) { state.loadingModels.delete(kind); });
      councilModelLoads.clear();
      state.loadingCouncil = false;
      if (!startupDeferred && state.pendingCustomRoleSettings && !state.turnPolicy &&
          state.projectRoot && !state.projectContextPending) {
        state.pendingCustomRoleSettings = false;
        loadCustomRoleSettings(key);
        return;
      }
      render(key);
      signal();
      if (startupDeferred) return Promise.resolve(deferredInventory).then(function (settled) {
        if (state.councilLoadSeq !== loadSeq) return;
        if (state.projectRoot !== requestedProjectRoot || state.councilLoadInvalidated ||
            state.councilLoadDraft !== councilDraftSignature(state)) { state.councilStartupPending = false; return; }
        if (deferredModels) {
          var failures = discoveryKindsInFlight.map(function (kind, index) {
            var row = catalog(state).rows.find(function (agent) { return agent.kind === kind; });
            return row && row.eligible ? null : kind + ": " +
              (settled && settled[index] && settled[index].error || row && row.reason || "model discovery did not confirm availability");
          }).filter(Boolean);
          if (failures.length) {
            state.councilStartupPending = false;
            state.note = projectCouncilError(failures.join("; "));
            state.noteTone = "error";
            render(key);
            signal();
            return;
          }
        }
        loadProjectCouncil(key, automatic, refreshRetry);
        // Send continues to await the resumed load, even though the picker
        // released its controls at the startup deadline.
        return state.councilLoadPromise;
      }, function (error) {
        if (state.councilLoadSeq !== loadSeq || state.projectRoot !== requestedProjectRoot) return;
        state.councilStartupPending = false;
        state.note = projectCouncilError(error && error.message ? error.message : "agent inventory failed");
        state.noteTone = "error";
        render(key); signal();
      });
    });
    return state.councilLoadPromise;
  }
  function createProviderUsageSection(key, state, host) {
    if (!host || typeof host.checkProviderUsage !== "function" || state.projectContextPending) return null;
    var providers = [["claude-code", "Claude Code"], ["agy", "Antigravity CLI"], ["muse", "Muse Code"], ["grok-build", "Grok Build"]];
    var agentStates = catalog(state).agentStates;
    if (state.projectRoot || agentStates) {
      providers = providers.filter(function (provider) { return agentStates?.[provider[0]] === "enabled"; });
    }
    if (!providers.length) return null;
    var cards = el("div");
    cards.setAttribute("data-acp-provider-usage-cards", "");
    if (!state.providerUsage) state.providerUsage = new Map();
    providers.forEach(function (provider) {
      var kind = provider[0], name = provider[1];
      var result = state.providerUsage.get(kind), row = el("div"), actions = el("div");
      row.setAttribute("data-acp-provider-usage-row", kind);
      actions.setAttribute("data-acp-provider-usage-header", "");
      actions.appendChild(el("strong", name));
      var button = el("button", result?.pending ? "Checking…" : "Check now");
      button.type = "button";
      button.setAttribute("data-acp-focus", kind + ":check-usage");
      button.setAttribute("aria-label", "Check " + name + " usage limits now");
      button.disabled = !!result?.pending;
      button.addEventListener("click", function () {
        if (state.providerUsage.get(kind)?.pending) return;
        state.providerUsage.set(kind, { ...state.providerUsage.get(kind), pending: true });
        render(key, null, true);
        Promise.resolve().then(function () { return host.checkProviderUsage({ kind: kind }); }).then(function (reply) {
          var json = reply?.json || {};
          state.providerUsage.set(kind, reply?.ok === true && Array.isArray(json.limits) && json.limits.length ? json :
            { error: reply?.error || "Usage limits are unavailable." });
        }, function () {
          state.providerUsage.set(kind, { error: "Could not check usage limits." });
        }).finally(function () { render(key, null, true); });
      });
      actions.appendChild(button);
      row.appendChild(actions);
      var status = el("div");
      status.setAttribute("role", "status");
      status.setAttribute("data-acp-provider-usage-status", "");
      if (result?.limits) {
        var items = el("ul");
        result.limits.forEach(function (limit) {
          var item = el("li"), details = el("div");
          details.setAttribute("data-acp-quota-details", "");
          details.appendChild(el("span", limit.label));
          var remaining = Number.isFinite(limit.usedPercent) ?
            Math.round((100 - Math.min(100, Math.max(0, limit.usedPercent))) * 10) / 10 : null;
          var value = el("strong", remaining == null ? "Unavailable" : remaining + "% left");
          details.appendChild(value);
          item.appendChild(details);
          if (remaining != null) {
            var track = el("div");
            track.setAttribute("data-acp-quota-track", "");
            track.setAttribute("role", "progressbar");
            track.setAttribute("aria-label", name + " " + limit.label);
            track.setAttribute("aria-valuenow", String(remaining));
            track.setAttribute("aria-valuetext", remaining + "% left");
            track.setAttribute("style", "--acp-quota-remaining:" + remaining + "%");
            item.appendChild(track);
          }
          var resetTime = limit.resetsAt ? new Date(limit.resetsAt) : null;
          var reset = resetTime && Number.isFinite(resetTime.getTime()) ? resetTime.toLocaleString(undefined, {
            month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
          }) : limit.resetLabel;
          if (reset) item.appendChild(el("small", "Resets " + reset));
          items.appendChild(item);
        });
        status.appendChild(items);
      }
      if (result?.pending || result?.error || result?.checkedAt) {
        status.appendChild(el("small", result.pending ? "Checking account limits…" : result.error ||
          "Checked " + new Date(result.checkedAt).toLocaleTimeString()));
      }
      row.appendChild(status);
      var account = el("small", "Uses the desktop " + name + " sign-in.");
      account.setAttribute("data-acp-quota-account", "");
      row.appendChild(account);
      cards.appendChild(row);
    });
    var section = createCollapsibleSection({
      title: "Usage limits",
      ariaLabel: "Usage limits",
      sectionAttr: "data-acp-provider-usage",
      toggleFocusId: "usage-limits-toggle",
      expanded: state.providerUsageExpanded !== false,
      onToggle: function (expanded) {
        state.providerUsageExpanded = expanded;
        render(key, null, true);
      }
    });
    section.body.appendChild(cards);
    return section;
  }

  function refreshAgentAuth(key, kind) {
    var state = stateFor(key), host = bridge();
    var name = kind === "mcode" ? "MiniMax Code" : "Grok Build";
    if (state.loadingAuth.has(kind) || !host || typeof host.refreshAgentAuth !== "function") return;
    state.loadingAuth.add(kind);
    state.note = "Checking " + name + " authentication…";
    state.noteTone = "neutral";
    render(key); signal();
    Promise.resolve().then(function () { return host.refreshAgentAuth({ kind: kind }); }).then(function (result) {
      if (result && result.refreshed === true) {
        state.note = result.authRefresh ? (result.authRefreshed ? name + " authentication refreshed." : name + " authentication is current.") : "Grok login rechecked.";
        if (result.authRefresh && result.routeReady === false) state.note += " The agent's runtime or model check still needs attention.";
        state.noteTone = "success";
        return;
      }
      var reason = result && (result.reason || result.error) ? result.reason || result.error : "host did not confirm";
      var ownerLogin = result && result.authRefresh && result.authRefresh.ownerLoginRequired;
      var guidance = ownerLogin ? "Sign in with " + (kind === "mcode" ? "mcode" : "grok login --oauth") + " in a terminal, then retry here." :
        reason === "Grok subscription login is absent or expires within five minutes" ? "Run grok login in a terminal, then recheck here; Desktop does not need to restart." :
        /shutting down/i.test(reason) ? "Wait for shutdown to finish before retrying." :
        /model|catalog/i.test(reason) ? "Model discovery failed; use Refresh models for details." :
        result && result.authRefresh ? "Check the connection or runtime, then retry. No model prompt was sent." :
        "Review this runtime error before rechecking; a new login may not fix it.";
      state.note = name + " auth refresh did not succeed: " + reason + ". " + guidance;
      state.noteTone = "error";
    }, function () {
      state.note = name + " auth refresh failed. Check the connection and retry.";
      state.noteTone = "error";
    }).then(function () {
      state.loadingAuth.delete(kind); refresh(key); signal();
      refreshTrustedHostRoutes(true).then(renderMountedCouncils);
    });
  }
  function setAgentAuthAutomatic(key, kind, enabled) {
    var state = stateFor(key), host = bridge();
    if (!host || typeof host.setAgentAuthAutomatic !== "function" || state.loadingAuthSettings.has(kind)) return;
    state.loadingAuthSettings.add(kind); render(key);
    Promise.resolve(host.setAgentAuthAutomatic({ kind: kind, enabled: enabled })).then(function (result) {
      if (!result || result.configured !== true) {
        state.note = "Could not save automatic auth refresh. " + (result && result.error || "Retry the setting.");
        state.noteTone = "error";
      }
    }, function () { state.note = "Could not save automatic auth refresh."; state.noteTone = "error"; })
      .then(function () { state.loadingAuthSettings.delete(kind); render(key); signal(); });
  }
  function authRefreshState(value) {
    if (!value || value.supported !== true || typeof value.automatic !== "boolean") return null;
    var result = { supported: true, automatic: value.automatic,
      status: ["unknown", "current", "refreshed", "refreshing", "needs-login", "retry-later", "paused"].indexOf(value.status) >= 0 ? value.status : "unknown",
      ownerLoginRequired: value.ownerLoginRequired === true, cleanupUnconfirmed: value.cleanupUnconfirmed === true };
    if (typeof value.reasonCode === "string" && /^[A-Z_]{1,80}$/.test(value.reasonCode)) result.reasonCode = value.reasonCode;
    return result;
  }
  function currentConfig(state, agent) {
    var config = state.configs.get(agent.kind);
    // Seed only an unambiguous admitted tuple. Two models or several efforts
    // require an explicit owner choice before preparing a grant.
    // Preserve restored choices, including unfinished or stale preferences.
    if (!config && agent.kind === "muse" && agent.eligible &&
        /^[0-9a-f]{64}$/.test(agent.catalogRevision || "") &&
        /^[0-9a-f]{64}$/.test(agent.runtimeRevision || "") &&
        agent.modelOptions.length === 1 &&
        agent.modelOptions[0].effortOptions.length === 1) {
      config = { modelId: agent.modelOptions[0].id, effortId: agent.modelOptions[0].effortOptions[0].id,
        catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision };
      state.configs.set(agent.kind, config);
    }
    // OpenCode is the only ACP route whose owner-facing model selection is
    // split into provider then model. Older picker builds derived the first
    // model-ID segment for every route and persisted it as providerId, which
    // made a bogus Provider field appear while a restored catalog refreshed.
    if (config && agent.kind !== "opencode" && config.providerId) {
      config = Object.assign({}, config, { providerId: "" });
      state.configs.set(agent.kind, config);
    }
    // Saved choices are preferences, not grants. A restart or adapter update
    // can replace both host revisions without changing the owner's exact pair.
    // Rebind only to a currently admitted, host-offered pair; Send still runs
    // prepare/commit against these fresh revisions before granting any access.
    if (config && config.alternatives) {
      config = Object.assign({}, config, { alternatives: config.alternatives.map(function (entry) {
        var offered = agent.modelOptions.find(function (model) { return model.id === entry.modelId; });
        if (!agent.eligible || !offered || !offered.effortOptions.some(function (effort) { return effort.id === entry.effortId; })) return entry;
        return Object.assign({}, entry, { catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision });
      }) });
      state.configs.set(agent.kind, config);
    }
    if (!config || !agent.eligible ||
        !/^[0-9a-f]{64}$/.test(agent.catalogRevision || "") ||
        !/^[0-9a-f]{64}$/.test(agent.runtimeRevision || "") ||
        (config.catalogRevision === agent.catalogRevision &&
         config.runtimeRevision === agent.runtimeRevision)) return config;
    var model = agent.modelOptions.find(function (entry) { return entry.id === config.modelId; });
    if (model && model.effortOptions.some(function (entry) { return entry.id === config.effortId; })) {
      config = Object.assign({}, config, { catalogRevision: agent.catalogRevision,
        runtimeRevision: agent.runtimeRevision });
      state.configs.set(agent.kind, config);
    }
    return config;
  }
  // The owner sees a credential deadline in their own timezone, so a renewal
  // is a decision rather than a guess. Only the deadline, the provider that
  // owns it, and the documented renewal command are shown.
  function localDeadline(iso, now) {
    var at = new Date(iso);
    var time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    if (at.toDateString() === new Date(now).toDateString()) return time;
    return at.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
  function remainingLabel(ms) {
    if (ms <= 0) return "expired";
    var minutes = Math.round(ms / 60000);
    if (minutes < 60) return "in " + minutes + "m";
    var hours = Math.floor(minutes / 60), rest = minutes % 60;
    if (hours < 48) return "in " + hours + "h" + (rest ? " " + rest + "m" : "");
    return "in " + Math.round(hours / 24) + "d";
  }
  function authDeadlineLine(agent, now) {
    var expiry = agent.credentialExpiry;
    if (agent.kind === "pi" && ["startup-pending", "pending", "readiness-check-timed-out"].includes(agent.status) &&
        (!expiry || !expiry.expiresAt)) {
      var checking = el("small", "Checking Pi provider readiness…");
      checking.setAttribute("role", "status");
      checking.setAttribute("data-acp-auth-expiry", "checking");
      checking.setAttribute("data-acp-severity", "warning");
      return checking;
    }
    if (!expiry || typeof expiry !== "object") return null;
    var line = el("small"), parts = [], state = "unknown";
    var entries = Array.isArray(expiry.entries) ? expiry.entries : [];
    if (expiry.expiresAt) {
      var remaining = Date.parse(expiry.expiresAt) - now;
      state = remaining <= 0 ? "expired" : remaining <= 30 * 60000 ? "soon" : "ok";
      var owner = entries.length > 1 && entries[0] ? " (" + entries[0].label + ")" : "";
      var expiryLabel = agent.kind === "claude-code" ? "Access token" : "Auth";
      parts.push(expiryLabel + (remaining <= 0 ? " expired " : " expires ") +
        localDeadline(expiry.expiresAt, now) + owner + " · " + remainingLabel(remaining));
      for (var i = 1; i < entries.length && i < 6; i++) {
        parts.push(entries[i].label + " " + localDeadline(entries[i].expiresAt, now));
      }
    } else if (expiry.reason === "no credential file yet") parts.push("No credential file yet");
    else if (expiry.reason === "no expiry recorded") parts.push("No auth deadline recorded");
    else parts.push("Auth deadline unavailable");
    var loginNeeded = agent.authRefresh ? agent.authRefresh.ownerLoginRequired === true :
      state === "expired" || state === "soon" || expiry.reason === "no credential file yet";
    if (expiry.reauth && loginNeeded) parts.push((agent.authRefresh ? "sign in from a terminal: " : "renew in a terminal: ") + expiry.reauth);
    line.setAttribute("role", "status");
    line.setAttribute("data-acp-auth-expiry", state);
    line.setAttribute("data-acp-severity", state === "expired" ? "error" : state === "soon" ? "warning" : "neutral");
    if (expiry.file) line.title = expiry.file;
    text(line, parts.join(" · "));
    return line;
  }
  // Accept only a deadline shape this panel can render: timestamps, provider
  // labels and the documented renewal command. Anything else renders nothing.
  function credentialDeadline(value) {
    if (!value || typeof value !== "object") return null;
    var entries = Array.isArray(value.entries) ? value.entries : [];
    var kept = [];
    for (var i = 0; i < entries.length && i < 16; i++) {
      var entry = entries[i];
      if (!entry || typeof entry.label !== "string" || !entry.label) continue;
      if (typeof entry.expiresAt !== "string" || !isFinite(Date.parse(entry.expiresAt))) continue;
      kept.push({ label: entry.label, expiresAt: entry.expiresAt });
    }
    var expiresAt = typeof value.expiresAt === "string" && isFinite(Date.parse(value.expiresAt))
      ? value.expiresAt : null;
    return { file: typeof value.file === "string" ? value.file : null,
      reauth: typeof value.reauth === "string" ? value.reauth : null,
      expiresAt: expiresAt, entries: kept,
      reason: typeof value.reason === "string" ? value.reason : null };
  }
  // One model choice is one cohesive block. Its model-led header names the
  // selected model and effort with a concise secondary access/workspace
  // summary; its body holds the choice's model and effort fields, then its
  // process access, folder, write target and tool networking. Collapse state is
  // session UI state only; it is not saved.
  var choiceBlockSerial = 0;
  function isHiddenNode(node) {
    for (var current = node; current; current = current.parentNode) {
      if (current.hidden) return true;
    }
    return false;
  }
  function focusInOwner(owner, ids) {
    if (!owner) return;
    var controls = Array.from(owner.querySelectorAll("[data-acp-focus]"));
    var target = ids.map(function (id) { return controls.find(function (node) {
      return node.getAttribute("data-acp-focus") === id && !node.disabled && !isHiddenNode(node);
    }); }).find(Boolean);
    if (target) target.focus({ preventScroll: true });
    return target;
  }
  function choiceDisplayLabels(agent, tuple) {
    if (!tuple || !tuple.modelId) {
      return { hasModel: false, modelLabel: "", effortLabel: "", hasEffort: false };
    }
    var models = Array.isArray(agent && agent.modelOptions) ? agent.modelOptions : [];
    var offeredModel = models.find(function (entry) { return entry.id === tuple.modelId; });
    var modelLabel = offeredModel && offeredModel.label ? offeredModel.label : tuple.modelId;
    var provider = typeof tuple.modelId === "string" ? tuple.modelId.split("/")[0] : "";
    if (offeredModel && (agent.kind === "opencode" || agent.kind === "pi") &&
        provider && modelLabel.startsWith(provider + "/")) {
      modelLabel = modelLabel.slice(provider.length + 1);
    }
    if (!tuple.effortId) {
      return { hasModel: true, modelLabel: modelLabel, effortLabel: "Effort not set", hasEffort: false };
    }
    var efforts = offeredModel && Array.isArray(offeredModel.effortOptions) ? offeredModel.effortOptions : [];
    var offeredEffort = efforts.find(function (entry) { return entry.id === tuple.effortId; });
    var effortLabel = offeredEffort && offeredEffort.label ? offeredEffort.label : tuple.effortId;
    return { hasModel: true, modelLabel: modelLabel, effortLabel: effortLabel, hasEffort: true };
  }
  function pickerAgentLabel(state, kind, cat) {
    var resolvedCatalog = cat || catalog(state);
    var found = resolvedCatalog && resolvedCatalog.rows && resolvedCatalog.rows.find(function (r) { return r.kind === kind; });
    if (found && found.label) return found.label;
    var host = resolvedCatalog && resolvedCatalog.host || bridge();
    var hostAgents = host && (host.agents || host.eligibleAgents) || [];
    var hostFound = hostAgents.find(function (a) { return a.kind === kind; });
    if (hostFound && hostFound.label) return hostFound.label;
    var known = { claude: "Claude Code", codex: "Codex CLI", pi: "Pi", muse: "Muse", mimo: "Mimo", grok: "Grok", opencode: "OpenCode" };
    if (known[kind]) return known[kind];
    return String(kind).split(/[-_]+/).map(function (w) { return w ? w.charAt(0).toUpperCase() + w.slice(1) : ""; }).join(" ");
  }
  function buildTrustedChoiceItem(state, item, cat) {
    var kind = item && typeof item.agentKind === "string" ? item.agentKind : "";
    var modelId = item && typeof item.modelId === "string" ? item.modelId : "";
    var effortId = item && typeof item.effortId === "string" ? item.effortId : "";
    var resolvedCatalog = cat || catalog(state);
    var agent = resolvedCatalog && resolvedCatalog.rows && resolvedCatalog.rows.find(function (row) { return row.kind === kind; }) || null;
    var display = choiceDisplayLabels(agent, { modelId: modelId, effortId: effortId });
    return {
      agentKind: kind,
      harnessLabel: item && typeof item.harnessLabel === "string" && item.harnessLabel ? item.harnessLabel : (agent && agent.label ? agent.label : pickerAgentLabel(state, kind, resolvedCatalog)),
      modelId: modelId,
      modelLabel: item && typeof item.modelLabel === "string" && item.modelLabel ? item.modelLabel : (display.hasModel ? display.modelLabel : modelId),
      effortId: effortId,
      effortLabel: item && typeof item.effortLabel === "string" && item.effortLabel ? item.effortLabel : (display.hasEffort ? display.effortLabel : effortId)
    };
  }
  function shiftCollapsedChoices(state, kind, removedSlot) {
    if (!state.choiceCollapsed) return;
    var prefix = kind + ":", nextEntries = [];
    for (var entry of Array.from(state.choiceCollapsed.entries())) {
      if (entry[0].indexOf(prefix) !== 0) continue;
      state.choiceCollapsed.delete(entry[0]);
      var slot = Number(entry[0].slice(prefix.length));
      if (!Number.isInteger(slot) || slot === removedSlot) continue;
      nextEntries.push([prefix + (slot > removedSlot ? slot - 1 : slot), entry[1]]);
    }
    nextEntries.forEach(function (entry) { state.choiceCollapsed.set(entry[0], entry[1]); });
  }
  function displayReasoningEfforts(agent, model) {
    if (!model) return [];
    if (agent.kind !== "agy") return model.effortOptions;
    var ranks = new Map([["low", 0], ["medium", 1], ["high", 2],
      ["xhigh", 3], ["extra", 3], ["extrahigh", 3], ["max", 3]]);
    function rank(effort) {
      var id = String(effort && effort.id || "").toLowerCase().replace(/[\s_-]/g, "");
      return ranks.has(id) ? ranks.get(id) : ranks.size;
    }
    return model.effortOptions.slice().sort(function (a, b) { return rank(a) - rank(b); });
  }
  function reasoningEffortAccess(state, kind, choice) {
    var key = choiceStateKey(kind, choice);
    var folder = assignedFolderFor(state, key);
    return JSON.stringify([
      state.trustedHostChoices?.get(key) || null, trustedHostTarget(state, key),
      folder ? [folder.path, folder.access] : null, projectScopeLine(state, key)?.rel || null,
      state.toolNetworkDisabled?.get(key) === true,
    ]);
  }

  function advertisedAdditionalEfforts(agent, model, choice) {
    if (agent.capabilities?.sessionEffort !== true || !model || !Array.isArray(choice.allowedReasoningEfforts)) return [];
    return model.effortOptions.filter(function (option) {
      return option.id !== choice.effortId && choice.allowedReasoningEfforts.includes(option.id);
    }).map(function (option) { return option.id; });
  }

  function effortGrantFields(agent, model, choice) {
    var allowed = advertisedAdditionalEfforts(agent, model, choice);
    return allowed.length ? { allowedReasoningEfforts: allowed } : {};
  }

  function renderAllowedReasoningEfforts(parent, agent, model, choice, focusKey, onChange) {
    if (agent.capabilities?.sessionEffort !== true || !model ||
        !model.effortOptions.some(function (option) { return option.id === choice.effortId; })) return;
    var options = displayReasoningEfforts(agent, model).filter(function (option) { return option.id !== choice.effortId; });
    if (!options.length) return;
    var field = el("fieldset");
    field.setAttribute("data-acp-effort-allowlist", "");
    field.appendChild(el("legend", "Allowed reasoning efforts"));
    field.appendChild(el("small", "The starting effort is set above. Check any additional efforts the orchestrator can use."));
    var list = el("div");
    var allowed = new Set(advertisedAdditionalEfforts(agent, model, choice));
    options.forEach(function (option) {
      var label = el("label");
      var input = el("input");
      input.type = "checkbox";
      input.value = option.id;
      input.checked = allowed.has(option.id);
      input.disabled = !agent.eligible;
      input.setAttribute("data-acp-focus", focusKey + ":allowed-effort:" + option.id);
      input.addEventListener("change", function () {
        if (input.checked) allowed.add(option.id);
        else allowed.delete(option.id);
        onChange(options.filter(function (item) { return allowed.has(item.id); }).map(function (item) { return item.id; }));
      });
      label.append(input, el("span", option.label || option.id));
      list.appendChild(label);
    });
    field.appendChild(list);
    parent.appendChild(field);
  }

  function createChoiceBlock(state, key, agent, index, tuple, modelColors) {
    var collapsedKey = agent.kind + ":" + index;
    var display = choiceDisplayLabels(agent, tuple);
    var canCollapse = normalizeCouncilLayout(councilLayout) !== "ledger" || display.hasEffort;
    var collapsed = !!state.choiceCollapsed && state.choiceCollapsed.get(collapsedKey) === true;
    if (!canCollapse && collapsed) {
      state.choiceCollapsed.delete(collapsedKey);
      collapsed = false;
    }
    var bodyId = pickerDisclosureId("codex-acp-choice-body", ++choiceBlockSerial);
    var toggleFocusId = agent.kind + ":choice:" + index + ":toggle";
    function setChoiceCollapsed(next, source, revealHeader) {
      var owner = revealHeader ? Array.from(state.nodes).find(function (node) { return node.contains(source); }) : null;
      state.choiceCollapsed = state.choiceCollapsed || new Map();
      state.choiceCollapsed.set(collapsedKey, next);
      render(key, null, true); signal();
      if (owner) {
        var control = focusInOwner(owner, [toggleFocusId]);
        control?.closest?.("[data-acp-model-choice-header]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
    }
    var choiceAriaLabel = display.hasModel
      ? agent.label + " " + display.modelLabel + (tuple.effortId ? " / " + display.effortLabel : "") + " choice " + (index + 1)
      : agent.label + " choice " + (index + 1);
    var block = el("div");
    block.setAttribute("data-acp-choice-card", "");
    block.setAttribute("data-acp-expanded", collapsed ? "false" : "true");
    block.setAttribute("data-acp-model-choice", String(index + 1));
    if (index > 0) block.setAttribute("data-acp-extra-choice", String(index + 1));
    if (!display.hasModel) block.setAttribute("data-acp-model-empty", "");
    var header = el("div");
    header.setAttribute("data-acp-model-choice-header", "");
    var heading = el("strong");
    heading.setAttribute("data-acp-choice-heading", "");
    if (display.hasModel) {
      if (!modelColors.has(tuple.modelId)) modelColors.set(tuple.modelId, modelColors.size % MODEL_ACCENTS.length);
      var modelName = el("span", display.modelLabel);
      modelName.setAttribute("data-acp-model-color", String(modelColors.get(tuple.modelId)));
      modelName.setAttribute("data-acp-choice-model", "");
      var effortName = el("span", " / " + display.effortLabel);
      effortName.setAttribute("data-acp-choice-effort", "");
      if (!display.hasEffort) effortName.setAttribute("data-acp-effort-empty", "");
      heading.append(modelName, effortName);
    } else {
      text(heading, "No model chosen");
      heading.setAttribute("data-acp-model-empty", "");
    }
    var actions = el("div");
    actions.setAttribute("data-acp-model-choice-actions", "");
    var summary = el("small");
    var access = el("span");
    access.setAttribute("data-acp-choice-summary-access", "");
    var workspace = el("span");
    workspace.setAttribute("data-acp-choice-summary-workspace", "");
    var workspaceSummary = el("span");
    workspaceSummary.setAttribute("data-acp-choice-access-workspace", "");
    if (display.hasEffort) workspaceSummary.appendChild(heading);
    workspaceSummary.append(access, workspace);
    if (display.hasEffort) summary.appendChild(workspaceSummary);
    var settingsSummary = choiceSettingsSummary(agent, tuple);
    if (settingsSummary) summary.appendChild(settingsSummary);
    summary.setAttribute("data-acp-model-choice-summary", "");
    // A complete choice leads with its preview beside the controls; an
    // incomplete one keeps its heading there and has no preview.
    if (display.hasEffort) header.append(summary, actions);
    else header.append(heading, actions, summary);
    if (canCollapse) {
      var toggle = el("button", collapsed ? "Expand" : "Collapse");
      toggle.type = "button";
      toggle.setAttribute("data-acp-model-choice-toggle", "");
      toggle.setAttribute("data-acp-focus", toggleFocusId);
      toggle.setAttribute("aria-label", (collapsed ? "Expand " : "Collapse ") + choiceAriaLabel);
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      toggle.setAttribute("aria-controls", bodyId);
      toggle.addEventListener("click", function (event) {
        setChoiceCollapsed(!collapsed, event.currentTarget, false);
      });
      actions.appendChild(toggle);
    }
    var body = el("div");
    body.id = bodyId;
    body.hidden = collapsed;
    body.setAttribute("data-acp-model-choice-body", "");
    appendHelpRow(body, choiceAriaLabel,
      "Pick model and reasoning effort, choose Sandboxed or Trusted full host process access, and configure workspace write permissions for this choice.",
      agent.kind + ":choice:" + index + ":help");
    var fields = el("div");
    fields.setAttribute("data-acp-config", "");
    body.appendChild(fields);
    block.appendChild(header);
    block.appendChild(body);
    return {
      block: block, actions: actions, body: body, fields: fields, summary: summary,
      access: access, workspace: workspace, workspaceSummary: workspaceSummary, ariaLabel: choiceAriaLabel,
      collapseFromFooter: canCollapse ? function (event) { setChoiceCollapsed(true, event.currentTarget, true); } : null
    };
  }
  function isHiddenModelOption(agent, modelId, savedModelId) {
    return agent.kind === "claude-code" && modelId === "claude-fable-5" && modelId !== savedModelId;
  }
  function renderAlternativeChoices(state, key, agent, current, row, choices, modelColors) {
    var hadConfig = !!current;
    current = current || { modelId: "", effortId: "", alternatives: [] };
    var extras = current.alternatives || [];
    if (choiceCount(current) > MAX_COUNCIL_CHOICES) {
      var recovery = el("small", "Saved council has more than ten choices for " + agent.label +
        ". Remove excess choices to enable Send; all saved choices remain visible.");
      // This persistent validation text is rebuilt with the picker; an alert
      // would re-announce the same error after every unrelated redraw.
      recovery.setAttribute("data-acp-severity", "error");
      row.appendChild(recovery);
    }
    if (hasDuplicateChoice(current, state, agent.kind)) {
      var duplicate = el("small", "Duplicate model and reasoning effort with the same access for " + agent.label +
        ". Edit, change access, or remove the repeated choice before Send.");
      // The Send error uses the live alert; this inline hint stays navigable
      // without repeating a screen-reader announcement on each redraw.
      duplicate.setAttribute("data-acp-severity", "error");
      row.appendChild(duplicate);
    }
    if (choices[0] && !current.noChoices) {
      var removeFirst = el("button", "Remove choice"); removeFirst.type = "button";
      removeFirst.setAttribute("data-acp-remove-choice", "");
      removeFirst.setAttribute("aria-label", "Remove " + choices[0].ariaLabel);
      removeFirst.setAttribute("data-acp-focus", agent.kind + ":choice:0:remove");
      removeFirst.addEventListener("click", function (event) {
        var owner = Array.from(state.nodes).find(function (node) { return node.contains(event.currentTarget); });
        var latest = state.configs.get(agent.kind) || current;
        clearModelRoleSelections(state, agent.kind, latest);
        shiftCollapsedChoices(state, agent.kind, 0);
        var remaining = (latest.alternatives || []).slice();
        var next = remaining.length
          ? Object.assign({}, remaining[0], { alternatives: remaining.slice(1), noChoices: false })
          : { providerId: "", modelId: "", effortId: "", alternatives: [], noChoices: true };
        state.configs.set(agent.kind, next);
        clearWriteChoice(state, agent.kind, latest);
        state.note = ""; state.noteTone = "neutral";
        render(key, null, true); signal();
        focusInOwner(owner, remaining.length
          ? [agent.kind + (agent.kind === "opencode" ? ":provider" : ":model"), agent.kind + ":choice:0:remove", agent.kind + ":add-choice"]
          : [agent.kind + ":add-choice", agent.kind + ":select-agent"]);
      });
      choices[0].actions.appendChild(removeFirst);
    }
    if (!hadConfig) return;
    function update(index, changes, forceFocusedModel) {
      var latest = state.configs.get(agent.kind);
      if (!latest || !Array.isArray(latest.alternatives) || !latest.alternatives[index]) return;
      var next = latest.alternatives.slice();
      var previous = next[index];
      var policyOnly = Array.isArray(changes.allowedReasoningEfforts);
      if (!policyOnly) clearModelRoleSelections(state, agent.kind, previous);
      next[index] = Object.assign({}, previous, changes, {
        catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision });
      if (next[index].modelId !== previous.modelId) delete next[index].allowedReasoningEfforts;
      else if (next[index].effortId !== previous.effortId && Array.isArray(previous.allowedReasoningEfforts))
        next[index].allowedReasoningEfforts = previous.allowedReasoningEfforts.filter(function (id) { return id !== next[index].effortId; });
      ensureDistinctChoiceId(state.configs, agent.kind, next[index], index);
      state.configs.set(agent.kind, Object.assign({}, latest, { alternatives: next }));
      if (!policyOnly) clearWriteChoice(state, agent.kind, previous);
      state.note = ""; state.noteTone = "neutral";
      render(key, null, forceFocusedModel); signal();
    }
    extras.forEach(function (entry, index) {
      var number = index + 2;
      var choice = createChoiceBlock(state, key, agent, index + 1, entry, modelColors);
      choices[index + 1] = choice;
      var fields = choice.fields;
      var providerId = entry.providerId || (agent.kind === "opencode" && entry.modelId ? entry.modelId.split("/")[0] : "");
      if (agent.kind === "opencode") {
        var providerField = el("label", "Provider");
        providerField.setAttribute("data-acp-field", "");
        providerField.setAttribute("data-acp-provider-field", "");
        var provider = el("select");
        provider.setAttribute("aria-label", agent.label + " choice " + number + " provider");
        provider.setAttribute("data-acp-focus", agent.kind + ":choice:" + index + ":provider");
        var emptyProvider = el("option", "Choose provider"); emptyProvider.value = ""; provider.appendChild(emptyProvider);
        var providers = Array.from(new Set((agent.availableModelCatalog || []).concat(agent.modelOptions || [])
          .map(function (model) { return typeof model.id === "string" ? model.id.split("/")[0] : ""; }).filter(Boolean))).sort();
        var callableProviders = {};
        (agent.modelOptions || []).forEach(function (model) {
          if (model && typeof model.id === "string") callableProviders[model.id.split("/")[0]] = true;
        });
        providers.forEach(function (id) {
          var option = el("option", openCodeProviderLabel(state, id, callableProviders[id]));
          option.value = id; provider.appendChild(option);
        });
        provider.value = providers.includes(providerId) ? providerId : "";
        provider.disabled = !agent.eligible;
        provider.addEventListener("change", function (event) {
          var selected = event.currentTarget.value;
          update(index, { providerId: selected, modelId: "", effortId: "" }, true);
          checkMissingOpenCodeProvider(key, agent, selected);
        });
        providerField.appendChild(provider); fields.appendChild(providerField);
        var providerStatus = !callableProviders[provider.value] && openCodeProviderStatusNote(state, provider.value);
        if (providerStatus) fields.appendChild(providerStatus);
        if (!choice.body.hidden && !row.hidden) checkDisplayedOpenCodeProvider(key, agent, provider);
        if (providerId && !providers.includes(providerId)) {
          var staleProvider = el("small", "This saved provider is no longer offered. Choose an available provider before Send.");
          staleProvider.setAttribute("data-acp-severity", "error");
          fields.appendChild(staleProvider);
        }
      }
      var modelField = el("label", "Model");
      modelField.setAttribute("data-acp-field", "");
      var modelSelect = el("select");
      modelSelect.setAttribute("aria-label", agent.label + " choice " + number + " model");
      modelSelect.setAttribute("data-acp-focus", agent.kind + ":choice:" + index + ":model");
      var emptyModel = el("option", "Choose model"); emptyModel.value = ""; modelSelect.appendChild(emptyModel);
      var listedModels = ["opencode", "claude-code"].includes(agent.kind) ? (agent.availableModelCatalog || []).concat(agent.modelOptions.filter(function (model) {
        return !(agent.availableModelCatalog || []).some(function (listed) { return listed.id === model.id; });
      })) : agent.modelOptions;
      listedModels.forEach(function (model) {
        if (!model || typeof model.id !== "string" || (agent.kind === "opencode" && model.id.split("/")[0] !== providerId)) return;
        if (isHiddenModelOption(agent, model.id, entry.modelId)) return;
        var callable = agent.modelOptions.some(function (entry) { return entry.id === model.id; });
        var option = el("option", (model.label || model.id) + (callable ? "" : " · CLI-listed only"));
        option.value = model.id; option.disabled = !callable; modelSelect.appendChild(option);
      });
      if (entry.modelId && !agent.modelOptions.some(function (model) { return model.id === entry.modelId; })) {
        var savedProvider = savedOpenCodeProviderToCheck(agent, entry);
        var staleModel = el("option", entry.modelId + (savedProvider ? " · Saved; provider check required" :
          agent.eligible ? " · No longer offered" : " · Saved; currently unavailable"));
        staleModel.value = entry.modelId; staleModel.disabled = true; modelSelect.appendChild(staleModel);
      }
      modelSelect.value = entry.modelId;
      modelSelect.disabled = !agent.eligible || (agent.kind === "opencode" && (!providerId || !providers.includes(providerId)));
      if (agent.kind === "opencode" && providerId && !agent.modelOptions.some(function (model) {
        return typeof model.id === "string" && model.id.split("/")[0] === providerId;
      })) {
        var noCallableModels = el("small", "No callable ACP models for this provider. Choose another provider or refresh models.");
        noCallableModels.setAttribute("data-acp-severity", "error");
        fields.appendChild(noCallableModels);
      }
      modelSelect.addEventListener("change", function (event) {
        var chosen = agent.modelOptions.find(function (model) { return model.id === event.currentTarget.value; });
        var sole = chosen && chosen.effortOptions.length === 1 ? chosen.effortOptions[0].id : "";
        update(index, { providerId: agent.kind === "opencode" ? providerId : "", modelId: event.currentTarget.value, effortId: sole }, true);
      });
      modelField.appendChild(modelSelect); fields.appendChild(modelField);
      var effortField = el("label", "Reasoning effort");
      effortField.setAttribute("data-acp-field", "");
      var effortSelect = el("select");
      effortSelect.setAttribute("aria-label", agent.label + " choice " + number + " reasoning effort");
      effortSelect.setAttribute("data-acp-focus", agent.kind + ":choice:" + index + ":effort");
      var emptyEffort = el("option", "Choose reasoning effort"); emptyEffort.value = ""; effortSelect.appendChild(emptyEffort);
      var selectedModel = agent.modelOptions.find(function (model) { return model.id === entry.modelId; });
      displayReasoningEfforts(agent, selectedModel).forEach(function (effort) {
        if (!effort || typeof effort.id !== "string") return;
        var option = el("option", effort.label || effort.id); option.value = effort.id; effortSelect.appendChild(option);
      });
      if (!selectedModel && entry.effortId) {
        var savedEffort = el("option", entry.effortId); savedEffort.value = entry.effortId;
        savedEffort.disabled = true; effortSelect.appendChild(savedEffort);
      }
      effortSelect.value = entry.effortId;
      effortSelect.disabled = !agent.eligible || !selectedModel;
      effortSelect.addEventListener("change", function (event) { update(index, { effortId: event.currentTarget.value }, true); });
      effortField.appendChild(effortSelect); fields.appendChild(effortField);
      renderAllowedReasoningEfforts(fields, agent, selectedModel, entry, agent.kind + ":choice:" + index,
        function (allowed) {
          update(index, { allowedReasoningEfforts: allowed, effortAccess: reasoningEffortAccess(state, agent.kind, entry) }, false);
        });
      if (agent.kind === "codex-acp" && selectedModel) {
        var fastSup = fastModeSupported(selectedModel);
        if (fastSup) {
          var fastChk = el("input"); fastChk.type = "checkbox";
          fastChk.setAttribute("data-acp-fast-mode-toggle", "");
          fastChk.setAttribute("aria-label", "Fast mode for choice " + number);
          fastChk.setAttribute("data-acp-focus", agent.kind + ":choice:" + index + ":fast-mode");
          fastChk.checked = entry.fastMode === true;
          fastChk.disabled = !agent.eligible || !entry.modelId || !entry.effortId;
          fastChk.addEventListener("change", (function (idx) { return function (ev) {
            var latest = state.configs.get(agent.kind); if (!latest) return;
            var next = latest.alternatives.slice(); var prev = next[idx];
            var patched = Object.assign({}, prev); if (ev.currentTarget.checked) patched.fastMode = true; else delete patched.fastMode;
            next[idx] = Object.assign({}, patched, { catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision });
            state.configs.set(agent.kind, Object.assign({}, latest, { alternatives: next }));
            clearWriteChoice(state, agent.kind, prev);
            state.note = ""; state.noteTone = "neutral"; render(key, null, true); signal();
          }; })(index));
          fields.appendChild(fastModeRow(fastChk));
        } else if (entry.fastMode === true) {
          var patched2 = Object.assign({}, entry); delete patched2.fastMode;
          var latest2 = state.configs.get(agent.kind); if (latest2) { var alt = latest2.alternatives.slice(); alt[index] = patched2; state.configs.set(agent.kind, Object.assign({}, latest2, { alternatives: alt })); }
        }
      }
      var slowChoice = modelWaitChoice(agent, entry.modelId);
      if (slowChoice) fields.appendChild(slowChoice);
      var autoChoice = autoCompactChoice(agent, entry.modelId);
      if (autoChoice) fields.appendChild(autoChoice);
      if (!entry.modelId || !entry.effortId) {
        var incomplete = el("small", "Complete choice " + number + " by selecting a model and reasoning effort, or remove this choice before Send.");
        incomplete.setAttribute("data-acp-incomplete-choice", String(number));
        incomplete.setAttribute("data-acp-severity", "warning");
        fields.appendChild(incomplete);
      }
      var remove = el("button", "Remove choice"); remove.type = "button";
      remove.setAttribute("data-acp-remove-choice", "");
      remove.setAttribute("aria-label", "Remove " + choice.ariaLabel);
      remove.setAttribute("data-acp-focus", agent.kind + ":choice:" + (index + 1) + ":remove");
      remove.addEventListener("click", function (event) {
        var owner = Array.from(state.nodes).find(function (node) { return node.contains(event.currentTarget); });
        var latest = state.configs.get(agent.kind);
        if (!latest || !Array.isArray(latest.alternatives)) return;
        clearModelRoleSelections(state, agent.kind, latest.alternatives[index]);
        // Re-index sibling choice collapse state instead of clearing unrelated choices or handing state to the next slot.
        shiftCollapsedChoices(state, agent.kind, index + 1);
        state.configs.set(agent.kind, Object.assign({}, latest, { alternatives: latest.alternatives.filter(function (_, i) { return i !== index; }) }));
        clearWriteChoice(state, agent.kind, latest.alternatives[index]);
        state.note = ""; state.noteTone = "neutral";
        render(key, null, true); signal();
        var remaining = latest.alternatives.length - 1;
        var nextIndex = Math.min(index, remaining - 1);
        focusInOwner(owner, remaining ? [
          agent.kind + ":choice:" + nextIndex + (agent.kind === "opencode" ? ":provider" : ":model"),
          agent.kind + ":choice:" + (nextIndex + 1) + ":remove",
          agent.kind + ":add-choice", agent.kind + ":select-agent"
        ] : [agent.kind + ":add-choice", agent.kind + ":select-agent"]);
      });
      choice.actions.appendChild(remove); row.appendChild(choice.block);
    });
    if (!agent.eligible) return;
    if (current.noChoices) {
      var emptyChoices = el("small", "No model choices. Add a choice or deselect this agent before Send.");
      emptyChoices.setAttribute("data-acp-severity", "warning");
      row.appendChild(emptyChoices);
    }
    var add = el("button", "Add choice"); add.type = "button";
    add.setAttribute("data-acp-add-choice", "");
    add.setAttribute("aria-label", "Add " + agent.label + " model choice");
    add.setAttribute("data-acp-focus", agent.kind + ":add-choice");
    add.disabled = choiceCount(current) >= MAX_COUNCIL_CHOICES;
    add.addEventListener("click", function (event) {
      var owner = Array.from(state.nodes).find(function (node) { return node.contains(event.currentTarget); });
      var latest = state.configs.get(agent.kind);
      latest = latest || current;
      if (choiceCount(latest) >= MAX_COUNCIL_CHOICES) return;
      if (latest.noChoices) {
        state.configs.set(agent.kind, { providerId: "", modelId: "", effortId: "", alternatives: [],
          catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision });
        state.note = ""; state.noteTone = "neutral";
        render(key, null, true); signal();
        focusInOwner(owner, [agent.kind + (agent.kind === "opencode" ? ":provider" : ":model"), agent.kind + ":select-agent"]);
        return;
      }
      var index = (latest.alternatives || []).length;
      var next = (latest.alternatives || []).concat([{ providerId: "", modelId: "", effortId: "",
        catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision }]);
      state.configs.set(agent.kind, Object.assign({}, latest, { alternatives: next }));
      state.note = ""; state.noteTone = "neutral";
      render(key, null, true); signal();
      var focusId = agent.kind + ":choice:" + index + (agent.kind === "opencode" ? ":provider" : ":model");
      focusInOwner(owner, [focusId, agent.kind + ":choice:" + index + ":remove", agent.kind + ":select-agent"]);
    });
    row.appendChild(add);
  }
  var trustedHostRouteCache = { attempted: false, pending: null, needsRefresh: false, queuedRuntimeRefresh: null, observedInventoryAt: 0,
    checkingAgents: [], recheckTimer: null, snapshotFailures: 0,
    observedRoutesRevision: -1,
    routes: [], launchReason: null, error: null };
  // The picker is serialized independently of the child-task panel.
  function optId(value) { return typeof value === "string" && value !== "" ? value : null; }
  function validTrustedHostRoute(route) {
    return Boolean(route && typeof route === "object" && !Array.isArray(route) &&
      optId(route.routeId) && optId(route.agentKind) && Array.isArray(route.accessModes) &&
      route.accessModes.includes("trusted-full-host") && typeof route.selectable === "boolean" &&
      (route.targetModes === undefined || Array.isArray(route.targetModes) &&
        route.targetModes.every(function (mode) { return ["read-only", "isolated-worktree", "current-branch"].includes(mode); }) &&
        new Set(route.targetModes).size === route.targetModes.length) &&
      typeof route.runtimeDigest === "string" &&
      /^[a-f0-9]{64}$/.test(route.runtimeDigest) && ["ready", "held"].includes(route.launchState) &&
      optId(route.launchReason));
  }
  function scheduleTrustedHostRouteRecheck() {
    var retrySnapshot = trustedHostRouteCache.snapshotFailures > 0 && trustedHostRouteCache.snapshotFailures < 3;
    if (trustedHostRouteCache.recheckTimer !== null ||
        (!trustedHostRouteCache.checkingAgents.length && !retrySnapshot) || !acpIsEnabled()) return;
    trustedHostRouteCache.recheckTimer = setTimeout(function () {
      trustedHostRouteCache.recheckTimer = null;
      if (!trustedHostRouteCache.pending && acpIsEnabled()) refreshTrustedHostRoutes(true).then(renderMountedCouncils);
    }, 10000);
  }
  function refreshTrustedHostRoutes(force, refreshRequest) {
    if (trustedHostRouteCache.pending) {
      if (force === true) trustedHostRouteCache.needsRefresh = true;
      if (refreshRequest) trustedHostRouteCache.queuedRuntimeRefresh = refreshRequest;
      return trustedHostRouteCache.pending;
    }
    if (trustedHostRouteCache.attempted && force !== true) return Promise.resolve(trustedHostRouteCache);
    var host = bridge();
    if (!host || typeof host.trustedHostRoutes !== "function") {
      trustedHostRouteCache.attempted = true; trustedHostRouteCache.error = "host route inventory is unavailable";
      return Promise.resolve(trustedHostRouteCache);
    }
    trustedHostRouteCache.attempted = true; trustedHostRouteCache.error = null;
    var timeout;
    var pending = Promise.race([
      Promise.resolve().then(function () { return host.trustedHostRoutes(refreshRequest || { refresh: false }); }),
      new Promise(function (_resolve, reject) {
        timeout = setTimeout(function () { reject(new Error("the trusted-host route check did not respond in 25 seconds")); }, 25000);
      })
    ]).then(function (result) {
      if (!result || !Array.isArray(result.routes) || !["ready", "held"].includes(result.launchState) || !optId(result.launchReason))
        throw new Error(result && result.error || "host did not confirm trusted-host routes");
      if (!result.routes.every(validTrustedHostRoute))
        throw new Error("host returned an invalid trusted-host route");
      trustedHostRouteCache.routes = result.routes.slice();
      trustedHostRouteCache.checkingAgents = Array.isArray(result.checkingAgents) ? result.checkingAgents : [];
      trustedHostRouteCache.launchReason = result.launchReason;
      trustedHostRouteCache.snapshotFailures = 0;
    }).catch(function (error) {
      // Keep the last verified snapshot visible on a transport failure. Send
      // independently binds each choice to the current host route and runtime.
      trustedHostRouteCache.error = error && error.message ? error.message : "trusted-host route inventory failed";
      trustedHostRouteCache.snapshotFailures++;
    }).finally(function () {
      clearTimeout(timeout);
      if (trustedHostRouteCache.pending === pending) trustedHostRouteCache.pending = null;
      signal();
      if (trustedHostRouteCache.needsRefresh && acpIsEnabled()) {
        trustedHostRouteCache.needsRefresh = false;
        var retryRuntime = trustedHostRouteCache.queuedRuntimeRefresh;
        trustedHostRouteCache.queuedRuntimeRefresh = null;
        refreshTrustedHostRoutes(true, retryRuntime).then(renderMountedCouncils);
      } else scheduleTrustedHostRouteRecheck();
    });
    trustedHostRouteCache.pending = pending;
    return pending;
  }
  function trustedHostTuples(state) {
    var tuples = [];
    if (!state || !state.selected || !state.configs) return tuples;
    state.selected.forEach(function (kind) {
      var config = state.configs.get(kind);
      if (!config) return;
      [config].concat(config.alternatives || []).forEach(function (choice) {
        if (optId(choice.modelId) && optId(choice.effortId)) tuples.push({ agentKind: kind,
          modelId: choice.modelId, effortId: choice.effortId,
          tupleKey: JSON.stringify([kind, choice.modelId, choice.effortId]),
          key: choiceStateKey(kind, choice) });
      });
    });
    return tuples;
  }
  function renderDeepSeekTeamwork(state, key, agent, tupleKey, choiceNumber) {
    var box = el("div");
    box.setAttribute("data-acp-deepseek-teamwork-box", "");
    var label = el("label");
    label.setAttribute("data-acp-deepseek-teamwork-choice", "");
    var input = el("input");
    input.type = "checkbox";
    input.checked = state.deepSeekTeamworkChoices.has(tupleKey);
    input.disabled = state.submitting === true || agent.eligible !== true;
    input.setAttribute("aria-label", "Enable agent teamwork for " + agent.label + " choice " + choiceNumber);
    input.setAttribute("data-acp-focus", "deepseek-teamwork-" + tupleKey);
    input.setAttribute("data-acp-deepseek-teamwork", "");
    input.addEventListener("change", function () {
      if (input.disabled || state.submitting) return;
      if (input.checked) state.deepSeekTeamworkChoices.add(tupleKey);
      else state.deepSeekTeamworkChoices.delete(tupleKey);
      state.trustedHostEpoch += 1;
      render(key, null, true); signal();
    });
    label.append(input, el("span", "Enable agent teamwork"));
    box.appendChild(label);
    appendHelpRow(box, "DeepSeek agent teamwork",
      "When enabled, new sessions for this choice may spawn teammate subagents that share its workspace and process access and may increase model costs.",
      "deepseek-teamwork-help-" + tupleKey);
    box.appendChild(el("small", "New sessions for this choice can start teammates that share its workspace and process access and may increase model costs. Continuing an existing session requires its original mode."));
    return box;
  }
  function trustedHostTarget(state, tupleKey) {
    var assigned = assignedFolderFor(state, tupleKey);
    if (assigned !== null) return assigned.access === "read-write" ? "current-branch" : "read-only";
    var wantsWrite = state.nativeWrites && state.nativeWrites.get(tupleKey) === true ||
      state.writePreferences && state.writePreferences.get(tupleKey) === true;
    return wantsWrite ? writerTargetFor(state, tupleKey) : "read-only";
  }
  function projectCheckoutReadLabel(state) {
    return state.councilPresenceRoot === state.projectRoot && !state.councilPresenceError && state.projectGitCheckout === true
      ? "Current checkout · Read-only" : "Project files · Read-only";
  }
  function choiceWorkspaceSummary(state, tupleKey, writable, capabilities) {
    var assigned = assignedFolderFor(state, tupleKey);
    var trusted = !!(state.trustedHostChoices && state.trustedHostChoices.has(tupleKey));
    if (assigned !== null) {
      if (assigned.access !== "read-write") return {
        label: trusted ? "Existing folder selected" : "Existing folder selected · sandboxed read-only",
        tone: "read-only"
      };
      return capabilities && capabilities.assignedFolderWriter
        ? { label: trusted ? "Existing folder selected" : "Existing folder selected · sandboxed edits allowed", tone: "writable" }
        : { label: "Assigned-folder writes unavailable", tone: "unavailable" };
    }
    if (!state.projectRoot && state.workspaceFolderDrafts?.has(tupleKey))
      return { label: "Choose an existing folder before Send", tone: "unavailable" };
    var target = trustedHostTarget(state, tupleKey);
    if (trusted && !state.projectRoot) return { label: "Private starting folder", tone: "read-only" };
    if (target === "read-only") return {
      label: state.projectRoot
        ? (trusted ? "Project folder as working directory" : projectCheckoutReadLabel(state))
        : "Review or discuss",
      tone: "read-only"
    };
    if (!writable || (target === "current-branch" && !capabilities.nativeCurrentBranch))
      return { label: "Selected write target unavailable", tone: "unavailable" };
    if (target === "current-branch") return {
      label: trusted ? "Request edits in the current checkout" : "Edit current checkout", tone: "writable" };
    return {
      label: trusted ? "Request edits in an isolated worktree"
        : state.projectRoot ? "Edit in an isolated worktree" : "Create files in a private workspace",
      tone: "writable"
    };
  }
  function routeSupportsTarget(route, target) {
    return (route.targetModes === undefined ? ["read-only"] : route.targetModes).includes(target);
  }
  // A retained write choice only counts while this agent can write and an
  // assigned folder has not replaced the default workspace.
  // An assigned folder owns the workspace instead, and its own radio decides
  // whether that folder is writable.
  function accessWorkspaceSentence(state, tupleKey, writable, capabilities, settled) {
    var assigned = assignedFolderFor(state, tupleKey);
    if (assigned !== null) {
      if (assigned.access === "read-write") {
        if (capabilities && capabilities.assignedFolderWriter === true) return "The assigned folder is mounted writable.";
        // The host refuses a writable folder it cannot honor. It never
        // downgrades the choice to read-only behind the owner's back.
        return "The assigned folder is selected for writing, but this model cannot write an assigned folder; that write mode is unavailable.";
      }
      return "The assigned folder is mounted read-only.";
    }
    if (writable === true) {
      var target = state.nativeWrites && state.nativeWrites.get(tupleKey) === true
        ? writerTargetFor(state, tupleKey) : "read-only";
      if (target === "read-only") {
        return state.projectRoot ? "The selected project is mounted read-only." : "No project folder is mounted.";
      }
      if (target === "current-branch") return "The current checkout is mounted writable.";
      if (state.projectRoot) return "The agent works in an isolated copy of the project; the original project is not mounted.";
      return "The private workspace is mounted writable.";
    }
    // A pending project or an agent that is not ready yet leaves the mount
    // undecided. A settled agent without a writable route keeps its read-only
    // project mount and never gains one later.
    if (settled !== true) return "No writable workspace target is in effect for this model yet.";
    return (state.projectRoot ? "The selected project is mounted read-only" : "No project folder is mounted") +
      "; this model has no writable workspace route.";
  }
  // Ordinary process access is the sandboxed route. The sandbox decides how
  // the workspace is mounted, but a separately granted tool keeps its own
  // access, so this must not claim the agent reaches nothing else.
  function ordinaryAccessCopy(state, tupleKey, writable, capabilities, settled) {
    return "Ordinary process access runs the agent process in a sandbox. " +
      accessWorkspaceSentence(state, tupleKey, writable, capabilities, settled) + " " +
      "Separately granted tools, such as host diagnostics or MCP servers, may have their own access. " +
      "Writable sandbox scratch or session files may still be available." +
      (!state.projectRoot && assignedFolderFor(state, tupleKey) === null
        ? " Without a project, the session starts in a private workspace." : "");
  }
  // What trusted full host can reach, named for the workspace the owner chose.
  // A session without a project has no original project to name, so it only
  // claims the account's own files.
  function trustedHostReach(state, tupleKey) {
    if (state.projectRoot) return "the selected project and other files the account can change";
    if (assignedFolderFor(state, tupleKey) !== null) return "files the account can change, including the assigned folder";
    return "files the account can change";
  }
  // Trusted full host is not that sandbox. It runs as the desktop user, so no
  // workspace choice confines it, and it never implies root.
  function trustedHostAccessCopy(state, tupleKey) {
    return "Trusted full host runs outside the sandbox with your desktop account's permissions: " +
      "it can change " + trustedHostReach(state, tupleKey) + ", even with workspace writes off. " +
      "A folder or worktree is only a starting point, not a confinement boundary. It does not grant root.";
  }
  function selectedTrustedHosts(state, allowedTuples) {
    resolveTrustedHostRoutes(state);
    var tuples = trustedHostTuples(state).filter(function (tuple) {
      return !allowedTuples || allowedTuples.has(tuple.key);
    }), selectedByTuple = new Map(), invalid = [];
    var keys = new Set(tuples.map(function (tuple) { return tuple.key; }));
    if (!state.trustedHostChoices) state.trustedHostChoices = new Map();
    for (var entry of Array.from(state.trustedHostChoices.entries())) {
      if (!keys.has(entry[0])) continue;
      var tuple = tuples.find(function (item) { return item.key === entry[0]; });
      var tupleKey = tuple.tupleKey || tuple.key;
      var desiredRoute = tuple.agentKind === "deepseek" ? (state.deepSeekTeamworkChoices.has(tupleKey)
        ? "deepseek-teamwork-trusted-host" : "deepseek-trusted-host") : entry[1];
      var route = trustedHostRouteCache.routes.find(function (item) {
        return item.routeId === desiredRoute && item.agentKind === tuple.agentKind &&
          item.selectable === true && item.launchState === "ready" &&
          routeSupportsTarget(item, trustedHostTarget(state, tuple.key));
      });
      if (!route) { invalid.push(tuple); continue; }
      var existing = selectedByTuple.get(tupleKey);
      if (existing) {
        if (existing.routeId !== route.routeId) invalid.push(tuple);
        continue;
      }
      selectedByTuple.set(tupleKey, { agentKind: tuple.agentKind, modelId: tuple.modelId, effortId: tuple.effortId,
        accessMode: "trusted-full-host", routeId: route.routeId });
    }
    return { selected: Array.from(selectedByTuple.values()), invalid: invalid };
  }
  function routeCopyText(route) {
    if (!route || typeof route !== "object") return "Trusted-host route state is unavailable.";
    if (!route.selectable) return "Unavailable: " + (route.launchReason || "route-unavailable");
    return (route.launchState === "ready" ? "Launch ready: " : "Launch held: ") +
      (route.launchReason || "host completion is pending");
  }
  function refreshSavedApproval(key, state, host) {
    var control = state.autoApproval;
    if (!host || typeof host.readPlanAutoApproval !== "function" || control.loadPromise || control.pending ||
        (control.revocationUnconfirmed && !control.readUnconfirmed) || control.statusPromise || state.inFlight || state.preSubmitFlight || state.submitting || state.preSendApprovalRead) return;
    var epoch = control.epoch || 0, observation = control.observationSeq = (control.observationSeq || 0) + 1, changed = false;
    var operation = boundedPlanApproval(function () { return host.readPlanAutoApproval({ conversationId: key }); })
      .then(function (result) {
        if (state.autoApproval !== control || (control.epoch || 0) !== epoch || control.observationSeq !== observation ||
            control.pending || state.inFlight || state.preSubmitFlight || state.submitting || state.preSendApprovalRead) return;
        if (!result || result.available !== true || typeof result.enabled !== "boolean" || !validPlanApprovalRevision(result.revision))
          throw new Error("Automatic approval status is unavailable");
        var wasEnabled = control.enabled === true;
        var wasUnconfirmed = control.readUnconfirmed === true;
        control.revision = result.revision; control.enabled = result.enabled;
        control.persistedTaskId = result.enabled ? key : null;
        if (wasUnconfirmed) { control.revocationUnconfirmed = false; control.readUnconfirmed = false; }
        if (wasEnabled && !result.enabled) { control.recheckNotice = true; control.nextSendNotice = false; }
        if (!wasEnabled && result.enabled) control.nextSendNotice = "unknown";
        if (result.enabled) control.recheckNotice = false;
        changed = wasEnabled !== result.enabled || wasUnconfirmed;
      }).catch(function () {
        if (state.autoApproval !== control || (control.epoch || 0) !== epoch || control.observationSeq !== observation ||
            control.pending || state.inFlight || state.preSubmitFlight || state.submitting || state.preSendApprovalRead) return;
        control.enabled = false; control.revocationUnconfirmed = true; control.readUnconfirmed = true; changed = true;
      }).finally(function () {
        if (control.statusPromise === operation) control.statusPromise = null;
        if (changed) { render(key); signal(); }
      });
    control.statusPromise = operation;
  }
  // The host stamps a fresh observation time on every grant status it
  // reports, so a signature over the whole payload changed on every poll even
  // when the grant itself had not. The observation is freshness, not content:
  // the current-access title carries it and is refreshed in place, so a poll
  // that only moved the observation no longer rebuilds the panel. A grant
  // whose state, agents, diagnostics, trusted host, approval or prior grant
  // changed still changes the signature and is rebuilt.
  var GRANT_OBSERVED_AT_KEY = "observedAt";
  // The status is signed from sorted keys, so the same status always signs
  // the same way however the host ordered the fields it reported.
  function grantStatusSignature(value) {
    if (Array.isArray(value)) return "[" + value.map(grantStatusSignature).join(",") + "]";
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).filter(function (key) { return key !== GRANT_OBSERVED_AT_KEY; })
        .sort().map(function (key) { return JSON.stringify(key) + ":" + grantStatusSignature(value[key]); }).join(",") + "}";
    }
    return JSON.stringify(value === undefined ? null : value);
  }
  // The current-access title names the host's observation time for the grant.
  function grantAccessTitle(granted) {
    return "Host checked " + granted.observedAt + ". " + granted.agents.map(function (agent) {
      return agent.kind + " / " + agent.modelId + " / " + agent.effortId + " / " + agent.targetMode + " / " +
        (agent.accessMode === "trusted-full-host" ? "trusted full host" : "ordinary access");
    }).join("; ");
  }
  // A poll that did not change the grant leaves the panel alone, so the one
  // place that shows the observation time is refreshed in place rather than
  // left on an older check.
  function refreshAccessObservedAt(state, granted) {
    if (!granted) return;
    var title = grantAccessTitle(granted);
    for (var node of state.nodes) {
      if (!node || !node.isConnected || typeof node.querySelector !== "function") continue;
      var access = node.querySelector("[data-acp-current-access]");
      if (access) access.title = title;
    }
  }
  function refreshGrantStatus(key, force) {
    var state = stateFor(key), host = bridge();
    if (typeof key !== "string" || !host || typeof host.getGrantStatus !== "function" || state.grantStatusPending ||
        (!force && state.grantStatusAt && Date.now() - state.grantStatusAt < 15000)) return;
    var seq = state.grantStatusSeq = (state.grantStatusSeq || 0) + 1, timeout, confirmed = null, confirmedSignature = null;
    state.grantStatusPending = true; state.grantStatusAt = Date.now();
    refreshSavedApproval(key, state, host);
    if (state.grantStatusTimer) clearTimeout(state.grantStatusTimer);
    Promise.race([Promise.resolve().then(function () { return host.getGrantStatus({ conversationId: key }); }),
      new Promise(function (_, reject) { timeout = setTimeout(function () { reject(new Error("Current access check timed out")); }, 10000); })
    ]).then(function (value) {
      if (state.grantStatusSeq !== seq) return;
      if (!value || value.threadId !== key || !["active", "none"].includes(value.state) || !Array.isArray(value.agents) ||
          !Number.isFinite(Date.parse(value.observedAt))) throw new Error(value && value.error || "Current access could not be confirmed");
      if (value.trustedHost != null && (value.state !== "active" || value.trustedHost.accessMode !== "trusted-full-host" ||
          optId(value.trustedHost.routeId) === null || value.trustedHost.taskId !== key ||
          value.trustedHost.turnId !== value.turnId || !["ready", "held", "revoked"].includes(value.trustedHost.launchState) ||
          optId(value.trustedHost.launchReason) === null || !/^[a-f0-9]{64}$/.test(value.trustedHost.runtimeDigest || "")))
        throw new Error("Current trusted-host access could not be confirmed");
      if (value.trustedHosts != null && (!Array.isArray(value.trustedHosts) || value.trustedHosts.length > 64 ||
          value.trustedHosts.some(function (item) { return !item || value.state !== "active" || item.accessMode !== "trusted-full-host" ||
            item.taskId !== key || item.turnId !== value.turnId || !["ready", "held", "revoked"].includes(item.launchState) ||
            optId(item.routeId) === null || optId(item.launchReason) === null || !/^[a-f0-9]{64}$/.test(item.runtimeDigest || "") ||
            !value.agents.some(function (agent) { return agent.kind === item.agentKind && agent.modelId === item.modelId && agent.effortId === item.effortId; }); })))
        throw new Error("Current per-model trusted-host access could not be confirmed");
      state.grantedAccess = value; state.grantStatusError = null;
      var hostPrior = value.lastAgentGrant;
      if (hostPrior && hostPrior.threadId === key && Array.isArray(hostPrior.agents) && hostPrior.agents.length &&
          hostPrior.roles && Array.isArray(hostPrior.roles.activeRoles)) {
        var previous = state.lastObservedPriorGrant;
        var hostTime = Date.parse(hostPrior.committedAt), previousTime = previous && Date.parse(previous.committedAt);
        var previousWasEmpty = previous && (Array.isArray(previous.tuples) && !previous.tuples.length ||
          Array.isArray(previous.agents) && !previous.agents.length);
        if (!previous || previousWasEmpty || previous.turnId === hostPrior.turnId || Number.isFinite(hostTime) &&
            (!Number.isFinite(previousTime) || hostTime > previousTime)) {
          var observed = Object.assign({}, hostPrior);
          if (value.state === "active" && value.turnId === hostPrior.turnId && value.autoApproval)
            observed.autoApproval = value.autoApproval.selectedForTurn === true;
          state.lastObservedPriorGrant = observed;
          try { var priorStorage = draftStorage();
            if (priorStorage) priorStorage.setItem(PRIOR_GRANT_PREFIX + key, JSON.stringify(observed)); } catch (_) {}
        }
      }
      if (value.state === "active") state.grant = { threadId: key, turnId: value.turnId, revoked: false };
      else if (state.grant) state.grant.revoked = true;
      confirmed = value; confirmedSignature = grantStatusSignature(value);
    }).catch(function (error) { if (state.grantStatusSeq === seq) state.grantStatusError = error.message; })
      .finally(function () {
        clearTimeout(timeout);
        if (state.grantStatusSeq !== seq) return;
        state.grantStatusPending = false;
        // The panel is drawn from the whole grant status, so a poll that
        // returns the same status needs no redraw: the DOM already shows it,
        // and rebuilding it only stalls the renderer. A failed check still
        // redraws, because it shows the error rather than a confirmed status,
        // and that redraw leaves the DOM showing the error, so the next
        // confirmed status has to redraw again.
        if (confirmed === null) render(key);
        else if (confirmedSignature !== state.grantedAccessSignature) render(key);
        else refreshAccessObservedAt(state, confirmed);
        state.grantStatusTimer = setTimeout(function () {
          if (Array.from(state.nodes).some(function (node) { return node.isConnected; })) refreshGrantStatus(key, true);
        }, 15000);
        if (state.grantStatusTimer && typeof state.grantStatusTimer.unref === "function") state.grantStatusTimer.unref();
      });
  }
  // A saved draft remains a preference, not an active selection, until the
  // initial agent checks and model discoveries have reached an outcome.
  var startupSelectionFields = ["selected", "configs", "turnPolicy", "councilPreferences",
    "projectRoleSeats", "roleParallelCounts", "projectCouncilSignature", "projectWriteDefaults",
    "projectWriteRoot", "projectWriteOverrides", "nativeWrites", "writerTargets", "writePreferences", "toolNetworkDisabled", "deepSeekTeamworkChoices",
    "trustedHostChoices", "pendingCustomRoleSettings", "councilSelectionScope", "taskCouncilPreferences",
    "presetSettingsError", "note", "noteTone", "armedAt"];
  function holdStartupSelection(state, previous) {
    if (state.startupRestore) return;
    var hasDraft = state.selected.size > 0 || hasMainRoles(state) || !!state.turnPolicy;
    if (!hasDraft && (!previous || state.blockHomeAdoption)) return;
    var saved = null;
    if (hasDraft) {
      saved = {};
      startupSelectionFields.forEach(function (field) { saved[field] = state[field]; });
      state.selected = new Set(); state.configs = new Map();
      state.turnPolicy = null; state.councilPreferences = null;
      state.projectRoleSeats = null; state.roleParallelCounts = null; state.projectCouncilSignature = null;
      state.projectWriteDefaults = null; state.projectWriteRoot = null; state.projectWriteOverrides = new Set();
      state.nativeWrites = new Map(); state.writerTargets = new Map(); state.writePreferences = new Map();
      state.toolNetworkDisabled = new Map();
      state.deepSeekTeamworkChoices = new Set();
      state.trustedHostChoices = new Map(); state.trustedHostEpoch += 1;
      state.pendingCustomRoleSettings = false; state.councilSelectionScope = "task"; state.taskCouncilPreferences = null;
      state.presetSettingsError = null; state.armedAt = 0;
    }
    state.startupRestore = { saved: saved, previous: hasDraft ? null : previous,
      projectRoot: state.projectRoot, blockHomeAdoption: state.blockHomeAdoption };
    state.note = "Checking agents before restoring the saved council.";
    state.noteTone = "warning";
  }
  function startupSelectionChanged(state) {
    var pending = state.startupRestore;
    return !!pending && ((pending.projectRoot !== null && state.projectRoot !== pending.projectRoot) ||
      state.blockHomeAdoption !== pending.blockHomeAdoption || state.selected.size > 0 ||
      hasMainRoles(state) || !!state.turnPolicy || state.loadingCouncil || !!state.presetSettingsPromise);
  }
  function startupCanRestore() {
    var host = bridge();
    if (!acpIsEnabled() || !host) return false;
    if (typeof host.agentInventoryStartupSettled === "boolean") {
      if (!host.agentInventoryStartupSettled) return false;
    } else if (host.agentInventoryReady === false || host.agentInventoryInitializing === true) return false;
    return autoDiscoveryInFlight === 0 && autoDiscoveryQueue.length === 0 && !modelDiscoveryInFlight();
  }
  function restoreStartupSelections() {
    if (!startupCanRestore()) return;
    startupRestoreWindow = false;
    var entries = Array.from(taskDrafts.entries()), home = drafts.get(NEW_CHAT_DRAFT_KEY), changed = false;
    if (home) entries.push([NEW_CHAT_DRAFT_KEY, home]);
    entries.forEach(function (entry) {
      var key = entry[0], state = entry[1], pending = state.startupRestore;
      if (!pending) return;
      if (typeof key === "string" && !acpIsEnabled(key)) return;
      if (startupSelectionChanged(state)) { state.startupRestore = null; changed = true; return; }
      if (state.inFlight || state.preSubmitFlight || state.submitting) return;
      state.startupRestore = null;
      if (pending.saved) {
        startupSelectionFields.forEach(function (field) { state[field] = pending.saved[field]; });
        render(key);
      } else fillPreset(state, key, "previous", pending.previous);
      changed = true;
    });
    if (changed) persistTaskDrafts();
  }
  var observedStartupEnabled = acpIsEnabled(), startupActiveKey = null;
  var observedStartupEnabledByChat = new Map();
  var initialStartupHost = bridge();
  startupRestoreWindow = !!(initialStartupHost && initialStartupHost.acpEnabled === true &&
    initialStartupHost.agentInventoryStartupSettled === false);
  function applyStartupChange(enabled, activeKey) {
      var chatScope = typeof activeKey === "string";
      var observedKey = chatScope ? activeKey : null;
      var observed = chatScope ? (observedStartupEnabledByChat.get(observedKey) ?? acpIsEnabled(activeKey)) : observedStartupEnabled;
      if (observed === enabled) return;
      if (chatScope) observedStartupEnabledByChat.set(observedKey, enabled);
      else observedStartupEnabled = enabled;
      if (!chatScope || enabled) startupRestoreWindow = enabled;
      if (!chatScope) { inventoryLastAttemptAt = 0; inventoryLastSuccessAt = 0; inventoryLastObservedAt = 0; inventoryError = null; inventorySuspended = false; }
      var entries = Array.from(taskDrafts.entries());
      var home = drafts.get(NEW_CHAT_DRAFT_KEY);
      if (home) entries.push([NEW_CHAT_DRAFT_KEY, home]);
      if (chatScope) entries = entries.filter(function (entry) {
        return typeof entry[0] === "string" && entry[0] === observedKey;
      });
      if (activeKey === null) {
        var visible = entries.find(function (entry) {
          if (enabled && typeof entry[0] === "string" && !acpIsEnabled(entry[0])) return false;
          return Array.from(entry[1].nodes).some(function (node) { return node.isConnected; });
        });
        if (visible) activeKey = visible[0];
      }
      entries.forEach(function (entry) {
        var key = entry[0], state = entry[1];
        if (enabled && !acpIsEnabled(key)) return;
        if (enabled) state.firstSendActivationError = null;
        if (!enabled) {
          if (key === NEW_CHAT_DRAFT_KEY) state.draftAcpEnabled = false;
          var control = state.autopilot;
          control.epoch = (control.epoch || 0) + 1; control.enabled = false;
          control.allowAll = false; control.includeUnstarted = false; control.choices = [];
          control.revision = null; control.pending = false; control.loaded = false; control.error = null;
          state.initialDiscoveryPending = false;
          state.councilLoadInvalidated = true;
          if (state.preSubmitFlight && typeof state.preSubmitFlight.cancel === "function") state.preSubmitFlight.cancel();
          if (typeof state.cancelCouncilLoad === "function") state.cancelCouncilLoad();
          return;
        }
        // A new or project-free chat starts with no inherited council. The
        // previous preset remains available through its explicit control.
        var previous = key === activeKey && key !== NEW_CHAT_DRAFT_KEY && state.projectRoot &&
          !state.blockHomeAdoption ? readPreset("previous") : null;
        holdStartupSelection(state, previous);
        if (Array.from(state.nodes).some(function (node) { return node.isConnected; })) {
          loadTaskApproval(key, state);
          loadTaskAutopilot(key, state);
          refresh(key);
        }
      });
      renderMountedCouncils();
      restoreStartupSelections();
      if (!chatScope) scheduleInventoryRefresh();
  }
  function changeAcpStartup(enabled, activeKey) {
    var host = bridge();
    // Only an existing chat can write a chat-scoped host preference.
    // The first-Send draft keeps its opt-in in the renderer.
    if (typeof activeKey !== "string") return;
    if (!host || typeof host.setAcpEnabled !== "function" || (typeof host.acpStartupPendingForChat === "function" ? host.acpStartupPendingForChat(activeKey) : host.acpStartupPending)) return;
    // Snapshot the pre-change observation: after the host confirms, the
    // bridge getters already reflect the new state, so applyStartupChange
    // would no-op against it.
    observedStartupEnabledByChat.set(activeKey, acpIsEnabled(activeKey));
    startupActiveKey = activeKey;
    var state = taskDrafts.get(activeKey);
    var restore = state && state.startupRestore;
    var selected = restore && restore.saved ? restore.saved.selected : state && state.selected;
    var previous = state && state.projectRoot && !state.blockHomeAdoption
      ? restore && restore.previous ? restore.previous : readPreset("previous") : null;
    var kinds = enabled && selected instanceof Set && selected.size ? Array.from(selected) :
      enabled && previous && Array.isArray(previous.selected) ? previous.selected.slice() : [];
    var pending = host.setAcpEnabled({ enabled: enabled, conversationId: activeKey, priorityKinds: kinds, projectRoot: state && state.projectRoot || null });
    renderMountedCouncils();
    Promise.resolve(pending).then(function (result) {
      var chatOk = result && typeof result.chatEnabled === "boolean"
        ? result.chatEnabled === enabled : result && result.enabled === enabled;
      if (result && chatOk && acpIsEnabled(activeKey) === enabled) applyStartupChange(enabled, activeKey);
      startupActiveKey = null;
      renderMountedCouncils();
    }, function () { startupActiveKey = null; renderMountedCouncils(); });
  }
  function changeAcpGlobal(enabled, originKey) {
    var host = bridge();
    if (!host || typeof host.setAcpEnabled !== "function" || host.acpStartupPending) return;
    // App-wide flips use the host's unscoped form (neither conversationId
    // nor draftOnly), unlike changeAcpStartup's per-chat scope and the
    // draft setup action's draftOnly warm. Snapshot the pre-change
    // observation so applyStartupChange can detect the transition once
    // the bridge already reflects it, then re-render every mounted scope.
    observedStartupEnabled = acpAppWideIsEnabled();
    startupActiveKey = null;
    var state = stateFor(originKey);
    var restore = state && state.startupRestore;
    var selected = restore && restore.saved ? restore.saved.selected : state && state.selected;
    var previous = state && state.projectRoot && !state.blockHomeAdoption
      ? restore && restore.previous ? restore.previous : readPreset("previous") : null;
    var kinds = enabled && selected instanceof Set && selected.size ? Array.from(selected) :
      enabled && previous && Array.isArray(previous.selected) ? previous.selected.slice() : [];
    var pending = host.setAcpEnabled({ enabled: enabled, priorityKinds: kinds, projectRoot: state && state.projectRoot || null });
    renderMountedCouncils();
    Promise.resolve(pending).then(function (result) {
      var confirmed = result && !result.error && result.enabled === enabled;
      if (confirmed && acpAppWideIsEnabled() === enabled) applyStartupChange(enabled, null);
      renderMountedCouncils();
    }, function () { renderMountedCouncils(); });
  }
  function grantPreparationFeedback(error) {
    var raw = typeof error === "string" && error.trim() ? error.trim() : "The host did not confirm the selection.";
    var mixed = /^workhorse:\s*the selected Workhorse tuple\(s\)\s+([\s\S]*?)\s+have mixed write access\b/i.exec(raw);
    if (mixed) {
      var readOnly = mixed[1].split(/\s*;\s*/).filter(function (tuple) {
        return /\(effective:\s*read-only\)\s*$/i.test(tuple);
      }).map(function (tuple) { return tuple.replace(/\s*\(effective:\s*read-only\)\s*$/i, "").trim(); });
      if (readOnly.length) {
        var names = readOnly.join("; ");
        return { message: "Prompt not submitted. Read-only Workhorse " +
          (readOnly.length === 1 ? "choice: " : "choices: ") + names +
          ". Select a writable worktree for " + (readOnly.length === 1 ? "this choice" : "each choice") +
          " or deselect " + (readOnly.length === 1 ? "it" : "them") + " as Workhorse.",
          diagnostic: raw };
      }
    }
    var firstLine = raw.split(/\r?\n/)[0].trim();
    if (firstLine.length > 240) firstLine = firstLine.slice(0, 237) + "…";
    return { message: "ACP selection could not be prepared. Prompt not submitted: " + firstLine,
      diagnostic: raw };
  }

  function renderGrantDiff(state, key) {
    function setStyle(node, css) {
      if (!node) return;
      if (node.style && typeof node.style === "object") node.style.cssText = css;
      if (typeof node.setAttribute === "function") node.setAttribute("style", css);
    }

    var diffGroup = el("details");
    diffGroup.setAttribute("data-acp-grant-diff", "");
    setStyle(diffGroup, "margin:10px 0;padding:10px 14px;border-radius:8px;background:color-mix(in srgb,CanvasText 2%,Canvas);");
    var diffSummary = el("summary", "Grant changes preview");
    var diffSummaryMeta = el("span", "");
    setStyle(diffSummaryMeta, "font-weight:500;font-size:.78rem;color:var(--acp-muted,CanvasText);");
    diffSummary.appendChild(diffSummaryMeta);
    setStyle(diffSummary, "cursor:pointer;font-weight:700;line-height:1.4;color:var(--acp-status-warning,CanvasText);");
    diffSummary.addEventListener("click", function () { state.grantChangesOpen = !diffGroup.open; });
    diffGroup.appendChild(diffSummary);
    appendHelpRow(diffGroup, "Grant changes preview",
      "Compares your Next Send draft with the latest observed ACP grant for this chat. Escalations, unrecorded fields, and unavailable host checks open this preview by default.",
      "grant-diff-help");
    function finishDiff(metaText, defaultOpen) {
      diffSummaryMeta.textContent = metaText || "";
      diffGroup.open = state.grantChangesOpen !== undefined ? state.grantChangesOpen : !!defaultOpen;
      return diffGroup;
    }

    function agentLabel(kind) {
      return pickerAgentLabel(state, kind);
    }

    function extractDraftTuples(s) {
      var tuples = [];
      var selected = Array.from(s.selected || []);
      selected.forEach(function (kind) {
        var choice = s.configs && s.configs.get(kind);
        var mId = (choice && choice.modelId) || "default";
        var eId = (choice && choice.effortId) || "medium";
        var list = [{ modelId: mId, effortId: eId, choiceId: choice && choice.choiceId }];
        if (choice && Array.isArray(choice.alternatives)) {
          choice.alternatives.forEach(function (alt) {
            if (alt && alt.modelId && alt.effortId)
              list.push({ modelId: alt.modelId, effortId: alt.effortId, choiceId: alt.choiceId });
          });
        }
        list.forEach(function (item) {
          var writeKey = item.modelId === "default" && (!choice || !choice.modelId)
            ? JSON.stringify([kind, item.modelId, item.effortId])
            : choiceStateKey(kind, item);
          var tupleKey = JSON.stringify([kind, item.modelId, item.effortId]);
          var assigned = assignedFolderFor(s, writeKey);
          var target = trustedHostTarget(s, writeKey);
          var isTrusted = s.trustedHostChoices && s.trustedHostChoices.has(writeKey);
          var isNetOff = s.toolNetworkDisabled && s.toolNetworkDisabled.get(writeKey) === true;
          tuples.push({
            kind: kind,
            label: agentLabel(kind),
            modelId: item.modelId,
            effortId: item.effortId,
            targetMode: target,
            workspace: assigned ? { path: assigned.path, access: assigned.access } : null,
            outputFolder: s.outputFolders && s.outputFolders.get(writeKey) || null,
            accessMode: isTrusted ? "trusted-full-host" : "ordinary",
            toolNetwork: isNetOff ? "disabled" : "enabled",
            teamwork: kind === "deepseek" ? (s.deepSeekTeamworkChoices.has(tupleKey) ? "enabled" : "standard") : null,
            key: kind + " / " + item.modelId + " / " + item.effortId
          });
        });
      });
      return tuples;
    }

    function extractPriorTuples(p, unrec) {
      if (!p) return [];
      if (Array.isArray(p.tuples)) {
        return p.tuples.map(function (t) {
          var label = t.label || agentLabel(t.kind);
          if (t.targetMode === undefined || t.targetMode === null) {
            if (unrec) unrec.push("target mode for " + label);
          }
          if (t.accessMode === undefined || t.accessMode === null) {
            if (unrec) unrec.push("process access for " + label);
          }
          if (t.toolNetwork === undefined || t.toolNetwork === null) {
            if (unrec) unrec.push("network isolation for " + label);
          }
          if (!Object.hasOwn(t, "workspace") && unrec) unrec.push("assigned folder for " + label);
          return {
            kind: t.kind,
            label: label,
            modelId: t.modelId || null,
            effortId: t.effortId || null,
            targetMode: t.targetMode || null,
            workspace: Object.hasOwn(t, "workspace") ? t.workspace : undefined,
            outputFolder: t.outputFolder || null,
            accessMode: t.accessMode === "trusted-full-host" ? "trusted-full-host" : (t.accessMode === "ordinary" ? "ordinary" : null),
            toolNetwork: t.toolNetwork !== undefined ? t.toolNetwork : null,
            teamwork: t.teamwork === "enabled" || t.teamwork === "standard" ? t.teamwork : null,
            key: t.key || (t.kind + " / " + (t.modelId || "default") + " / " + (t.effortId || "medium"))
          };
        });
      }
      var agents = Array.isArray(p.agents) ? p.agents : [];
      var trustedHosts = Array.isArray(p.trustedHosts) ? p.trustedHosts : [];
      return agents.map(function (ag) {
        var mId = ag.modelId || null, eId = ag.effortId || null;
        var label = agentLabel(ag.kind);
        var hasTrustedHostField = ag.accessMode !== undefined || p.trustedHosts !== undefined;
        var isTrusted = ag.accessMode !== undefined ? ag.accessMode === "trusted-full-host"
          : trustedHosts.some(function (th) {
            return th && th.agentKind === ag.kind && (!th.modelId || th.modelId === mId) && (!th.effortId || th.effortId === eId);
          });
        var accessMode = hasTrustedHostField ? (isTrusted ? "trusted-full-host" : "ordinary") : null;
        if (ag.targetMode === undefined && unrec) unrec.push("target mode for " + label);
        if (accessMode === null && unrec) unrec.push("process access for " + label);
        if (ag.toolNetwork === undefined && unrec) unrec.push("network isolation for " + label);
        if (!Object.hasOwn(ag, "workspace") && !Object.hasOwn(ag, "assignedWorkspace") && unrec)
          unrec.push("assigned folder for " + label);
        return {
          kind: ag.kind,
          label: label,
          modelId: mId,
          effortId: eId,
          targetMode: ag.targetMode || null,
          workspace: Object.hasOwn(ag, "workspace") ? ag.workspace : ag.assignedWorkspace,
          outputFolder: ag.outputFolder && (ag.outputFolder.path || ag.outputFolder.parentPath) || null,
          accessMode: accessMode,
          toolNetwork: ag.toolNetwork !== undefined ? ag.toolNetwork : null,
          teamwork: typeof ag.deepSeekTeamwork === "boolean" ? (ag.deepSeekTeamwork ? "enabled" : "standard") : null,
          key: ag.kind + " / " + (mId || "default") + " / " + (eId || "medium")
        };
      });
    }

    var prior = state.lastObservedPriorGrant;
    if (!prior && typeof key === "string") {
      try {
        var priorStorage = draftStorage();
        if (priorStorage) {
          var saved = priorStorage.getItem(PRIOR_GRANT_PREFIX + key);
          if (saved) prior = state.lastObservedPriorGrant = JSON.parse(saved);
        }
      } catch (_) {}
    }

    var granted = state.grantedAccess;
    var error = state.grantStatusError;
    var checking = state.grantStatusPending && !prior && !granted;

    if (!prior && error) {
      diffGroup.setAttribute("data-acp-grant-diff-state", "unavailable");
      var errorP = el("p", "⚠ Previous grant is unavailable: " + error);
      errorP.setAttribute("data-acp-diff-notice", "");
      errorP.setAttribute("data-acp-severity", "error");
      errorP.setAttribute("role", "alert");
      setStyle(errorP, "margin:4px 0;color:light-dark(#b4233c,#ff6b7a);");
      diffGroup.appendChild(errorP);
      return finishDiff(" · unavailable", true);
    }

    if (!prior && checking) {
      diffGroup.setAttribute("data-acp-grant-diff-state", "unavailable");
      var checkingP = el("p", "Checking current access…");
      checkingP.setAttribute("data-acp-diff-notice", "");
      checkingP.setAttribute("role", "status");
      setStyle(checkingP, "margin:4px 0;color:var(--acp-muted,CanvasText);");
      diffGroup.appendChild(checkingP);
      return finishDiff(" · checking", false);
    }

    if (prior) {
      var evidenceText = "Compared with the last ACP grant saved for this chat.";
      if (error) evidenceText += " Current access check failed: " + error;
      else if (granted && granted.state === "active" && granted.turnId !== prior.turnId)
        evidenceText += " The current grant is from a different prompt; refresh before relying on this comparison.";
      var evidenceP = el("p", evidenceText);
      evidenceP.setAttribute("data-acp-diff-evidence-notice", "");
      evidenceP.setAttribute("role", error ? "alert" : "status");
      setStyle(evidenceP, "margin:4px 0 8px;color:var(--acp-muted,CanvasText);font-size:0.86rem;");
      diffGroup.appendChild(evidenceP);
    }

    var isFirstPromptChat = key === NEW_CHAT_DRAFT_KEY || !key || (state.isNewTask === true && (!granted || granted.state === "none"));

    if (!prior) {
      if (isFirstPromptChat) {
        diffGroup.setAttribute("data-acp-grant-diff-state", "no-previous-grant");
        diffSummary.textContent = "Initial access";
        diffSummary.appendChild(diffSummaryMeta);
        setStyle(diffSummary, "cursor:pointer;font-weight:700;line-height:1.4;");
        var noticeP = el("p", "Access takes effect when you send the first prompt.");
        noticeP.setAttribute("data-acp-diff-header", "");
        noticeP.setAttribute("role", "status");
        diffGroup.appendChild(noticeP);

        var dTuples = extractDraftTuples(state);
        var initialList = el("div");
        initialList.setAttribute("data-acp-diff-initial-list", "");
        function addInitialField(list, label, value, emphasis) {
          var field = el("div");
          var detail = el("dd", value);
          if (emphasis) detail.setAttribute("data-acp-initial-grant-emphasis", emphasis);
          field.append(el("dt", label), detail);
          list.appendChild(field);
        }
        var targetLabels = {
          "read-only": "Read-only",
          "isolated-worktree": "Isolated worktree",
          "current-branch": "Current checkout"
        };
        if (dTuples.length) {
          var agentLists = new Map();
          dTuples.forEach(function (dt) {
            var choices = agentLists.get(dt.kind);
            if (!choices) {
              var provider = el("section");
              provider.setAttribute("data-acp-initial-grant-provider", "");
              var title = el("h4", dt.label);
              title.setAttribute("data-acp-diff-identity", "agent");
              choices = el("ul");
              choices.setAttribute("aria-label", dt.label + " choices");
              provider.append(title, choices);
              initialList.appendChild(provider);
              agentLists.set(dt.kind, choices);
            }
            var choice = el("li");
            choice.setAttribute("data-acp-diff-initial", "");
            var model = el("div");
            model.setAttribute("data-acp-initial-grant-model", "");
            var name = el("strong", dt.modelId);
            var effort = el("span", dt.effortId === "default" ? "Provider default" : dt.effortId);
            effort.setAttribute("data-acp-diff-identity", "model");
            model.append(name, effort);
            var access = el("dl");
            access.setAttribute("data-acp-initial-grant-settings", "");
            var trusted = dt.accessMode === "trusted-full-host";
            addInitialField(access, "Workspace", targetLabels[dt.targetMode] || dt.targetMode);
            addInitialField(access, "Access", trusted ? "Trusted full host" : "Ordinary sandbox", trusted ? "trusted" : null);
            addInitialField(access, "Tool network", dt.toolNetwork === "enabled" ? "Enabled" : "Disabled");
            choice.append(model, access);
            if (dt.workspace || dt.outputFolder) {
              var locations = el("dl");
              locations.setAttribute("data-acp-initial-grant-paths", "");
              if (dt.workspace) addInitialField(locations, "Assigned folder", dt.workspace.path);
              if (dt.outputFolder) addInitialField(locations, "Writable output parent", dt.outputFolder);
              choice.appendChild(locations);
            }
            choices.appendChild(choice);
          });
        } else {
          var empty = el("p", "No agents selected for the first prompt.");
          empty.setAttribute("data-acp-diff-empty", "");
          initialList.appendChild(empty);
        }
        diffGroup.appendChild(initialList);

        var enabledRoles = COUNCIL_ROLES.filter(function (r) {
          return state.councilPreferences && (state.councilPreferences.parallelAgents[r[0]] > 0 || mainOwnsRole(state, r[0]));
        }).map(function (r) {
          var owner = mainOwnsRole(state, r[0]) ? "Main" : "Agent";
          return r[1] + " (" + owner + ")";
        });
        var autoApproval = state.autoApproval && state.autoApproval.enabled;
        if (enabledRoles.length || autoApproval) {
          var councilSettings = el("dl");
          councilSettings.setAttribute("data-acp-initial-grant-council", "");
          if (enabledRoles.length) addInitialField(councilSettings, "Roles", enabledRoles.join(", "));
          if (autoApproval) addInitialField(councilSettings, "Plan auto-approval", "Enabled for the first prompt");
          diffGroup.appendChild(councilSettings);
        }

        var diags = (dTuples.length > 0 || enabledRoles.length > 0) ? HOST_DIAGNOSTICS.map(function (item) { return item[0]; }) : [];
        if (diags.length) {
          var diagnostics = el("section");
          diagnostics.setAttribute("data-acp-diff-diagnostics", "");
          var scopes = el("ul");
          scopes.setAttribute("aria-label", "Host diagnostics");
          diags.forEach(function (scope) { scopes.appendChild(el("li", scope)); });
          diagnostics.append(el("h4", "Host diagnostics"), scopes);
          diffGroup.appendChild(diagnostics);
        }

        return finishDiff(dTuples.length ? " · " + dTuples.length + " choice" + (dTuples.length === 1 ? "" : "s") : "",
          Boolean(error) || dTuples.some(function (dt) { return dt.accessMode === "trusted-full-host"; }));
      }

      diffGroup.setAttribute("data-acp-grant-diff-state", "unavailable");
      var unavailP = el("p", "⚠ Previous grant is unavailable for this task · Prior turn grant snapshot was not found or cleared from storage.");
      unavailP.setAttribute("data-acp-diff-notice", "");
      unavailP.setAttribute("data-acp-severity", "warning");
      unavailP.setAttribute("role", "status");
      setStyle(unavailP, "margin:4px 0;color:light-dark(#b45309,#fcd34d);");
      diffGroup.appendChild(unavailP);
      return finishDiff(" · unavailable", true);
    }

    if ((granted && granted.state === "none") || (state.grant && state.grant.revoked === true)) {
      var revokedNotice = el("p", state.selected.size || hasMainRoles(state)
        ? "Current access is off. The next prompt will use the selections shown here."
        : "No agents are currently granted or selected for the next prompt.");
      revokedNotice.setAttribute("data-acp-diff-revoked-notice", "");
      revokedNotice.setAttribute("role", "status");
      setStyle(revokedNotice, "margin:4px 0 8px;color:var(--acp-muted,CanvasText);font-size:0.86rem;");
      diffGroup.appendChild(revokedNotice);
    }

    var diffItems = [];
    var unrecordedFields = [];
    function addAgentDiff(tuple, item) {
      item.agentKey = tuple.kind;
      item.agentTitle = tuple.label;
      diffItems.push(item);
    }

    var draftTuplesList = extractDraftTuples(state);
    var priorTuplesList = extractPriorTuples(prior, unrecordedFields);
    var draftAgentKinds = new Set(draftTuplesList.map(function (tuple) { return tuple.kind; }));
    var priorAgentKinds = new Set(priorTuplesList.map(function (tuple) { return tuple.kind; }));
    var tupleDiffCounts = new Map();
    draftTuplesList.concat(priorTuplesList).forEach(function (t) {
      var base = t.kind + " / " + (t.modelId || "default") + " / " + (t.effortId || "medium");
      tupleDiffCounts.set(base, (tupleDiffCounts.get(base) || 0) + 1);
    });
    var draftBaseCounts = new Map();
    draftTuplesList.forEach(function (t) {
      draftBaseCounts.set(t.key, (draftBaseCounts.get(t.key) || 0) + 1);
    });
    var priorBaseCounts = new Map();
    priorTuplesList.forEach(function (t) {
      priorBaseCounts.set(t.key, (priorBaseCounts.get(t.key) || 0) + 1);
    });
    function diffChoiceKey(t) {
      if ((draftBaseCounts.get(t.key) || 0) <= 1 && (priorBaseCounts.get(t.key) || 0) <= 1) return t.key;
      return JSON.stringify([t.key, t.accessMode || null, t.targetMode || null]);
    }

    var draftMap = new Map();
    draftTuplesList.forEach(function (dt) { dt = Object.assign({}, dt, { key: diffChoiceKey(dt) }); draftMap.set(dt.key, dt); });
    draftTuplesList = Array.from(draftMap.values());

    var priorMap = new Map();
    priorTuplesList.forEach(function (pt) { pt = Object.assign({}, pt, { key: diffChoiceKey(pt) }); priorMap.set(pt.key, pt); });
    priorTuplesList = Array.from(priorMap.values());

    // Tuples added
    draftTuplesList.forEach(function (dt) {
      if (!priorMap.has(dt.key)) {
        addAgentDiff(dt, {
          type: "added",
          icon: "+",
          category: "tuple",
          label: (priorAgentKinds.has(dt.kind) ? "Model choice added: " : "Agent added: ") + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
          detail: "Target: " + dt.targetMode + " · Access: " + (dt.accessMode === "trusted-full-host" ? "Trusted full host" : "Ordinary") + " · Network: " + dt.toolNetwork
        });
        if (dt.accessMode === "trusted-full-host") {
          addAgentDiff(dt, {
            type: "escalation",
            icon: "▲",
            category: "accessMode",
            label: "Full host access enabled: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
            detail: "New agent choice granted trusted full host access (runs with ordinary desktop account permissions)"
          });
        }
        if (dt.targetMode === "current-branch" || dt.targetMode === "isolated-worktree") {
          addAgentDiff(dt, {
            type: "escalation",
            icon: "▲",
            category: "targetMode",
            label: "Write access enabled: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
            detail: "New agent choice granted " + dt.targetMode + " write access"
          });
        }
        if (dt.outputFolder) addAgentDiff(dt, { type: "escalation", icon: "▲", category: "outputFolder",
          label: "Separate output writes enabled: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
          detail: "A private per-session folder will be created inside " + dt.outputFolder });
      }
    });

    // Tuples removed
    priorTuplesList.forEach(function (pt) {
      if (!draftMap.has(pt.key)) {
        addAgentDiff(pt, {
          type: "removed",
          icon: "-",
          category: "tuple",
          label: (draftAgentKinds.has(pt.kind) ? "Model choice removed: " : "Agent removed: ") + pt.label + " (" + (pt.modelId || "default") + " / " + (pt.effortId || "medium") + ")",
          detail: "Removed from council"
        });
        if (pt.accessMode === "trusted-full-host") {
          addAgentDiff(pt, {
            type: "demotion",
            icon: "▼",
            category: "accessMode",
            label: "Full host access removed: " + pt.label + " (" + (pt.modelId || "default") + " / " + (pt.effortId || "medium") + ")",
            detail: "Trusted full host process access removed"
          });
        }
        if (pt.targetMode === "current-branch" || pt.targetMode === "isolated-worktree") {
          addAgentDiff(pt, {
            type: "demotion",
            icon: "▼",
            category: "targetMode",
            label: "Write access removed: " + pt.label + " (" + (pt.modelId || "default") + " / " + (pt.effortId || "medium") + ")",
            detail: "Write access (" + pt.targetMode + ") removed"
          });
        }
        if (pt.outputFolder) addAgentDiff(pt, { type: "demotion", icon: "▼", category: "outputFolder",
          label: "Separate output writes removed: " + pt.label + " (" + (pt.modelId || "default") + " / " + (pt.effortId || "medium") + ")",
          detail: "The next selection will not grant a separate output folder; existing output files remain." });
      }
    });

    // Tuples in both
    draftTuplesList.forEach(function (dt) {
      var pt = priorMap.get(dt.key);
      if (!pt) return;

      if (pt.targetMode === null) {
        unrecordedFields.push("prior target write mode for " + dt.label);
      } else {
        var targetRank = { "read-only": 0, "isolated-worktree": 1, "current-branch": 2 };
        var prevRank = targetRank[pt.targetMode] || 0;
        var draftRank = targetRank[dt.targetMode] || 0;
        if (draftRank > prevRank) {
          addAgentDiff(dt, {
            type: "escalation",
            icon: "▲",
            category: "targetMode",
            label: "Write access enabled: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
            detail: "Expanded from " + pt.targetMode + " to " + dt.targetMode
          });
        } else if (draftRank < prevRank) {
          addAgentDiff(dt, {
            type: "demotion",
            icon: "▼",
            category: "targetMode",
            label: "Write access removed: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
            detail: "Restricted from " + pt.targetMode + " to " + dt.targetMode
          });
        }
      }

      if (pt.workspace !== undefined && JSON.stringify(pt.workspace) !== JSON.stringify(dt.workspace)) {
        var folderWrite = dt.workspace && dt.workspace.access === "read-write";
        addAgentDiff(dt, {
          type: folderWrite ? "escalation" : "modified",
          icon: folderWrite ? "▲" : "~",
          category: "workspace",
          label: "Workspace folder changed: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
          detail: (pt.workspace ? pt.workspace.path + " (" + pt.workspace.access + ")" : "Default workspace") +
            " → " + (dt.workspace ? dt.workspace.path + " (" + dt.workspace.access + ")" : "Default workspace")
        });
      }
      if (pt.outputFolder !== dt.outputFolder) addAgentDiff(dt, {
        type: dt.outputFolder ? "escalation" : "demotion", icon: dt.outputFolder ? "▲" : "▼", category: "outputFolder",
        label: "Separate output folder changed: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
        detail: (pt.outputFolder || "No output folder") + " → " + (dt.outputFolder || "No output folder")
      });

      if (pt.accessMode === null) {
        unrecordedFields.push("prior process access mode for " + dt.label);
      } else if (pt.accessMode !== "trusted-full-host" && dt.accessMode === "trusted-full-host") {
        addAgentDiff(dt, {
          type: "escalation",
          icon: "▲",
          category: "accessMode",
          label: "Full host access enabled: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
          detail: "Upgraded from ordinary sandbox to trusted full host (runs with ordinary desktop account permissions)"
        });
      } else if (pt.accessMode === "trusted-full-host" && dt.accessMode !== "trusted-full-host") {
        addAgentDiff(dt, {
          type: "demotion",
          icon: "▼",
          category: "accessMode",
          label: "Full host access removed: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
          detail: "Demoted from trusted full host to ordinary sandbox access"
        });
      }

      if (pt.toolNetwork === null) {
        unrecordedFields.push("prior network isolation for " + dt.label);
      } else if (pt.toolNetwork === "disabled" && dt.toolNetwork === "enabled") {
        addAgentDiff(dt, {
          type: "escalation",
          icon: "▲",
          category: "toolNetwork",
          label: "Tool network access enabled: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
          detail: "Tool network isolation removed (network access enabled)"
        });
      } else if (pt.toolNetwork === "enabled" && dt.toolNetwork === "disabled") {
        addAgentDiff(dt, {
          type: "demotion",
          icon: "▼",
          category: "toolNetwork",
          label: "Tool network access restricted: " + dt.label + " (" + dt.modelId + " / " + dt.effortId + ")",
          detail: "Tool network isolated (network access disabled)"
        });
      }
      if (dt.kind === "deepseek") {
        if (pt.teamwork === null) unrecordedFields.push("prior DeepSeek teamwork mode");
        else if (pt.teamwork !== dt.teamwork) addAgentDiff(dt, {
          type: dt.teamwork === "enabled" ? "escalation" : "demotion",
          icon: dt.teamwork === "enabled" ? "▲" : "▼",
          category: "teamwork", label: "DeepSeek agent teamwork: " + dt.label,
          detail: dt.teamwork === "enabled" ? "Enabled for new sessions; teammates share access and can increase costs" : "New sessions use standard mode"
        });
      }
    });

    var roleNameMap = Object.create(null);
    COUNCIL_ROLES.forEach(function (r) { roleNameMap[r[0]] = r[1]; });

    var draftRoles = COUNCIL_ROLES.filter(function (r) {
      return state.councilPreferences && (state.councilPreferences.parallelAgents[r[0]] > 0 || mainOwnsRole(state, r[0]));
    }).map(function (r) { return r[0]; });

    if (prior.roles === undefined || prior.roles === null ||
        (!Array.isArray(prior.roles) && !Array.isArray(prior.roles.activeRoles) &&
         !(prior.councilPreferences && prior.councilPreferences.parallelAgents))) {
      unrecordedFields.push("previous roles and members");
    } else {
      var prevRoles = Array.isArray(prior.roles && prior.roles.activeRoles) ? prior.roles.activeRoles :
        Array.isArray(prior.roles) ? prior.roles :
        (prior.councilPreferences && prior.councilPreferences.parallelAgents ?
          COUNCIL_ROLES.filter(function (r) { return prior.councilPreferences.parallelAgents[r[0]] > 0; }).map(function (r) { return r[0]; }) : []);

      draftRoles.forEach(function (rId) {
        if (!prevRoles.includes(rId)) {
          diffItems.push({
            type: "added",
            icon: "+",
            category: "role",
            label: "Role added: " + (roleNameMap[rId] || rId),
            detail: "Role enabled for next prompt (Owner: " + (mainOwnsRole(state, rId) ? "Main" : "Agent") + ")"
          });
        }
      });

      prevRoles.forEach(function (rId) {
        if (!draftRoles.includes(rId)) {
          diffItems.push({
            type: "removed",
            icon: "-",
            category: "role",
            label: "Role removed: " + (roleNameMap[rId] || rId),
            detail: "Role disabled for next prompt"
          });
        }
      });

      // Role ownership & counts & roster for roles in both
      COUNCIL_ROLES.forEach(function (r) {
        var rId = r[0];
        if (!prevRoles.includes(rId) || !draftRoles.includes(rId)) return;

        // Role ownership
        var draftOwner = mainOwnsRole(state, rId) ? "main" : "agent";
        if (prior.roles && Array.isArray(prior.roles.mainRoles)) {
          var prevOwner = prior.roles.mainRoles.includes(rId) ? "main" : "agent";
          if (prevOwner !== draftOwner) {
            diffItems.push({
              type: "modified",
              icon: "~",
              category: "roleOwner",
              label: "Role ownership modified: " + (roleNameMap[rId] || rId),
              detail: "Owner changed from " + (prevOwner === "main" ? "Main" : "Agent") + " to " + (draftOwner === "main" ? "Main" : "Agent")
            });
          }
        } else {
          unrecordedFields.push("role ownership for " + (roleNameMap[rId] || rId));
        }

        // Parallel counts
        if (prior.roles && prior.roles.parallelCounts && Number.isFinite(prior.roles.parallelCounts[rId]) && state.councilPreferences && state.councilPreferences.parallelAgents) {
          var pCount = prior.roles.parallelCounts[rId];
          var dCount = state.councilPreferences.parallelAgents[rId] || 0;
          if (pCount !== dCount) {
            diffItems.push({
              type: "modified",
              icon: "~",
              category: "roleCount",
              label: "Role count modified: " + (roleNameMap[rId] || rId),
              detail: pCount + " agent" + (pCount === 1 ? "" : "s") + " → " + dCount + " agent" + (dCount === 1 ? "" : "s")
            });
          }
        } else unrecordedFields.push("parallel count for " + (roleNameMap[rId] || rId));

      });
    }

    // Report each member's role changes with that agent's access changes,
    // including roles that were removed altogether.
    if (Array.isArray(prevRoles) && prior.roles && !prior.roles.roster) {
      prevRoles.forEach(function (role) {
        if (!(Array.isArray(prior.roles.mainRoles) && prior.roles.mainRoles.includes(role)))
          unrecordedFields.push("role roster for " + (roleNameMap[role] || role));
      });
    }
    if (Array.isArray(prevRoles) && prior.roles && prior.roles.roster) {
      COUNCIL_ROLES.forEach(function (entry) {
        var role = entry[0], previousActive = prevRoles.includes(role) &&
          !(Array.isArray(prior.roles.mainRoles) && prior.roles.mainRoles.includes(role));
        var nextActive = draftRoles.includes(role) && !mainOwnsRole(state, role);
        var before = previousActive ? prior.roles.roster[role] : [];
        var selectedMembers = state.councilPreferences && state.councilPreferences.selectedMembers || defaultCouncilMembers(state);
        var after = nextActive ? (selectedMembers[role] || []) : [];
        if (!Array.isArray(before)) { unrecordedFields.push("role members for " + entry[1]); return; }
        function tupleKey(member) { return member.kind + " / " + member.modelId + " / " + member.effortId; }
        before = before.filter(function (member) { return priorMap.has(tupleKey(member)); });
        after = after.filter(function (member) { return draftMap.has(tupleKey(member)); });
        var beforeKeys = new Set(before.map(tupleKey)), afterKeys = new Set(after.map(tupleKey));
        before.forEach(function (member) {
          var memberKey = tupleKey(member);
          if (!afterKeys.has(memberKey)) addAgentDiff(priorMap.get(memberKey), {
            type: "removed", icon: "−", category: "roleRoster", label: "Role removed",
            detail: entry[1] + " · " + member.modelId + " / " + member.effortId });
        });
        after.forEach(function (member) {
          var memberKey = tupleKey(member);
          if (!beforeKeys.has(memberKey)) addAgentDiff(draftMap.get(memberKey), {
            type: "added", icon: "+", category: "roleRoster", label: "Role added",
            detail: entry[1] + " · " + member.modelId + " / " + member.effortId });
        });
      });
    }

    var draftAutoApproval = Boolean((draftTuplesList.length || draftRoles.length) &&
      state.autoApproval && state.autoApproval.enabled === true);
    if (prior.autoApproval === undefined) {
      unrecordedFields.push("auto-approval");
    } else {
      var prevAutoApproval = Boolean(prior.autoApproval === true || (prior.autoApproval && prior.autoApproval.selectedForTurn === true));
      if (!prevAutoApproval && draftAutoApproval) {
        diffItems.push({
          type: "escalation",
          icon: "▲",
          category: "autoApproval",
          label: "Automatic plan approval enabled",
          detail: "Plans will execute automatically without requiring explicit manual approval"
        });
      } else if (prevAutoApproval && !draftAutoApproval) {
        diffItems.push({
          type: "demotion",
          icon: "▼",
          category: "autoApproval",
          label: "Automatic plan approval disabled",
          detail: "Plans will require explicit owner confirmation before execution"
        });
      }
    }

    var draftDiags = (draftTuplesList.length > 0 || draftRoles.length > 0) ? HOST_DIAGNOSTICS.map(function (item) { return item[0]; }) : [];
    if (prior.diagnostics === undefined) {
      unrecordedFields.push("diagnostics");
    } else {
      var prevDiags = Array.isArray(prior.diagnostics) ? prior.diagnostics : [];
      function diagnosticNames(ids) { return ids.map(function (id) {
        var item = HOST_DIAGNOSTICS.find(function (entry) { return entry[0] === id; });
        return item ? item[1] : id;
      }).join(", "); }
      var addedDiagnostics = draftDiags.filter(function (cat) { return !prevDiags.includes(cat); });
      var removedDiagnostics = prevDiags.filter(function (cat) { return !draftDiags.includes(cat); });
      if (addedDiagnostics.length) diffItems.push({ type: "escalation", icon: "▲", category: "diagnostics",
        label: "System diagnostics enabled", detail: diagnosticNames(addedDiagnostics) });
      if (removedDiagnostics.length) diffItems.push({ type: "demotion", icon: "▼", category: "diagnostics",
        label: "System diagnostics removed", detail: diagnosticNames(removedDiagnostics) });
    }

    var hasDraftRoleSettings = !!state.councilPreferences &&
      ((state.autoApproval && state.autoApproval.enabled === true) || draftRoles.length > 0);
    var draftScope = onePromptDraft(state) ? "prompt" :
      (draftTuplesList.length || draftRoles.length) && hasDraftRoleSettings &&
      typeof key === "string" && state.councilSelectionScope !== "turn" ? "task" : "turn";
    if (prior.scope === undefined && prior.retention === undefined) {
      unrecordedFields.push("retention scope");
    } else {
      var prevScope = prior.scope || "turn";
      if (prevScope !== draftScope) {
        diffItems.push({
          type: "modified",
          icon: "~",
          category: "scope",
          label: "Council retention changed",
          detail: "Scope changed from " + prevScope + " to " + draftScope
        });
      }
    }

    if (unrecordedFields.length > 0) {
      diffGroup.setAttribute("data-acp-grant-diff-unrecorded", "true");
      var unrecNotice = el("p", "The previous grant did not record: " + Array.from(new Set(unrecordedFields)).join(", ") + ". Review those selections for the next prompt below.");
      unrecNotice.setAttribute("data-acp-diff-unrecorded-notice", "");
      unrecNotice.setAttribute("role", "status");
      setStyle(unrecNotice, "margin:4px 0 6px;color:light-dark(#b45309,#fcd34d);font-size:0.86rem;");
      diffGroup.appendChild(unrecNotice);

      if (diffItems.length === 0) {
        diffGroup.setAttribute("data-acp-grant-diff-state", "incomplete");
        var incompP = el("p", "A complete comparison is unavailable; the next prompt will use the selections shown below.");
        incompP.setAttribute("data-acp-diff-incomplete", "");
        setStyle(incompP, "margin:4px 0;color:var(--acp-muted,CanvasText);font-size:0.86rem;");
        diffGroup.appendChild(incompP);
        return finishDiff(" · incomplete", true);
      }
    }

    if (diffItems.length === 0) {
      diffGroup.setAttribute("data-acp-grant-diff-state", "no-changes");
      var unchangedP = el("p", "✓ No differences from the last observed grant");
      unchangedP.setAttribute("data-acp-diff-unchanged", "");
      unchangedP.setAttribute("role", "status");
      setStyle(unchangedP, "margin:4px 0;color:var(--acp-muted,CanvasText);");
      diffGroup.appendChild(unchangedP);
      return finishDiff(" · no changes", Boolean(error || unrecordedFields.length));
    }

    diffGroup.setAttribute("data-acp-grant-diff-state", "changed");

    var escalations = diffItems.filter(function (d) { return d.type === "escalation"; });
    var demotions = diffItems.filter(function (d) { return d.type === "demotion"; });

    var summaryDiv = el("div");
    summaryDiv.setAttribute("data-acp-diff-summary", "");
    setStyle(summaryDiv, "display:flex;gap:12px;margin:4px 0 8px;flex-wrap:wrap;font-size:0.86rem;");

    if (escalations.length) {
      var escSpan = el("span", "▲ " + escalations.length + " access increase" + (escalations.length === 1 ? "" : "s"));
      escSpan.setAttribute("data-acp-diff-escalation-count", String(escalations.length));
      setStyle(escSpan, "color:light-dark(#c2410c,#fb923c);font-weight:600;");
      summaryDiv.appendChild(escSpan);
    }
    if (demotions.length) {
      var demSpan = el("span", "▼ " + demotions.length + " access restriction" + (demotions.length === 1 ? "" : "s"));
      demSpan.setAttribute("data-acp-diff-demotion-count", String(demotions.length));
      setStyle(demSpan, "color:light-dark(#15803d,#4ade80);font-weight:600;");
      summaryDiv.appendChild(demSpan);
    }
    var totalChangesSpan = el("span", diffItems.length + " total change" + (diffItems.length === 1 ? "" : "s"));
    setStyle(totalChangesSpan, "color:var(--acp-muted,CanvasText);");
    summaryDiv.appendChild(totalChangesSpan);

    diffGroup.appendChild(summaryDiv);

    var listEl = el("ul");
    listEl.setAttribute("data-acp-diff-list", "");
    setStyle(listEl, "margin:0;padding-left:0;list-style:none;display:flex;flex-direction:column;gap:6px;");

    var groups = new Map();
    diffItems.forEach(function (item) {
      var groupKey = item.agentKey || "council-wide";
      if (!groups.has(groupKey)) groups.set(groupKey, { title: item.agentTitle || "Council-wide changes", items: [] });
      groups.get(groupKey).items.push(item);
    });
    if (!state.grantDiffExpanded) state.grantDiffExpanded = new Map();
    groups.forEach(function (group, groupKey) {
      var card = el("li");
      card.setAttribute(groupKey === "council-wide" ? "data-acp-diff-council" : "data-acp-diff-agent", groupKey);
      var increases = group.items.filter(function (item) { return item.type === "escalation"; }).length;
      setStyle(card, "padding:8px;border:1px solid " + (increases
        ? "color-mix(in srgb,var(--acp-status-warning) 55%,transparent)"
        : "color-mix(in srgb,CanvasText 18%,transparent)") + ";border-radius:8px;");
      var disclosure = el("details");
      disclosure.setAttribute("data-acp-diff-card", groupKey);
      disclosure.open = state.grantDiffExpanded.has(groupKey) ? state.grantDiffExpanded.get(groupKey) : increases > 0;
      var heading = el("summary");
      setStyle(heading, "cursor:pointer;white-space:normal;overflow:visible;overflow-wrap:anywhere;line-height:1.4;");
      var title = el("strong", group.title);
      title.setAttribute("data-acp-diff-identity", groupKey === "council-wide" ? "diagnostics" : "agent");
      if (groupKey !== "council-wide") {
        title.setAttribute("data-acp-diff-agent-name", groupKey);
      }
      heading.appendChild(title);
      if (increases) {
        var warning = el("span", " · ⚠ " + increases + " access increase" + (increases === 1 ? "" : "s"));
        warning.setAttribute("data-acp-diff-warning", "");
        warning.setAttribute("data-acp-severity", "warning");
        heading.appendChild(warning);
      }
      heading.addEventListener("click", function () { state.grantDiffExpanded.set(groupKey, !disclosure.open); });
      disclosure.appendChild(heading);
      var changes = el("ul");
      setStyle(changes, "margin:6px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px;");
      group.items.forEach(function (item) {
      var li = el("li");
      li.setAttribute("data-acp-diff-item", "");
      li.setAttribute("data-acp-diff-type", item.type);
      li.setAttribute("data-acp-diff-" + item.type, "");
      li.setAttribute("data-acp-diff-category", item.category);

      var borderCol = item.type === "escalation" ? "var(--acp-status-warning)" :
        item.type === "demotion" ? "var(--acp-status-success)" :
        item.type === "added" ? "var(--acp-accent)" :
        item.type === "removed" ? "var(--acp-muted)" : "var(--acp-status-warning)";

      setStyle(li, "padding:3px 2px;font-size:0.86rem;line-height:1.4;");

      var headSpan = el("span");
      setStyle(headSpan, "display:flex;align-items:center;gap:6px;");
      var iconSpan = el("span", item.icon);
      iconSpan.setAttribute("aria-hidden", "true");
      setStyle(iconSpan, "font-weight:700;color:" + borderCol + ";");
      var suffix = item.agentTitle ? ": " + item.agentTitle : "";
      var labelStrong = el("strong", suffix && item.label.endsWith(suffix) ? item.label.slice(0, -suffix.length) : item.label);
      headSpan.append(iconSpan, labelStrong);
      li.appendChild(headSpan);

      if (item.detail) {
        var detailSpan = el("span", item.detail);
        setStyle(detailSpan, "display:block;margin-top:2px;font-size:0.82rem;color:var(--acp-muted,CanvasText);");
        li.appendChild(detailSpan);
      }

      changes.appendChild(li);
      });
      disclosure.appendChild(changes);
      card.appendChild(disclosure);
      listEl.appendChild(card);
    });

    diffGroup.appendChild(listEl);
    return finishDiff(" · " + (escalations.length ? "▲ " + escalations.length + " increase" + (escalations.length === 1 ? "" : "s") + " · " : "") +
      diffItems.length + " change" + (diffItems.length === 1 ? "" : "s"),
      Boolean(error || escalations.length || unrecordedFields.length));
  }
  function createDraftTasksButton(key) {
    var launcher = globalThis.__codexLinuxLiveTaskListDraftV1;
    if (key !== NEW_CHAT_DRAFT_KEY || typeof launcher?.openPanel !== "function") return null;
    var button = el("button", "Reminders");
    button.type = "button";
    button.setAttribute("data-acp-focus", "open-desktop-tasks");
    button.setAttribute("aria-label", "Open draft reminders");
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.style.cssText = "display:inline-flex;align-items:center;justify-content:center;min-height:28px;padding:4px 12px;" +
      "border:1.2px solid light-dark(#a77422,#97702b);border-radius:999px;" +
      "background:light-dark(#fff3d6,#322616);color:light-dark(#714400,#f2cd80);" +
      "font:inherit;font-size:11.5px;font-weight:600;line-height:1.3;white-space:nowrap;cursor:pointer";
    button.addEventListener("click", function (event) {
      event.preventDefault(); event.stopPropagation();
      launcher.openPanel(null, button);
    });
    return button;
  }
    function renderAcpOff(node, key) {
    loadCouncilLayoutPreference(false);
    var host = bridge(), style = el("style");
    var layout = normalizeCouncilLayout(councilLayout);
    var activeControl = typeof document !== "undefined" ? document.activeElement : null;
    var focused = activeControl && typeof node.contains === "function" && node.contains(activeControl) &&
      typeof activeControl.getAttribute === "function" ? activeControl.getAttribute("data-acp-focus") : null;
    var restoreSwitchFocus = focused === "acp-layout-switch" || pendingLayoutFocusNode === node;
    var announcement = pendingLayoutAnnouncement;
    var announcer = announcerForNode(node);
    node.setAttribute("data-codex-acp-turn-picker", "");
    node.setAttribute("data-acp-layout", layout);
    text(style, "[data-codex-acp-turn-picker]{margin:6px 0 4px;--acp-agent-card-border:light-dark(#64748b,rgb(255 255 255 / 65%));--acp-overview-border:light-dark(#b4c0d0,rgba(238,242,246,.22));--acp-overview-subborder:light-dark(#a4b2c4,rgba(238,242,246,.26));--acp-overview-bg:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));--acp-overview-subbg:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));container-type:inline-size}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-off]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;box-sizing:border-box;width:100%;min-width:0;max-width:100%;margin:0;min-height:40px;padding:6px 12px 6px 18px;border:1px solid var(--token-border,color-mix(in srgb,CanvasText 18%,transparent));border-radius:999px;background:color-mix(in srgb,CanvasText 4%,Canvas);color:CanvasText;font:inherit;font-size:.8rem}" +
      "[data-codex-acp-turn-picker] :is([data-acp-startup-switch],[data-acp-global-switch]){max-width:100%;min-height:28px;white-space:normal;overflow-wrap:anywhere;font:inherit;font-size:11.5px;line-height:1.25;border:1.2px solid light-dark(#5c82b8,#4a6d9c);border-radius:999px;padding:4px 12px;background:light-dark(#eef4fc,#17202c);color:light-dark(#1e40af,#9fc4f2);font-weight:650;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-switch][aria-checked=true]:not(:disabled){color:light-dark(#166534,#86efac);border-color:light-dark(#2a7a4b,#4ea670);background:light-dark(#ecfdf3,#13261c)}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-switch]:not([aria-checked=true]):not(:disabled){color:light-dark(#1d4ed8,#93c5fd);border-color:light-dark(#2563eb,#60a5fa);background:light-dark(#eff6ff,#17263a)}" +
      "[data-codex-acp-turn-picker] [data-acp-global-switch][aria-checked=true]:not(:disabled){color:light-dark(#115e59,#5eead4);border-color:light-dark(#0d9488,#2dd4bf);background:light-dark(#f0fdfa,#122927)}" +
      "[data-codex-acp-turn-picker] [data-acp-global-switch][aria-checked=false]:not(:disabled){color:light-dark(#075985,#7dd3fc);border-color:light-dark(#0284c7,#38bdf8);background:light-dark(#f0f9ff,#132536)}" +
      "[data-codex-acp-turn-picker] [data-acp-global-control]{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0;max-width:100%}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-actions]{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px 8px;min-width:0;max-width:100%;margin-left:auto}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-actions]>*{min-width:0;max-width:100%}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-error]{display:block;margin:6px 18px 0;color:light-dark(#b4233c,#ff6b7a)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot]{margin:10px 2px;padding:10px 12px;border:1.2px solid var(--acp-overview-border);border-radius:12px;background:var(--acp-overview-bg);font-size:.75rem}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] label{display:flex;align-items:flex-start;gap:7px;margin:5px 0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] small{display:block;margin-top:7px}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] label[data-acp-autopilot-scope=all]{align-items:flex-start;margin:8px 0;padding:8px 10px;border:1.2px solid var(--acp-overview-subborder);border-radius:9px;background:var(--acp-overview-subbg)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] label[data-acp-autopilot-scope=all][data-acp-checked=true]{border-color:light-dark(#2a7a4b,#4ea670);background:color-mix(in srgb,#22c55e 8%,var(--acp-overview-subbg))}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] [data-acp-autopilot-all-hint]{display:block;margin-top:3px;color:color-mix(in srgb,CanvasText 72%,Canvas);font-size:.7rem;line-height:1.35}" +
      "[data-codex-acp-turn-picker] [data-acp-inventory-status]{display:flex;align-items:center;gap:8px;margin:0 2px 10px;padding:8px 12px;border:1.2px solid light-dark(#5c82b8,#4a6d9c);border-radius:9px;background:light-dark(#eef4fc,#17202c);color:light-dark(#1e3a8a,#bfdbfe);font-size:.78rem;font-weight:600;line-height:1.35}" +
      "[data-codex-acp-turn-picker] [data-acp-inventory-status]::before{content:'';flex:none;width:8px;height:8px;border-radius:50%;background:currentColor}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] input[type=checkbox]{appearance:auto;border:initial;background-color:initial;width:auto;height:auto;flex:none}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-off-title]{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;font-size:13px;font-weight:650;line-height:1.3}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-draft]{flex:1 1 180px;min-width:0;margin:10px 2px;font-size:.75rem;line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-council-hint]{position:relative;display:inline;padding:2px 4px;border:0;border-radius:3px;background:transparent;color:light-dark(#1d4ed8,#68adff);font-size:.7rem;font-weight:500;line-height:1.25;cursor:pointer;opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]>[role=tooltip]{display:none;position:absolute;inset-inline:0;top:100%;z-index:6;box-sizing:border-box;width:auto;max-width:28rem;padding:7px 9px;border:1px solid light-dark(#c6cbd1,#464646);border-radius:4px;background:light-dark(#ffffff,#262626);color:CanvasText;box-shadow:0 3px 10px #0003;font-size:.7rem;font-weight:400;line-height:1.5;text-align:start;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]:is(:hover,:focus-visible,:has(:focus-visible),[data-acp-tooltip-open=true]):not([data-acp-tooltip-dismissed=true])>[role=tooltip]:not([popover]){display:block}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]>[role=tooltip][popover]{position:fixed;inset:auto;margin:0;overflow:auto;max-height:calc(100dvh - 16px)}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]>[role=tooltip][popover]:popover-open{display:block}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-surface][data-acp-ledger-off=\"true\"]{display:grid;gap:6px;padding:0;border:0;border-radius:0;background:transparent;box-shadow:none;container-type:inline-size}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-off-error]{display:grid;gap:6px;margin-top:6px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-startup-error]{margin:0}" +
      "@container (max-width:560px){[data-codex-acp-turn-picker] [data-acp-startup-off]{border-radius:16px;padding:8px 12px}}" +
      layoutSwitchCss());
    var isChat = typeof key === "string";
    var row = el("div");
    row.setAttribute("data-acp-startup-off", "");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", isChat ? "ACP off in this chat" : "ACP off");
    var offTitle = el("span"); offTitle.setAttribute("data-acp-startup-off-title", "");
    offTitle.appendChild(el("span", isChat ? "ACP off in this chat" : "ACP off"));
    offTitle.appendChild(createHelpButton("ACP council off",
      (isChat
        ? "Enable ACP here to choose agents for this chat. This does not send a prompt or grant access."
        : "Set up ACP to choose a council for your first Send. Access is granted only when you send.") + " " + APP_WIDE_ACP_HELP,
      "startup-off-help"));
    row.appendChild(offTitle);
    var pending = host && (isChat && typeof host.acpStartupPendingForChat === "function"
      ? host.acpStartupPendingForChat(key) : host.acpStartupPending);
    var action = isChat ? "Enable ACP in this chat" : "Set up ACP for first Send";
    var button = el("button", pending ? "Starting…" : action);
    button.type = "button";
    button.setAttribute("aria-label", isChat ? "Enable ACP council in this chat" : action);
    button.setAttribute("data-acp-startup-switch", "");
    if (isChat) {
      button.setAttribute("role", "switch");
      button.setAttribute("aria-checked", "false");
    }
    button.disabled = !host || typeof host.setAcpEnabled !== "function" || pending === true;
    button.addEventListener("click", function () {
      if (isChat) {
        changeAcpStartup(true, key);
        return;
      }
      var draft = stateFor(key);
      var request = host.setAcpEnabled({ enabled: true, draftOnly: true, projectRoot: draft.projectRoot || null });
      renderMountedCouncils();
      Promise.resolve(request).then(function (result) {
        if (result && !result.error && result.enabled === true) {
          draft.draftAcpEnabled = true;
          if (acpIsEnabled(key)) {
            checkProjectCouncilPresence(key, false);
            refresh(key);
          }
        }
        renderMountedCouncils();
      }, renderMountedCouncils);
    });
    var actions = el("div"); actions.setAttribute("data-acp-startup-actions", "");
    var tasksButton = createDraftTasksButton(key);
    if (tasksButton) actions.appendChild(tasksButton);
    actions.appendChild(button);
    if (host && typeof host.setAcpEnabled === "function") actions.appendChild(createGlobalSwitch(host, key, true));
    row.appendChild(actions);
    var startupError = stateFor(key).firstSendActivationError || host?.acpStartupError;
    if (startupError) {
      var error = el("span", startupError); error.setAttribute("data-acp-startup-error", "");
      error.setAttribute("role", "alert");
    }
    if (layout === "ledger") {
      var surface = el("section");
      surface.setAttribute("data-acp-ledger-surface", "true");
      surface.setAttribute("data-acp-ledger-off", "true");
      surface.setAttribute("data-acp-expanded", "false");
      surface.setAttribute("aria-label", "ACP Agents (ACP off)");
      surface.appendChild(row);
      if (error) {
        var offErr = el("div"); offErr.setAttribute("data-acp-ledger-off-error", "true");
        offErr.append(error, errorCopyButton(startupError));
        surface.appendChild(offErr);
      }
      node.replaceChildren(style, surface, announcer);
    } else {
      if (error) node.replaceChildren(style, row, error, errorCopyButton(startupError), announcer);
      else node.replaceChildren(style, row, announcer);
    }
    applyLayoutAnnouncement(announcer, announcement);
    var restoreKey = restoreSwitchFocus ? "acp-layout-switch" : focused;
    if (restoreKey && typeof node.querySelectorAll === "function") {
      var focusTargets = Array.from(node.querySelectorAll("[data-acp-focus]"));
      var nextFocus = focusTargets.find(function (control) {
        return control.getAttribute("data-acp-focus") === restoreKey;
      });
      // A collapsed ledger has no layout switch; focus stays on Open council.
      if (!nextFocus && restoreSwitchFocus) nextFocus = focusTargets.find(function (control) {
        return control.getAttribute("data-acp-focus") === "summary";
      });
      if (nextFocus && !nextFocus.disabled && typeof nextFocus.focus === "function" && !isHiddenNode(nextFocus)) {
        nextFocus.focus({ preventScroll: true });
        if (restoreSwitchFocus) pendingLayoutFocusNode = null;
      }
    }
  }
  // A microtask runs before the next task, so the recorded state is in step
  // with what the user sees before a redraw can rebuild the panel from it.
  function afterCurrentTask(callback) {
    if (typeof queueMicrotask === "function") { queueMicrotask(callback); return; }
    if (typeof Promise === "function") { Promise.resolve().then(callback); return; }
    callback();
  }
  // The disclosure state is recorded both from the click and from the toggle
  // event, so the panel keeps the state the user gave it. The browser applies
  // the toggle as the default action of a summary click, but the "toggle"
  // event that reports it arrives later as a task and is dropped when a
  // redraw replaces the element first. The recorded state was then still the
  // old one, so the next redraw brought the panel back on its own.
  function recordDisclosureOpen(state, node, open) {
    if (!state || !node) return;
    var value = open === true;
    var workbenchCopy = !!(typeof node.hasAttribute === "function" && node.hasAttribute("data-codex-acp-workbench"));
    if (!value) state.collapsedAgentRosters?.delete(node);
    if (state.openByNode) state.openByNode.set(node, value);
    if (!workbenchCopy) state.councilOpen = value;
    scheduleProjectConfigRefresh();
    var listener = state.openListeners && state.openListeners.get(node);
    if (typeof listener === "function") { try { listener(value); } catch (err) { } }
  }
  function ledgerLayoutCss() {
    return "[data-acp-hide-composer-strip] [data-codex-acp-turn-picker]:not([data-codex-acp-workbench]) :is([data-acp-ledger-collapsed-bar] [data-acp-ledger-chip],details:not([open])>summary [data-acp-picker-summary-pills]){display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-composer-stats]{display:flex;flex-wrap:wrap;gap:8px 16px;min-width:0;margin:0;padding:0;border:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic] [data-acp-composer-stats]{margin-block:12px;padding:12px 14px;border:1px solid var(--acp-overview-border);border-radius:10px}" +
      "[data-codex-acp-turn-picker] [data-acp-composer-stats] legend{font-size:13px;font-weight:650;padding-inline:4px}" +
      "[data-codex-acp-turn-picker] [data-acp-composer-stats] label{display:inline-flex;align-items:center;gap:7px;cursor:pointer}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>[data-acp-classic-action-bar]{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px 8px;padding:8px 12px;border:1.2px solid var(--acp-overview-border);border-bottom:1px solid color-mix(in srgb,var(--acp-overview-border) 75%,transparent);border-radius:12px 12px 0 0;background:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));box-sizing:border-box;min-width:0;max-width:100%}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>[data-acp-classic-action-bar]>[data-acp-picker-summary-title]{margin-inline-end:auto;font-size:13px;font-weight:600;line-height:1.35}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>[data-acp-classic-action-bar] [data-acp-workbench-action]{margin-left:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>[data-acp-classic-action-bar] :is(button[data-acp-layout-switch=\"to-ledger\"],[data-acp-workbench-button],[data-acp-classic-collapse]){display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:28px;padding:4px 12px;border-width:1.2px;border-radius:999px;font-size:11.5px;line-height:1.3;font-weight:600;white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>[data-acp-classic-action-bar] [data-acp-classic-collapse]{border-color:var(--acp-overview-subborder);background:var(--acp-control);color:CanvasText}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]{border:1.2px solid var(--acp-overview-border);border-radius:12px;background:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>[data-acp-classic-action-bar]+details[open]{border-top:0;border-radius:0 0 12px 12px}" +
      "[data-codex-acp-turn-picker]:not([data-codex-acp-workbench])[data-acp-layout=classic]>[data-acp-classic-action-bar]+details[open]{max-block-size:max(200px,min(48dvh,calc(100dvh - 248px),31rem))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary[data-acp-focus=summary]{display:grid;grid-template-columns:minmax(0,1fr);gap:7px;padding:10px 14px;margin:-12px -12px 12px;border-bottom:1.2px solid var(--acp-overview-border);border-radius:0;background:var(--acp-overview-bg)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary [data-acp-picker-summary-title]{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary [data-acp-picker-summary-part=identity]{margin-inline-end:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary [data-acp-picker-summary-pills]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px 8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary [data-acp-picker-summary-pills]>[data-acp-picker-summary-badge]{display:flex;align-items:center;justify-content:center;width:100%;min-width:0;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:center}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details:not([open])>summary :is([data-acp-picker-summary-title],[data-acp-picker-summary-pills]){display:contents}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open] [data-acp-access-group=availability]{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;margin:0 0 10px;padding:11px 12px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open] [data-acp-access-group=panel-view]{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;margin:0 0 10px;padding:10px 12px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open] [data-acp-startup-draft]{margin:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger]{container-type:inline-size;margin:6px 0 4px;--acp-v2-shell-border:var(--acp-overview-border);--acp-v2-shell-bg:var(--acp-background);--acp-v2-overview-border:var(--acp-overview-border);--acp-v2-overview-bg:var(--acp-overview-bg);--acp-v2-overview-subborder:var(--acp-overview-subborder);--acp-v2-overview-subbg:var(--acp-overview-subbg);--acp-v2-agent-card-border:var(--acp-agent-card-border);--acp-v2-card-border:var(--acp-overview-subborder);--acp-v2-card-bg:var(--acp-overview-bg);--acp-v2-ctrl-bg:var(--acp-control);--acp-v2-line:light-dark(#dbe2ec,rgba(238,242,246,.14));--acp-v2-ink:light-dark(#111827,#eef2f6);--acp-v2-muted:light-dark(#4b5563,#a1aab7);--acp-v2-quiet:light-dark(#64748b,#7c8594);--acp-v2-focus:light-dark(#1d4ed8,#7dd3fc);--acp-v2-brass-bg:light-dark(#fcf5e2,rgba(214,173,99,.14));--acp-v2-brass-border:light-dark(#a47b27,#9b7c32);--acp-v2-brass-ink:light-dark(#6e4c0e,#e8cf86);--acp-v2-brass-fill:light-dark(#fcf3d7,#262010);--acp-v2-brass-fill-ink:light-dark(#6b470c,#f0d890);--acp-v2-clay:light-dark(#b43c3c,#e68a8a);--acp-v2-clay-fill:light-dark(#b43c3c,#9e3838);--acp-v2-mint:light-dark(#1c6e42,#7ad39c);--acp-v2-amber:light-dark(#8f5710,#e8ba62);--acp-v2-section-border:var(--acp-v2-overview-border);--acp-v2-section-head:var(--acp-v2-overview-bg);--acp-v2-btn-border:var(--acp-overview-subborder);--acp-v2-btn-ink:light-dark(#1e293b,#e5e9f0)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-surface]{box-sizing:border-box;min-width:0;max-width:100%;border:1px solid var(--token-border,color-mix(in srgb,CanvasText 18%,transparent));border-radius:999px;background:var(--acp-v2-shell-bg);color:var(--acp-v2-ink);box-shadow:none;overflow:visible}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-surface][data-acp-expanded=\"true\"]{border:1.2px solid var(--acp-v2-shell-border);border-radius:14px;background:var(--acp-v2-shell-bg)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-surface][data-acp-expanded=\"true\"]{display:flex;flex-direction:column;min-height:0;overflow:hidden}" +
      "[data-codex-acp-turn-picker]:not([data-codex-acp-workbench])[data-acp-layout=ledger] [data-acp-ledger-surface][data-acp-expanded=\"true\"]{max-block-size:max(220px,min(54dvh,calc(100dvh - 200px),34rem))}" +
      "[data-codex-acp-turn-picker][data-codex-acp-workbench][data-acp-layout=ledger]:has(>[data-acp-ledger-surface][data-acp-expanded=\"true\"]){display:flex;flex:1 1 0%;flex-direction:column;min-height:0}" +
      "[data-codex-acp-turn-picker][data-codex-acp-workbench][data-acp-layout=ledger] [data-acp-ledger-surface][data-acp-expanded=\"true\"]{flex:1 1 0%}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-collapsed-bar]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;min-height:40px;padding:6px 12px 6px 18px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-collapsed-bar] [data-acp-ledger-title]{font-size:13px;font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-collapsed-bar] [data-acp-ledger-chip]{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-head]{display:grid;flex:0 0 auto;gap:8px;padding:8px 12px;border-bottom:1.2px solid var(--acp-v2-line);background:var(--acp-v2-shell-bg);border-radius:13px 13px 0 0;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-action-row]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-indicators]{display:grid;grid-template-columns:minmax(0,1fr);gap:7px;padding:8px 10px;border:1px solid var(--acp-v2-line);border-radius:10px;background:var(--acp-v2-overview-bg);min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-pill-grid]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-summary-left]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;flex:1 1 16rem;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-head-actions]{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px 8px;flex:0 1 auto;min-width:0;max-width:100%}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-title]{font-size:14.5px;font-weight:700;letter-spacing:-.01em;color:var(--acp-v2-ink);white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip]{display:inline-flex;align-items:baseline;gap:4px;max-width:100%;padding:2px 8px;border-radius:999px;border:1px solid var(--acp-v2-overview-subborder);background:var(--acp-v2-overview-bg);color:var(--acp-v2-muted);font-size:11px;font-weight:550;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-pill-grid] [data-acp-ledger-chip]{box-sizing:border-box;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-pair]{display:grid;align-items:start;gap:var(--acp-ledger-gap);min-width:0}" +
      "@container(min-width:760px){[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-pair]{grid-auto-flow:column;grid-auto-columns:minmax(0,1fr)}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-pair=status]:has(>[data-acp-ledger-section=availability]){align-items:stretch}}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip][data-acp-severity=success]{color:var(--acp-v2-mint);border-color:color-mix(in srgb,var(--acp-v2-mint) 36%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,var(--acp-v2-mint) 7%,var(--acp-v2-overview-bg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip][data-acp-severity=warning]{color:var(--acp-v2-amber);border-color:color-mix(in srgb,var(--acp-v2-amber) 38%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,var(--acp-v2-amber) 7%,var(--acp-v2-overview-bg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip][data-acp-severity=error]{color:var(--acp-v2-clay);border-color:color-mix(in srgb,var(--acp-v2-clay) 42%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,var(--acp-v2-clay) 7%,var(--acp-v2-overview-bg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=advanced]{color:var(--acp-v2-brass-fill-ink);border-color:var(--acp-v2-brass-border);background:var(--acp-v2-brass-fill);font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=auto-approve]{color:var(--acp-v2-mint);border-color:color-mix(in srgb,var(--acp-v2-mint) 40%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,var(--acp-v2-mint) 9%,var(--acp-v2-overview-bg));font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=autopilot]{color:light-dark(#5b21b6,#d4bbff);border-color:color-mix(in srgb,light-dark(#6d28d9,#c4b5fd) 42%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,light-dark(#7c3aed,#c4b5fd) 11%,var(--acp-v2-overview-bg));font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=source]{color:light-dark(#0f766e,#5eead4);border-color:color-mix(in srgb,light-dark(#0d9488,#2dd4bf) 38%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,light-dark(#0d9488,#2dd4bf) 8%,var(--acp-v2-overview-bg));font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=write],[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=trusted]{color:var(--acp-v2-amber);border-color:color-mix(in srgb,var(--acp-v2-amber) 40%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,var(--acp-v2-amber) 9%,var(--acp-v2-overview-bg));font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=roles],[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=count],[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=roster-active]{color:light-dark(#075985,#7dd3fc);border-color:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 42%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 9%,var(--acp-v2-overview-bg));font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=roster-ready]{color:var(--acp-v2-mint);border-color:color-mix(in srgb,var(--acp-v2-mint) 38%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,var(--acp-v2-mint) 8%,var(--acp-v2-overview-bg));font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=roster-main]{color:var(--acp-v2-brass-fill-ink);border-color:var(--acp-v2-brass-border);background:var(--acp-v2-brass-bg);font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=turn],[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip=availability]:not([data-acp-severity]){color:light-dark(#475569,#9aa4b2);border-color:color-mix(in srgb,light-dark(#64748b,#94a3b8) 34%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,CanvasText 5%,var(--acp-v2-overview-bg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-chip][data-acp-chip-state=inactive]{color:light-dark(#4b5563,#8d96a5);border-color:color-mix(in srgb,light-dark(#64748b,#94a3b8) 30%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,CanvasText 4%,var(--acp-v2-overview-bg));font-weight:550}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-current-access-badges]{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 8px;min-width:0;max-width:100%}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-current-access-badges] [data-acp-ledger-chip]{width:auto;min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-access-group=panel-view]{margin:0;padding:0;border:0;background:transparent;display:flex;align-items:center;flex-wrap:wrap;gap:6px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-access-group=panel-view]>legend{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-view-controls]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-view-segmented]{border-color:var(--acp-v2-overview-subborder);background:var(--acp-v2-overview-bg)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-view-segmented] [data-acp-view-choice]{min-height:24px;padding:2px 10px;border:1px solid transparent;border-radius:999px;font-size:11.5px;font-weight:600;line-height:1.25;background:transparent;color:var(--acp-v2-muted);white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-view-segmented] [data-acp-view-choice]:not(:disabled):hover{color:var(--acp-v2-ink);border-color:transparent;background:color-mix(in srgb,CanvasText 7%,transparent)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-view-segmented] [data-acp-view-choice][aria-pressed=true]{border-color:var(--acp-v2-brass-border);background:var(--acp-v2-brass-fill);color:var(--acp-v2-brass-fill-ink);font-weight:700}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=view] [data-acp-view-save]{min-height:26px;padding:3px 10px;border:1.2px solid var(--acp-v2-overview-subborder);border-radius:8px;background:var(--acp-v2-ctrl-bg);color:var(--acp-v2-ink);font-size:11.5px;font-weight:550;line-height:1.25;white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-panel-view=default] [data-acp-advanced-view]{display:none}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-workbench-action]{display:inline-flex;align-items:center;gap:6px;flex:none;max-width:100%;margin:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-workbench-button]{min-height:28px;padding:4px 12px;border-radius:999px;border:1.2px solid light-dark(#8d74cc,#806bb8);background:light-dark(#f5f3ff,#201b2e);color:light-dark(#5227a8,#d2c4fa);font-size:11.5px;font-weight:600;white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-workbench-action] button:not(:disabled){border:1.2px solid light-dark(#8d74cc,#806bb8);background:light-dark(#f5f3ff,#201b2e);color:light-dark(#5227a8,#d2c4fa);font-weight:600;border-radius:999px;padding:4px 12px;min-height:28px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-toggle=expand]{min-height:28px;padding:4px 12px;border-radius:999px;border:1.2px solid var(--acp-v2-brass-border);background:var(--acp-v2-brass-bg);color:var(--acp-v2-brass-ink);font-size:11.5px;font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-toggle=collapse]{min-height:28px;padding:4px 11px;border:1.2px solid var(--acp-v2-overview-subborder);border-radius:999px;background:var(--acp-v2-ctrl-bg);color:var(--acp-v2-ink);font-size:11.5px;font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] button[data-acp-layout-switch=\"to-classic\"]{min-height:28px;padding:4px 11px;border:1.2px solid var(--acp-v2-btn-border);background:var(--acp-v2-ctrl-bg);color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary-cell]{display:grid;align-content:start;gap:7px;min-width:0;padding:10px 12px;border:1.2px solid var(--acp-v2-overview-subborder);border-radius:9px;background:var(--acp-v2-overview-subbg);font-size:12px;line-height:1.45;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-next-send-rows]{display:grid;grid-template-columns:minmax(0,1fr);gap:6px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary-cell=next-send] [data-acp-turn-status]{display:flex;flex-wrap:wrap;align-items:center;gap:5px 6px;font-size:11.5px;line-height:1.35}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary-cell=next-send] [data-acp-turn-details]{display:flex;flex-wrap:wrap;align-items:center;gap:5px 6px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary-cell=next-send] [data-acp-expanded-council-source]{display:inline-flex;align-items:center;justify-self:start;max-width:100%;margin:0;padding:2px 8px;border:1px solid color-mix(in srgb,light-dark(#64748b,#94a3b8) 32%,var(--acp-v2-overview-subborder));border-radius:999px;background:color-mix(in srgb,CanvasText 5%,var(--acp-v2-overview-bg));font-size:11px;font-weight:550;line-height:1.3;color:var(--acp-v2-muted)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-boundary-label]{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-bottom:6px;border-bottom:1px solid var(--acp-v2-line);font-size:11px;font-weight:650;letter-spacing:.02em;color:var(--acp-v2-muted)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary-cell] [data-acp-draft-scope-bar]{margin:0;gap:5px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary-cell] [data-acp-council-scope-controls]{display:flex;flex-wrap:wrap;gap:6px;align-items:center}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary-cell] [data-acp-council-scope-controls]>strong{display:none}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-draft-scope]{min-height:28px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:600;border:1.2px solid var(--acp-v2-overview-subborder);background:var(--acp-v2-ctrl-bg);color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-draft-scope][aria-pressed=true]{border-color:var(--acp-v2-brass-border);background:var(--acp-v2-brass-bg);color:var(--acp-v2-brass-ink);font-weight:700}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-council-scope-hint]{margin:0;color:var(--acp-v2-muted);font-size:11.5px;line-height:1.35}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-rail]{background:light-dark(#eaf2fa,#1d2836);display:grid;grid-template-columns:minmax(0,1fr);align-items:start;gap:8px;margin:0;padding:9px 11px;border:1px solid light-dark(#abc5e2,#496788);border-radius:12px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-label]{min-width:0;padding-bottom:6px;border-bottom:1px solid var(--acp-v2-line);font-size:13.5px;font-weight:700;letter-spacing:-.01em;line-height:1.3;color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-list]{display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-head]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px 12px;padding-bottom:6px;border-bottom:1px solid var(--acp-v2-line);min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-head] [data-acp-ledger-jump-label]{padding-bottom:0;border-bottom:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-options]{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-options] label{display:inline-flex;align-items:center;gap:5px;min-height:24px;color:var(--acp-v2-muted);font-size:11.5px;font-weight:600;cursor:pointer}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-options] input{margin:0;cursor:pointer}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-layout=grouped] [data-acp-ledger-jump-list]{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.9fr) repeat(2,minmax(0,2fr));align-items:stretch;gap:8px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-group]{display:flex;flex-wrap:wrap;align-content:flex-start;gap:5px;min-width:0;padding:6px;border:1px solid var(--acp-v2-line);border-radius:8px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-group-label]{flex:0 0 100%;min-width:0;padding:1px 3px 3px;border-bottom:1px solid var(--acp-v2-line);color:var(--acp-v2-ink);font-size:11.5px;font-weight:700;overflow-wrap:anywhere}" +
      "@container (max-width:839px){[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-layout=grouped] [data-acp-ledger-jump-list]{grid-template-columns:repeat(2,minmax(0,1fr))}}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump]{display:inline-flex;align-items:center;gap:5px;min-height:28px;padding:3px 11px;border-radius:999px;border:1.2px solid var(--acp-v2-overview-subborder);background:var(--acp-v2-overview-subbg);color:var(--acp-v2-muted);font-size:11.5px;font-weight:600;cursor:pointer}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump][aria-current=true]{border-color:var(--acp-v2-brass-border);background:var(--acp-v2-brass-bg);color:var(--acp-v2-brass-ink);font-weight:700}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-scroll]{display:grid;grid-template-columns:minmax(0,1fr);align-content:start;box-sizing:border-box;flex:1 1 auto;min-height:0;--acp-ledger-gap:12px;gap:var(--acp-ledger-gap);margin-top:3px;padding:var(--acp-ledger-gap) 12px;border-top:0;overflow-x:hidden;overflow-y:auto;overflow-anchor:none;scroll-behavior:auto;scroll-padding-block-start:var(--acp-ledger-gap);overscroll-behavior:contain;scrollbar-gutter:stable;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-notices-slot]{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-notices-slot]:empty{display:none}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section]{--sec-pad:14px;display:grid;grid-template-columns:minmax(0,1fr);align-content:start;box-sizing:border-box;gap:12px;min-width:0;max-width:100%;padding:var(--sec-pad);border:1.2px solid var(--acp-v2-overview-border);border-radius:12px;background:var(--acp-v2-overview-bg);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section][data-acp-expanded=false]{gap:0;padding:10px var(--sec-pad)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=roles]{--acp-role-accent:light-dark(#13667b,#7dd3fc);--acp-role-outline:color-mix(in srgb,var(--acp-role-accent) 52%,var(--acp-v2-overview-border));border-color:var(--acp-role-outline)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section][data-acp-ledger-selected=true]{border-color:var(--acp-v2-brass-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section][data-acp-expanded=false] [data-acp-ledger-section-head]{padding-bottom:0;border-bottom:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-body]{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-body][hidden]{display:none!important}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=agents]>[data-acp-disclosure-body]{margin-top:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] :where(button):not([data-acp-council-hint]){min-height:30px;padding:5px 12px;border:1.2px solid var(--acp-v2-btn-border);border-radius:8px;background:var(--acp-v2-ctrl-bg);color:var(--acp-v2-btn-ink);font-size:12px;font-weight:600;line-height:1.25;cursor:pointer}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-startup-switch][aria-checked=true]:not(:disabled){border-radius:999px;border-color:light-dark(#2a7a4b,#4ea670);background:light-dark(#ecfdf3,#13261c);color:light-dark(#166534,#86efac);font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-startup-switch][aria-checked=true]:not(:disabled):hover{border-color:light-dark(#15803d,#6ee7b7);background:light-dark(#dcfce7,#193528)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-startup-switch]:not([aria-checked=true]):not(:disabled){border-radius:999px;border-color:light-dark(#2563eb,#60a5fa);background:light-dark(#eff6ff,#17263a);color:light-dark(#1d4ed8,#93c5fd);font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-startup-switch]:not([aria-checked=true]):not(:disabled):hover{border-color:light-dark(#1e40af,#93c5fd);background:light-dark(#dbeafe,#1f334d)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-global-switch][aria-checked=true]:not(:disabled){border-radius:999px;border-color:light-dark(#0d9488,#2dd4bf);background:light-dark(#f0fdfa,#122927);color:light-dark(#115e59,#5eead4);font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-global-switch][aria-checked=true]:not(:disabled):hover{border-color:light-dark(#0f766e,#5eead4);background:light-dark(#ccfbf1,#173734)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-global-switch][aria-checked=false]:not(:disabled){border-radius:999px;border-color:light-dark(#0284c7,#38bdf8);background:light-dark(#f0f9ff,#132536);color:light-dark(#075985,#7dd3fc);font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-global-switch][aria-checked=false]:not(:disabled):hover{border-color:light-dark(#0369a1,#7dd3fc);background:light-dark(#e0f2fe,#19334a)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-toggle]{min-height:26px;padding:3px 10px;border-radius:999px;font-size:11px;font-weight:600;border-color:var(--acp-v2-overview-subborder);background:var(--acp-v2-ctrl-bg);color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=roles] [data-acp-ledger-section-toggle]{border-color:var(--acp-role-outline);background:color-mix(in srgb,var(--acp-role-accent) 12%,var(--acp-v2-ctrl-bg));color:var(--acp-role-accent);font-weight:700}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section=roles] [data-acp-ledger-section-toggle]:hover{background:color-mix(in srgb,var(--acp-role-accent) 20%,var(--acp-v2-ctrl-bg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-current-access-list]>li{border:1.2px solid var(--acp-v2-overview-subborder);border-radius:9px;background:var(--acp-v2-overview-subbg);font-size:12px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-grant-diff]{margin:0 !important;padding:10px 12px !important;border:1.2px solid var(--acp-v2-overview-subborder) !important;border-radius:9px !important;background:var(--acp-v2-overview-subbg) !important}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-head]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;padding:0 0 10px;border-bottom:1px solid var(--acp-v2-line);min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-title-row]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-head] h3{margin:0;font-size:13.5px;font-weight:700;letter-spacing:-.01em;color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section-actions]{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-picker-rows]{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;padding:0;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-agent-card]{box-sizing:border-box;border:1px solid var(--acp-v2-agent-card-border);border-radius:10px;padding:10px 12px;background:var(--acp-v2-overview-subbg);min-width:0;max-width:100%}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-agent-card][data-acp-agent-selected=true],[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-agent-card][data-acp-expanded=true],[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-agent-card][data-acp-agent-selected=true][data-acp-expanded=true]{border-color:var(--acp-v2-agent-card-border)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-agent-card][data-acp-agent-selected=true]{background:light-dark(#fffdf6,#1a1914);box-shadow:none}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-choice-card]{box-sizing:border-box;border:var(--acp-settings-outline);border-radius:9px;background:var(--acp-v2-overview-bg);min-width:0;max-width:100%}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-choice-setting]:not([data-acp-choice-setting-state=on]){border-color:var(--acp-v2-overview-subborder);background:var(--acp-v2-ctrl-bg);color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-choice-card][data-acp-expanded=true] [data-acp-choice-settings-summary]{display:none}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] :is([data-acp-slow-model][data-acp-slow-selected=true],[data-acp-auto-compact][data-acp-auto-compact-selected=true]){box-shadow:none}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-self-review]{border:1.2px solid color-mix(in srgb,var(--acp-v2-amber) 45%,var(--acp-v2-overview-subborder));border-radius:9px;background:color-mix(in srgb,var(--acp-v2-amber) 6%,var(--acp-v2-overview-subbg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-trusted-host] small[data-acp-trusted-host-warning]{border-inline-start-width:1.2px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-roster-label]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:4px;padding-top:10px;border-top:1px solid var(--acp-v2-line);font-size:12px;font-weight:600;color:var(--acp-v2-muted)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-roster-label]>strong{color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-role-detail-list]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:4px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-member-role]{border:1.2px solid var(--acp-v2-agent-card-border);border-radius:9px;padding:10px 12px;background:var(--acp-v2-overview-subbg)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-clusters]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-cluster]{display:grid;align-content:start;gap:10px;min-width:0;padding:12px 14px;border:1.2px solid var(--acp-v2-overview-subborder);border-radius:10px;background:var(--acp-v2-overview-subbg)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-cluster][data-acp-cluster-kind=danger]{border-color:color-mix(in srgb,var(--acp-v2-clay) 44%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,var(--acp-v2-clay) 4%,var(--acp-v2-overview-subbg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-cluster-title]{font-size:11px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--acp-v2-muted);padding-bottom:6px;border-bottom:1px solid var(--acp-v2-line)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-cluster-actions]{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-cluster] [data-acp-preset-action]{min-height:30px;padding:4px 11px;border-radius:8px;font-size:11.5px;font-weight:600;border-color:var(--acp-v2-overview-subborder);background:var(--acp-v2-overview-bg);color:var(--acp-v2-ink)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-cluster] [data-acp-preset-action=project-council]:not(:disabled){border-color:var(--acp-v2-brass-border);background:var(--acp-v2-brass-fill);color:var(--acp-v2-brass-fill-ink);font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] :is([data-acp-preset-action=revoke],[data-acp-preset-action=revoke-task],[data-acp-preset-action=reset],[data-acp-remove-choice]){border-color:color-mix(in srgb,var(--acp-v2-clay) 46%,var(--acp-v2-overview-subborder));color:var(--acp-v2-clay);background:transparent;font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-danger-confirm]{display:grid;gap:8px;width:100%;box-sizing:border-box;padding:9px 10px;border:1.2px solid color-mix(in srgb,var(--acp-v2-clay) 52%,var(--acp-v2-overview-subborder));border-radius:9px;background:color-mix(in srgb,var(--acp-v2-clay) 7%,var(--acp-v2-ctrl-bg));font-size:11.5px;line-height:1.4}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-danger-confirm-actions]{display:flex;flex-wrap:wrap;align-items:center;gap:8px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-danger-cancel]{border:0;background:transparent;color:var(--acp-v2-muted);font-weight:550;padding:4px 8px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-danger-confirm-action]{border-color:var(--acp-v2-clay);background:var(--acp-v2-clay-fill);color:#ffffff;font-weight:650;padding:4px 11px;border-radius:8px;min-height:30px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] button:disabled{opacity:1;border-style:dashed;border-color:var(--acp-v2-overview-subborder);color:var(--acp-v2-quiet);background:transparent;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-add-choice]:not(:disabled){border-color:light-dark(color-mix(in srgb,#1d4ed8 48%,var(--acp-v2-overview-subborder)),color-mix(in srgb,#68adff 52%,var(--acp-v2-overview-subborder)));background:light-dark(color-mix(in srgb,#2563eb 11%,var(--acp-v2-ctrl-bg)),color-mix(in srgb,#68adff 15%,var(--acp-v2-ctrl-bg)));color:light-dark(#1d4ed8,#93c5fd);font-weight:650}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-add-choice]:not(:disabled):hover{border-color:light-dark(#1d4ed8,#93c5fd);background:light-dark(#dbeafe,color-mix(in srgb,#68adff 24%,var(--acp-v2-ctrl-bg)));color:light-dark(#1e3a8a,#dbeafe)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-add-choice]:not(:disabled):focus-visible{outline:2px solid var(--acp-v2-focus);outline-offset:2px;border-color:var(--acp-v2-focus);background:light-dark(#dbeafe,color-mix(in srgb,#68adff 22%,var(--acp-v2-ctrl-bg)))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-add-choice]:disabled{opacity:1;border-style:dashed;border-color:var(--acp-v2-overview-subborder);color:var(--acp-v2-quiet);background:transparent;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-member-info]{display:inline-flex;align-items:center;justify-content:center;width:20px;min-width:20px;height:20px;min-height:20px;margin-top:-1px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--acp-v2-muted);font-size:.82rem;font-weight:500;line-height:1;cursor:help}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-member-info]:hover{color:light-dark(#1d4ed8,#93c5fd);background:color-mix(in srgb,light-dark(#2563eb,#68adff) 14%,transparent)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] button[data-acp-member-info]:focus-visible{outline:2px solid var(--acp-v2-focus);outline-offset:1px;color:light-dark(#1d4ed8,#93c5fd);background:color-mix(in srgb,light-dark(#2563eb,#68adff) 14%,transparent)}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-roster-label]{display:flex;flex-wrap:wrap;align-items:center;gap:6px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-current-access] [data-acp-preview-part=host-diagnostics-current][data-acp-diagnostics-selected=true]{color:light-dark(#075985,#7dd3fc);border-color:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 42%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 9%,var(--acp-v2-overview-bg));font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-current-access] [data-acp-preview-part=host-diagnostics-current][data-acp-diagnostics-selected=false]{color:light-dark(#475569,#9aa4b2);border-color:color-mix(in srgb,light-dark(#64748b,#94a3b8) 32%,var(--acp-v2-overview-subborder));background:color-mix(in srgb,CanvasText 5%,var(--acp-v2-overview-bg))}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] fieldset{margin:0;border:1.2px solid var(--acp-v2-overview-subborder);border-radius:9px;background:var(--acp-v2-overview-subbg);padding:10px 12px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] [data-acp-access-group=availability]{border:0;padding:0;background:transparent;display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] [data-acp-access-group=availability]>legend{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] [data-acp-access-group=current-access]{border:0;padding:0;background:transparent}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section] [data-acp-access-group=current-access]>legend{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-footer]{display:flex;flex:0 0 auto;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;padding:7px 12px;border-top:1.2px solid var(--acp-v2-line);background:var(--acp-v2-overview-bg);border-radius:0 0 13px 13px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-collapsed-bar] [data-acp-layout-controls]{display:none}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-footer-left]{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-empty]{margin:0;font-size:12px;color:var(--acp-v2-muted);line-height:1.45}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] :focus-visible{outline:2px solid var(--acp-v2-focus);outline-offset:2px}" +
      "@container (max-width:680px){" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary]{grid-template-columns:minmax(0,1fr)}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-clusters]{grid-template-columns:minmax(0,1fr)}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-role-detail-list]{grid-template-columns:minmax(0,1fr)}" +
      "}" +
      "@container (max-width:679px){" +
        "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary [data-acp-picker-summary-pills]{grid-template-columns:repeat(3,minmax(0,1fr))}" +
      "}" +
      "@container (max-width:560px){" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-surface][data-acp-expanded=\"false\"]{border-radius:16px}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-collapsed-bar]{padding:8px 12px}" +
      "}" +
      "@container (max-width:499px){" +
        "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary [data-acp-picker-summary-pills]{grid-template-columns:repeat(2,minmax(0,1fr))}" +
      "}" +
      "@container (max-width:440px){" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-section]{--sec-pad:10px}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-head]{padding:7px 10px;gap:5px}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-collapsed-bar]{padding:8px 10px}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-jump-rail]{padding:8px 10px}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-boundary],[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-scroll]{padding-inline:10px}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-ledger-footer]{padding:5px 10px}" +
        "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-layout-controls=\"new\"][data-acp-layout-compact=\"true\"] [data-acp-new-indicator]{display:none}" +
      "}" +
      "@container (max-width:339px){" +
        "[data-codex-acp-turn-picker][data-acp-layout=classic]>details[open]>summary [data-acp-picker-summary-pills]{grid-template-columns:minmax(0,1fr)}" +
      "}" +
      layoutSwitchCss();
  }
  function taskAttentionAlertsFieldset(key, state) {
    var box = el("fieldset");
    box.setAttribute("data-acp-attention-alerts", "");
    var legend = el("legend", "Attention alerts for this task");
    legend.appendChild(createHelpButton("Attention alerts for this task",
      "Plays an alert sound when this task needs attention, such as a completed turn or a question waiting for your reply. Applies to this task only and stays off by default for new tasks until you check it.",
      "attention-alerts-help"));
    box.appendChild(legend);
    var label = el("label"), checkbox = el("input"), copy = el("span", "Attention alerts");
    checkbox.type = "checkbox";
    checkbox.disabled = true;
    checkbox.checked = false;
    checkbox.setAttribute("data-acp-attention-alerts-toggle", "");
    checkbox.setAttribute("data-acp-focus", "attention-alerts");
    checkbox.setAttribute("aria-label", "Attention alerts");
    label.append(checkbox, copy);
    box.appendChild(label);
    var hint = el("small");
    hint.setAttribute("data-acp-attention-alerts-hint", "");
    box.appendChild(hint);
    var host = bridge();
    if (typeof key !== "string") {
      hint.textContent = "Available after the first Send creates a task. Attention alert sounds stay off by default and apply to one task at a time.";
      label.title = "Attention alerts can be enabled per task after the first Send";
      return box;
    }
    if (!/^[A-Za-z0-9:._-]{1,256}$/.test(key) ||
        typeof host?.readTaskAttentionAlerts !== "function" || typeof host?.setTaskAttentionAlerts !== "function") {
      hint.textContent = "Attention alerts preference is unavailable for this task. Alert sounds stay off until the host confirms this task's setting.";
      label.title = "Task attention alerts preference is unavailable";
      return box;
    }
    hint.textContent = "Off by default for new tasks. When checked, plays attention alert sounds for this task only until unchecked.";
    function applyValue(targetCheckbox, targetLabel, targetHint, value) {
      var verified = value?.conversationId === key && typeof value.enabled === "boolean";
      targetCheckbox.checked = verified && value.enabled;
      targetCheckbox.disabled = !verified;
      targetLabel.title = verified ? "Play attention alert sounds for this task" : "Task attention alerts preference is unavailable";
      if (targetHint) {
        targetHint.textContent = verified
          ? "Off by default for new tasks. When checked, plays attention alert sounds for this task only until unchecked."
          : "Attention alerts preference is unavailable for this task. Alert sounds stay off until the host confirms this task's setting.";
      }
      return verified;
    }
    function show(value) {
      applyValue(checkbox, label, hint, value);
      if (state && state.nodes) {
        for (var peer of state.nodes) {
          if (!peer || !peer.querySelector || peer.contains(checkbox)) continue;
          var peerToggle = peer.querySelector("[data-acp-attention-alerts-toggle]");
          if (peerToggle) {
            var peerBox = peer.querySelector("[data-acp-attention-alerts]");
            var peerLabel = peerToggle.parentNode || label;
            var peerHint = peerBox ? peerBox.querySelector("[data-acp-attention-alerts-hint]") : null;
            applyValue(peerToggle, peerLabel, peerHint, value);
          }
        }
      }
    }
    function read() {
      return Promise.resolve().then(function () { return host.readTaskAttentionAlerts({ conversationId: key }); });
    }
    (state.attentionAlertsWrite || read()).then(show, function () { show(null); });
    checkbox.addEventListener("change", function () {
      if (state.attentionAlertsWrite) return;
      var enabled = checkbox.checked;
      checkbox.disabled = true;
      checkbox.checked = false;
      state.attentionAlertsWrite = Promise.resolve().then(function () {
        return host.setTaskAttentionAlerts({ conversationId: key, enabled: enabled });
      }).finally(function () { state.attentionAlertsWrite = null; });
      state.attentionAlertsWrite.then(show, function () { show(null); });
    });
    return box;
  }
  // A section near the end can lack the content below it to scroll up under the
  // Sections bar. Pad the scroll body by exactly that shortfall, and by nothing
  // when the section already fits.
  function createLedgerSectionsOptions(jumpLabel, node) {
    var bar = el("div");
    bar.setAttribute("data-acp-ledger-jump-head", "true");
    var options = el("div");
    options.setAttribute("data-acp-ledger-jump-options", "true");
    options.setAttribute("role", "group");
    options.setAttribute("aria-label", "Sections display options");
    LEDGER_SECTIONS_OPTIONS.forEach(function (option) {
      var label = el("label");
      label.title = option.title;
      var input = el("input");
      input.type = "checkbox";
      input.checked = ledgerSections[option.name];
      input.setAttribute("data-acp-ledger-jump-option", option.name);
      input.setAttribute("data-acp-focus", "ledger-sections-" + option.name);
      input.addEventListener("change", function () {
        ledgerSections[option.name] = !!input.checked;
        try { globalThis.localStorage?.setItem(option.key, String(!!input.checked)); } catch (_) {}
        renderMountedCouncils();
        // Moving the rail shifts the content; return to the top so the
        // focused checkbox and the first section stay in view.
        if (option.name !== "floating") return;
        var scroller = node.querySelector?.("[data-acp-ledger-scroll]");
        if (scroller) scroller.scrollTop = 0;
      });
      label.append(input, el("span", option.label));
      options.appendChild(label);
    });
    bar.append(jumpLabel, options);
    return bar;
  }
  function fitLedgerJumpRoom(scrollBody, targetNode) {
    if (!scrollBody?.style) return;
    scrollBody.style.paddingBottom = "";
    var lastNode = scrollBody.lastElementChild;
    if (!lastNode?.getBoundingClientRect || !targetNode?.getBoundingClientRect || !scrollBody.getBoundingClientRect ||
        !(scrollBody.clientHeight > 0)) return;
    // A section hidden by the current view cannot be a scroll target.
    if (targetNode.getClientRects && !targetNode.getClientRects().length) return;
    var computed = globalThis.getComputedStyle?.(scrollBody);
    var basePadding = Number.parseFloat(computed?.paddingBottom) || 12;
    var sectionGap = Number.parseFloat(computed?.scrollPaddingBlockStart) || 12;
    var zoom = scrollBody.currentCSSZoom || 1;
    var targetScroll = 0;
    // A panel below its height cap grows with the padding, so measure again.
    for (var pass = 0; pass < 4; pass += 1) {
      var viewportTop = scrollBody.getBoundingClientRect().top;
      var contentOffset = function (clientY) {
        return (clientY - viewportTop) / zoom - (scrollBody.clientTop || 0) + scrollBody.scrollTop;
      };
      targetScroll = contentOffset(targetNode.getBoundingClientRect().top) - sectionGap;
      var contentBottom = contentOffset(lastNode.getBoundingClientRect().bottom) + basePadding;
      var shortfall = Math.ceil(targetScroll + scrollBody.clientHeight - contentBottom - 0.5);
      var padding = shortfall > 0 ? (basePadding + shortfall) + "px" : "";
      if (padding === (scrollBody.style.paddingBottom || "")) return;
      scrollBody.style.paddingBottom = padding;
    }
  }

  function buildLedgerCouncilView(ctx) {
    var node = ctx.node, key = ctx.key, state = ctx.state;
    var tasksButton = createDraftTasksButton(key);
    var surface = el("section");
    surface.setAttribute("data-acp-ledger-surface", "true");
    surface.setAttribute("data-acp-expanded", ctx.isOpen ? "true" : "false");
    surface.setAttribute("data-acp-panel-view", panelView);
    surface.setAttribute("data-acp-severity", ctx.summarySeverity);
    surface.setAttribute("aria-label", "ACP Agents");
    function setOpenAndRender(nextOpen, targetFocus) {
      recordDisclosureOpen(state, node, nextOpen);
      render(key, null, true);
      if (targetFocus) focusInOwner(node, Array.isArray(targetFocus) ? targetFocus : [targetFocus]);
    }
    function appendStatusChips(container, expandedChips) {
      var stChip = el("span", ctx.statusText);
      stChip.setAttribute("data-acp-ledger-chip", "status");
      stChip.setAttribute("data-acp-severity", ctx.summarySeverity);
      stChip.title = ctx.statusText;
      container.appendChild(stChip);
      if (ctx.selectedCount > 0) {
        var cntText = ctx.selectedCount + (ctx.selectedCount === 1 ? " agent" : " agents");
        var cntChip = el("span", cntText);
        cntChip.setAttribute("data-acp-ledger-chip", "count");
        cntChip.setAttribute("data-acp-chip-state", "selected");
        cntChip.title = cntText;
        container.appendChild(cntChip);
      }
      if (ctx.source && ctx.source !== "Custom council") {
        var srcChip = el("span", ctx.source);
        srcChip.setAttribute("data-acp-ledger-chip", "source");
        srcChip.title = ctx.source;
        container.appendChild(srcChip);
      }
      if (expandedChips && ctx.draftWrites > 0) {
        var wrText = ctx.draftWrites + " write";
        var wrChip = el("span", wrText);
        wrChip.setAttribute("data-acp-ledger-chip", "write");
        wrChip.title = wrText;
        container.appendChild(wrChip);
      }
      if (expandedChips && ctx.draftTrustedCount > 0) {
        var trChip = el("span", "Trusted full host");
        trChip.setAttribute("data-acp-ledger-chip", "trusted");
        trChip.setAttribute("data-acp-severity", "warning");
        trChip.title = "Trusted full host";
        container.appendChild(trChip);
      }
      if (expandedChips && ctx.accessSummaryLabel) {
        var accChip = el("span", ctx.accessSummaryLabel);
        accChip.setAttribute("data-acp-ledger-chip", "access");
        if (ctx.accessSummarySeverity) accChip.setAttribute("data-acp-severity", ctx.accessSummarySeverity);
        accChip.title = ctx.accessSummaryLabel;
        container.appendChild(accChip);
      }
      if (expandedChips && ctx.autoApproveOn) {
        var aaChip = el("span", "Auto-approve selected");
        aaChip.setAttribute("data-acp-ledger-chip", "auto-approve");
        aaChip.setAttribute("data-acp-chip-state", "active");
        aaChip.title = "Auto-approve selected";
        container.appendChild(aaChip);
      }
      if (ctx.autopilotOn) {
        var apChip = el("span", "Autopilot on");
        apChip.setAttribute("data-acp-ledger-chip", "autopilot");
        apChip.setAttribute("data-acp-chip-state", "active");
        apChip.title = "Autopilot on";
        container.appendChild(apChip);
      }
    }
    if (!ctx.isOpen) {
      var bar = el("div");
      bar.setAttribute("data-acp-ledger-collapsed-bar", "true");
      var left = el("div");
      left.setAttribute("data-acp-ledger-summary-left", "true");
      var titleEl = el("strong", "ACP Agents");
      titleEl.setAttribute("data-acp-ledger-title", "true");
      left.appendChild(titleEl);
      appendStatusChips(left, false);
      var right = el("div");
      right.setAttribute("data-acp-ledger-head-actions", "true");
      right.setAttribute("role", "group");
      right.setAttribute("aria-label", "ACP Agents summary actions");
      var expandBtn = el("button", "Open council");
      expandBtn.type = "button";
      expandBtn.setAttribute("data-acp-ledger-toggle", "expand");
      expandBtn.setAttribute("data-acp-focus", "summary");
      expandBtn.setAttribute("aria-expanded", "false");
      expandBtn.setAttribute("aria-label", "Open ACP council");
      expandBtn.addEventListener("click", function () {
        setOpenAndRender(true, ["collapse-acp", "summary"]);
      });
      right.appendChild(expandBtn);
      if (tasksButton) right.appendChild(tasksButton);
      if (ctx.workbenchAction && !ctx.workbenchCopy) {
        ctx.workbenchAction.style.marginLeft = "";
        ctx.workbenchAction.style.display = "";
        ctx.workbenchAction.style.flexDirection = "";
        ctx.workbenchAction.style.justifyContent = "";
        right.appendChild(ctx.workbenchAction);
      }
      bar.append(left, right);
      surface.appendChild(bar);
      return surface;
    }
    // Expanded Ledger V2.1 View
    var head = el("div");
    head.setAttribute("data-acp-ledger-head", "true");
    var actionRow = el("div");
    actionRow.setAttribute("data-acp-ledger-action-row", "true");
    var expandedTitle = el("strong", "ACP Agents");
    expandedTitle.setAttribute("data-acp-ledger-title", "true");
    actionRow.appendChild(expandedTitle);
    var headActions = el("div");
    headActions.setAttribute("data-acp-ledger-head-actions", "true");
    headActions.setAttribute("role", "group");
    headActions.setAttribute("aria-label", "ACP panel header actions");
    headActions.appendChild(createNewLayoutBackControls(node, false));
    if (tasksButton) headActions.appendChild(tasksButton);
    if (ctx.workbenchAction && !ctx.workbenchCopy) {
      ctx.workbenchAction.style.marginLeft = "";
      ctx.workbenchAction.style.display = "";
      ctx.workbenchAction.style.flexDirection = "";
      ctx.workbenchAction.style.justifyContent = "";
      headActions.appendChild(ctx.workbenchAction);
    }
    var collapseHead = el("button", "Collapse");
    collapseHead.type = "button";
    collapseHead.setAttribute("data-acp-ledger-toggle", "collapse");
    collapseHead.setAttribute("data-acp-focus", "collapse-acp");
    collapseHead.setAttribute("aria-expanded", "true");
    collapseHead.setAttribute("aria-label", "Collapse ACP council");
    collapseHead.addEventListener("click", function () {
      setOpenAndRender(false, ["summary", "collapse-acp"]);
    });
    headActions.appendChild(collapseHead);
    actionRow.appendChild(headActions);
    head.appendChild(actionRow);
    surface.appendChild(head);
    // Boundary Summary Strip: Next Send | Current access | Draft scope
    var boundary = el("div");
    boundary.setAttribute("data-acp-ledger-boundary", "true");
    var nextCell = el("div");
    nextCell.setAttribute("data-acp-ledger-boundary-cell", "next-send");
    var nextHead = el("span", "Next Send");
    nextHead.setAttribute("data-acp-boundary-label", "true");
    if (ctx.nextHelp) nextHead.appendChild(ctx.nextHelp);
    var nextRows = el("div");
    nextRows.setAttribute("data-acp-next-send-rows", "true");
    nextRows.appendChild(ctx.turnStatus);
    if (ctx.source === "Custom council") {
      var customNote = el("small", "Custom council");
      customNote.setAttribute("data-acp-expanded-council-source", "");
      nextRows.appendChild(customNote);
    }
    nextCell.append(nextHead, nextRows);
    var accessCell = el("div");
    accessCell.setAttribute("data-acp-ledger-boundary-cell", "current-access");
    var accessHead = el("span", "Current access");
    accessHead.setAttribute("data-acp-boundary-label", "true");
    var accessBadgesWrap = el("div");
    accessBadgesWrap.setAttribute("data-acp-current-access-badges", "true");
    var accessSummaryChip = el("span", ctx.accessSummaryLabel);
    accessSummaryChip.setAttribute("data-acp-ledger-chip", "access");
    if (ctx.accessSummarySeverity) accessSummaryChip.setAttribute("data-acp-severity", ctx.accessSummarySeverity);
    accessBadgesWrap.appendChild(accessSummaryChip);
    if (ctx.grantedTurnId) {
      var turnChip = el("span", "Turn " + ctx.grantedTurnId);
      turnChip.setAttribute("data-acp-ledger-chip", "turn");
      turnChip.setAttribute("data-acp-advanced-view", "");
      accessBadgesWrap.appendChild(turnChip);
    }
    accessCell.append(accessHead, accessBadgesWrap);
    var scopeCell = el("div");
    scopeCell.setAttribute("data-acp-ledger-boundary-cell", "scope");
    var scopeHead = el("span", "Draft scope");
    scopeHead.setAttribute("data-acp-boundary-label", "true");
    scopeCell.appendChild(scopeHead);
    if (ctx.scopeBar) scopeCell.appendChild(ctx.scopeBar);
    else scopeCell.appendChild(el("span", "Applies on this draft's first Send."));
    boundary.append(nextCell, accessCell, scopeCell);
    // The header and Sections navigation sit above the scrolling content.
    var jumpRail = el("nav");
    jumpRail.setAttribute("data-acp-ledger-jump-rail", "true");
    jumpRail.setAttribute("aria-label", "ACP sections navigation");
    var jumpLabel = el("span", "Sections");
    jumpLabel.setAttribute("data-acp-ledger-jump-label", "true");
    var jumpList = el("div");
    jumpList.setAttribute("data-acp-ledger-jump-list", "true");
    if (ctx.workbenchCopy) jumpRail.append(createLedgerSectionsOptions(jumpLabel, node), jumpList);
    else jumpRail.append(jumpLabel, jumpList);
    var floatingRail = !ctx.workbenchCopy || ledgerSections.floating;
    if (floatingRail) head.appendChild(jumpRail);
    var scrollBody = el("div");
    scrollBody.setAttribute("data-acp-ledger-scroll", "true");
    scrollBody.setAttribute("tabindex", "0");
    scrollBody.setAttribute("role", "region");
    scrollBody.setAttribute("aria-label", "ACP Agents sections");
    // Appended before any section, so an unpinned rail scrolls away from the top.
    if (!floatingRail) scrollBody.appendChild(jumpRail);
    var jumpEntries = [];
    function selectLedgerJump(sectionId) {
      jumpEntries.forEach(function (entry) {
        var selected = entry.id === sectionId ? "true" : "false";
        entry.btn.setAttribute("aria-current", selected);
        entry.target.setAttribute("data-acp-ledger-selected", selected);
      });
    }
    function registerJump(sectionId, labelText, targetNode, advancedOnly, expandTarget) {
      var jumpBtn = el("button", labelText);
      jumpBtn.type = "button";
      jumpBtn.setAttribute("data-acp-ledger-jump", sectionId);
      jumpBtn.setAttribute("data-acp-focus", "jump-" + sectionId);
      if (advancedOnly) jumpBtn.setAttribute("data-acp-advanced-view", "");
      jumpBtn.addEventListener("click", function () {
        state.activeLedgerSection = sectionId;
        if (typeof expandTarget === "function") expandTarget();
        selectLedgerJump(sectionId);
        state.ledgerJumpTargets = state.ledgerJumpTargets || new WeakMap();
        state.ledgerJumpTargets.set(node, sectionId);
        fitLedgerJumpRoom(scrollBody, targetNode);
        scrollToJumpTarget(scrollBody, targetNode);
      });
      jumpEntries.push({ id: sectionId, btn: jumpBtn, target: targetNode, advancedOnly: !!advancedOnly });
    }
    var noticesWrap = el("div");
    noticesWrap.setAttribute("data-acp-ledger-notices-slot", "true");
    var statusNote = ctx.noteGroup?.getAttribute("data-acp-note-kind") === "status"
      ? ctx.noteGroup.querySelector("[data-acp-council-note-content]") : null;
    if (ctx.setupNotice) noticesWrap.appendChild(ctx.setupNotice);
    if (ctx.notices) noticesWrap.appendChild(ctx.notices);
    if (ctx.noteGroup) {
      if (!statusNote) noticesWrap.appendChild(ctx.noteGroup);
    }
    else if (ctx.note) {
      if (!ctx.noteText) ctx.note.hidden = true;
      noticesWrap.appendChild(ctx.note);
    }
    function makeOverviewSection(sectionId, titleText, content) {
      var section = el("section");
      section.setAttribute("data-acp-ledger-section", sectionId);
      section.setAttribute("data-acp-expanded", "true");
      section.setAttribute("aria-label", titleText);
      var header = el("div");
      header.setAttribute("data-acp-ledger-section-head", "true");
      var titleRow = el("div");
      titleRow.setAttribute("data-acp-ledger-section-title-row", "true");
      titleRow.appendChild(el("h3", titleText));
      header.appendChild(titleRow);
      section.append(header, content);
      return section;
    }
    // Side-by-side sections share one open state, so a partner hidden by the
    // current view cannot drift away from the visible one.
    var linkedSectionKeys = {
      "availability": "pair-status", "status": "pair-status",
      "grant-diff": "pair-stats", "composer-stats": "pair-stats",
    };
    var linkedSectionExpanders = {};
    function ledgerSectionStateKey(sectionId) {
      return linkedSectionKeys[sectionId] || sectionId;
    }
    function isLedgerSectionOpen(sectionId, forceOpen) {
      var stateKey = ledgerSectionStateKey(sectionId);
      if (state.ledgerSectionsOpen && typeof state.ledgerSectionsOpen[stateKey] === "boolean") {
        return state.ledgerSectionsOpen[stateKey];
      }
      return Boolean(forceOpen);
    }
    function makeSectionCard(sectionId, titleText, helpBtn, badges, headerRight, advancedOnly, forceOpen) {
      var expanded = isLedgerSectionOpen(sectionId, forceOpen);
      var sec = el("section");
      sec.setAttribute("data-acp-ledger-section", sectionId);
      sec.setAttribute("data-acp-expanded", expanded ? "true" : "false");
      if (advancedOnly) sec.setAttribute("data-acp-advanced-view", "");
      var secBody = el("div");
      secBody.id = pickerDisclosureId("codex-acp-ledger-sec-" + sectionId, ++disclosureBodySerial);
      secBody.setAttribute("data-acp-ledger-section-body", sectionId);
      secBody.hidden = !expanded;
      var secHead = el("div");
      secHead.setAttribute("data-acp-ledger-section-head", "true");
      var leftHead = el("div");
      leftHead.setAttribute("data-acp-ledger-section-title-row", "true");
      leftHead.appendChild(el("h3", titleText));
      (badges || []).forEach(function (badgeNode) { if (badgeNode) leftHead.appendChild(badgeNode); });
      if (helpBtn) leftHead.appendChild(helpBtn);
      secHead.appendChild(leftHead);
      var rightHead = el("div");
      rightHead.setAttribute("data-acp-ledger-section-actions", "true");
      if (headerRight && headerRight.length) {
        headerRight.forEach(function (item) { if (item) rightHead.appendChild(item); });
      }
      var secToggle = el("button", expanded ? "Collapse" : "Expand");
      secToggle.type = "button";
      secToggle.setAttribute("data-acp-ledger-section-toggle", sectionId);
      secToggle.setAttribute("data-acp-focus", "ledger-section-" + sectionId);
      secToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      secToggle.setAttribute("aria-controls", secBody.id);
      secToggle.setAttribute("aria-label", (expanded ? "Collapse " : "Expand ") + titleText);
      secToggle.addEventListener("click", function () {
        state.ledgerSectionsOpen = state.ledgerSectionsOpen || {};
        state.ledgerSectionsOpen[ledgerSectionStateKey(sectionId)] = !isLedgerSectionOpen(sectionId, forceOpen);
        render(key, null, true);
        focusInOwner(node, ["ledger-section-" + sectionId]);
      });
      rightHead.appendChild(secToggle);
      secHead.appendChild(rightHead);
      sec.appendChild(secHead);
      sec.appendChild(secBody);
      function showExpanded() {
        if (!secBody.hidden) return;
        sec.setAttribute("data-acp-expanded", "true");
        secBody.hidden = false;
        secToggle.textContent = "Collapse";
        secToggle.setAttribute("aria-expanded", "true");
        secToggle.setAttribute("aria-label", "Collapse " + titleText);
      }
      var stateKey = ledgerSectionStateKey(sectionId);
      var expanders = linkedSectionExpanders[stateKey] || (linkedSectionExpanders[stateKey] = []);
      expanders.push(showExpanded);
      function expandInPlace() {
        state.ledgerSectionsOpen = state.ledgerSectionsOpen || {};
        state.ledgerSectionsOpen[stateKey] = true;
        expanders.forEach(function (show) { show(); });
      }
      return { section: sec, body: secBody, expandInPlace: expandInPlace };
    }
    // Helper for inline Danger Zone confirmation
    function appendDangerConfirmControl(container, confirmKey, realButton, confirmButtonText, warnText) {
      if (!realButton) return;
      state.ledgerConfirmations = state.ledgerConfirmations || new Set();
      var confirming = state.ledgerConfirmations.has(confirmKey) && !realButton.disabled;
      if (!confirming) {
        if (realButton.disabled) state.ledgerConfirmations.delete(confirmKey);
        var trigger = el("button", realButton.textContent);
        trigger.type = "button";
        var actionAttr = realButton.getAttribute("data-acp-preset-action");
        var focusAttr = realButton.getAttribute("data-acp-focus");
        if (actionAttr) trigger.setAttribute("data-acp-preset-action", actionAttr);
        if (focusAttr) trigger.setAttribute("data-acp-focus", focusAttr);
        trigger.setAttribute("data-acp-danger-trigger", confirmKey);
        trigger.setAttribute("aria-expanded", "false");
        trigger.disabled = realButton.disabled;
        trigger.title = realButton.title || "";
        trigger.addEventListener("click", function () {
          state.ledgerConfirmations.add(confirmKey);
          render(key, null, true);
          focusInOwner(node, ["confirm-" + confirmKey, "cancel-" + confirmKey]);
        });
        container.appendChild(trigger);
        return;
      }
      var panel = el("div");
      panel.setAttribute("data-acp-danger-confirm", confirmKey);
      panel.setAttribute("role", "region");
      panel.setAttribute("aria-label", confirmButtonText);
      panel.appendChild(el("strong", confirmButtonText));
      panel.appendChild(el("span", warnText));
      var actionsRow = el("div");
      actionsRow.setAttribute("data-acp-danger-confirm-actions", "true");
      var cancelBtn = el("button", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.setAttribute("data-acp-danger-cancel", confirmKey);
      cancelBtn.setAttribute("data-acp-focus", "cancel-" + confirmKey);
      cancelBtn.addEventListener("click", function () {
        state.ledgerConfirmations.delete(confirmKey);
        render(key, null, true);
        focusInOwner(node, [realButton.getAttribute("data-acp-focus")].filter(Boolean));
      });
      realButton.textContent = confirmButtonText;
      realButton.setAttribute("data-acp-danger-confirm-action", confirmKey);
      realButton.setAttribute("data-acp-focus", "confirm-" + confirmKey);
      realButton.addEventListener("click", function () {
        state.ledgerConfirmations.delete(confirmKey);
      });
      actionsRow.append(cancelBtn, realButton);
      panel.appendChild(actionsRow);
      container.appendChild(panel);
    }
    // Availability and status share a row. View joins status when the
    // startup controls are absent.
    var statusPair = el("div");
    statusPair.setAttribute("data-acp-ledger-section-pair", "status");
    scrollBody.appendChild(statusPair);
    if (ctx.startupGroup) {
      var startupLegendNode = typeof ctx.startupGroup.querySelector === "function" ? ctx.startupGroup.querySelector("legend") : null;
      var startupHelpNode = startupLegendNode && typeof startupLegendNode.querySelector === "function"
        ? startupLegendNode.querySelector("[data-acp-council-hint]")
        : null;
      if (startupHelpNode && startupHelpNode.parentNode === startupLegendNode) {
        startupLegendNode.removeChild(startupHelpNode);
      }
      var availBadge = el("span", typeof key === "string" ? "ACP on" : "First Send draft");
      availBadge.setAttribute("data-acp-ledger-chip", "availability");
      if (typeof key === "string") availBadge.setAttribute("data-acp-severity", "success");
      var availCard = makeSectionCard("availability", "ACP availability", startupHelpNode, [availBadge], null, false, true);
      availCard.body.appendChild(ctx.startupGroup);
      statusPair.appendChild(availCard.section);
      registerJump("availability", "ACP availability", availCard.section, false, availCard.expandInPlace);
    }
    {
      var indicatorsSec = el("div");
      indicatorsSec.setAttribute("data-acp-ledger-indicators", "true");
      indicatorsSec.setAttribute("role", "region");
      indicatorsSec.setAttribute("aria-label", "ACP Agents status");
      var pillGrid = el("div");
      pillGrid.setAttribute("data-acp-ledger-pill-grid", "true");
      appendStatusChips(pillGrid, true);
      indicatorsSec.appendChild(pillGrid);
      var statusCard = makeSectionCard("status", "ACP status", null, [], null, false, true);
      statusCard.body.appendChild(indicatorsSec);
      if (statusNote) statusCard.body.appendChild(statusNote);
      statusPair.appendChild(statusCard.section);
      registerJump("status", "ACP status", statusCard.section, false, statusCard.expandInPlace);
    }
    if (ctx.panelViewElement) {
      var viewSection = makeOverviewSection("view", "View", ctx.panelViewElement);
      var viewParent = ctx.startupGroup ? scrollBody : statusPair;
      viewParent.appendChild(viewSection);
      registerJump("view", "View", viewSection, false);
    }
    // 2. Council roles
    var rolesCountChip = (function () {
      var ch = el("span", ctx.enabledRolesCount + " enabled");
      ch.setAttribute("data-acp-ledger-chip", "roles");
      ch.setAttribute("data-acp-chip-state", ctx.enabledRolesCount > 0 ? "selected" : "inactive");
      return ch;
    })();
    var rolesCard = makeSectionCard("roles", "Council roles",
      createHelpButton("Council roles", "Group selected models into council roles, set Main ownership and parallel caps, or restore project defaults without starting agents.", "council-roles-help"),
      [rolesCountChip],
      ctx.restoreBtn ? [ctx.restoreBtn] : null,
      false,
      false);
    if (ctx.rolesGroup) {
      if (ctx.rolesHint) rolesCard.body.appendChild(ctx.rolesHint);
      if (ctx.roleSelector) rolesCard.body.appendChild(ctx.roleSelector);
      if (ctx.roleDetailList && ctx.roleDetailList.children.length > 0) {
        var rosterLabel = el("div");
        rosterLabel.setAttribute("data-acp-ledger-roster-label", "true");
        rosterLabel.appendChild(el("strong", "Role roster"));
        if (ctx.roleRosterSummaryText) {
          ctx.roleRosterSummaryText.split(" · ").forEach(function (segment) {
            var segChip = el("span", segment);
            var chipKind = /Ready$/i.test(segment) ? "roster-ready"
              : /Main$/i.test(segment) ? "roster-main"
              : "roster-active";
            segChip.setAttribute("data-acp-ledger-chip", chipKind);
            rosterLabel.appendChild(segChip);
          });
        }
        if (ctx.roleRosterWarning) rosterLabel.appendChild(ctx.roleRosterWarning);
        ctx.roleDetailList.hidden = false;
        rolesCard.body.append(rosterLabel, ctx.roleDetailList);
      }
      if (ctx.ownership) rolesCard.body.appendChild(ctx.ownership);
      if (ctx.selfReview) rolesCard.body.appendChild(ctx.selfReview);
      if (ctx.choiceList && ctx.choiceList.children.length > 0) rolesCard.body.appendChild(ctx.choiceList);
    } else if (ctx.disabledRoles) {
      rolesCard.body.appendChild(ctx.disabledRoles);
      rolesCard.body.appendChild(el("p", "Open a local repository task to assign roles, or run agents unassigned."));
    } else {
      var emptyRoles = el("p", "Select eligible agents in Agent cards to configure Investigator, Planner, Architect, Workhorse, Critic, and Code reviewer roles, or run unassigned.");
      emptyRoles.setAttribute("data-acp-ledger-empty", "true");
      rolesCard.body.appendChild(emptyRoles);
    }
    scrollBody.appendChild(rolesCard.section);
    registerJump("roles", "Council roles", rolesCard.section, false, rolesCard.expandInPlace);
    scrollBody.appendChild(noticesWrap);
    var overviewSection = makeOverviewSection("overview", "Council overview", boundary);
    scrollBody.appendChild(overviewSection);
    registerJump("overview", "Council overview", overviewSection, false);
    var statsPair = el("div");
    statsPair.setAttribute("data-acp-ledger-section-pair", "stats");
    if (ctx.diffGroup) {
      if (typeof ctx.diffGroup.removeAttribute === "function") ctx.diffGroup.removeAttribute("data-acp-advanced-view");
      var diffBadge = el("span", "Advanced");
      diffBadge.setAttribute("data-acp-ledger-chip", "advanced");
      var diffCard = makeSectionCard("grant-diff", "Grant changes preview", null, [diffBadge], null, true, Boolean(ctx.composerStatsElement));
      diffCard.body.appendChild(ctx.diffGroup);
      statsPair.appendChild(diffCard.section);
      registerJump("grant-diff", "Grant changes preview", diffCard.section, true, diffCard.expandInPlace);
    }
    if (ctx.composerStatsElement) {
      var composerStatsCard = makeSectionCard("composer-stats", "Composer stats", null, [], null, false, true);
      composerStatsCard.body.appendChild(ctx.composerStatsElement);
      statsPair.appendChild(composerStatsCard.section);
      registerJump("composer-stats", "Composer stats", composerStatsCard.section, false, composerStatsCard.expandInPlace);
    } else {
      statsPair.setAttribute("data-acp-advanced-view", "");
    }
    if (ctx.diffGroup || ctx.composerStatsElement) scrollBody.appendChild(statsPair);
    // 4. Automation (Advanced)
    {
      var autoBadge = el("span", "Advanced");
      autoBadge.setAttribute("data-acp-ledger-chip", "advanced");
      var autoStateChips = [autoBadge];
      if (ctx.autoApproveOn) {
        var autoApproveChip = el("span", "Auto-approve");
        autoApproveChip.setAttribute("data-acp-ledger-chip", "auto-approve");
        autoApproveChip.setAttribute("data-acp-chip-state", "active");
        autoStateChips.push(autoApproveChip);
      }
      if (ctx.autopilotOn) {
        var autopilotChip = el("span", "Autopilot on");
        autopilotChip.setAttribute("data-acp-ledger-chip", "autopilot");
        autopilotChip.setAttribute("data-acp-chip-state", "active");
        autoStateChips.push(autopilotChip);
      }
      var autoCard = makeSectionCard("automation", "Automation", null, autoStateChips, null, true, false);
      if (ctx.approvalBox) autoCard.body.appendChild(ctx.approvalBox);
      if (ctx.autopilot) {
        if (typeof ctx.autopilot.removeAttribute === "function") ctx.autopilot.removeAttribute("data-acp-advanced-view");
        autoCard.body.appendChild(ctx.autopilot);
      }
      if (ctx.attentionAlertsBox) autoCard.body.appendChild(ctx.attentionAlertsBox);
      scrollBody.appendChild(autoCard.section);
      registerJump("automation", "Automation", autoCard.section, true, autoCard.expandInPlace);
    }
    // 5. Manage council (4 clusters)
    function makeDisabledShortcut(labelText, presetAction, titleText) {
      var btn = el("button", labelText);
      btn.type = "button";
      btn.setAttribute("data-acp-preset-action", presetAction);
      btn.disabled = true;
      btn.title = titleText;
      return btn;
    }
    var shortcutsConfirming = Boolean(state.ledgerConfirmations && state.ledgerConfirmations.has("revoke-task"));
    var shortcutsCard = makeSectionCard("shortcuts", "Manage council",
      createHelpButton("Manage council", "Load project council settings, refresh readiness, recall previous or favourite drafts, clear your draft, or revoke a saved task council.", "shortcuts-help"),
      [],
      null,
      false,
      shortcutsConfirming);
    var clusters = el("div");
    clusters.setAttribute("data-acp-ledger-clusters", "true");
    function addCluster(kind, headingText, nodesList) {
      var box = el("div");
      box.setAttribute("data-acp-ledger-cluster", kind);
      box.setAttribute("data-acp-cluster-kind", kind);
      box.setAttribute("role", "group");
      box.setAttribute("aria-label", headingText);
      var h = el("span", headingText);
      h.setAttribute("data-acp-ledger-cluster-title", "true");
      var act = el("div");
      act.setAttribute("data-acp-ledger-cluster-actions", "true");
      nodesList.forEach(function (item) { if (item) act.appendChild(item); });
      box.append(h, act);
      clusters.appendChild(box);
      return act;
    }
    addCluster("project", "Project council", [
      ctx.loadCouncil,
      ctx.refreshCouncil,
      ctx.retryUnhealthy || makeDisabledShortcut("Retry unavailable agents", "retry-unhealthy", "No unavailable agents require retry")
    ]);
    addCluster("saved", "Saved council", [
      ctx.fillPrevious || makeDisabledShortcut("Fill from previous", "previous", "No previous successfully sent council saved yet"),
      ctx.useFavourite || makeDisabledShortcut("Use favourite", "favourite", "No favourite council saved yet"),
      ctx.saveFavourite,
      ctx.saveProjectFavourite
    ]);
    addCluster("selection", "Selection", [ctx.selectAll]);
    var dangerClusterAct = addCluster("danger", "Danger zone", [ctx.resetAll]);
    if (ctx.revokeTaskCouncil) {
      appendDangerConfirmControl(dangerClusterAct, "revoke-task", ctx.revokeTaskCouncil, "Confirm: Revoke saved task council",
        "Removes the host-owned council selection retained for this task. Active turn access and running child work are unchanged.");
    }
    shortcutsCard.body.appendChild(clusters);
    scrollBody.appendChild(shortcutsCard.section);
    registerJump("shortcuts", "Manage council", shortcutsCard.section, false, shortcutsCard.expandInPlace);
    var helpCard = makeSectionCard("help", "Help", null, [], [], false, false);
    helpCard.body.appendChild(createCouncilCommandHelp(state));
    scrollBody.appendChild(helpCard.section);
    registerJump("help", "Help", helpCard.section, false, helpCard.expandInPlace);
    var errorsCard = makeSectionCard("errors", "Errors", null, [], [], false, false);
    errorsCard.section.setAttribute("data-acp-eligibility-errors", "");
    errorsCard.body.appendChild(createEligibilityErrors(ctx.eligibilityErrors));
    scrollBody.appendChild(errorsCard.section);
    registerJump("errors", "Errors", errorsCard.section, false, errorsCard.expandInPlace);
    // 6. Current access
    var accessSecBadge = el("span", ctx.accessSummaryLabel);
    accessSecBadge.setAttribute("data-acp-ledger-chip", "access");
    if (ctx.accessSummarySeverity) accessSecBadge.setAttribute("data-acp-severity", ctx.accessSummarySeverity);
    var accessConfirming = Boolean(state.ledgerConfirmations && state.ledgerConfirmations.has("revoke-turn"));
    var accessCard = makeSectionCard("access", "Current access",
      createHelpButton("Current access", "Shows the host's latest confirmed ACP grant for this turn. Changes in Next Send apply only when you send; Revoke ends this turn's ACP grant without cancelling running child tasks.", "current-access-help"),
      [accessSecBadge],
      null,
      false,
      accessConfirming);
    if (ctx.accessGroup) {
      if (ctx.revokeActions && ctx.revokeActions.parentNode === ctx.accessGroup) {
        ctx.accessGroup.removeChild(ctx.revokeActions);
      }
      accessCard.body.appendChild(ctx.accessGroup);
    }
    if (ctx.revoke) {
      var revokeHost = el("div");
      revokeHost.setAttribute("data-acp-revoke-actions", "");
      appendDangerConfirmControl(revokeHost, "revoke-turn", ctx.revoke, "Confirm: " + ctx.revoke.textContent,
        "Ends this turn's ACP access grant immediately. Running child tasks are not cancelled.");
      accessCard.body.appendChild(revokeHost);
    }
    scrollBody.appendChild(accessCard.section);
    registerJump("access", "Current access", accessCard.section, false, accessCard.expandInPlace);
    // 7. Agent cards (expanded on open, independently in each view)
    var agentsExpanded = !ctx.agentsToggle || ctx.agentsToggle.getAttribute("aria-expanded") === "true";
    var agentsCountBadge = el("span", ctx.selectedCount + " selected · " + ctx.rowsCount + " available");
    agentsCountBadge.setAttribute("data-acp-ledger-chip", "count");
    agentsCountBadge.setAttribute("data-acp-chip-state", ctx.selectedCount > 0 ? "selected" : "inactive");
    var agentsIssueBadge = null;
    if (ctx.issueAgents > 0) {
      agentsIssueBadge = el("span", ctx.issueAgents + " need attention");
      agentsIssueBadge.setAttribute("data-acp-ledger-chip", "warning");
      agentsIssueBadge.setAttribute("data-acp-severity", ctx.failedSelectedCount > 0 ? "error" : "warning");
    }
    var agentsSec = el("section");
    agentsSec.setAttribute("data-acp-ledger-section", "agents");
    agentsSec.setAttribute("data-acp-expanded", agentsExpanded ? "true" : "false");
    var agentsHead = el("div");
    agentsHead.setAttribute("data-acp-ledger-section-head", "true");
    var agentsTitleRow = el("div");
    agentsTitleRow.setAttribute("data-acp-ledger-section-title-row", "true");
    agentsTitleRow.appendChild(el("h3", "Agent cards"));
    agentsTitleRow.appendChild(agentsCountBadge);
    if (agentsIssueBadge) agentsTitleRow.appendChild(agentsIssueBadge);
    agentsTitleRow.appendChild(createHelpButton("Agent cards", "Select agents for your next Send, inspect readiness and auth alerts, and configure model, reasoning, access mode, workspace, and run options.", "agents-help"));
    agentsHead.appendChild(agentsTitleRow);
    if (ctx.agentsToggle) {
      var agentsActions = el("div");
      agentsActions.setAttribute("data-acp-ledger-section-actions", "true");
      agentsActions.appendChild(ctx.agentsToggle);
      agentsHead.appendChild(agentsActions);
    }
    agentsSec.appendChild(agentsHead);
    if (ctx.agentsStatus && ctx.agentsStatus.children && ctx.agentsStatus.children.length > 0) agentsSec.appendChild(ctx.agentsStatus);
    agentsSec.appendChild(ctx.agentsBodyNode);
    scrollBody.appendChild(agentsSec);
    registerJump("agents", "Agent cards", agentsSec, false, function () {
      state.collapsedAgentRosters?.delete(node);
      agentsSec.setAttribute("data-acp-expanded", "true");
      if (ctx.agentsBodyNode) ctx.agentsBodyNode.hidden = false;
      if (ctx.agentsToggle) {
        ctx.agentsToggle.textContent = "Collapse";
        ctx.agentsToggle.setAttribute("aria-expanded", "true");
        ctx.agentsToggle.setAttribute("aria-label", "Collapse agent cards");
      }
    });
    if (ctx.providerUsageSection) {
      var usageSection = ctx.providerUsageSection;
      usageSection.section.setAttribute("data-acp-ledger-section", "usage-limits");
      usageSection.header.setAttribute("data-acp-ledger-section-head", "true");
      usageSection.summary.setAttribute("data-acp-ledger-section-title-row", "true");
      scrollBody.appendChild(usageSection.section);
      registerJump("usage-limits", "Usage limits", usageSection.section, false, function () {
        state.providerUsageExpanded = true;
        usageSection.expandInPlace();
      });
    }
    // Only Workbench can group the links. Otherwise the list is flat in panel
    // order, which is the order the sections register above.
    var groupedRail = ctx.workbenchCopy && ledgerSections.grouped;
    jumpRail.setAttribute("data-acp-ledger-jump-layout", groupedRail ? "grouped" : "flat");
    if (!groupedRail) {
      jumpEntries.forEach(function (entry) { jumpList.appendChild(entry.btn); });
    } else {
      [
        { label: "ACP readiness", ids: ["availability", "status"] },
        { label: "Agents", ids: ["agents", "usage-limits"] },
        { label: "Council", ids: ["overview", "roles", "access", "grant-diff", "shortcuts"] },
        { label: "Settings & help", ids: ["automation", "composer-stats", "errors", "help", "view"] },
      ].forEach(function (group) {
        var groupNode = el("div");
        groupNode.setAttribute("data-acp-ledger-jump-group", "");
        groupNode.setAttribute("role", "group");
        groupNode.setAttribute("aria-label", group.label);
        var groupLabel = el("span", group.label);
        groupLabel.setAttribute("data-acp-ledger-jump-group-label", "");
        groupLabel.setAttribute("aria-hidden", "true");
        groupNode.appendChild(groupLabel);
        group.ids.forEach(function (id) {
          var entry = jumpEntries.find(function (item) { return item.id === id; });
          if (entry) groupNode.appendChild(entry.btn);
        });
        if (groupNode.children.length > 1) jumpList.appendChild(groupNode);
      });
    }
    var visibleJumpEntries = jumpEntries.filter(function (entry) {
      return !entry.advancedOnly || panelView === "advanced";
    });
    var activeJump = visibleJumpEntries.find(function (entry) {
      return entry.id === state.activeLedgerSection;
    }) || visibleJumpEntries[0] || jumpEntries[0];
    selectLedgerJump(activeJump?.id);
    surface.appendChild(scrollBody);
    // Panel Footer (no duplicate Select all / Collapse controls)
    var footer = el("div");
    footer.setAttribute("data-acp-ledger-footer", "true");
    var footerLeft = el("div");
    footerLeft.setAttribute("data-acp-ledger-footer-left", "true");
    var lockChip = el("span", "Draft applies on Send");
    lockChip.setAttribute("data-acp-ledger-chip", "lock");
    footerLeft.appendChild(lockChip);
    footer.appendChild(footerLeft);
    surface.appendChild(footer);
    return surface;
  }
  function render(key, onlyNode, forceFocusedModel) {
    activeRenderPickerToken = "";
    if (!acpIsEnabled(key)) {
      var offState = stateFor(key);
      for (var offNode of onlyNode ? [onlyNode] : offState.nodes) {
        if (!offNode || !offNode.isConnected) { offState.nodes.delete(offNode); if (offState.openByNode) offState.openByNode.delete(offNode); }
        else renderAcpOff(offNode, key);
      }
      return;
    }
    refreshGrantStatus(key, false);
    refreshTrustedHostRoutes(false);
    loadCouncilLayoutPreference(false);
    if (!modelWaitState.loaded && !modelWaitState.pending && !modelWaitState.error) loadModelWaitPreferences();
    if (!autoCompactState.loaded && !autoCompactState.pending && !autoCompactState.error) loadAutoCompactPreferences();
    var state = stateFor(key);
    normalizeCouncilPreferences(state, catalog(state).rows);
    restoreWritePreferences(state, catalog(state).rows);
    restoreProjectWrites(state, catalog(state).rows);
    resolveTrustedHostRoutes(state);
    for (var node of onlyNode ? [onlyNode] : state.nodes) {
    if (!node || !node.isConnected) { state.nodes.delete(node); if (state.openByNode) state.openByNode.delete(node); continue; }
    activeRenderPickerToken = pickerScopeToken(node);
    var layout = normalizeCouncilLayout(councilLayout);
    var announcement = pendingLayoutAnnouncement;
    var announcer = announcerForNode(node);
    var restoreSwitchFocus = pendingLayoutFocusNode === node;
    var priorLedger = typeof node.querySelector === "function" ? node.querySelector("[data-acp-ledger-surface]") : null;
    var priorClassic = !priorLedger && Array.isArray(node.children) ? node.children.find(function (child) {
      return child && child.tagName && String(child.tagName).toLowerCase() === "details";
    }) : null;
    var prior = priorLedger || priorClassic || (typeof node.querySelector === "function" ? node.querySelector("details") : null);
    var wasOpen = !!(prior && (prior === priorLedger ? prior.getAttribute("data-acp-expanded") === "true" : prior.open));
    var workbenchCopy = !!(node && typeof node.hasAttribute === "function" && node.hasAttribute("data-codex-acp-workbench"));
    var workbenchScroller = workbenchCopy ? node.parentElement : null;
    var priorScroller = priorLedger ? (priorLedger.querySelector?.("[data-acp-ledger-scroll]") || priorLedger)
      : workbenchScroller || prior;
    var previousScroll = priorScroller ? priorScroller.scrollTop : 0;
    var priorGrantDiff = prior && typeof prior.querySelector === "function" ? prior.querySelector("[data-acp-grant-diff]") : null;
    var previousGrantScroll = priorGrantDiff ? priorGrantDiff.scrollTop : 0;
    var activeControl = typeof document !== "undefined" ? document.activeElement : null;
    var focused = activeControl && typeof node.contains === "function" && node.contains(activeControl) && typeof activeControl.getAttribute === "function"
      ? activeControl.getAttribute("data-acp-focus") : null;
    if (focused === "acp-layout-switch") restoreSwitchFocus = true;
    // Inventory updates rebuild the picker. Wait until a native menu or
    // workspace field loses focus before replacing it. Explicit selection
    // changes still render immediately to update dependent controls.
    var editingPickerControl = focused && (String(activeControl.tagName).toLowerCase() === "select" ||
      /:(workspace|output)-path$/.test(focused));
    if (!forceFocusedModel && editingPickerControl) {
      if (!activeControl.__acpDeferredRender) {
        activeControl.__acpDeferredRender = true;
        activeControl.addEventListener("blur", function (event) {
          event.currentTarget.__acpDeferredRender = false;
          setTimeout(function () { render(key); }, 0);
        }, { once: true });
      }
      continue;
    }
    // A redraw can insert council controls above the currently viewed agent.
    // Restoring only scrollTop then moves that agent out of view. Anchor the
    // visible focused control, or the first visible card when focus is outside.
    var scrollAnchor = null;
    if (prior && wasOpen && priorScroller && typeof priorScroller.getBoundingClientRect === "function") {
      var priorBounds = priorScroller.getBoundingClientRect();
      function anchorVisible(element) {
        if (!element || typeof element.getBoundingClientRect !== "function") return false;
        var bounds = element.getBoundingClientRect();
        return bounds.bottom > priorBounds.top && bounds.top < priorBounds.bottom;
      }
      if (focused && anchorVisible(activeControl)) {
        scrollAnchor = { attribute: "data-acp-focus", value: focused,
          top: activeControl.getBoundingClientRect().top - priorBounds.top };
      } else if (typeof prior.querySelectorAll === "function") {
        var visibleCard = Array.from(prior.querySelectorAll("[data-acp-agent-card], [data-acp-member-role]")).find(anchorVisible);
        if (visibleCard) {
          var cardAttribute = visibleCard.hasAttribute("data-acp-agent-card") ? "data-acp-agent-card" : "data-acp-member-role";
          scrollAnchor = { attribute: cardAttribute, value: visibleCard.getAttribute(cardAttribute),
            top: visibleCard.getBoundingClientRect().top - priorBounds.top };
        }
      }
    }
    node.setAttribute("data-codex-acp-turn-picker", "");
    node.setAttribute("data-acp-layout", layout);
    renderedKeys.set(node, key);
    var style = el("style");
    text(style, "[data-codex-acp-turn-picker]{margin:10px 0 0;font:inherit;color:inherit;container-type:inline-size}" +
      "[data-codex-acp-turn-picker] details[data-acp-council-note-panel]{margin:10px 0;padding:0;max-block-size:none;scrollbar-gutter:auto;border:1px solid color-mix(in srgb,var(--acp-note-accent) 48%,var(--acp-border));border-radius:8px;background:var(--acp-surface)}" +
      "[data-codex-acp-turn-picker] details[data-acp-council-note-panel][data-acp-note-kind=warning]{border-color:color-mix(in srgb,var(--acp-status-warning) 34%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 3%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] details[data-acp-council-note-panel]>summary{position:static;margin:0;padding:9px 12px;background:transparent;font-weight:700;color:var(--acp-note-accent);white-space:normal;line-height:1.4}" +
      "[data-codex-acp-turn-picker] details[data-acp-council-note-panel][data-acp-note-kind=warning]>summary{font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note-panel][open]>summary{border-bottom:1px solid var(--acp-border)}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note-content]{display:grid;gap:8px;padding:10px 12px;color:CanvasText;font-size:.8rem;line-height:1.5;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note-content] [data-acp-severity=warning]{color:inherit}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note-content] [data-acp-council-note]{display:grid;gap:8px;margin:0}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note-content] :is(p,ul){margin:0}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note-content] ul:not([data-acp-trusted-host-warning-list]){padding-inline-start:1.4em;list-style:disc}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-section]{display:grid;gap:8px;min-width:0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--acp-status-warning) 28%,var(--acp-border));border-radius:7px;background:var(--acp-control);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-section-title]{font-size:.82rem;font-weight:700;line-height:1.35;color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-section-lead]{font-size:.78rem;line-height:1.45;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-warning-list]{display:grid;gap:6px;margin:0;padding:0;list-style:none;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-warning-row]{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) minmax(0,.8fr);gap:8px 12px;align-items:start;min-width:0;padding:8px 10px;border:1px solid color-mix(in srgb,var(--acp-border) 82%,transparent);border-radius:6px;background:var(--acp-surface)}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-field]{display:flex;flex-direction:column;gap:2px;min-width:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-field-label]{font-size:.68rem;font-weight:600;line-height:1.25;letter-spacing:.03em;text-transform:uppercase;color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-field-value]{font-size:.8rem;font-weight:550;line-height:1.35;color:CanvasText;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-field=harness] [data-acp-trusted-host-field-value]{font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note-paragraphs]{display:grid;gap:6px;min-width:0;font-size:.78rem;line-height:1.45;color:color-mix(in srgb,CanvasText 86%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-section]+[data-acp-council-note-paragraphs]{padding-top:8px;border-top:1px solid color-mix(in srgb,var(--acp-border) 65%,transparent)}" +
      "@container (max-width:540px){[data-codex-acp-turn-picker] [data-acp-trusted-host-warning-row]{grid-template-columns:minmax(0,1fr);gap:5px}[data-codex-acp-turn-picker] [data-acp-trusted-host-field]{display:grid;grid-template-columns:4.5rem minmax(0,1fr);align-items:baseline;gap:2px 8px}}" +
      "@container (max-width:300px){[data-codex-acp-turn-picker] [data-acp-trusted-host-field]{grid-template-columns:minmax(0,1fr);gap:1px}}" +
      "[data-codex-acp-turn-picker] [data-acp-expanded-council-source]{margin:4px 0 8px;color:var(--acp-muted);font-size:.8rem}" +
      "[data-codex-acp-turn-picker]{--acp-status-error:light-dark(#b43c3c,#e68a8a);--acp-status-success:light-dark(#1c6e42,#7ad39c);--acp-status-warning:light-dark(#8f5710,#e8ba62);--acp-accent:light-dark(#1d4ed8,#68adff);--acp-border:light-dark(#b4c0d0,rgba(238,242,246,.22));--acp-muted:light-dark(#4b5563,#a1aab7);--acp-background:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));--acp-surface:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));--acp-control:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));--acp-tooltip:light-dark(#ffffff,#262626);--acp-agent-card-border:light-dark(#64748b,rgb(255 255 255 / 65%));--acp-overview-border:light-dark(#b4c0d0,rgba(238,242,246,.22));--acp-overview-subborder:light-dark(#a4b2c4,rgba(238,242,246,.26));--acp-overview-bg:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));--acp-overview-subbg:var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas))}" +
      "[data-codex-acp-turn-picker] [data-acp-severity=error]{color:var(--acp-status-error);border-color:color-mix(in srgb,var(--acp-status-error) 55%,transparent);background:color-mix(in srgb,var(--acp-status-error) 7%,var(--acp-background));opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-severity=success]{color:var(--acp-status-success);opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-severity=warning]{color:var(--acp-status-warning);opacity:1}" +
      "[data-codex-acp-turn-picker] summary[data-acp-severity=success]{color:inherit}" +
      "[data-codex-acp-turn-picker] summary{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      "[data-codex-acp-turn-picker] [data-acp-council-notices]{display:grid;gap:2px;margin:3px 0 1px;padding-inline-start:13px;font-size:.73rem;font-weight:400;line-height:1.35}" +
      "[data-codex-acp-turn-picker] details[open]>summary [data-acp-council-notices],[data-codex-acp-turn-picker] details [data-acp-council-all-notices]{gap:6px;margin:9px 0 3px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--acp-status-warning) 65%,var(--acp-border));border-radius:8px;background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] details[open]>summary [data-acp-council-notices]:has([data-acp-severity=error]),[data-codex-acp-turn-picker] details [data-acp-council-all-notices]:has([data-acp-severity=error]){border-color:color-mix(in srgb,var(--acp-status-error) 65%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-error) 10%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] details[open]>:is([data-acp-severity=warning],[data-acp-severity=error]):not(summary):not(:empty){display:block;margin:9px 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--acp-status-warning) 65%,var(--acp-border));border-radius:8px;background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] details[open]>[data-acp-severity=error]:not(summary):not(:empty){border-color:color-mix(in srgb,var(--acp-status-error) 65%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-error) 10%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-council-notice-row]{display:flex;align-items:center;gap:6px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-council-notice]{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      "[data-codex-acp-turn-picker] [data-acp-copy-error]{flex:none;border:0;background:transparent;color:inherit;cursor:pointer;padding:2px 5px;font:inherit}" +
      "[data-codex-acp-turn-picker] [data-acp-council-overflow]{font-size:.7rem;color:CanvasText;opacity:.8}" +
      "[data-codex-acp-turn-picker] [data-acp-council-all-notices]{display:grid;gap:3px;padding:7px 2px;font-size:.75rem;font-weight:400;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-ready-state]{font-size:.75rem;font-weight:600;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-list]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:stretch;gap:8px;margin:0;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-list]:empty{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-role-intent=unassigned]{grid-column:1/-1;font-size:.75rem;line-height:1.4;color:var(--acp-muted);margin:0}" +
      "[data-codex-acp-turn-picker]{--acp-expand-border:var(--acp-overview-subborder);--acp-section-outline:1.2px solid var(--acp-overview-border);--acp-settings-outline:1.2px solid color-mix(in srgb,CanvasText 22%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-member-role]{min-width:0;border:1px solid var(--acp-agent-card-border);border-radius:8px;padding:12px;background:var(--acp-surface)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-header]{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-height:24px;margin-bottom:5px}" +
      "[data-codex-acp-turn-picker] [data-acp-role-header] :is([data-acp-role-header-title],[data-acp-role-header-actions]){display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-role-header-actions]{justify-content:flex-end;margin-inline-start:auto}" +
      "[data-codex-acp-turn-picker] [data-acp-role-body][hidden]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-role-toggle]{font:inherit;font-size:.75rem;padding:4px 8px;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-list]{grid-column:1/-1;min-width:0;background:var(--acp-control);border:1px solid color-mix(in srgb,var(--acp-border) 75%,transparent);border-radius:6px;padding:9px 11px}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-header]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-summary]{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;flex:1 1 12rem;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-header] h3{font-size:.82rem;font-weight:650;line-height:1.35;margin:0;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-count]{font-size:.73rem;color:var(--acp-muted);line-height:1.35;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-list] [data-acp-role-toggle]{flex:none;margin-inline-start:auto}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-list][data-acp-expanded=true] [data-acp-role-body]{margin-top:8px;padding-top:8px;border-top:1px solid color-mix(in srgb,var(--acp-border) 65%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-list] p{color:var(--acp-muted);font-size:.75rem;line-height:1.4;margin:0 0 10px}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-models]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-model]{position:relative;display:flex;align-items:flex-start;gap:9px;cursor:pointer;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-identity]{display:flex;flex-direction:column;min-width:0;gap:5px;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-model] strong{font-size:.8rem;line-height:1.35}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-model] small{font-size:.7rem;color:var(--acp-muted);margin:0;opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-model] input,[data-codex-acp-turn-picker] [data-acp-main-role]{width:16px;height:16px;accent-color:var(--acp-accent);flex-shrink:0}" +
      "[data-codex-acp-turn-picker] [data-acp-unassigned-list] [data-acp-role-body]>button{margin-top:10px}" +
      "[data-codex-acp-turn-picker] [data-acp-main-label]{position:relative;display:flex;align-items:center;gap:6px;font-size:.75rem;margin-left:auto;padding:5px 8px;border:1px solid var(--acp-border);border-radius:6px;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-role-owner=main]{border-color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-owner=main] [data-acp-main-label]{color:var(--acp-accent);border-color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 10%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-role-owner=main] [data-acp-model-chip]{opacity:.55}" +
      "[data-codex-acp-turn-picker] [data-acp-role-ownership]{color:var(--acp-muted);font-size:.75rem;line-height:1.45;margin:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host]{display:grid;gap:6px;min-width:0;margin:10px 0;padding:8px 10px;border:1px solid var(--acp-border);border-radius:8px;background:var(--acp-surface);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-model] legend{font-weight:600;max-width:100%;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-cards]{display:flex;flex-direction:column;gap:8px;margin-top:8px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-card]{display:grid;gap:6px;min-width:0;padding:10px 12px;border:1px solid var(--acp-border);border-radius:10px;background:var(--acp-surface);box-sizing:border-box}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-card][data-acp-mode-selected=true]{border-color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 4%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-card=trusted-full-host][data-acp-mode-selected=true]{border-color:var(--acp-status-warning);background:color-mix(in srgb,var(--acp-status-warning) 5%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-card][data-acp-mode-unavailable=true][data-acp-mode-selected=true]{border-color:var(--acp-status-error);background:color-mix(in srgb,var(--acp-status-error) 5%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-card-header]{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:6px 10px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-radio-list]{display:grid;gap:6px;flex:1 1 11rem;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] [data-acp-mode-card] label{display:flex;align-items:flex-start;gap:7px;min-width:0;cursor:pointer;font-weight:650;font-size:.78rem;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] [data-acp-mode-card] label:has(input:disabled){cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] [data-acp-mode-card] label>span{min-width:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-toggle]{flex:none;margin-inline-start:auto;font-size:.73rem;line-height:1.25;padding:4px 8px;min-block-size:26px;max-width:100%;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-actions]{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-content]{display:grid;gap:8px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-details]{--acp-mode-detail-accent:var(--acp-accent);display:grid;gap:6px;min-width:0;padding:10px 12px;border:1px solid var(--acp-border);border-inline-start:3px solid var(--acp-mode-detail-accent);border-radius:8px;background:color-mix(in srgb,var(--acp-mode-detail-accent) 8%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-details=trusted-full-host]{--acp-mode-detail-accent:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-details-title]{color:var(--acp-mode-detail-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-details][hidden],[data-codex-acp-turn-picker] [data-acp-mode-card] [hidden]{display:none!important}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-card]>[data-acp-execution-mode-badge]{display:block;margin-top:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-mode-card] small{margin:0;opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-actions]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0;margin-top:4px}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-actions] button{max-width:100%;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host-collapse]{margin-inline-start:auto;font-size:.75rem;padding:4px 8px;min-block-size:28px}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] small{display:block;color:var(--acp-muted);opacity:1;margin-inline-start:0;font-size:.73rem;line-height:1.4}" +
      // The selected trusted-host warning must outrank the muted small above
      // and the generic severity colour, so it carries its own rule.
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] small[data-acp-trusted-host-warning]{display:block;color:var(--acp-status-warning);font-weight:600;font-size:.78rem;line-height:1.5;border:1.2px solid color-mix(in srgb,var(--acp-status-warning) 55%,transparent);border-radius:8px;padding:10px 12px;background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-background))}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] small[data-acp-severity=error]{color:var(--acp-status-error);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] [data-acp-trusted-host-warning-label]{display:inline;margin-inline-end:.4em;text-transform:uppercase;letter-spacing:.05em}" +
      // The execution mode is named on the group itself, so a sandboxed run
      // and a trusted full host run are told apart before any option is read.
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] strong[data-acp-execution-mode-badge]{display:block;font-size:.76rem;line-height:1.45;overflow-wrap:anywhere;color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] strong[data-acp-execution-mode-badge][data-acp-severity=warning]{color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] strong[data-acp-execution-mode-badge][data-acp-severity=error]{color:var(--acp-status-error)}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host][data-acp-execution-mode=trusted-full-host]{border-color:color-mix(in srgb,var(--acp-status-warning) 60%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 6%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host][data-acp-execution-mode=trusted-full-host-unavailable]{border-color:color-mix(in srgb,var(--acp-status-error) 55%,var(--acp-border))}" +
      "[data-codex-acp-turn-picker] [data-acp-trusted-host] small[data-acp-trusted-host-when]{display:block;margin:6px 0 0;color:var(--acp-muted);font-size:.73rem;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-self-review]{margin:0;border:1.2px solid color-mix(in srgb,var(--acp-status-warning) 50%,var(--acp-overview-subborder));border-radius:9px;background:color-mix(in srgb,var(--acp-status-warning) 6%,var(--acp-overview-subbg));padding:8px 11px;color:var(--acp-status-warning);font-size:.75rem;line-height:1.5}" +
      "@container (max-width:620px){[data-codex-acp-turn-picker] [data-acp-unassigned-models]{grid-template-columns:minmax(0,1fr)}}" +
      "[data-codex-acp-turn-picker] [data-acp-member-role] h3{margin:0;font:inherit;font-size:.82rem;font-weight:650;line-height:1.3;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-role-toggle]{font:inherit;cursor:pointer;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-member-role][data-acp-role-enabled=false]{border-style:dashed;background:var(--acp-control)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-badge]{flex:none;font-size:.65rem;font-weight:550;line-height:1.5;padding:1px 6px;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:4px;background:color-mix(in srgb,currentColor 6%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-controls]{position:relative;display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:8px;margin:10px 0 6px;font-size:.7rem;color:var(--acp-muted);font-variant-numeric:tabular-nums}" +
      "[data-codex-acp-turn-picker] [data-acp-role-controls] label{display:flex;align-items:center;gap:6px;min-width:0;font-size:inherit}" +
      "[data-codex-acp-turn-picker] [data-acp-role-controls] select{box-sizing:border-box;width:52px;height:30px;font:inherit;border:1px solid var(--acp-border);border-radius:4px;background:var(--acp-control);color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-role-cap]{font-size:.65rem;color:color-mix(in srgb,CanvasText 58%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-new-planning-task]{flex-basis:100%;min-height:24px}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]>[role=tooltip]{display:none;position:absolute;inset-inline:0;top:100%;z-index:6;box-sizing:border-box;padding:7px 9px;border:1px solid var(--acp-border);border-radius:4px;background:var(--acp-tooltip);color:CanvasText;box-shadow:0 3px 10px #0003;font-size:.7rem;font-weight:400;line-height:1.4;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-main-label][data-acp-tooltip]{position:static}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]:is(:hover,:focus-visible,:has(:focus-visible),[data-acp-tooltip-open=true]):not([data-acp-tooltip-dismissed=true])>[role=tooltip]:not([popover]){display:block}" +
      "[data-codex-acp-turn-picker] [data-acp-council-hint]{text-decoration:underline;text-underline-offset:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-council-hint]:focus-visible{outline:2px solid Highlight;outline-offset:2px;border-radius:3px}" +
      "[data-codex-acp-turn-picker] [data-acp-help-row]{display:flex;align-items:center;gap:6px;margin:4px 0 6px}" +
      "[data-codex-acp-turn-picker] [data-acp-help-row] [data-acp-council-hint]{margin-inline-start:0}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-section]{min-width:0;border:1px solid var(--acp-expand-border);border-radius:6px;padding:9px 11px;background:var(--acp-control)}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-section][data-acp-expanded=true]{border-color:color-mix(in srgb,var(--acp-accent) 55%,var(--acp-expand-border))}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-support]{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-support]>[data-acp-disclosure-section]{flex:1 1 12rem;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-support]>[data-acp-expanded=true]{flex-basis:100%;box-sizing:border-box}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-header]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-summary]{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;flex:1 1 12rem;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-header] h3{font-size:.82rem;font-weight:650;line-height:1.35;margin:0;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-count]{font-size:.73rem;color:var(--acp-muted);line-height:1.35;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-count][data-acp-count-state]{display:inline-flex;align-items:center;padding:1.5px 8px;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:999px;background:color-mix(in srgb,CanvasText 5%,var(--acp-control));font-size:11px;font-weight:600;line-height:1.3}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-count][data-acp-count-state=selected]{color:light-dark(#075985,#7dd3fc);border-color:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 42%,var(--acp-border));background:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 10%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-count][data-acp-count-state=active]{color:light-dark(#166534,#86efac);border-color:color-mix(in srgb,light-dark(#16a34a,#4ade80) 40%,var(--acp-border));background:color-mix(in srgb,light-dark(#16a34a,#4ade80) 9%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-count][data-acp-count-state=warning]{color:var(--acp-status-warning);border-color:color-mix(in srgb,var(--acp-status-warning) 44%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-count][data-acp-count-state=inactive]{color:light-dark(#4b5563,#94a3b8);border-color:color-mix(in srgb,light-dark(#64748b,#94a3b8) 32%,var(--acp-border));background:color-mix(in srgb,CanvasText 4%,var(--acp-control));font-weight:550}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-warning]{display:inline-flex;align-items:center;padding:1.5px 8px;border:1px solid color-mix(in srgb,var(--acp-status-warning) 44%,var(--acp-border));border-radius:999px;background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-control));font-size:.72rem;font-weight:600;color:var(--acp-status-warning);line-height:1.35;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-warning][data-acp-severity=error]{color:var(--acp-status-error);border-color:color-mix(in srgb,var(--acp-status-error) 46%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-error) 10%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-toggle]{flex:none;margin-inline-start:auto;font-size:.75rem;padding:4px 8px}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-body]{margin-top:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-section][data-acp-expanded=true]>[data-acp-disclosure-body]{padding-top:8px;border-top:1px solid color-mix(in srgb,var(--acp-border) 65%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-disclosure-body][hidden]{display:none!important}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=agents]{display:grid;gap:8px;min-width:0;margin:10px 2px;padding:12px 14px;border:var(--acp-section-outline);border-radius:12px;background:var(--acp-overview-bg);font-size:.75rem;line-height:1.45}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=agents]>legend{color:light-dark(#075985,#7dd3fc);font-weight:700}" +
      "[data-codex-acp-turn-picker] [data-acp-agents-status]{display:grid;gap:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access-details]{margin-top:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access-list]{list-style:none;margin:0;padding:0;display:grid;gap:5px;font-size:.74rem;line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access-list]>li{display:grid;grid-template-columns:minmax(0,.85fr) minmax(0,2.4fr) minmax(0,1.15fr) minmax(0,1.2fr);gap:2px 10px;align-items:start;padding:5px 8px;border:1px solid var(--acp-border);border-radius:6px;background:var(--acp-surface);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-granted-identity]{display:contents}" +
      "@container (max-width:540px){" +
        "[data-codex-acp-turn-picker] [data-acp-current-access-list]>li{grid-template-columns:repeat(2,minmax(0,1fr))}" +
        "[data-codex-acp-turn-picker] [data-acp-granted-identity]{display:flex;grid-column:1/-1;flex-wrap:wrap;align-items:baseline;gap:2px 10px}" +
      "}" +
      "[data-codex-acp-turn-picker] [data-acp-granted-attribute=agent]{color:var(--acp-accent);font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-granted-attribute=model]{color:light-dark(#6b3cc4,#c9adff)}" +
      "[data-codex-acp-turn-picker] [data-acp-granted-attribute=target]{color:light-dark(#176047,#72d4b6)}" +
      "[data-codex-acp-turn-picker] [data-acp-granted-attribute=mode]{color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-diff-identity=agent]{color:var(--acp-accent);font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-diff-identity=model]{color:light-dark(#6b3cc4,#c9adff)}" +
      "[data-codex-acp-turn-picker] [data-acp-diff-identity=target]{color:light-dark(#176047,#72d4b6)}" +
      "[data-codex-acp-turn-picker] [data-acp-diff-identity=mode]{color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-diff-identity=diagnostics]{color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-diff-empty]{color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-grant-diff-state=no-previous-grant]>summary{position:static;color:CanvasText}" +
      "[data-acp-grant-diff-state=no-previous-grant] [data-acp-diff-header]{margin:0 0 12px;color:var(--acp-muted);font-size:.82rem}" +
      "[data-acp-diff-initial-list]{display:grid;gap:9px}" +
      "[data-acp-initial-grant-provider]{min-width:0;border:var(--acp-section-outline);border-radius:8px}" +
      "[data-acp-initial-grant-provider]>h4{margin:0;padding:7px 10px;font-size:.84rem;line-height:1.4;border-bottom:1px solid color-mix(in srgb,CanvasText 14%,transparent)}" +
      "[data-acp-initial-grant-provider]>ul{margin:0;padding:0;list-style:none}" +
      "[data-acp-diff-initial]{display:flex;flex-wrap:wrap;align-items:center;gap:7px 14px;padding:8px 10px;line-height:1.35}" +
      "[data-acp-diff-initial]+[data-acp-diff-initial]{border-top:1px solid color-mix(in srgb,CanvasText 10%,transparent)}" +
      "[data-acp-initial-grant-model]{flex:1 1 12rem;display:grid;gap:3px;min-width:0;overflow-wrap:anywhere;font-size:.84rem}" +
      "[data-acp-initial-grant-model]>span{font-size:.77rem}" +
      "[data-acp-initial-grant-settings],[data-acp-initial-grant-paths],[data-acp-initial-grant-council]{display:grid;gap:6px 10px;margin:0;min-width:0}" +
      "[data-acp-initial-grant-settings]{flex:1.4 1 17rem;grid-template-columns:repeat(3,minmax(0,1fr))}" +
      "[data-acp-initial-grant-paths]{flex:1 1 100%;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))}" +
      "[data-acp-initial-grant-settings] dt,[data-acp-initial-grant-paths] dt,[data-acp-initial-grant-council] dt{color:var(--acp-muted);font-size:.71rem}" +
      "[data-acp-initial-grant-settings] dd,[data-acp-initial-grant-paths] dd,[data-acp-initial-grant-council] dd{margin:2px 0 0;font-size:.79rem;overflow-wrap:anywhere}" +
      "[data-acp-initial-grant-emphasis=trusted]{color:var(--acp-status-warning);font-weight:650}" +
      "[data-acp-initial-grant-paths] dd{font-family:monospace}" +
      "[data-acp-initial-grant-council],[data-acp-grant-diff-state=no-previous-grant] [data-acp-diff-diagnostics]{margin:12px 0 0;padding-top:9px;border-top:1px solid color-mix(in srgb,CanvasText 14%,transparent)}" +
      "[data-acp-grant-diff-state=no-previous-grant] [data-acp-diff-diagnostics]>h4{margin:0 0 6px;color:var(--acp-muted);font-size:.77rem}" +
      "[data-acp-grant-diff-state=no-previous-grant] [data-acp-diff-diagnostics]>ul{display:flex;flex-wrap:wrap;gap:5px;margin:0;padding:0;list-style:none}" +
      "[data-acp-grant-diff-state=no-previous-grant] [data-acp-diff-diagnostics] li{max-width:100%;padding:2px 6px;border:var(--acp-section-outline);border-radius:4px;color:var(--acp-muted);font-size:.72rem;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-granted-trusted]{font-weight:700}" +
      "[data-codex-acp-turn-picker] [data-acp-granted-attribute=mode]>small{margin:0;color:var(--acp-muted);opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-role-roster],[data-codex-acp-turn-picker] [data-acp-autopilot-roster]{margin-top:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] [data-acp-autopilot-warning-summary]{color:var(--acp-status-warning);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]>[role=tooltip][popover]{position:fixed;inset:auto;margin:0;overflow:auto;max-height:calc(100dvh - 16px)}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip]>[role=tooltip][popover]:popover-open{display:block}" +
      "[data-codex-acp-turn-picker] [data-acp-tooltip][tabindex]:focus-visible{outline:2px solid Highlight;outline-offset:3px}" +
      "[data-codex-acp-turn-picker] [data-acp-turn-status]{display:flex;flex-wrap:wrap;align-items:baseline;gap:5px 6px;margin:0;font-size:.75rem;line-height:1.45;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-turn-status]>[data-acp-preview-part=selection]:empty{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-turn-details]{display:flex;flex-wrap:wrap;align-items:baseline;gap:5px 6px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-turn-status] [data-acp-preview-part]{display:inline-flex;align-items:baseline;max-width:100%;box-sizing:border-box;min-width:0;padding:2px 8px;border:1px solid color-mix(in srgb,currentColor 34%,transparent);border-radius:999px;background:color-mix(in srgb,currentColor 8%,var(--acp-control));font-size:.72rem;font-weight:580;line-height:1.35;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:5px 0 9px;padding:10px;min-width:0;max-width:820px;border:1px solid var(--acp-agent-card-border);border-radius:10px;background:color-mix(in srgb,var(--acp-control) 58%,var(--acp-surface));box-sizing:border-box}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] label{width:100%;min-width:0;min-height:40px;display:flex;align-items:center;gap:5px 7px;box-sizing:border-box;margin:0;padding:7px 10px;border:1px solid var(--acp-border);border-radius:8px;background:var(--acp-control);cursor:pointer;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] label>span:not([data-acp-preview-role-state]){flex:1;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] [data-acp-preview-role-state]{margin-inline-start:auto}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] label[data-selected=true]{border-color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 9%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] label[data-selected=false]{border-style:dashed;border-color:color-mix(in srgb,CanvasText 22%,transparent);background:color-mix(in srgb,CanvasText 3%,var(--acp-control));color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] input{width:16px;height:16px;margin:0;flex:none;accent-color:var(--acp-accent)}" +
      "@container(max-width:460px){[data-codex-acp-turn-picker] [data-acp-next-role-list]{gap:6px;padding:7px}[data-codex-acp-turn-picker] [data-acp-next-role-list] label{display:grid;grid-template-columns:16px minmax(0,1fr);padding:6px;font-size:.78rem}[data-codex-acp-turn-picker] [data-acp-next-role-list] [data-acp-preview-role-state]{grid-column:2;justify-self:start;margin-inline-start:0}}" +
      "[data-codex-acp-turn-picker] [data-acp-projectless-roles] label{opacity:.62;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-role-detail-list]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start;gap:10px;margin-top:10px}" +
      "[data-codex-acp-turn-picker] [data-acp-role-detail-list]:empty{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-role-detail-list]>[data-acp-member-role]:only-child{grid-column:1/-1}" +
      "@container (min-width:621px){[data-codex-acp-turn-picker] [data-acp-role-detail-list]>[data-acp-member-role]:only-child ol{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:16px}}" +
      "@container (max-width:620px){[data-codex-acp-turn-picker] [data-acp-role-detail-list]{grid-template-columns:minmax(0,1fr)}}" +
      "[data-codex-acp-turn-picker] [data-acp-access-preview]{display:grid;gap:10px;margin:12px 2px 10px;font-size:.75rem;line-height:1.5;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=panel-view]>legend,[data-codex-acp-turn-picker] [data-acp-access-group=availability]>legend{font-size:.75rem;line-height:1.3}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=panel-view] [data-acp-view-controls] button,[data-codex-acp-turn-picker] [data-acp-access-group=availability] [data-acp-startup-switch]{font-size:.75rem;line-height:1.3;min-height:30px}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group]{min-width:0;margin:0;padding:12px 14px;border:var(--acp-section-outline);border-radius:12px;background:var(--acp-overview-bg)}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group] legend{font-weight:700}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=availability]{margin:10px 2px}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=availability]>[data-acp-startup-draft]{flex:1 1 15rem;min-width:0;margin:0;text-align:end;color:light-dark(#1e40af,#9dc9ff);font-weight:600}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-access-group=availability]>[data-acp-startup-draft]{flex:0 1 100%;text-align:start;color:var(--acp-v2-muted);font-size:.75rem;font-weight:400;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=availability]>[data-acp-startup-actions]{display:flex;flex:0 0 auto;flex-wrap:wrap;align-items:center;justify-content:flex-start;gap:8px 10px;min-width:0;max-width:100%;margin-inline-start:0}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=availability]>[data-acp-startup-actions]>[data-acp-global-control]{justify-content:flex-start}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=availability]>legend{color:light-dark(#166534,#86efac)}" +
      "[data-codex-acp-turn-picker] [data-acp-shortcuts]>legend{color:light-dark(#6041a8,#c4b5fd)}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=next-send]>legend{color:light-dark(#075985,#7dd3fc)}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=current-access]>legend{color:light-dark(#166534,#86efac)}" +
      "[data-codex-acp-turn-picker] [data-acp-grant-diff]>legend{color:light-dark(#92400e,#fcd34d);font-weight:700}" +
      "[data-codex-acp-turn-picker] [data-acp-council-roles]>legend,[data-codex-acp-turn-picker] [data-acp-selection-scope]>legend{color:light-dark(#6b21a8,#d8b4fe);font-weight:700}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot]>legend{color:light-dark(#0f766e,#5eead4);font-weight:700}" +
      "[data-codex-acp-turn-picker] [data-acp-access-preview] output:not([data-acp-turn-status]){display:block}" +
      "[data-codex-acp-turn-picker][data-acp-layout=ledger] [data-acp-turn-details]{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;margin:0;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-writer-target]{margin:10px 2px;padding:10px 12px;border:1px solid var(--acp-border);border-radius:8px;background:var(--acp-surface);font-size:.75rem;line-height:1.45}" +
      // The sandboxed run owns the workspace and write options. They share one
      // frame and one title, so they read as a set instead of as loose
      // filters next to the process access choice.
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options]{display:grid;gap:10px;min-width:0;margin:10px 0;padding:9px 12px;border:var(--acp-settings-outline);border-radius:9px;background:var(--acp-control);font-size:.75rem;line-height:1.45}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-plan]{display:grid;gap:3px;padding:9px 12px;border-radius:8px;background:color-mix(in srgb,var(--acp-accent) 10%,var(--acp-surface));border:1px solid var(--acp-border)}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-plan] strong{color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-plan] [data-acp-workspace-plan-hint]{color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits]{margin:0;padding:8px 12px 10px;border:var(--acp-settings-outline);border-radius:9px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits][hidden]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] [data-acp-write-choice]{border:0;padding:3px 0;display:flex;gap:8px;align-items:center;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits]{display:grid;gap:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] label[data-acp-workspace-option]{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 9px;align-items:start;padding:9px 11px;border:1px solid var(--acp-border);border-radius:9px;background:var(--acp-surface);cursor:pointer;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] label[data-acp-workspace-option]:has(input:checked){border-color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 7%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-mode=trusted-full-host] label[data-acp-workspace-option]:has(input:checked){border-color:var(--acp-status-warning);background:color-mix(in srgb,var(--acp-status-warning) 7%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] label[data-acp-workspace-option]:has(input:disabled){opacity:.62;cursor:not-allowed;border-style:dashed}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] label[data-acp-workspace-option] input{margin-top:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] label[data-acp-workspace-option] [data-acp-workspace-option-title]{font-weight:650;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-checkout-meta]{grid-column:2;display:block;margin-top:4px;color:var(--acp-muted);font-size:.92em}" +
      "[data-codex-acp-turn-picker] :is([data-acp-checkout-path],[data-acp-checkout-branch]){overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-checkout-path] code{color:var(--acp-accent);white-space:normal}" +
      "[data-codex-acp-turn-picker] [data-acp-checkout-branch] code{color:light-dark(#5b21b6,#d4bbff);white-space:normal}" +
      "[data-codex-acp-turn-picker] [data-acp-checkout-copy-value]{display:inline-grid;position:relative;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;column-gap:4px;max-width:100%}" +
      "[data-codex-acp-turn-picker] button[data-acp-checkout-copy]{min-inline-size:18px;min-block-size:18px;padding:0 3px;font-size:.82rem;line-height:1}" +
      "[data-codex-acp-turn-picker] [data-acp-checkout-copy-status]{position:absolute;inset-inline-end:0;inset-block-end:100%;pointer-events:none;z-index:1}" +
      "[data-codex-acp-turn-picker] [data-acp-checkout-copy-status]:not(:empty){padding:1px 5px;border:1px solid var(--acp-border);border-radius:5px;background:var(--acp-surface);color:CanvasText;font-size:.7rem}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] label[data-acp-workspace-option] [data-acp-workspace-option-desc]{grid-column:2;color:var(--acp-muted);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-option-with-help]{position:relative;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-option-with-help] [data-acp-workspace-option-title]{padding-inline-end:6rem;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-option-with-help] > [data-acp-council-hint]{position:absolute;inset-block-start:12px;inset-inline-end:12px}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body] [data-acp-sandbox-options] > [data-acp-assigned-folder][data-acp-workspace-folder-active],[data-codex-acp-turn-picker] [data-acp-workspace-body] [data-acp-sandbox-options] > [data-acp-assigned-folder]:focus-within{border-color:light-dark(#1764ac,#65b5ff)}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options] [data-acp-folder-disabled-reason]{display:block;margin-top:8px;padding:7px 9px;border-radius:5px;background:light-dark(#eff6ff,#202936);color:light-dark(#1e40af,#b9d9ff);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options] :is([data-acp-assigned-folder],[data-acp-output-folder]) input:disabled{opacity:.55;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-file-edits] [data-acp-writer-target]{margin:8px 0 0}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-extras]{min-width:0;padding:7px 10px;border:1px solid var(--acp-border);border-radius:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-extras] summary{cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-extras] > fieldset{margin-top:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options] legend{padding:0 4px;font-weight:650;color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options] small[data-acp-sandbox-when]{display:block;margin:0 0 8px;color:var(--acp-muted);font-size:.73rem;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body] [data-acp-sandbox-options] > :is([data-acp-assigned-folder],[data-acp-project-folder],[data-acp-tool-network-group],[data-acp-writer-target],[data-acp-output-folder]){min-width:0;margin:0;padding:10px 12px;border:var(--acp-settings-outline);border-radius:9px;background:transparent}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options] :is([data-acp-assigned-folder],[data-acp-output-folder]) > label{display:grid;grid-template-columns:minmax(0,1fr);gap:5px;align-items:start;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options] :is([data-acp-assigned-folder],[data-acp-output-folder]) > label > input{box-sizing:border-box;min-width:0;width:100%}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options] [data-acp-write-choice]{margin:0;padding:9px 12px;border:var(--acp-settings-outline);border-radius:9px;background:transparent;line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-accordion]{display:grid;gap:6px;margin:8px 0 0;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-header]{display:flex;align-items:center;justify-content:space-between;gap:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-toggle]{flex:none;font-size:.73rem;line-height:1.25;padding:4px 8px;min-block-size:26px;max-width:100%;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body]{display:grid;gap:6px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body][hidden]{display:none!important}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body] [data-acp-sandbox-options]{margin:0}" +
      "[data-codex-acp-turn-picker] [data-acp-writer-target] legend{font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-writer-target] label{display:flex;align-items:center;gap:7px;margin:5px 0}" +
      "[data-codex-acp-turn-picker] [data-acp-writer-target-hint]{display:block;margin:7px 0 0;color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-assigned-folder],[data-codex-acp-turn-picker] [data-acp-output-folder],[data-codex-acp-turn-picker] [data-acp-tool-network-group]{min-width:0;margin:10px 0;padding:9px 12px;border:1px solid var(--acp-border);border-radius:8px;background:var(--acp-control);font-size:.75rem;line-height:1.45}" +
      "[data-codex-acp-turn-picker] [data-acp-assigned-folder] legend,[data-codex-acp-turn-picker] [data-acp-output-folder] legend,[data-codex-acp-turn-picker] [data-acp-tool-network-group] legend{padding:0 4px;font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-assigned-folder]>label,[data-codex-acp-turn-picker] [data-acp-output-folder]>label{display:grid;gap:5px;min-width:0;font-size:.78rem}" +
      "[data-codex-acp-turn-picker] [data-acp-assigned-folder] input[type=text],[data-codex-acp-turn-picker] [data-acp-output-folder] input[type=text]{box-sizing:border-box;width:100%;min-width:0;padding:7px 9px;border:1px solid var(--acp-border);border-radius:6px;background:var(--acp-surface);color:CanvasText;font:inherit}" +
      "[data-codex-acp-turn-picker] [data-acp-assigned-access-group]{display:flex;flex-wrap:wrap;gap:6px 16px;margin:9px 0}" +
      "[data-codex-acp-turn-picker] [data-acp-assigned-access-group] label,[data-codex-acp-turn-picker] [data-acp-tool-network-group] label{align-items:flex-start;font-size:.78rem;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-assigned-folder] small,[data-codex-acp-turn-picker] [data-acp-output-folder] small,[data-codex-acp-turn-picker] [data-acp-project-folder] small,[data-codex-acp-turn-picker] [data-acp-tool-network-group] small{display:block;margin-top:7px;color:var(--acp-muted);font-size:.73rem;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-options]{--acp-workspace-accent:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-sandbox-mode=trusted-full-host]{--acp-workspace-accent:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] small:is([data-acp-assigned-folder-hint],[data-acp-output-hint]):not([data-acp-folder-disabled-reason]){color:var(--acp-workspace-accent,var(--acp-accent))}" +
      "[data-codex-acp-turn-picker] button[data-acp-folder-choose]:not(:disabled){border-color:var(--acp-workspace-accent,var(--acp-accent));color:var(--acp-workspace-accent,var(--acp-accent))}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage]{min-inline-size:0}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-cards]{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));grid-auto-rows:1fr;align-items:stretch;gap:10px}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-row]{--acp-quota-accent:var(--acp-accent,#76b6ff);display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px;border:1px solid color-mix(in srgb,var(--acp-quota-accent) 38%,transparent);border-radius:10px;background:color-mix(in srgb,var(--acp-quota-accent) 5%,transparent);font-size:13px;line-height:1.35}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-row=claude-code]{--acp-quota-accent:light-dark(#9a471c,#f0a682)}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-row=agy]{--acp-quota-accent:light-dark(#394bb3,#a8b7ff)}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-row=muse]{--acp-quota-accent:light-dark(#21674f,#8ed8b7)}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-row=grok-build]{--acp-quota-accent:light-dark(#525252,#e5e5e5)}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-header]{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-header] strong,[data-codex-acp-turn-picker] [data-acp-quota-details] strong{color:var(--acp-quota-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage] [data-acp-provider-usage-header] button{min-height:30px;padding:4px 9px;font-size:12px}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-header] button:not(:disabled){color:var(--acp-quota-accent);border-color:color-mix(in srgb,var(--acp-quota-accent) 55%,transparent);background:color-mix(in srgb,var(--acp-quota-accent) 9%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-header] button:not(:disabled):hover{background:color-mix(in srgb,var(--acp-quota-accent) 17%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-status]:empty{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-status] ul{display:grid;gap:8px;list-style:none;padding:0;margin:0}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-status] li{display:grid;gap:4px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-status] small,[data-codex-acp-turn-picker] [data-acp-quota-account]{font-size:11px;color:var(--acp-muted,#a6a6a6);margin:0;padding:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-quota-account]{margin-block-start:auto}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-usage-status]>small{display:block;margin-block-start:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-quota-details]{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:8px;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-quota-details] strong{font-size:15px;font-variant-numeric:tabular-nums;white-space:nowrap}" +
      "[data-codex-acp-turn-picker] [data-acp-quota-track]{height:5px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,currentColor 13%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-quota-track]::before{content:'';display:block;height:100%;width:var(--acp-quota-remaining);border-radius:inherit;background:var(--acp-quota-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body] [data-acp-sandbox-options] > [data-acp-project-folder][data-acp-project-folder-mode]{--acp-folder-accent:var(--acp-accent);border-inline-start:3px solid var(--acp-folder-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body] [data-acp-sandbox-options] > [data-acp-project-folder][data-acp-project-folder-mode=trusted]{--acp-folder-accent:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-project-folder] legend{color:var(--acp-folder-accent,var(--acp-accent))}" +
      "[data-codex-acp-turn-picker] [data-acp-project-folder] small[data-acp-project-folder-hint]:not([data-acp-severity]){color:var(--acp-folder-accent,var(--acp-accent))}" +
      "[data-codex-acp-turn-picker] [data-acp-project-folder] [data-acp-council-hint]{color:var(--acp-folder-accent,var(--acp-accent));font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-project-folder] button[data-acp-project-folder-choose]{border:1px solid var(--acp-folder-accent,var(--acp-accent));color:var(--acp-folder-accent,var(--acp-accent));font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-project-folder] button[data-acp-project-folder-clear]{color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-project-folder] :is(button[data-acp-project-folder-choose],button[data-acp-project-folder-clear]):disabled{opacity:.55;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-workspace-body] [data-acp-sandbox-options] > [data-acp-project-folder][data-acp-project-folder-mode][data-acp-project-folder-disabled]{--acp-folder-accent:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-project-folder] small[data-acp-project-folder-disabled-reason]{color:var(--acp-muted);font-style:italic}" +
      "[data-codex-acp-turn-picker] :is([data-acp-selected-folder],[data-acp-project-folder-path]){display:block;min-width:0;margin-top:5px;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] :is([data-acp-folder-validation-actions],[data-acp-project-folder-actions]){display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-block-start:8px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-folder-validation-actions]>small[data-acp-folder-validation-result]{margin:0;min-width:0}" +
      "[data-codex-acp-turn-picker] :is([data-acp-plan-approval], [data-acp-layout=classic] [data-acp-attention-alerts]){margin:10px 2px;padding:12px 14px;border:var(--acp-section-outline);border-radius:12px;background:var(--acp-overview-bg);font-size:.75rem;line-height:1.45}" +
      "[data-codex-acp-turn-picker] :is([data-acp-plan-approval], [data-acp-layout=classic] [data-acp-attention-alerts])>legend{font-weight:600}" +
      "[data-codex-acp-turn-picker] :is([data-acp-plan-approval], [data-acp-layout=classic] [data-acp-attention-alerts])>label{display:flex;align-items:center;gap:7px;margin:5px 0}" +
      "[data-codex-acp-turn-picker] :is([data-acp-plan-approval], [data-acp-layout=classic] [data-acp-attention-alerts])>small{display:block;margin:7px 0 0;color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot]{margin:10px 2px;padding:12px 14px;border:var(--acp-section-outline);border-radius:12px;background:var(--acp-overview-bg);font-size:.75rem;line-height:1.45}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] legend{font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] label{display:flex;align-items:flex-start;gap:7px;margin:5px 0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] small{display:block;margin:7px 0 0;color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot] [data-acp-autopilot-master]{padding:9px 10px;margin:2px 0 8px;border:1px solid var(--acp-border);border-radius:7px;background:var(--acp-bg);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-options]{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-options]>label{margin:0;padding:7px 9px;background:var(--acp-surface);border:1px solid var(--acp-border);border-radius:7px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-options] [data-acp-autopilot-all-hint]{margin-top:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-roster-actions]{display:flex;flex-wrap:wrap;align-items:center;gap:6px;justify-content:flex-end;margin-inline-start:auto}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-roster] [data-acp-disclosure-body]:not([hidden]){padding:6px 10px;border-top:1px solid var(--acp-border)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-roster] [data-acp-disclosure-body]>label{padding:5px 0;margin:0}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-roster] [data-acp-disclosure-body]>label+label{border-top:1px solid var(--acp-border)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-identity]{min-width:0;line-height:1.55;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-part=agent]{color:light-dark(#007a72,#55d9ca);font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-part=model]{color:light-dark(#274eb5,#87a9ff)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-part=effort]{color:light-dark(#743ac2,#c18aff)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-part=workspace]{color:light-dark(#00727d,#55d9ed)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-part=access],[data-codex-acp-turn-picker] [data-acp-autopilot-part=sessions]{color:var(--acp-status-success)}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-part=warning]{color:var(--acp-status-warning);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-autopilot-part=network]{color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-deepseek-teamwork-box]{margin:12px 0;padding:11px 12px;border:1px solid color-mix(in srgb,#a78bfa 55%,var(--acp-border));border-radius:8px;background:color-mix(in srgb,#a78bfa 8%,var(--acp-surface));overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-deepseek-teamwork-choice]{display:flex;align-items:flex-start;gap:8px;font-weight:650;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-deepseek-teamwork-box] small{display:block;margin:6px 0 0;color:var(--acp-muted);font-size:.73rem;line-height:1.5}" +
      "[data-codex-acp-turn-picker] [data-acp-plan-approval] [data-acp-plan-disabling]{color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-plan-approval] [data-acp-plan-recheck],[data-codex-acp-turn-picker] [data-acp-plan-approval] [data-acp-plan-next-send]{color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-preview-role]{display:inline-flex;align-items:center;gap:5px;margin:2px 0;padding:2px 7px;border:1px solid var(--acp-border);border-radius:999px;background:var(--acp-control);line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-preview-role-state]{display:inline-flex;align-items:center;padding:0.5px 6px;border-radius:999px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);background:color-mix(in srgb,CanvasText 5%,transparent);color:var(--acp-muted);font-size:.68rem;font-weight:600;line-height:1.35}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] label[data-selected=true] [data-acp-preview-role-state]{border-color:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 42%,transparent);background:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 12%,transparent);color:light-dark(#075985,#7dd3fc)}" +
      "[data-codex-acp-turn-picker] [data-acp-next-role-list] label[data-selected=true] [data-acp-preview-role-state][data-acp-role-badge-kind=main]{border-color:color-mix(in srgb,light-dark(#a47b27,#d6ad63) 45%,transparent);background:color-mix(in srgb,light-dark(#a47b27,#d6ad63) 14%,transparent);color:light-dark(#6e4c0e,#e8cf86)}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access]{display:flex;align-items:baseline;align-content:flex-start;flex-wrap:wrap;gap:6px 8px;min-width:0;max-width:100%;box-sizing:border-box;color:color-mix(in srgb,CanvasText 68%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access] [data-acp-preview-part]{display:inline-flex;align-items:baseline;box-sizing:border-box;min-width:0;max-width:100%;padding:3px 9px;border:1px solid var(--acp-border);border-radius:999px;background:var(--acp-control);font-size:.74rem;line-height:1.35;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access][data-acp-access-state=none] [data-acp-preview-part=access]{color:var(--acp-status-warning);border-color:color-mix(in srgb,var(--acp-status-warning) 60%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-control));font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access] [data-acp-preview-part=writes]{border-color:color-mix(in srgb,var(--acp-accent) 40%,var(--acp-border));background:color-mix(in srgb,var(--acp-accent) 9%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access] [data-acp-preview-part=writes][data-acp-write-enabled=true]{border-color:color-mix(in srgb,var(--acp-status-warning) 48%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-control));font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access] [data-acp-preview-part=host-diagnostics-current][data-acp-diagnostics-selected=true]{color:light-dark(#075985,#7dd3fc);border-color:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 42%,var(--acp-border));background:color-mix(in srgb,light-dark(#0284c7,#38bdf8) 9%,var(--acp-control));font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access] [data-acp-preview-part=host-diagnostics-current][data-acp-diagnostics-selected=false]{color:var(--acp-muted);border-color:color-mix(in srgb,CanvasText 22%,transparent);background:color-mix(in srgb,CanvasText 4%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access] [data-acp-preview-part=trusted-host]{color:var(--acp-status-warning);border-color:color-mix(in srgb,var(--acp-status-warning) 45%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 9%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access] [data-acp-preview-part=turn]{color:var(--acp-muted);font-size:.72rem;line-height:1.35;border-color:color-mix(in srgb,CanvasText 24%,transparent);background:color-mix(in srgb,CanvasText 4%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access-note]{display:block;margin-top:7px;margin-inline-start:0;color:var(--acp-muted);font-size:.7rem;line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-preview-part=label]{color:var(--acp-accent);font-weight:550}" +
      "[data-codex-acp-turn-picker] [data-acp-preview-part=selection]{color:light-dark(#006773,#55d9ed)}" +
      "[data-codex-acp-turn-picker] [data-acp-preview-part=selection][data-acp-selection-state=inactive]{color:light-dark(#4b5563,#94a3b8);border-color:color-mix(in srgb,light-dark(#64748b,#94a3b8) 32%,var(--acp-border));background:color-mix(in srgb,CanvasText 5%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-preview-part=writes]{color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-preview-part=draft],[data-codex-acp-turn-picker] [data-acp-preview-part=writes][data-acp-write-enabled=true]{color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-access-state=active] [data-acp-preview-part=access]{color:var(--acp-status-success);border-color:color-mix(in srgb,var(--acp-status-success) 45%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-success) 9%,var(--acp-control));font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-access-state=checking] [data-acp-preview-part=access]{color:var(--acp-status-warning);border-color:color-mix(in srgb,var(--acp-status-warning) 48%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 9%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access][data-acp-severity=error]{color:var(--acp-status-error)}" +
      "[data-codex-acp-turn-picker] [data-acp-current-access][data-acp-severity=error] [data-acp-preview-part]{color:var(--acp-status-error)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-readiness]{display:grid;align-content:start;gap:3px;min-height:36px;margin:0;font-size:.68rem;line-height:1.4;overflow-wrap:anywhere;color:var(--acp-muted);font-variant-numeric:tabular-nums}" +
      "[data-codex-acp-turn-picker] [data-acp-role-readiness] strong{font-weight:400}" +
      "[data-codex-acp-turn-picker] [data-acp-role-metric=selected]{color:light-dark(#00727d,#55d9ed)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-metric=read-ready]{color:var(--acp-status-success)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-metric=write-available]{color:light-dark(#6d28d9,#c4b5fd)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-metric=writes-selected]{color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-role-readiness] small{margin:0;opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-role-readiness] [data-acp-role-blockers]{display:grid;gap:3px;min-width:0;margin:0;padding:0;list-style:none}" +
      "[data-codex-acp-turn-picker] [data-acp-role-readiness] [data-acp-role-blockers]>li{min-width:0;margin:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-role-selection-error]{color:var(--acp-status-error);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-member-role] ol{list-style:none;margin:0;padding:0;display:grid;gap:0}" +
      "[data-codex-acp-turn-picker] [data-acp-council-roles]{display:grid;gap:8px;min-width:0;margin:10px 2px;padding:12px 14px;border:var(--acp-section-outline);border-radius:12px;background:var(--acp-overview-bg);font-size:.75rem;line-height:1.45}" +
      "[data-codex-acp-turn-picker] [data-acp-selection-scope]{display:grid;gap:8px;min-width:0;padding-bottom:8px;border-bottom:1px solid color-mix(in srgb,var(--acp-border) 65%,transparent);font-size:.75rem;line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-council-scope-controls]{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-selection-scope] label{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-selection-scope] small{margin:0;opacity:1;font-size:.73rem;line-height:1.4;color:var(--acp-muted);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-shortcuts]{min-width:0;margin:10px 2px;padding:12px 14px;border:var(--acp-section-outline);border-radius:12px;background:var(--acp-overview-bg)}" +
      "[data-codex-acp-turn-picker] [data-acp-shortcuts] legend{font-size:.75rem;font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-shortcuts] [data-acp-presets]{margin:0;padding:0;border:0}" +
      "[data-codex-acp-turn-picker] [data-acp-startup-switch][aria-checked=true]{color:light-dark(#166534,#86efac);border-color:color-mix(in srgb,#22c55e 55%,var(--acp-border));background:color-mix(in srgb,#22c55e 12%,var(--acp-control));font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-member-role] ol > [data-acp-model-chip] + [data-acp-model-chip]{border-top:1px dotted color-mix(in srgb,CanvasText 14%,transparent);padding-top:8px;margin-top:2px}" +
      "@container (min-width:621px){[data-codex-acp-turn-picker] [data-acp-role-detail-list]>[data-acp-member-role]:only-child ol>[data-acp-model-chip]{padding-top:6px}[data-codex-acp-turn-picker] [data-acp-role-detail-list]>[data-acp-member-role]:only-child ol>[data-acp-model-chip]:nth-child(2){border-top:0;margin-top:0}}" +
      "[data-codex-acp-turn-picker] [data-acp-model-chip] [data-acp-role-member]{margin:2px 0 0;justify-self:center;width:14px;height:14px}" +
      "[data-codex-acp-turn-picker] [data-acp-model-chip]{position:relative;box-sizing:border-box;display:grid;grid-template-columns:1.5rem minmax(0,1fr) auto auto;align-items:start;gap:6px 8px;min-width:0;min-height:44px;padding:7px 0;font-size:.76rem;line-height:1.35;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-member-info]{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin-top:-1px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--acp-muted);font-size:.82rem;line-height:1;cursor:help}" +
      "[data-codex-acp-turn-picker] [data-acp-member-info]:hover,[data-codex-acp-turn-picker] [data-acp-member-info]:focus-visible{color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 12%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-member-rank]{color:color-mix(in srgb,CanvasText 58%,Canvas);font-variant-numeric:tabular-nums;text-align:right;padding-top:1px;font-size:.7rem;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-member-name]{min-width:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-member-agent]{display:block;color:var(--acp-muted);font-size:.68rem;line-height:1.3;margin-top:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-member-effort]{font-size:.7rem;font-weight:400;color:inherit}" +
      "[data-codex-acp-turn-picker] [data-acp-role-write-state]{max-width:5.5rem;font-size:.62rem;line-height:1.5;text-align:right;overflow-wrap:anywhere;margin:1px 0 0}" +
      "[data-codex-acp-turn-picker] [data-acp-member-empty]{color:color-mix(in srgb,CanvasText 60%,Canvas);font-size:.73rem}" +
      "@container (max-width:620px){[data-codex-acp-turn-picker] [data-acp-choice-list]{grid-template-columns:minmax(0,1fr)}}" +
      "[data-codex-acp-turn-picker] [data-acp-model-name]{font-weight:550}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card]{padding:12px;margin-block:12px;border:var(--acp-settings-outline);border-radius:10px;background:var(--acp-control)}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-header]{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:6px 10px;margin-bottom:0;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card][data-acp-expanded=true] [data-acp-model-choice-header]{margin-bottom:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-header] [data-acp-choice-heading]{flex:1 1 11rem;margin:0;min-width:0;font-size:.82rem;font-weight:650;line-height:1.35;color:CanvasText;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-heading][data-acp-model-empty]{color:light-dark(#9c4e0a,#ffae66)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-effort]{font-weight:500;color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-effort][data-acp-effort-empty]{color:light-dark(#9c4e0a,#ffae66)}" +
      "[data-codex-acp-turn-picker] :is([data-acp-choice-effort]:not([data-acp-effort-empty]),[data-acp-access-legend-effort]){color:light-dark(#5b21b6,#d4bbff)}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-actions]{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px;margin-inline-start:auto;max-width:100%;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-actions] button{min-block-size:28px;max-width:100%;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-summary]{display:flex;flex:1 0 100%;flex-direction:column;align-items:flex-start;box-sizing:border-box;gap:2px;min-width:0;margin:0;padding:0;color:var(--acp-muted);opacity:1;font-size:.73rem;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-summary] > span{display:block;max-width:100%;min-width:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-summary] > [data-acp-choice-settings-summary]{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;min-width:0;margin-top:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-model-choice-summary]{align-items:stretch;gap:0}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-model-choice-summary] > span:not([data-acp-choice-access-workspace],[data-acp-choice-settings-summary]){box-sizing:border-box;width:100%;padding:5px 0}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-model-choice-summary] > span:first-child:not([data-acp-choice-access-workspace],[data-acp-choice-settings-summary]){padding-top:2px}" +
      "[data-codex-acp-turn-picker] :is([data-acp-checkout-meta],[data-acp-choice-access-workspace]){box-sizing:border-box;width:50%;min-width:min(100%,15rem);padding:8px 12px;border:1px solid var(--acp-border);border-radius:8px}" +
      // The owner marked the model choice preview box for the brighter Agent
      // card border; the neighbouring checkout-meta box keeps its quiet border.
      "[data-codex-acp-turn-picker] [data-acp-choice-access-workspace]{border-color:var(--acp-agent-card-border)}" +
      "@container (max-width:620px){[data-codex-acp-turn-picker] :is([data-acp-checkout-meta],[data-acp-choice-access-workspace]){width:100%}}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-header] > [data-acp-model-choice-summary]:first-child{flex:1 1 15rem}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-summary] > [data-acp-choice-access-workspace]{width:100%}" +
      // Keep the preview and its settings row in the same half-width track.
      "@container (min-width:621px){" +
        "[data-codex-acp-turn-picker] [data-acp-model-choice-header]:has(> [data-acp-model-choice-summary]:first-child){display:grid;grid-template-columns:50% minmax(0,1fr);row-gap:0;align-items:start}" +
        "[data-codex-acp-turn-picker] [data-acp-model-choice-header]:has(> [data-acp-model-choice-summary]:first-child) > [data-acp-model-choice-summary]{display:contents}" +
        "[data-codex-acp-turn-picker] [data-acp-model-choice-header]:has(> [data-acp-model-choice-summary]:first-child) > [data-acp-model-choice-actions]{grid-area:1/2;justify-self:end}" +
        "[data-codex-acp-turn-picker] [data-acp-model-choice-header]:has(> [data-acp-model-choice-summary]:first-child) [data-acp-choice-access-workspace]{grid-area:1/1}" +
        "[data-codex-acp-turn-picker] [data-acp-model-choice-header]:has(> [data-acp-model-choice-summary]:first-child) [data-acp-choice-settings-summary]{grid-area:2/1}" +
      "}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-model-choice-summary] > [data-acp-choice-settings-summary]{box-sizing:border-box;width:fit-content;max-width:100%;padding:9px 12px;border:1px solid var(--acp-agent-card-border);border-radius:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-summary] > [data-acp-choice-access-workspace] + [data-acp-choice-settings-summary]{width:100%}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-settings-label]{color:var(--acp-muted);margin-inline-end:3px}" +
      "[data-codex-acp-turn-picker] :is([data-acp-checkout-meta],[data-acp-choice-access-workspace]) > span{display:block;padding:3px 0}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-access-workspace] > [data-acp-choice-heading]{display:block;padding:3px 0;font-size:.94rem}" +
      "[data-codex-acp-turn-picker] :is([data-acp-checkout-meta],[data-acp-choice-access-workspace]) > :is(span,[data-acp-choice-heading]) + span{border-top:1px dotted var(--acp-border)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-path]{overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-path] > span{display:block}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-path] > :is(strong,span){color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card][data-acp-expanded=true] [data-acp-model-choice-body]{margin-top:8px;padding-top:8px;border-top:1px dotted color-mix(in srgb,CanvasText 14%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-model-choice-body] > [data-acp-config],[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-model-choice-body] > [data-acp-incomplete-choice],[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-model-choice-body] > [data-acp-workspace-accordion]{margin-top:8px;padding-top:8px;border-top:1px dotted color-mix(in srgb,CanvasText 12%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-setting]{display:inline-flex;align-items:center;max-width:100%;min-width:0;padding:1px 8px;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:999px;font-size:.72rem;line-height:1.4;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-setting=fast]{--acp-setting-color:light-dark(#166534,#86efac)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-setting=slow]{--acp-setting-color:light-dark(#5b21b6,#d4bbff)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-setting=auto-compact]{--acp-setting-color:light-dark(#1e40af,#9dc9ff)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-setting][data-acp-choice-setting-state=on]{border-color:color-mix(in srgb,var(--acp-setting-color) 47%,Canvas);background:color-mix(in srgb,var(--acp-setting-color) 12%,Canvas);color:var(--acp-setting-color);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-setting][data-acp-choice-setting-state=unavailable]{border-style:dashed;color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card][data-acp-expanded=true] [data-acp-choice-settings-summary]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-access][data-acp-choice-summary-state=trusted-full-host]{color:var(--acp-status-warning);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-access][data-acp-choice-summary-state=unavailable]{color:var(--acp-status-error);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-access][data-acp-choice-summary-state=pending]{color:var(--acp-status-warning);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-access][data-acp-choice-summary-state=ordinary]{color:light-dark(#1e40af,#9dc9ff)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-workspace][data-acp-choice-summary-state=read-only]{color:light-dark(#0f665e,#70dfcd)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-workspace][data-acp-choice-summary-state=writable]{color:var(--acp-status-success)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-workspace][data-acp-choice-summary-state=unavailable]{color:var(--acp-status-error)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-summary-workspace][data-acp-choice-summary-state=pending], [data-codex-acp-turn-picker] :is([data-acp-choice-summary-access], [data-acp-choice-summary-workspace]):not([data-acp-choice-summary-state]){color:var(--acp-status-warning)}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-model]{font-weight:700}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-toggle]{font-size:.75rem;padding:4px 8px}" +
      "[data-codex-acp-turn-picker] [data-acp-model-choice-body][hidden]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-model]{grid-column:1/-1;display:flex;align-items:center;flex-wrap:wrap;gap:6px;border:1px solid color-mix(in srgb,#a78bfa 50%,Canvas);border-radius:9px;background:color-mix(in srgb,#8b5cf6 10%,Canvas);color:CanvasText;font-size:.75rem;line-height:1.4}" +
      "[data-acp-fast-mode]{display:flex;align-items:center;gap:10px;grid-column:1/-1;min-width:0;padding:9px 11px;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:10px;cursor:pointer}" +
      "[data-acp-fast-mode][data-acp-fast-selected=true]{border-color:#60a5fa;background:color-mix(in srgb,#3b82f6 15%,Canvas)}" +
      "[data-acp-fast-mode]:focus-within{outline:2px solid Highlight;outline-offset:2px}" +
      "[data-acp-fast-mode]:has(input:disabled){cursor:not-allowed}" +
      "[data-acp-fast-mode]>input{flex:none;margin:0;accent-color:#60a5fa}" +
      "[data-acp-fast-copy]{display:grid;gap:2px;flex:1;min-width:0;overflow-wrap:anywhere}" +
      "[data-acp-fast-copy]>small{color:color-mix(in srgb,CanvasText 70%,Canvas)}" +
      "[data-acp-fast-state]{flex:none;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:999px;padding:1px 8px;font-size:.85em}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-model][data-acp-slow-selected=true]{border-color:#a78bfa;background:color-mix(in srgb,#8b5cf6 20%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-model]>label{display:flex;align-items:center;gap:10px;width:100%;min-width:0;padding:9px 11px;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-model]>label:has(input:disabled){opacity:1;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-model] input{accent-color:#a78bfa;flex:none}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact]{grid-column:1/-1;display:flex;align-items:center;flex-wrap:wrap;gap:6px;border:1px solid color-mix(in srgb,#60a5fa 50%,Canvas);border-radius:9px;background:color-mix(in srgb,#3b82f6 10%,Canvas);color:CanvasText;font-size:.75rem;line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact][data-acp-auto-compact-selected=true]{border-color:#60a5fa;background:color-mix(in srgb,#3b82f6 20%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact]>label{display:flex;align-items:center;flex-wrap:wrap;gap:10px;width:100%;min-width:0;padding:9px 11px;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact]>label:has(input:disabled){opacity:1;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact] input{accent-color:#60a5fa;flex:none}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-copy]{display:flex;flex:1;min-width:0;flex-direction:column;gap:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-copy] strong{color:light-dark(#6840ad,#d2bbff)}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-copy] small{margin:0;color:var(--acp-muted);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-copy]{display:flex;flex:1 1 160px;min-width:0;flex-direction:column;gap:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-copy] strong{color:light-dark(#1d4ed8,#68adff)}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-copy] small{margin:0;color:var(--acp-muted);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-error]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;width:100%;padding:0 11px 10px}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-error] small{flex:1;min-width:0;margin:0;color:var(--acp-status-warning);opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-error] button{border-color:var(--acp-accent);color:var(--acp-accent);font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact][data-acp-auto-compact-supported=false],[data-codex-acp-turn-picker] [data-acp-auto-compact][data-acp-auto-compact-supported=unknown]{border-color:color-mix(in srgb,var(--acp-muted) 55%,Canvas);background:color-mix(in srgb,CanvasText 3%,Canvas);box-shadow:none}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-detail]{display:flex;align-items:flex-start;gap:8px;width:100%;padding:0 11px 9px}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-detail] small{flex:1;min-width:0;margin:0;color:var(--acp-muted);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-detail][data-acp-auto-compact-status=unavailable] small{color:var(--acp-status-warning);opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact-state]{flex:none;padding:2px 7px;border:1px solid color-mix(in srgb,#60a5fa 60%,Canvas);border-radius:999px;font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-auto-compact][data-acp-auto-compact-supported=false] [data-acp-auto-compact-state],[data-codex-acp-turn-picker] [data-acp-auto-compact][data-acp-auto-compact-supported=unknown] [data-acp-auto-compact-state]{border-color:color-mix(in srgb,var(--acp-muted) 65%,Canvas);color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-error]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;width:100%;padding:0 11px 10px}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-error] small{flex:1;min-width:0;margin:0;color:var(--acp-status-warning);opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-error] button{border-color:var(--acp-accent);color:var(--acp-accent);font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-slow-state]{flex:none;padding:2px 7px;border:1px solid color-mix(in srgb,#a78bfa 60%,Canvas);border-radius:999px;font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-card]{min-width:0;padding:12px;border:1px solid var(--acp-agent-card-border);border-radius:10px;background:var(--acp-surface)}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-card][data-acp-agent-selected=true]{border-color:var(--acp-agent-card-border);background:light-dark(#fffdf6,#1a1914)}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-header]{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-header] label{font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-selected-model-count]{color:var(--acp-accent);font-weight:650;white-space:nowrap}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-toggle]{margin-inline-start:auto;font-size:.75rem;padding:4px 8px}" +
      "[data-codex-acp-turn-picker] :is([data-acp-disclosure-toggle],[data-acp-agent-toggle],[data-acp-model-choice-toggle],[data-acp-role-toggle],[data-acp-mode-toggle]){color:var(--acp-accent);border-color:color-mix(in srgb,var(--acp-accent) 45%,var(--acp-border));background:color-mix(in srgb,var(--acp-accent) 9%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] :is([data-acp-disclosure-toggle],[data-acp-agent-toggle],[data-acp-model-choice-toggle],[data-acp-role-toggle],[data-acp-mode-toggle]):hover{border-color:color-mix(in srgb,var(--acp-accent) 65%,var(--acp-border));background:color-mix(in srgb,var(--acp-accent) 15%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] :is([data-acp-disclosure-toggle],[data-acp-agent-toggle],[data-acp-model-choice-toggle],[data-acp-role-toggle],[data-acp-mode-toggle]):focus-visible{outline:2px solid var(--acp-accent);outline-offset:2px}" +
      // Persistent guidance for open disclosures: the toggle that says
      // Hide/Collapse gets a stronger accent without changing focus behavior.
      "[data-codex-acp-turn-picker] :is([data-acp-disclosure-toggle],[data-acp-agent-toggle],[data-acp-model-choice-toggle],[data-acp-role-toggle],[data-acp-mode-toggle]):not(:disabled)[aria-expanded=true]{border-color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 18%,var(--acp-control));font-weight:650}" +
      // A selected agent whose settings are collapsed gets a stronger
      // Show-settings cue as its next action; selection state remains the
      // only hook, so no behavior or label changes occur.
      "[data-codex-acp-turn-picker] [data-acp-agent-card][data-acp-agent-selected=true][data-acp-expanded=false] [data-acp-agent-toggle]:not(:disabled)[aria-expanded=false]{border-color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 24%,var(--acp-control));font-weight:700;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--acp-accent) 45%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-settings][hidden]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-header-actions]{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin-inline-start:auto;max-width:100%}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-header-actions] button[data-acp-agent-action=check-eligibility]:disabled{opacity:.6;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-readiness-badges]{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:5px}" +
      "[data-codex-acp-turn-picker] [data-acp-readiness-badges] span{border:1px solid color-mix(in srgb,currentColor 38%,transparent);border-radius:999px;padding:2px 6px;font-size:.68rem;line-height:1.3}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-actions]{display:flex;align-items:center;flex-wrap:wrap;gap:7px;margin-top:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-auth-controls]{display:contents}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-actions] button{font-size:.75rem;line-height:1.3;padding:6px 10px}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-action=models]{color:var(--acp-accent);border-color:color-mix(in srgb,var(--acp-accent) 45%,var(--acp-border));background:color-mix(in srgb,var(--acp-accent) 9%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-action=session]{color:light-dark(#006875,#65dce8);border-color:color-mix(in srgb,light-dark(#006875,#65dce8) 45%,var(--acp-border));background:color-mix(in srgb,light-dark(#006875,#65dce8) 9%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-auth-toggle]{display:inline-flex;align-items:center;gap:7px;min-height:30px;box-sizing:border-box;padding:5px 9px;border:1px solid var(--acp-border);border-radius:7px;background:var(--acp-control);font-size:.75rem;line-height:1.3;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-auth-toggle]:has(input:checked){color:var(--acp-status-success);border-color:color-mix(in srgb,var(--acp-status-success) 45%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-success) 8%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-add-choice]{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;margin:10px 0 9px;padding:5px 14px;border:1px solid color-mix(in srgb,var(--acp-accent) 62%,var(--acp-border));border-radius:8px;background:color-mix(in srgb,var(--acp-accent) 16%,var(--acp-control));color:light-dark(#094c8a,#9ed0ff);font-weight:650;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-add-choice]:not(:disabled):hover{border-color:color-mix(in srgb,var(--acp-accent) 84%,var(--acp-border));background:color-mix(in srgb,var(--acp-accent) 24%,var(--acp-control));color:light-dark(#073b6e,#cae6ff)}" +
      "[data-codex-acp-turn-picker] [data-acp-add-choice]:not(:disabled):focus-visible{outline:2px solid var(--acp-accent);outline-offset:2px;border-color:var(--acp-accent);background:color-mix(in srgb,var(--acp-accent) 22%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] [data-acp-add-choice]:disabled{opacity:.72;border-style:dashed;border-color:color-mix(in srgb,var(--acp-accent) 28%,var(--acp-border));background:color-mix(in srgb,CanvasText 4%,transparent);color:var(--acp-muted);cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] [data-acp-write-choice]{margin:4px 0;line-height:1.4}" +
      "[data-codex-acp-turn-picker] [data-acp-write-copy]{min-width:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-write-model]{font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-write-effort]{font-weight:500}" +
      "[data-codex-acp-turn-picker] details{border:1px solid var(--acp-border);border-radius:999px;padding:5px 9px;background:var(--acp-background);box-sizing:border-box;max-block-size:min(52dvh,34rem);overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;scroll-padding-block-start:3rem}" +
      // The composer keeps the council small, so the disclosure is capped. The
      // Workbench tab owns the whole panel and scrolls it, so the copy there
      // lifts the cap and shows the entire council instead of a clipped box.
      "[data-codex-acp-turn-picker][data-codex-acp-workbench]>details{max-block-size:none;overflow:visible}" +
      "[data-codex-acp-turn-picker] details[open]{border-radius:10px;padding:12px}" +
      "[data-codex-acp-turn-picker] :is([data-acp-member-role],[data-acp-unassigned-list])[data-acp-expanded=true]{border-color:color-mix(in srgb,var(--acp-accent) 70%,var(--acp-border))}" +
      "[data-codex-acp-turn-picker] details:not([open]){overflow:hidden}" +
      "[data-codex-acp-turn-picker] summary{border-radius:inherit}" +
      "[data-codex-acp-turn-picker] details[data-acp-has-notices]{scroll-padding-block-start:7rem}" +
      "[data-codex-acp-turn-picker] summary{cursor:pointer;font-size:.8rem;font-weight:600;list-style-position:inside;position:sticky;top:0;z-index:1;background:var(--acp-background);overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] details[open]>summary{top:-12px;margin:-12px -12px 0;padding:12px 12px 9px;border-radius:inherit}" +
      "[data-codex-acp-turn-picker] [data-acp-grant-diff]{border:var(--acp-section-outline);border-radius:12px;background:var(--acp-overview-bg);padding:12px 14px;max-block-size:min(38dvh,24rem);overflow-y:auto;overscroll-behavior:auto}" +
      "[data-codex-acp-turn-picker] [data-acp-grant-diff-state=no-previous-grant]{max-block-size:none;overflow:visible}" +
      "[data-codex-acp-turn-picker] [data-acp-grant-diff] details{max-block-size:none;overflow:visible;overscroll-behavior:auto;scrollbar-gutter:auto}" +
      "[data-codex-acp-turn-picker]>details[data-acp-panel-view=default] [data-acp-advanced-view]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-view-controls]{display:flex;align-items:center;flex-wrap:wrap;gap:8px}" +
      "[data-codex-acp-turn-picker][data-acp-layout=classic] [data-acp-view-segmented]{display:flex;flex-wrap:wrap;gap:8px;min-width:0}" +
      "[data-codex-acp-turn-picker] :is([data-acp-view-choice],[data-acp-draft-scope])[aria-pressed=true]{color:light-dark(#1d4ed8,#93c5fd);border-color:light-dark(#2563eb,#60a5fa);background:light-dark(#eff6ff,#17263a);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-draft-scope-bar]{display:grid;gap:5px;margin-bottom:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-next-summary]{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;min-width:0;padding:10px 12px;border:var(--acp-settings-outline);border-radius:10px;background:var(--acp-surface)}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-next-summary]>[data-acp-draft-scope-bar]{flex:0 1 100%;min-width:0;margin:0;padding-bottom:8px;border-bottom:1px solid var(--acp-border)}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-next-summary] [data-acp-council-scope-hint]{display:block;margin:0;color:var(--acp-muted)}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-next-summary]>[data-acp-expanded-council-source]{margin:0;color:light-dark(#075985,#7dd3fc);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-classic-next-summary]>[data-acp-turn-status]{flex:1 1 16rem;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-council-setup-command]{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}" +
      "[data-codex-acp-turn-picker] details[data-acp-agy-auth-help]{margin-block:8px;padding:8px 10px;max-block-size:none;overflow:visible;scrollbar-gutter:auto;border:1px solid var(--acp-accent);border-radius:8px}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-help] details[data-acp-help-topic]{box-sizing:border-box;min-width:0;padding:12px 14px;max-block-size:none;overflow:visible;scrollbar-gutter:auto;border:1px solid var(--acp-overview-subborder);border-radius:10px;background:var(--acp-overview-subbg)}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-help] details[data-acp-help-topic][data-acp-help-selected=true]{border-color:light-dark(#6e4c0e,#e8cf86)}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-help] summary:focus-visible{outline:2px solid light-dark(#1d4ed8,#7dd3fc);outline-offset:2px}" +
      // The open-disclosure summary bleeds over its box edge; keep these borders whole.
      "[data-codex-acp-turn-picker] details[data-acp-agy-auth-help] summary{position:static;margin:0;padding:0;background:none;cursor:pointer;color:var(--acp-accent);font-weight:650}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content]{display:grid;gap:8px;padding-block-start:8px;min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content] p{margin:0}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content] [data-acp-council-setup-command]{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;margin-block-start:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content] [data-acp-help-copy-feedback]{display:contents}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content] [data-acp-help-copy-feedback] output{grid-column:1/-1}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content] [data-acp-help-copy-feedback] output:empty{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content] a{color:var(--acp-accent);justify-self:start;text-decoration:underline}" +
      "[data-codex-acp-turn-picker] [data-acp-help-copy-feedback]{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-help-copy-feedback] output{font-size:.85em}" +
    "[data-codex-acp-turn-picker] [data-acp-council-command-help]{display:grid;gap:12px;min-width:0}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) h4,[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) p{margin:0}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content])>section{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0;padding:12px 14px;border:1px solid var(--acp-overview-subborder);border-radius:10px;background:var(--acp-overview-subbg)}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content])>section[data-acp-help-selected=true]{border-color:light-dark(#6e4c0e,#e8cf86)}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content])>section>h4{font-size:.9rem;font-weight:700;line-height:1.35;color:var(--acp-accent);overflow-wrap:anywhere}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) code{direction:ltr;text-align:left}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) p{unicode-bidi:plaintext}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) [data-acp-help-jump-rail]{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0;padding:9px 11px;border:1px solid light-dark(#abc5e2,#496788);border-radius:12px;background:light-dark(#eaf2fa,#1d2836)}" +
    "[data-codex-acp-turn-picker] [data-acp-council-command-help] [data-acp-help-steps]{display:grid;gap:12px;min-width:0;margin:0;padding-inline-start:1.5rem;list-style:decimal}" +
    "[data-codex-acp-turn-picker] [data-acp-council-command-help] [data-acp-help-steps]>li>*{margin-block-end:6px}" +
    "[data-codex-acp-turn-picker] [data-acp-council-command-help] [data-acp-help-steps]>li>[data-acp-help-jump-list]{margin-block-end:0}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) [data-acp-help-jump-label]{padding-bottom:6px;border-bottom:1px solid light-dark(#dbe2ec,rgba(238,242,246,.14));font-size:13.5px;font-weight:700;line-height:1.3;color:light-dark(#111827,#eef2f6)}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) [data-acp-help-jump-list]{display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-width:0}" +
    // Outranks the New view's generic section-button rule.
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) :is([data-acp-help-jump-rail],[data-acp-help-steps]) [data-acp-help-jump-list] :is([data-acp-help-jump],[data-acp-help-step-jump]){display:inline-flex;align-items:center;max-width:100%;min-height:28px;padding:3px 11px;border:1.2px solid var(--acp-overview-subborder);border-radius:999px;background:var(--acp-overview-subbg);color:var(--acp-muted);font-size:11.5px;font-weight:600;text-align:start;white-space:normal;overflow-wrap:anywhere;cursor:pointer}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) [data-acp-help-jump-rail] [data-acp-help-jump-list] [data-acp-help-jump][aria-current=true]{border-color:light-dark(#a47b27,#9b7c32);background:light-dark(#fcf5e2,rgba(214,173,99,.14));color:light-dark(#6e4c0e,#e8cf86);font-weight:700}" +
    "[data-codex-acp-turn-picker] :is([data-acp-council-command-help],[data-acp-agy-auth-content]) :is([data-acp-help-jump],[data-acp-help-step-jump],h4):focus-visible{outline:2px solid light-dark(#1d4ed8,#7dd3fc);outline-offset:2px}" +
      "[data-codex-acp-turn-picker] [data-acp-council-setup-command]>code{overflow-wrap:anywhere;user-select:text;flex:1 1 24rem;min-width:0;padding:6px 8px;background:light-dark(#f0eadc,#2b2417);border-radius:6px;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-agy-auth-content] [data-acp-council-setup-command]>code{color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] [data-acp-help-topic] [data-acp-council-setup-command]>p{overflow-wrap:anywhere;user-select:text;flex:1 1 24rem;min-width:0;padding:6px 8px;background:var(--acp-control);border-radius:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-eligibility-error-list]{display:grid;gap:8px;list-style:none;margin:0;padding:0}" +
      "[data-codex-acp-turn-picker] [data-acp-eligibility-error-list]>li{display:grid;gap:4px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--acp-status-error) 55%,var(--acp-border));border-radius:8px;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-eligibility-error-list] h4,[data-codex-acp-turn-picker] [data-acp-eligibility-error-list] p{margin:0}" +
      "[data-codex-acp-turn-picker] [data-acp-eligibility-errors] p{color:var(--acp-status-error)}" +
      "[data-codex-acp-turn-picker]>details:not([open]) [data-acp-project-council-notice]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-project-council-notice]{display:grid;gap:4px;margin:10px 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--acp-status-warning) 65%,var(--acp-border));border-radius:8px;background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-surface));overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-council-missing-warning]{border-color:var(--acp-border);background:var(--acp-surface)}" +
      "[data-codex-acp-turn-picker] [data-acp-project-council-notice]>strong{color:var(--acp-status-warning);font-size:.85rem}" +
      "[data-codex-acp-turn-picker] [data-acp-project-council-notice]>span{color:CanvasText;font-size:.8rem;line-height:1.45}" +
      "[data-codex-acp-turn-picker] details[data-acp-council-notices]{display:block;margin:10px 0;padding:10px 12px;border-radius:8px;border-color:color-mix(in srgb,var(--acp-status-warning) 65%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-warning) 10%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] details[data-acp-council-notices]:has([data-acp-severity=error]){border-color:color-mix(in srgb,var(--acp-status-error) 65%,var(--acp-border));background:color-mix(in srgb,var(--acp-status-error) 10%,var(--acp-surface))}" +
      "[data-codex-acp-turn-picker] details[data-acp-council-notices]>summary{position:static;margin:0;padding:0;background:transparent;white-space:normal}" +
      "[data-codex-acp-turn-picker] [data-acp-council-notices] [data-acp-council-notice-row]{margin-top:8px;align-items:flex-start}" +
      "[data-codex-acp-turn-picker] [data-acp-council-notices] [data-acp-council-notice]{white-space:normal;overflow:visible;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-rows]{display:grid;gap:9px;padding:8px 2px}" +
      "[data-codex-acp-turn-picker] label{display:flex;align-items:center;gap:7px;font-size:.85rem}" +
      "[data-codex-acp-turn-picker] label:has(input:disabled){opacity:.65}" +
      // Official 26.915 resets every form control with
      // "input,textarea,select,optgroup{appearance:none}" and restyles only its
      // own class-scoped components, so an unclassed checkbox loses its box and
      // tick entirely and a select loses its indicator. Restore both explicitly,
      // radios with the checkboxes.
      "[data-codex-acp-turn-picker] input[type=checkbox],[data-codex-acp-turn-picker] input[type=radio]{appearance:auto;accent-color:var(--acp-accent);border:initial;border-radius:initial;background-color:initial;flex:none;width:auto;height:auto;margin:0}" +
      "[data-codex-acp-turn-picker] select{appearance:auto;font:inherit;color:CanvasText;background:var(--acp-control);border:1px solid var(--acp-border);border-radius:7px;max-width:100%;padding:4px 7px}" +
      "[data-codex-acp-turn-picker] [data-acp-config]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:9px 0}" +
      "[data-codex-acp-turn-picker] [data-acp-field]{display:grid;gap:4px;min-width:0;align-content:start;font-size:.78rem}" +
      "[data-codex-acp-turn-picker] [data-acp-field] select{box-sizing:border-box;width:100%;min-width:0;height:36px}" +
      "[data-acp-effort-allowlist]{grid-column:1/-1;min-width:0;margin:0;padding:8px 10px;border:1px solid var(--acp-border,rgba(127,127,127,.45));border-radius:8px;font-size:.78rem}" +
      "[data-acp-effort-allowlist] legend{padding:0 4px;font-weight:600}" +
      "[data-acp-effort-allowlist] small{display:block;margin-block:2px 8px}" +
      "[data-acp-effort-allowlist]>div{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,95px),1fr));gap:8px;max-inline-size:462px}" +
      "[data-acp-effort-allowlist] label{--acp-effort-color:var(--acp-accent,#8cb6ff);box-sizing:border-box;display:inline-flex;align-items:center;gap:8px;min-width:0;min-height:36px;padding:6px 10px;border-radius:8px;overflow-wrap:anywhere;cursor:pointer;font-weight:600}" +
      "[data-acp-effort-allowlist] label:has(:is([value='minimal'],[value='low'])){--acp-effort-color:#56dbea}" +
      "[data-acp-effort-allowlist] label:has([value='medium']){--acp-effort-color:#8cb6ff}" +
      "[data-acp-effort-allowlist] label:has(:is([value='high'],[value='xhigh'])){--acp-effort-color:#d4adff}" +
      "[data-acp-effort-allowlist] label:has(:is([value='max'],[value='ultra'])){--acp-effort-color:#ffd469}" +
      "[data-acp-effort-allowlist] label{border:1px solid var(--acp-effort-color);background:color-mix(in srgb,var(--acp-effort-color) 6%,transparent);color:var(--acp-effort-color)}" +
      "[data-acp-effort-allowlist] label:has(:checked){border-color:var(--acp-accent,#75b3ff);background:color-mix(in srgb,var(--acp-accent,#75b3ff) 14%,transparent)}" +
      "[data-acp-effort-allowlist] label:has(:focus-visible){outline:2px solid var(--acp-accent,#75b3ff);outline-offset:2px}" +
      "[data-acp-effort-allowlist] label:has(:disabled){cursor:default;opacity:.58}" +
      "[data-acp-effort-allowlist] input{flex:none;margin:0}" +
      "[data-acp-effort-allowlist] input:focus-visible{outline:none}" +
      "[data-codex-acp-turn-picker] [data-acp-provider-field]{grid-column:1/-1}" +
      "[data-codex-acp-turn-picker] [data-acp-presets]{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 2px 12px;padding:0 0 12px;border-bottom:1px solid var(--acp-border);min-width:0}" +
      "[data-codex-acp-turn-picker] [data-acp-presets] [data-acp-preset-action]{width:auto;height:auto;box-sizing:border-box}" +
      "@container (max-width:520px){[data-codex-acp-turn-picker] [data-acp-config]{grid-template-columns:minmax(0,1fr)}[data-codex-acp-turn-picker] [data-acp-provider-field]{grid-column:auto}}" +
      "[data-codex-acp-turn-picker] small{display:block;font-size:.73rem;line-height:1.35;opacity:.78;margin-inline-start:24px}" +
      "[data-codex-acp-turn-picker] [data-acp-council-hint]{position:relative;display:inline;padding:2px 4px;margin-inline-start:7px;border:0;border-radius:3px;background:transparent;color:var(--acp-accent);font-size:.7rem;font-weight:500;line-height:1.25;cursor:pointer;opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-council-hint]:not(:disabled):hover{text-decoration:underline;border-color:transparent;box-shadow:none}" +
      "[data-codex-acp-turn-picker] [data-acp-council-hint]>[role=tooltip]{inset-inline:0;top:100%;width:auto;max-width:28rem;line-height:1.5;text-align:start}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note]{margin:6px 2px 2px}" +
      "[data-codex-acp-turn-picker] [data-acp-council-note][data-acp-severity=neutral]{color:color-mix(in srgb,CanvasText 66%,Canvas);opacity:1}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-card] small{margin-inline-start:0}" +
      "[data-codex-acp-turn-picker] [data-acp-choice-card] [data-acp-incomplete-choice]{grid-column:1/-1}" +
      "[data-codex-acp-turn-picker] button{font:inherit;border:1px solid var(--acp-border);border-radius:7px;background:var(--acp-control);color:CanvasText;padding:5px 9px;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-preset-action]{min-height:36px;max-width:100%;padding:6px 14px;border-radius:999px;background:var(--acp-control);font-size:.7rem;font-weight:500;line-height:1.3;text-align:center;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-preset-action=project-council]{border:1.2px solid light-dark(#a47b27,#9b7c32);background:light-dark(#fcf3d7,#262010);color:light-dark(#6b470c,#f0d890);font-weight:650}" +
      "[data-codex-acp-turn-picker] :is([data-acp-preset-action=refresh-council],[data-acp-preset-action=previous]){--acp-action-color:light-dark(#075985,#7dd3fc)}" +
      "[data-codex-acp-turn-picker] :is([data-acp-preset-action=favourite],[data-acp-preset-action=save]){--acp-action-color:light-dark(#6d28d9,#c4b5fd)}" +
      "[data-codex-acp-turn-picker] [data-acp-preset-action=select-all]{--acp-action-color:light-dark(#166534,#86efac)}" +
      "[data-codex-acp-turn-picker] [data-acp-preset-action=reset]{--acp-action-color:light-dark(#92400e,#fbbf24)}" +
      "[data-codex-acp-turn-picker] :is([data-acp-preset-action=refresh-council],[data-acp-preset-action=previous],[data-acp-preset-action=favourite],[data-acp-preset-action=save],[data-acp-preset-action=select-all],[data-acp-preset-action=reset]){color:var(--acp-action-color);border-color:color-mix(in srgb,var(--acp-action-color) 45%,var(--acp-border));background:color-mix(in srgb,var(--acp-action-color) 10%,var(--acp-control))}" +
      "[data-codex-acp-turn-picker] :is([data-acp-preset-action=revoke],[data-acp-preset-action=revoke-task]){border-color:color-mix(in srgb,#ef4444 45%,transparent);color:color-mix(in srgb,#ef4444 72%,CanvasText);background:color-mix(in srgb,#ef4444 8%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-revoke-actions]{padding:8px 2px 0}" +
      "[data-codex-acp-turn-picker] [data-acp-access-group=current-access] [data-acp-revoke-actions]{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px;padding:8px 0 0;border-top:1px solid color-mix(in srgb,var(--acp-border) 65%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-task-council-actions]{flex-basis:100%;display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:2px;padding-top:10px;border-top:1px solid var(--acp-border)}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-part=identity]{color:light-dark(#5940b0,#b59aff);margin-inline-end:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-part=source]{color:light-dark(#087762,#64e0c9)}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-part=source]:not([data-acp-picker-summary-badge]){margin-inline-end:6px}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-part=status]{color:light-dark(#925000,#ffc467)}" +
      "[data-codex-acp-turn-picker] summary[data-acp-severity=error] [data-acp-picker-summary-part=status]{color:var(--acp-status-error)}" +
      "[data-codex-acp-turn-picker] summary[data-acp-severity=success] [data-acp-picker-summary-part=status]{color:var(--acp-status-success)}" +
      "[data-codex-acp-turn-picker] details:not([open])>summary>[data-acp-picker-summary-ready]{display:none}" +
      "[data-codex-acp-turn-picker] details:not([open])>summary [data-acp-picker-summary-badge=\"auto-approve\"],[data-codex-acp-turn-picker] details:not([open])>summary [data-acp-picker-summary-badge=\"autopilot\"]{display:none}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-badge]{display:inline-flex;align-items:center;vertical-align:middle;max-width:100%;box-sizing:border-box;margin:2px 6px 2px 0;padding:1.5px 8px;border:1px solid color-mix(in srgb,currentColor 38%,transparent);border-radius:999px;background:transparent;font-size:11.5px;font-weight:600;line-height:1.3;white-space:normal;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-badge=\"auto-approve\"]{color:light-dark(#166534,#86efac);border-color:color-mix(in srgb,light-dark(#16a34a,#4ade80) 42%,transparent);background:color-mix(in srgb,light-dark(#16a34a,#4ade80) 9%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-badge=\"autopilot\"]{color:light-dark(#5b21b6,#d4bbff);border-color:color-mix(in srgb,light-dark(#6d28d9,#c4b5fd) 42%,transparent);background:color-mix(in srgb,light-dark(#7c3aed,#c4b5fd) 10%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-badge=\"source\"]{color:light-dark(#0f766e,#5eead4);border-color:color-mix(in srgb,light-dark(#0d9488,#2dd4bf) 40%,transparent);background:color-mix(in srgb,light-dark(#0d9488,#2dd4bf) 8%,transparent)}" +
      "[data-codex-acp-turn-picker] [data-acp-picker-summary-badge=\"status\"]{background:color-mix(in srgb,currentColor 8%,transparent)}" +
      "[data-codex-acp-turn-picker] details>summary[data-acp-focus=\"summary\"]{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;white-space:normal;line-height:1.35}" +
      "[data-codex-acp-turn-picker] details>summary [data-acp-workbench-action]{margin-left:auto;flex:none;max-width:100%}" +
      "[data-codex-acp-turn-picker]>details[open]>summary[data-acp-focus=summary]{white-space:normal;line-height:1.4;min-width:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker]:has(>details:not([open])){display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;min-height:48px;padding:7px 12px 7px 18px;box-sizing:border-box;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:18px;background:color-mix(in srgb,CanvasText 4%,Canvas)}" +
      "[data-codex-acp-turn-picker]:has(>details:not([open])):has(>[data-acp-workbench-action]){grid-template-columns:minmax(0,1fr) auto auto}" +
      "[data-codex-acp-turn-picker]>details:not([open]){min-width:0;padding:0;border:0;border-radius:0;background:transparent;scrollbar-gutter:auto}" +
      "[data-codex-acp-turn-picker]>details:not([open])>summary{position:static;margin:0;padding:0;background:transparent;white-space:normal;line-height:1.35;min-width:0;overflow-wrap:anywhere}" +
      "[data-codex-acp-turn-picker]>[data-acp-open-panel]{display:inline-flex;align-items:center;justify-content:center;font:inherit;font-size:11.5px;line-height:1.3;min-height:28px;max-width:100%;white-space:normal;overflow-wrap:anywhere;border:1.2px solid light-dark(#1d4ed8,#60a5fa);border-radius:999px;padding:4px 12px;background:color-mix(in srgb,#3b82f6 12%,Canvas);color:light-dark(#1d4ed8,#93c5fd);font-weight:600;cursor:pointer}" +
      "[data-codex-acp-turn-picker] [data-acp-global-control]{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px;max-width:100%;min-width:0;margin-inline-start:4px;vertical-align:middle}" +
      "[data-codex-acp-turn-picker] [data-acp-global-switch]{max-width:100%;white-space:normal;overflow-wrap:anywhere;font:inherit;border:1px solid light-dark(#1d4ed8,#60a5fa);border-radius:8px;padding:4px 8px;background:color-mix(in srgb,#3b82f6 12%,Canvas);color:light-dark(#1d4ed8,#93c5fd);font-weight:600;cursor:pointer;font-size:.75rem;line-height:1.3}" +
      "[data-codex-acp-turn-picker]>details[open]+[data-acp-open-panel]{display:none}" +
      "@container (max-width:560px){" +
      "[data-codex-acp-turn-picker]>:is(details:not([open]),[data-acp-open-panel],[data-acp-workbench-action]){grid-column:1/-1}" +
      "[data-codex-acp-turn-picker]:has(>details:not([open])):has(>[data-acp-workbench-action]){grid-template-columns:minmax(0,1fr)}" +
      "}" +
      "[data-codex-acp-turn-picker] [data-acp-preset-action=clear-unavailable]{display:block;width:calc(100% - 4px);margin:7px 2px 3px;border-color:color-mix(in srgb,#b45309 42%,transparent);background:color-mix(in srgb,#b45309 9%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-saved-config]{opacity:.64}" +
      "[data-codex-acp-turn-picker] [data-acp-saved-config] select:disabled{cursor:not-allowed;border-style:dashed;background:color-mix(in srgb,CanvasText 7%,Canvas);color:color-mix(in srgb,CanvasText 68%,Canvas)}" +
      "[data-codex-acp-turn-picker] [data-acp-auth-expiry=soon]{color:var(--acp-status-warning);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-auth-expiry=expired]{color:var(--acp-status-error);font-weight:600}" +
      "[data-codex-acp-turn-picker] [data-acp-remove-choice]{padding:4px 8px;font-size:.75rem;line-height:1.25;color:var(--acp-status-error);border-color:color-mix(in srgb,var(--acp-status-error) 35%,transparent);background:transparent}" +
      "[data-codex-acp-turn-picker] button:not(:disabled):hover{filter:none;border-color:var(--acp-accent)}" +
      "[data-codex-acp-turn-picker] button:disabled{opacity:.5;cursor:not-allowed}" +
      "[data-codex-acp-turn-picker] :focus-visible{outline:2px solid var(--acp-accent);outline-offset:2px}" +
      ROLE_ACCENTS.map(function (colors, index) { return "[data-codex-acp-turn-picker] [data-acp-preview-role-color='" + index + "'] [data-acp-preview-role-name],[data-codex-acp-turn-picker] [data-acp-member-role] [data-acp-role-title-color='" + index + "']{color:light-dark(" + colors.join(",") + ")}" +
        "[data-codex-acp-turn-picker] [data-acp-member-role='" + COUNCIL_ROLES[index][0] + "'][data-acp-expanded=true]{border-color:color-mix(in srgb,light-dark(" + colors.join(",") + ") 70%,var(--acp-border))}"; }).join("") +
      "[data-codex-acp-turn-picker] [data-acp-picker-agent-name]{font-weight:700;color:CanvasText}" +
      "[data-codex-acp-turn-picker] [data-acp-agent-card]:is([data-acp-agent-selected=true],[data-acp-expanded=true]){border-color:var(--acp-agent-card-border)}" +
      MODEL_ACCENTS.map(function (colors, index) { return "[data-codex-acp-turn-picker] [data-acp-model-color='" + index + "']{color:light-dark(" + colors.join(",") + ")}"; }).join("") +
      ledgerLayoutCss());
    var details = el("details");
    var nodeOpen = state.openByNode ? state.openByNode.get(node) : undefined;
    details.open = nodeOpen !== undefined ? nodeOpen === true : (workbenchCopy ? false : wasOpen || state.councilOpen === true);
    if (!wasOpen || !details.open) state.collapsedAgentRosters?.delete(node);
    var summary = el("summary");
    summary.setAttribute("data-acp-focus", "summary");
    // The closed summary remains exposed to assistive technology, unlike the
    // detailed note's alert inside the disclosure.
    summary.setAttribute("aria-live", "polite");
    summary.setAttribute("aria-atomic", "true");
    details.appendChild(summary);
    // The browser applies the disclosure toggle as the default action of a
    // click on this summary, so the state is settled once the click dispatch
    // is over. Recording it here keeps a redraw that lands before the
    // "toggle" event from rebuilding the panel the user just closed.
    //
    // One render call can draw several rows (the chat composer and a Workbench
    // copy), so each handler binds its own row instead of the loop variable.
    var classicHeaderSync = { fn: null };
    summary.addEventListener("click", (function (node, details, classicHeaderSync) {
      return function () {
        afterCurrentTask(function () {
          recordDisclosureOpen(state, node, details.open);
          if (typeof classicHeaderSync.fn === "function") classicHeaderSync.fn(details.open);
        });
      };
    })(node, details, classicHeaderSync));
    var noticesSlot = el("div");
    details.appendChild(noticesSlot);
    var startupHost = bridge();
    if (startupHost && typeof startupHost.setAcpEnabled === "function") {
      var startupGroup = el("fieldset"); startupGroup.setAttribute("data-acp-access-group", "availability");
      var startupLegend = el("legend", "ACP availability");
      startupGroup.appendChild(startupLegend);
      var isFirstSendDraft = key === NEW_CHAT_DRAFT_KEY;
      var startupActions = startupGroup;
      if (isFirstSendDraft) {
        startupActions = el("div");
        startupActions.setAttribute("data-acp-startup-actions", "");
        startupActions.setAttribute("role", "group");
        startupActions.setAttribute("aria-label", "ACP availability controls");
        startupGroup.appendChild(startupActions);
        var draftNote = el("p", "Council applies on this draft’s first Send.");
        draftNote.setAttribute("data-acp-startup-draft", "");
        startupGroup.appendChild(draftNote);
      } else {
        startupLegend.appendChild(createHelpButton("ACP availability",
          "Enable ACP in this chat to make the selected agents available here. Turning ACP off here turns Autopilot off in this chat only — other chats, saved drafts, granted sessions and their Autopilot are unaffected. Readiness is shared app-wide, so enabling here can start readiness checks. Selecting an agent does not send a message.",
          "startup-help"));
      }
      if (!isFirstSendDraft || (state.draftAcpEnabled === true && !acpAppWideIsEnabled())) {
        var startupSwitch = el("button", "ACP on · Turn off");
        startupSwitch.type = "button"; startupSwitch.setAttribute("role", "switch");
        startupSwitch.setAttribute("aria-checked", "true");
        startupSwitch.setAttribute("aria-label", isFirstSendDraft ? "Turn off ACP for this draft" : "Turn off ACP council in this chat");
        startupSwitch.setAttribute("data-acp-startup-switch", "");
        startupSwitch.disabled = !isFirstSendDraft && (typeof startupHost.acpStartupPendingForChat === "function"
          ? startupHost.acpStartupPendingForChat(key) : startupHost.acpStartupPending === true);
        startupSwitch.addEventListener("click", function () {
          if (!isFirstSendDraft) {
            changeAcpStartup(false, key);
            return;
          }
          if (acpAppWideIsEnabled()) return;
          state.draftAcpEnabled = false;
          state.armedAt = 0;
          state.preSubmitFlight?.cancel?.();
          render(key);
        });
        startupActions.appendChild(startupSwitch);
      }
      startupActions.appendChild(createGlobalSwitch(startupHost, key));
      if (startupHost.acpStartupError) {
        var startupError = el("small", startupHost.acpStartupError);
        startupError.setAttribute("data-acp-severity", "error"); startupError.setAttribute("role", "alert");
        startupGroup.appendChild(startupError);
      }
      details.appendChild(startupGroup);
    }
    var ledgerPanelViewHost = layout === "ledger" ? el("div") : null;
    panelViewControls(ledgerPanelViewHost || details);
    var ledgerComposerStatsHost = null;
    if (layout === "ledger" && globalThis.__codexLinuxStatsBar) {
      ledgerComposerStatsHost = el("div");
      ledgerComposerStatsHost.setAttribute("data-acp-ledger-stats-content", "");
      composerStatsControls(ledgerComposerStatsHost);
    } else if (layout === "classic") {
      composerStatsControls(details);
    }
    var actionsSlot = el("fieldset"); actionsSlot.setAttribute("data-acp-shortcuts", "");
    var shortcutsLegend = el("legend", "Council shortcuts");
    shortcutsLegend.appendChild(createHelpButton("Council shortcuts",
      "Load project council settings, refresh readiness, recall previous or favourite drafts, clear your draft, or revoke the saved task council. Shortcuts never grant live access until Send.",
      "shortcuts-help"));
    actionsSlot.appendChild(shortcutsLegend);
    details.appendChild(actionsSlot);
    var body = el("div");
    body.setAttribute("data-acp-picker-rows", "");
    var list = catalog(state);
    var configuredAgentStates = list.agentStates;
    var eligibilityErrors = state.projectRoot === null && !state.projectContextPending
      ? list.rows.flatMap(function (agent) {
        if (state.checkingEligibility?.has(agent.kind)) return [];
        var message = state.eligibilityErrors?.get(agent.kind) ||
          (agent.projectlessBlocked ? agent.reason : null);
        return message ? [{ kind: agent.kind, label: agent.label, message: message }] : [];
      }) : [];
    // Project visibility must never erase a chat's saved choices. A disabled
    // or paused agent is omitted from the next grant until it is enabled again.
    var visibleSelected = new Set(turnAgentKinds(state, configuredAgentStates));
    // Before the first snapshot the bridge holds its error during startup
    // grace; keep the honest waiting state instead of rendering an empty,
    // unexplained council. Explicit false only: mock bridges without the
    // readiness getter must not flip into a permanent checking state.
    var checkingInventory = state.refreshing || inventoryInFlight !== null || list.inventoryInitializing === true ||
      (list.inventoryReady === false && !inventoryError);
    // Keep selected agents visible even if an inventory refresh omits them.
    // Their saved access choice can then be changed or removed while the host
    // still refuses dispatch until the agent becomes eligible again.
    Array.from(visibleSelected).forEach(function (kind) {
      if (list.rows.some(function (row) { return row.kind === kind; })) return;
      list.rows.push({ kind: kind, label: kind, eligible: false,
        status: checkingInventory ? "startup-pending" : "unavailable",
        reason: checkingInventory ? "Checking this saved agent" : "This saved agent is unavailable in the current inventory",
        modelOptions: [], availableModelCatalog: [], availableProviderCatalog: [],
        capabilities: null, credentialExpiry: null, authRefresh: null });
    });
    var unavailableSelected = Array.from(visibleSelected).filter(function (kind) { return !list.allowed.has(kind); });
    function discoveryPending(agent) {
      return agent && needsModelDiscovery(agent) &&
        (state.loadingModels.has(agent.kind) || (!state.autoModelRefreshAttempted.has(agent.kind) &&
          list.host && typeof list.host.refreshAgentModels === "function"));
    }
    var pendingSelected = unavailableSelected.filter(function (kind) {
      return discoveryPending(list.rows.find(function (agent) { return agent.kind === kind; }));
    });
    var pendingInventorySelected = unavailableSelected.filter(function (kind) {
      return checkingInventory && !inventoryError && !list.unavailable && list.host &&
        (list.rows.some(function (agent) { return agent.kind === kind && agent.status === "startup-pending"; }) ||
          list.inventoryReady !== true &&
          !list.rows.some(function (agent) { return agent.kind === kind && agent.status !== "startup-pending"; }));
    });
    var failedSelected = unavailableSelected.filter(function (kind) {
      return pendingSelected.indexOf(kind) < 0 && pendingInventorySelected.indexOf(kind) < 0;
    });
    var members = [], modelColors = new Map();
    var usableCouncil = visibleSelected.size > 0 && unavailableSelected.length === 0;
    visibleSelected.forEach(function (kind) {
      var agent = list.rows.find(function (row) { return row.kind === kind; });
      var config = agent && currentConfig(state, agent);
      if (!agent || !agent.eligible || !config) { usableCouncil = false; return; }
      // Role candidates follow the picker even while another slot is unfinished
      // or a saved assignment is paused. Only Send uses the filtered config.
      var offered = new Set();
      function tupleKey(choice) { return roleMemberKey(roleMemberForChoice(state, kind, choice)); }
      [config].concat(config.alternatives || []).forEach(function (choice) {
        var selected = agent.modelOptions.find(function (entry) { return entry.id === choice.modelId; });
        var reasoning = selected && selected.effortOptions.find(function (entry) { return entry.id === choice.effortId; });
        var tuple = tupleKey(choice);
        if (!reasoning || choice.catalogRevision !== agent.catalogRevision ||
            choice.runtimeRevision !== agent.runtimeRevision || offered.has(tuple)) return;
        offered.add(tuple);
        var label = selected.label || selected.id;
        var provider = selected.id.split("/")[0];
        if ((kind === "opencode" || kind === "pi") && label.startsWith(provider + "/")) label = label.slice(provider.length + 1);
        if (!modelColors.has(selected.id)) modelColors.set(selected.id, modelColors.size % MODEL_ACCENTS.length);
        var member = roleMemberForChoice(state, kind, choice);
        var repeated = [config].concat(config.alternatives || []).filter(function (other) {
          return other.modelId === choice.modelId && other.effortId === choice.effortId;
        }).length > 1;
        var accessLabel = member.accessMode === "trusted-full-host" ? "Trusted full host" : "Sandboxed";
        members.push({ ...member, agentLabel: agent.label, modelLabel: repeated ? label + " · " + accessLabel + " · " + member.targetMode : label,
          effortLabel: reasoning.id === "acp-effort-unavailable" ? "" : reasoning.label || reasoning.id,
          label: (selected.label || selected.id) + " / " + (reasoning.label || reasoning.id) });
      });
      var send = turnConfigForSend(state, kind, config);
      if (!send || choiceCount(send) > MAX_COUNCIL_CHOICES || hasDuplicateChoice(send, state, kind) ||
          ![send].concat(send.alternatives || []).every(function (choice) {
            return choice.catalogRevision === agent.catalogRevision && choice.runtimeRevision === agent.runtimeRevision &&
              offered.has(tupleKey(choice));
          })) usableCouncil = false;
    });
    var checkingSelectedInventory = state.refreshing || inventoryInFlight !== null ||
      (list.inventoryReady === false && !inventoryError);
    var councilReady = usableCouncil && !state.projectContextPending &&
      (!visibleSelected.has("pi") || (!checkingSelectedInventory && !inventoryError && !list.unavailable));
    var source = visibleSelected.size === 0 ? "No council" :
      state.projectCouncilSignature && state.projectCouncilSignature === councilDraftSignature(state) ?
        "Project council" : "Custom council";
    summary.setAttribute("data-acp-council-source", source);
    var projectView = source === "Project council";
    var concerns = [];
    function addConcern(message, severity) {
      message = String(message).replace(/\s+/g, " ").slice(0, 240);
      if (!concerns.some(function (issue) { return issue.message === message; }))
        concerns.push({ message: message, severity: severity });
    }
    if (state.projectContextPending && (state.selected.size || hasMainRoles(state)))
      addConcern("Your council choices are retained. You can send once the project is ready.", "warning");
    if (inventoryError || list.unavailable) addConcern("Council check failed. Expand to see the check result.", "error");
    if (state.rolePersistenceError) addConcern("Role choices could not be saved. Free local storage or reset choices in an older chat, then try again.", "error");
    if (!state.councilStartupPending && !state.loadingCouncil)
      activeRoleSelectionProblems(state).forEach(function (problem) { addConcern(problem.message, "error"); });
    var now = Date.now();
    unavailableSelected.filter(function (kind) {
      return !list.rows.some(function (agent) { return agent.kind === kind; });
    }).forEach(function (kind) {
      var pending = pendingInventorySelected.indexOf(kind) >= 0;
      addConcern(kind + (pending ? ": Checking agent…" : " unavailable"), pending ? "warning" : "error");
    });
    list.rows.filter(function (agent) { return visibleSelected.has(agent.kind); }).forEach(function (agent) {
      if (agent.status === "startup-pending") addConcern(agent.label + ": Checking agent…", "warning");
      else if (discoveryPending(agent)) addConcern(agent.label + ": Loading models…", "warning");
      else if (!agent.eligible) addConcern(agent.label + " unavailable" +
        (agent.reason ? ": " + String(agent.reason).replace(/\s+/g, " ") : ""), "error");
      var expiresAt = agent.credentialExpiry && agent.credentialExpiry.expiresAt;
      if (expiresAt) {
        var remaining = Date.parse(expiresAt) - now;
        if (remaining <= 0) addConcern(agent.label + " auth expired", "error");
        else if (remaining <= 30 * 60000) addConcern(agent.label + " auth expires soon", "warning");
      }
      var current = currentConfig(state, agent);
      if (agent.eligible && !discoveryPending(agent) && !state.loadingModels.has(agent.kind) &&
          !state.loadingCouncil && !checkingInventory) {
        var primary = current || {}, offered = primary.modelId && agent.modelOptions.find(function (model) { return model.id === primary.modelId; });
        if (!primary.modelId) {
          var missing = agent.kind === "opencode" && !primary.providerId ? "a provider, model, and reasoning effort" :
            primary.effortId ? "a model" : "a model and reasoning effort";
          addConcern(agent.label + ": Choose " + missing + ".", "warning");
        } else if (!offered) {
          if (!savedOpenCodeProviderToCheck(agent, primary))
            addConcern(agent.label + ": Selected model is unavailable; choose another model.", "warning");
        }
        else if (!primary.effortId) addConcern(agent.label + ": Choose a reasoning effort.", "warning");
        else if (!offered.effortOptions.some(function (effort) { return effort.id === primary.effortId; }))
          addConcern(agent.label + ": Selected reasoning effort is unavailable; choose another effort.", "warning");
      }
      (current && current.alternatives || []).forEach(function (choice, index) {
        if (!choice.modelId || !choice.effortId)
          addConcern(agent.label + " choice " + (index + 2) + " is incomplete. Select a model and reasoning effort, or remove this choice.", "warning");
      });
      if (current && [current].concat(current.alternatives || []).some(function (choice) {
        return folderChoiceRequired(state, JSON.stringify([agent.kind, choice.modelId, choice.effortId]));
      })) {
        addConcern(agent.label + ": Confirm the workspace for a restored choice before Send.", "warning");
      }
      if (state.projectRoleRoot === state.projectRoot && Array.isArray(state.projectRoleSeats) && current)
        [current].concat(current.alternatives || []).forEach(function (choice) {
          if (!choice.modelId || !choice.effortId) return;
          var roles = AUTHOR_ROLES.filter(function (role) {
            if (state.councilPreferences && (mainOwnsRole(state, role) || state.councilPreferences.parallelAgents[role] === 0 ||
                !roleMemberSelected(state, role, roleMemberForChoice(state, agent.kind, choice)))) return false;
            return state.projectRoleSeats.some(function (seat) { return seat.role === role && seat.kind === agent.kind &&
              seat.modelId === choice.modelId && seat.effortId === choice.effortId; });
          });
          if (!roles.length) return;
          var writeState = authorWriteState(state, agent, choice);
          var names = roles.map(function (role) { return COUNCIL_ROLES.find(function (entry) { return entry[0] === role; })[1]; }).join(" / ");
          if (writeState !== "selected") addConcern(names + ": " + agent.label + " / " + choice.modelId + " / " + choice.effortId +
            (writeState === "unavailable" ? " cannot use the selected write mode." : " has write access switched off for this turn."), "warning");
        });
    });
    var uncertainRevocation = "Automatic approval could not be confirmed off. Revoke this turn's ACP access, then check and uncheck the switch again before the next Send.";
    var disablingCurrentApproval = state.autoApproval.disabling != null && state.autoApproval.disabling === state.autoApproval.epoch;
    var initialApprovalReadUnavailable = state.autoApproval.readUnconfirmed && state.autoApproval.revision == null && !state.autoApproval.touched;
    if (state.autoApproval.revocationUnconfirmed && !disablingCurrentApproval && !initialApprovalReadUnavailable) addConcern(uncertainRevocation, "error");
    if (state.noteTone === "error" && !(state.autoApproval.revocationUnconfirmed &&
        (state.note || "").startsWith("Could not confirm automatic approval is off"))) addConcern(state.note || "Council action failed", "error");
    if (state.councilLoadWarnings && state.councilLoadWarnings.length)
      addConcern("Project load skipped " + state.councilLoadWarnings.length + " choice(s)", "warning");
    if (!concerns.length && state.selected.size && !councilReady && !checkingInventory && !state.loadingCouncil)
      addConcern("Selected choices need attention. Expand to review them.", "warning");
    concerns.sort(function (a, b) { return Number(b.severity === "error") - Number(a.severity === "error"); });
    var noRequestedRoles = state.councilPreferences && COUNCIL_ROLES.every(function (role) {
      return state.councilPreferences.parallelAgents[role[0]] === 0;
    });
    var statusText = state.projectContextPending && state.selected.size ? "Waiting for project details" : concerns.length ? ((pendingSelected.length || pendingInventorySelected.length) && concerns.every(function (issue) { return issue.severity !== "error"; }) ? (pendingSelected.length ? "Loading models…" : "Checking agents…") : "Needs attention") : disablingCurrentApproval ? "Turning off automatic approval…" : initialApprovalReadUnavailable ? "Checking automatic approval…" : (state.loadingCouncil ? "Loading project choices…" :
      checkingInventory && !councilReady ? "Checking agents…" : noRequestedRoles ? "No roles selected" : councilReady ? "Ready for next Send" : "Select agents");
    let classicSummaryTitle = null, classicSummaryPills = null;
    if (layout === "classic") {
      classicSummaryTitle = el("span");
      classicSummaryTitle.setAttribute("data-acp-picker-summary-title", "");
      classicSummaryPills = el("span");
      classicSummaryPills.setAttribute("data-acp-picker-summary-pills", "");
      summary.append(classicSummaryTitle, classicSummaryPills);
    }
    function pickerSummaryPart(kind, text, badgeKind) {
      var part = el("span", text);
      part.setAttribute("data-acp-picker-summary-part", kind);
      if (badgeKind) part.setAttribute("data-acp-picker-summary-badge", badgeKind);
      var container = kind === "identity" ? classicSummaryTitle : classicSummaryPills;
      (container || summary).appendChild(part);
      return part;
    }
    function pickerSummarySpace() {
      if (typeof document !== "undefined" && typeof document.createTextNode === "function")
        (classicSummaryPills || summary).appendChild(document.createTextNode(" "));
    }
    var hasLeadingBadge = false;
    pickerSummaryPart("identity", "ACP Agents");
    if (details.open && state.autoApproval.enabled === true) {
      pickerSummarySpace();
      pickerSummaryPart("source", "Auto-approve selected", "auto-approve");
      hasLeadingBadge = true;
    }
    if (state.autopilot.enabled === true) {
      pickerSummarySpace();
      pickerSummaryPart("source", "Autopilot on", "autopilot");
      hasLeadingBadge = true;
    }
    if (source !== "Custom council") pickerSummaryPart("source",
      (classicSummaryPills ? "" : hasLeadingBadge ? " " : " · ") + source,
      classicSummaryPills ? "source" : null);
    pickerSummarySpace();
    var statusPart = pickerSummaryPart("status", statusText, "status");
    if (statusText === "Ready for next Send") statusPart.setAttribute("data-acp-picker-summary-ready", "");
    var summarySeverity = inventoryError || list.unavailable || state.noteTone === "error" ||
      failedSelected.length || concerns.some(function (issue) { return issue.severity === "error"; }) ? "error" :
      concerns.length || checkingInventory && !councilReady || state.loadingCouncil ? "warning" : councilReady && !noRequestedRoles ? "success" : "neutral";
    summary.setAttribute("data-acp-severity", summarySeverity);
    if (summarySeverity === "success" && list.host && typeof list.host.recordCouncilStartupReady === "function")
      list.host.recordCouncilStartupReady({ kinds: Array.from(state.selected) });
    // The council picker can be opened in a Workbench tab for the same chat.
    // A Home composer draft has no thread yet, so the Workbench entry is absent
    // until the first Send creates a chat.
    var councilWorkbench = globalThis.__codexLinuxAcpWorkbenchV1;
    var workbenchAction = null;
    var classicSwitchBtn = layout === "classic" ? createClassicSwitchButton(node, false) : null;
    var classicSummaryActions = null;
    var classicHeader = layout === "classic";
    var classicTasksButton = classicHeader ? createDraftTasksButton(key) : null;
    var classicCollapse = classicHeader ? el("button", "Collapse") : null;
    if (classicCollapse) {
      classicCollapse.type = "button";
      classicCollapse.setAttribute("data-acp-classic-collapse", "");
      classicCollapse.setAttribute("data-acp-focus", "collapse-acp");
      classicCollapse.setAttribute("aria-label", "Collapse ACP council");
      classicCollapse.setAttribute("aria-expanded", "true");
    }
    if (classicHeader) {
      classicSummaryActions = el("div");
      classicSummaryActions.setAttribute("data-acp-classic-action-bar", "true");
    }
    if (!workbenchCopy && councilWorkbench && typeof councilWorkbench.action === "function") {
      var draftWorkbench = key === NEW_CHAT_DRAFT_KEY;
      var workbenchId = draftWorkbench ? getDraftWorkbenchId() : key;
      workbenchAction = councilWorkbench.action("council", workbenchId, function (confirmation) {
        if (!node.isConnected || !state.nodes.has(node) ||
            confirmation.threadId !== workbenchId || confirmation.surface !== "council" ||
            (draftWorkbench && getDraftWorkbenchId() !== workbenchId) ||
            state.openByNode?.get(node) !== true) return;
        recordDisclosureOpen(state, node, false);
        render(key, node, true);
      }, draftWorkbench);
    }
    classicHeaderSync.fn = (function (node, details, summary, workbenchAction, announcer, classicSwitchBtn, classicSummaryActions, classicCollapse, layout) {
      return function (isOpen) {
        if (layout !== "classic" || !classicSummaryActions) return;
        if (isOpen) {
          if (classicSummaryTitle.parentNode !== classicSummaryActions) {
            classicSummaryActions.insertBefore(classicSummaryTitle, classicSummaryActions.firstChild);
            summary.setAttribute("aria-label", classicSummaryTitle.textContent);
          }
          if (classicSwitchBtn && classicSwitchBtn.parentNode !== classicSummaryActions) {
            classicSummaryActions.appendChild(classicSwitchBtn);
          }
          if (classicTasksButton && classicTasksButton.parentNode !== classicSummaryActions)
            classicSummaryActions.appendChild(classicTasksButton);
          if (workbenchAction) {
            workbenchAction.style.marginLeft = "";
            workbenchAction.style.display = "";
            workbenchAction.style.flexDirection = "";
            workbenchAction.style.justifyContent = "";
            workbenchAction.style.flex = "none";
            workbenchAction.style.width = "";
            if (workbenchAction.parentNode !== classicSummaryActions) {
              classicSummaryActions.appendChild(workbenchAction);
            }
          }
          if (classicCollapse && classicCollapse.parentNode !== classicSummaryActions) {
            classicSummaryActions.appendChild(classicCollapse);
          }
          if (details.parentNode === node && classicSummaryActions.parentNode !== node) {
            node.insertBefore(classicSummaryActions, details);
          }
        } else {
          if (classicSummaryTitle.parentNode !== summary) {
            summary.insertBefore(classicSummaryTitle, classicSummaryPills);
            summary.removeAttribute("aria-label");
          }
          if (classicSummaryActions.parentNode === summary || classicSummaryActions.parentNode === node) {
            classicSummaryActions.parentNode.removeChild(classicSummaryActions);
          }
          if (classicSwitchBtn && classicSwitchBtn.parentNode === classicSummaryActions) {
            classicSummaryActions.removeChild(classicSwitchBtn);
          }
          if (classicCollapse && classicCollapse.parentNode === classicSummaryActions) {
            classicSummaryActions.removeChild(classicCollapse);
          }
          if (workbenchAction) {
            workbenchAction.style.display = "flex";
            workbenchAction.style.flexDirection = "row-reverse";
            workbenchAction.style.justifyContent = "flex-start";
            workbenchAction.style.marginLeft = "0";
            workbenchAction.style.flex = "none";
            workbenchAction.style.width = "auto";
            if (workbenchAction.querySelector) {
              var wbBtn = workbenchAction.querySelector("button");
              var wbStatus = workbenchAction.querySelector("[data-acp-workbench-status]");
              if (wbStatus) wbStatus.style.display = wbStatus.textContent && wbStatus.textContent.trim() ? "inline" : "none";
              if (wbBtn) wbBtn.style.flex = "none";
            }
            if (details.parentNode === node) {
              if (announcer && announcer.parentNode === node) {
                if (workbenchAction.nextSibling !== announcer) node.insertBefore(workbenchAction, announcer);
              } else if (workbenchAction.parentNode !== node) {
                node.appendChild(workbenchAction);
              }
            }
          }
        }
      };
    })(node, details, summary, workbenchAction, announcer, classicSwitchBtn, classicSummaryActions, classicCollapse, layout);
    if (layout === "classic") {
      classicHeaderSync.fn(details.open);
    } else if (workbenchAction) {
      workbenchAction.style.display = "flex";
      workbenchAction.style.flexDirection = "row-reverse";
      workbenchAction.style.justifyContent = "flex-start";
      workbenchAction.style.marginLeft = "0";
      workbenchAction.style.flex = "none";
      workbenchAction.style.width = "auto";
      if (workbenchAction.querySelector) {
        var wbBtn = workbenchAction.querySelector("button");
        var wbStatus = workbenchAction.querySelector("[data-acp-workbench-status]");
        if (wbStatus) wbStatus.style.display = wbStatus.textContent && wbStatus.textContent.trim() ? "inline" : "none";
        if (wbBtn) wbBtn.style.flex = "none";
      }
    }
    var preview = el("div"); preview.setAttribute("data-acp-access-preview", "");
    var previewRoles = state.turnPolicy && state.councilPreferences ? COUNCIL_ROLES.map(function (role, index) {
      var enabled = state.councilPreferences.parallelAgents[role[0]] > 0;
      var members = state.councilPreferences.selectedMembers && state.councilPreferences.selectedMembers[role[0]] || [];
      var exactTuples = exactSelectedTuples(state);
      var selectedMembers = exactTuples ? liveRoleMembers(state, role[0], exactTuples).length : members.filter(function (member) {
        if (!state.selected.has(member.kind)) return false;
        var config = state.configs.get(member.kind);
        return config && [config].concat(config.alternatives || []).some(function (choice) {
          return choice.modelId === member.modelId && choice.effortId === member.effortId;
        });
      }).length;
      var value = mainOwnsRole(state, role[0]) ? "Main" : enabled ? selectedMembers : "off";
      return { role: role[0], name: role[1], value: value, color: index };
    }) : [];
    var nextText = !state.selected.size && !hasMainRoles(state) ? "no agents" : state.projectContextPending ? "waiting for project metadata" : state.presetSettingsPromise ? "checking role settings" :
      state.presetSettingsError ? "blocked — " + state.presetSettingsError :
      previewRoles.length ? previewRoles.map(function (role) { return role.name + " " + role.value; }).join(" · ") +
        (state.councilPreferences.newPlanningTask ? " · Prefer new planning task" : "") :
      state.selected.size + " agent(s) · unassigned";
    var draftWrites = state.nativeWrites ? state.nativeWrites.size : 0;
    function previewPart(output, part, value) {
      var span = el("span", value); span.setAttribute("data-acp-preview-part", part); output.appendChild(span); return span;
    }
    var nextGroup = el("fieldset"); nextGroup.setAttribute("data-acp-access-group", "next-send");
    var nextLegend = el("legend", "Next Send");
    nextLegend.appendChild(createHelpButton("ACP council selection", councilReady ?
      "Use the main composer Send button to grant this council for one turn. Codex chooses whom to call; selecting alone sends nothing." :
      "Select eligible agents, then choose each model and reasoning effort. The main composer Send button finalizes this turn; checking a box sends nothing.",
      "selection-help", "How ACP council selection works"));
    nextGroup.appendChild(nextLegend);
    var setupNotice = projectCouncilNotice(state);
    if (setupNotice) nextGroup.appendChild(setupNotice);
    var nextSummary = nextGroup;
    if (layout === "classic") {
      nextSummary = el("div");
      nextSummary.setAttribute("data-acp-classic-next-summary", "");
      nextGroup.appendChild(nextSummary);
    }
    if (typeof key === "string") {
      var scopeBar = el("div");
      scopeBar.setAttribute("data-acp-draft-scope-bar", "");
      var scopeControls = el("div");
      scopeControls.setAttribute("data-acp-council-scope-controls", "");
      scopeControls.setAttribute("role", "group");
      scopeControls.setAttribute("aria-label", "Council draft scope");
      scopeControls.appendChild(el("strong", "Use this council for"));
      var scopeMode = state.councilSelectionScope === "turn" ? "turn" : "task";
      [["task", "Save for this chat"], ["turn", "Only this prompt"]].forEach(function (entry) {
        var choice = el("button", entry[1]);
        choice.type = "button";
        choice.disabled = state.submitting === true || state.projectContextPending === true;
        choice.setAttribute("data-acp-draft-scope", entry[0]);
        choice.setAttribute("data-acp-focus", "selection-scope-" + entry[0]);
        choice.setAttribute("aria-pressed", String(entry[0] === scopeMode));
        choice.addEventListener("click", function () {
          // A restored "turn" label without a draft is a legacy state, not an
          // active one-prompt choice. Let the pressed control arm the draft.
          if (entry[0] === scopeMode && !(scopeMode === "turn" && !onePromptDraft(state))) return;
          state.taskCouncilDraft = entry[0] === "turn"
            ? { projectRoot: state.projectRoot, selection: copyCouncilDraft(state) } : null;
          state.taskCouncilPreferences = null;
          state.councilSelectionScope = entry[0];
          render(key, null, true); signal();
        });
        scopeControls.appendChild(choice);
      });
      scopeBar.appendChild(scopeControls);
      var scopeHint = el("small", scopeMode === "turn"
        ? "Use this council for the next accepted Send, then restore the saved draft. Live sessions it starts stay available for follow-up in this chat."
        : "Save these model, role, and access choices for later sends in this chat.");
      scopeHint.setAttribute("data-acp-council-scope-hint", "");
      scopeBar.appendChild(scopeHint);
      nextSummary.appendChild(scopeBar);
    }
    if (source === "Custom council") {
      var councilSource = el("p", source);
      councilSource.setAttribute("data-acp-expanded-council-source", "");
      nextSummary.appendChild(councilSource);
    }
    if (previewRoles.length) {
      var roleSelector = el("div"); roleSelector.setAttribute("data-acp-next-role-list", "");
      roleSelector.setAttribute("role", "group"); roleSelector.setAttribute("aria-label", "Roles for next Send");
      previewRoles.forEach(function (part) {
        var policy = state.turnPolicy.roles[part.role];
        var roleLabel = el("label"), toggle = el("input"); toggle.type = "checkbox";
        roleLabel.setAttribute("data-acp-preview-role", part.role);
        roleLabel.setAttribute("data-acp-preview-role-color", String(part.color));
        roleLabel.setAttribute("data-selected", String(state.councilPreferences.parallelAgents[part.role] > 0));
        toggle.setAttribute("aria-label", "Use " + part.name + " role");
        toggle.setAttribute("data-acp-focus", "role-" + part.role);
        toggle.checked = state.councilPreferences.parallelAgents[part.role] > 0;
        toggle.disabled = state.submitting === true || !policy;
        toggle.addEventListener("change", function () {
          var wasEnabled = state.councilPreferences.parallelAgents[part.role] > 0;
          if (!toggle.checked) setMainRole(state, part.role, false);
          var previous = state.roleParallelCounts && state.roleParallelCounts[part.role];
          setRoleParallelCount(state, part.role, toggle.checked ? Math.min(previous || policy.parallelAgents, policy.parallelAgents) : 0);
          if (toggle.checked && !wasEnabled) {
            state.roleRosterOpen = true;
            (state.expandedRoles || (state.expandedRoles = new Map())).set(part.role, true);
          }
          if (!toggle.checked && state.expandedRoles) state.expandedRoles.delete(part.role);
          render(key, null, true); signal();
        });
        roleLabel.appendChild(toggle);
        var roleName = el("span", part.name); roleName.setAttribute("data-acp-preview-role-name", ""); roleLabel.appendChild(roleName);
        if (part.value !== "off") {
          var roleCount = el("span", String(part.value));
          roleCount.setAttribute("data-acp-preview-role-state", "");
          roleCount.setAttribute("data-acp-role-badge-kind", part.value === "Main" ? "main" : "count");
          roleLabel.appendChild(roleCount);
        }
        roleSelector.appendChild(roleLabel);
      });
    }
    else if (!previewRoles.length && !state.projectRoot && !state.projectContextPending) {
      var disabledRoles = el("div"); disabledRoles.setAttribute("data-acp-next-role-list", "");
      disabledRoles.setAttribute("data-acp-projectless-roles", "");
      disabledRoles.setAttribute("role", "group"); disabledRoles.setAttribute("aria-label", "Roles for next Send (unavailable without a project)");
      COUNCIL_ROLES.forEach(function (role, index) {
        var roleLabel = el("label"), toggle = el("input"); toggle.type = "checkbox";
        roleLabel.setAttribute("data-acp-preview-role", role[0]);
        roleLabel.setAttribute("data-acp-preview-role-color", String(index));
        roleLabel.setAttribute("data-selected", "false");
        toggle.setAttribute("aria-label", "Use " + role[1] + " role (unavailable without a project)");
        toggle.setAttribute("data-acp-focus", "role-" + role[0]);
        toggle.checked = false;
        toggle.disabled = true;
        roleLabel.appendChild(toggle);
        roleLabel.appendChild(el("span", role[1]));
        disabledRoles.appendChild(roleLabel);
      });
      nextGroup.appendChild(disabledRoles);
    }
    var turnStatus = el("output"); turnStatus.setAttribute("aria-label", "Next Send");
    var nextSelectionState = state.selected.size || hasMainRoles(state) ? "selected" : "inactive";
    var nextSelection = previewPart(turnStatus, "selection", nextText);
    nextSelection.setAttribute("data-acp-selection-state", nextSelectionState);
    var nextDetails = el("span"); nextDetails.setAttribute("data-acp-turn-details", "");
    var hasNextDetails = false;
    if (previewRoles.length) {
      nextSelection.replaceChildren();
      var roleText = previewRoles.map(function (part) { return part.name + " " + part.value; }).join(" · ");
      var roleDetails = nextText.indexOf(roleText) === 0 ? nextText.slice(roleText.length).replace(/^\s*·\s*/, "") : nextText;
      if (roleDetails) {
        var nextRoleSelection = previewPart(nextDetails, "selection", roleDetails);
        nextRoleSelection.setAttribute("data-acp-selection-state", nextSelectionState);
        hasNextDetails = true;
      }
    }
    if (state.selected.size || hasMainRoles(state)) {
      var nextSeparator = "";
      previewPart(nextDetails, "writes", (hasNextDetails ? nextSeparator : "") + "Write choices " + draftWrites).setAttribute("data-acp-write-enabled", String(draftWrites > 0));
      var draftTrustedHosts = selectedTrustedHosts(state);
      if (draftTrustedHosts.invalid.length) {
        previewPart(nextDetails, "trusted-host", nextSeparator + "Trusted host choice needs attention");
      } else if (draftTrustedHosts.selected.length) {
        previewPart(nextDetails, "trusted-host", nextSeparator + "Trusted full host " + draftTrustedHosts.selected.length + " model(s)");
      }
      previewPart(nextDetails, "draft", nextSeparator + "Draft, not granted");
      hasNextDetails = true;
    }
    if (hasNextDetails) turnStatus.appendChild(nextDetails);
    turnStatus.setAttribute("data-acp-turn-status", ""); turnStatus.setAttribute("aria-live", "polite");
    nextSummary.appendChild(turnStatus);
    var roleDetailList = el("div"); roleDetailList.setAttribute("data-acp-role-detail-list", "");
    preview.appendChild(nextGroup);
    var granted = state.grantedAccess;
    // The panel is drawn from the whole grant status, so the status the DOM
    // shows is the one a later poll is compared against. A failed check shows
    // the error rather than a confirmed status, so nothing is recorded then.
    state.grantedAccessSignature = state.grantStatusError ? null : grantStatusSignature(granted);
    var retainedSessions = granted?.state === "none" && Array.isArray(granted?.retainedSessions)
      ? granted.retainedSessions : [];
    var initialAccessTimeout = !granted && state.grantStatusError === "Current access check timed out";
    var accessState = state.grantStatusError && !initialAccessTimeout ? "error"
      : !granted ? (state.grantStatusPending || initialAccessTimeout ? "checking" : "unconfirmed")
      : (granted.state === "none" && retainedSessions.length ? "retained" : granted.state);
    var accessGroup = el("fieldset"); accessGroup.setAttribute("data-acp-access-group", "current-access");
    var accessLegend = el("legend", "Current access");
    accessLegend.appendChild(createHelpButton("Current access",
      "Shows the host's latest confirmed ACP grant for this turn. Changes in Next Send do not take effect until you Send; Revoke ends this turn's ACP grant without cancelling running child tasks.",
      "current-access-help"));
    accessGroup.appendChild(accessLegend);
    var accessStatus = el("output"); accessStatus.setAttribute("aria-label", "Current access");
    accessStatus.setAttribute("data-acp-access-state", accessState);
    if (accessState === "active") {
      previewPart(accessStatus, "access", granted.agents.length + (granted.agents.length === 1 ? " choice" : " choices"));
      var grantedWrites = granted.agents.filter(function (agent) { return agent.targetMode === "isolated-worktree" || agent.targetMode === "current-branch"; }).length;
      previewPart(accessStatus, "writes", grantedWrites + " write-enabled").setAttribute("data-acp-write-enabled", String(grantedWrites > 0));
      var hasDiagnosticsSelection = Array.isArray(granted.diagnostics);
      var currentDiagnostics = previewPart(accessStatus, "host-diagnostics-current", hasDiagnosticsSelection ?
        granted.diagnostics.length + " diagnostics selected" : "diagnostics not confirmed");
      currentDiagnostics.setAttribute("data-acp-diagnostics-selected", String(hasDiagnosticsSelection && granted.diagnostics.length > 0));
      currentDiagnostics.title = "This is the owner selection. Child-specific revocation or other checks may restrict access.";
      currentDiagnostics.setAttribute("aria-label", Array.isArray(granted.diagnostics) ?
        "Host diagnostics selected: " + (HOST_DIAGNOSTICS.filter(function (item) { return granted.diagnostics.includes(item[0]); })
          .map(function (item) { return item[1]; }).join(", ") || "none") + ". Child-specific revocation may restrict access." :
        "Current host diagnostics selection is not confirmed.");
      if (Array.isArray(granted.trustedHosts) && granted.trustedHosts.length) {
        var currentTrustedHosts = previewPart(accessStatus, "trusted-host", "Trusted full host " + granted.trustedHosts.length + (granted.trustedHosts.length === 1 ? " model" : " models"));
        currentTrustedHosts.title = granted.trustedHosts.map(function (item) { return item.agentKind + " / " + item.modelId + " / " + item.effortId + " · " + item.launchState; }).join("; ");
      } else if (granted.trustedHost) {
        var currentTrustedHost = previewPart(accessStatus, "trusted-host",
          "Trusted full host " + granted.trustedHost.launchState + " (" + granted.trustedHost.routeId + ")");
        currentTrustedHost.title = granted.trustedHost.launchReason +
          ". Retained runtime SHA-256: " + granted.trustedHost.runtimeDigest;
        currentTrustedHost.setAttribute("data-acp-trusted-host-current", granted.trustedHost.routeId);
      }
      previewPart(accessStatus, "turn", "Turn " + granted.turnId).setAttribute("data-acp-advanced-view", "");
    } else previewPart(accessStatus, "access", initialAccessTimeout ? "Host check timed out; retrying…" :
      state.grantStatusError ? "not confirmed · " + state.grantStatusError :
      accessState === "checking" ? "checking host" :
      accessState === "retained" ? "no current turn grant · " + retainedSessions.length +
        (retainedSessions.length === 1 ? " retained resumed session" : " retained resumed sessions") :
      accessState === "none" ? "no agents granted" : "not checked in this panel");
    accessStatus.setAttribute("data-acp-current-access", "");
    if (state.grantStatusError && !initialAccessTimeout) accessStatus.setAttribute("data-acp-severity", "error");
    if (granted) accessStatus.title = grantAccessTitle(granted);
    accessGroup.appendChild(accessStatus);
    var showRetained = accessState === "retained" && retainedSessions.length > 0;
    var accessNote = el("small", showRetained
      ? "No current turn grant. Retained session access below comes from your explicit Resume and applies only to that exact session; Next Send still creates a new current grant."
      : "Shows the host's current turn access. Changes in Next Send apply only when you send.");
    accessNote.setAttribute("data-acp-current-access-note", "");
    accessGroup.appendChild(accessNote);
    if (showRetained) {
      var retainedAccessGroup = el("section");
      retainedAccessGroup.setAttribute("data-acp-retained-access", "");
      retainedAccessGroup.setAttribute("aria-label", "Retained session access");
      var retainedHeading = el("strong", "Retained session access");
      retainedAccessGroup.appendChild(retainedHeading);
      var retainedNote = el("small", "This is the host-retained original route for the exact session you resumed. It is not a draft or a current turn grant.");
      retainedAccessGroup.appendChild(retainedNote);
      var retainedList = el("ul");
      retainedList.setAttribute("data-acp-retained-access-list", "");
      retainedSessions.forEach(function (entry) {
        var line = el("li", (entry.agentKind || "agent") + " · " + (entry.modelId || "default") +
          (entry.effortId ? " / " + entry.effortId : "") + " · " + (entry.targetMode || "read-only") +
          " · trusted full host · route " + entry.routeId +
          (entry.projectRoot ? " · " + entry.projectRoot : "") +
          (entry.workspace && entry.workspace.path ? " · " + entry.workspace.path : ""));
        line.setAttribute("data-acp-retained-access-entry", entry.childId || "");
        retainedList.appendChild(line);
      });
      retainedAccessGroup.appendChild(retainedList);
      accessGroup.appendChild(retainedAccessGroup);
    }
    var retainedForkCount = Number.isSafeInteger(granted?.retainedForkCount) ? granted.retainedForkCount : 0;
    if (retainedForkCount > 0) {
      var retainedGroup = el("section");
      retainedGroup.setAttribute("aria-label", "Earlier sessions with retained ACP access");
      retainedGroup.appendChild(el("strong", retainedForkCount + (retainedForkCount === 1
        ? " earlier session available for follow-up" : " earlier sessions available for follow-up")));
      var retainedList = el("ul");
      (granted.retainedForks || []).forEach(function (entry) {
        var agent = list.rows.find(function (row) { return row.kind === entry.kind; });
        retainedList.appendChild(el("li", (agent?.label || entry.kind) + " · " + entry.modelId + " / " +
          entry.effortId + " · " + entry.targetMode + " · " +
          (entry.accessMode === "trusted-full-host" ? "trusted full host" : "sandboxed")));
      });
      retainedGroup.appendChild(retainedList);
      accessGroup.appendChild(retainedGroup);
    }
    if (accessState === "active" && Array.isArray(granted.agents) && granted.agents.length > 0) {
      var trustedGrantedCount = granted.agents.filter(function (item) { return item.accessMode === "trusted-full-host"; }).length;
      var accessBadges = [];
      if (trustedGrantedCount > 0) {
        var grantedWarning = el("span", "⚠ " + trustedGrantedCount + " trusted full host");
        grantedWarning.setAttribute("data-acp-disclosure-warning", "");
        grantedWarning.setAttribute("data-acp-severity", "warning");
        accessBadges.push(grantedWarning);
      }
      var grantedDetails = createCollapsibleSection({
        sectionAttr: "data-acp-current-access-details",
        headerAttr: "data-acp-current-access-details-header",
        title: "Granted entries",
        countText: granted.agents.length + (granted.agents.length === 1 ? " entry" : " entries"),
        countState: granted.agents.length ? "active" : "inactive",
        badges: accessBadges,
        help: {
          text: "Lists each model tuple and access permission confirmed in the active turn grant. Expanding does not modify any grant.",
          focusId: "current-access-entries-help"
        },
        toggleAttr: "data-acp-current-access-toggle",
        toggleFocusId: "current-access-details-toggle",
        toggleLabel: "granted entries",
        expanded: state.currentAccessDetailsOpen === true,
        onToggle: function (nextOpen) { state.currentAccessDetailsOpen = nextOpen; render(key, null, true); }
      });
      // The badges are in the disclosure summary now, so the array must not
      // keep those nodes referenced for the rest of the render.
      accessBadges.length = 0;
      var grantedList = el("ul");
      grantedList.setAttribute("data-acp-current-access-list", "");
      var targetLabels = { "read-only": "Read-only", "isolated-worktree": "Isolated worktree", "current-branch": "Current checkout" };
      granted.agents.forEach(function (item) {
        var entry = el("li");
        var targetMode = item.targetMode || "read-only";
        var trusted = item.accessMode === "trusted-full-host";
        var identity = el("span");
        identity.setAttribute("data-acp-granted-identity", "");
        var agent = el("span", item.kind);
        agent.setAttribute("data-acp-granted-attribute", "agent");
        var model = el("span", (item.modelId || "default") + (item.effortId ? " / " + item.effortId : ""));
        model.setAttribute("data-acp-granted-attribute", "model");
        identity.appendChild(agent);
        identity.appendChild(model);
        var target = el("span", Object.hasOwn(targetLabels, targetMode) ? targetLabels[targetMode] : targetMode);
        target.setAttribute("data-acp-granted-attribute", "target");
        var mode = el("span", trusted ? "Trusted full host" : "Sandboxed");
        mode.setAttribute("data-acp-granted-attribute", "mode");
        if (trusted) mode.setAttribute("data-acp-granted-trusted", "");
        if (item.toolNetwork === "disabled") mode.appendChild(el("small", "Network disabled"));
        entry.appendChild(identity);
        entry.appendChild(target);
        entry.appendChild(mode);
        grantedList.appendChild(entry);
      });
      grantedDetails.body.appendChild(grantedList);
      grantedDetails.section.setAttribute("data-acp-advanced-view", "");
      accessGroup.appendChild(grantedDetails.section);
    }
    if ((state.grant && !state.grant.revoked) || (retainedForkCount > 0 && granted?.turnId)) {
      var revoke = el("button", retainedForkCount > 0 ? "Revoke current and retained ACP access" : "Revoke this turn's ACP access");
      revoke.type = "button";
      revoke.setAttribute("data-acp-preset-action", "revoke");
      revoke.setAttribute("data-acp-focus", "revoke");
      revoke.addEventListener("click", function () {
        var host = bridge();
        // Prefer the current turn: revoking it also clears retained forks on
        // that thread. Only fall back to the retained turn when there is no
        // current grant.
        var priorGrant = state.grant;
        var grant = priorGrant && priorGrant.revoked !== true ? priorGrant :
          (retainedForkCount > 0 && granted?.turnId
            ? { threadId: granted.threadId, turnId: granted.turnId } : null);
        if (!grant) return;
        if (!host || typeof host.revokeGrant !== "function") { state.note = "Revocation is unavailable; the host bridge has no route."; state.noteTone = "error"; render(key); return; }
        revoke.disabled = true;
        host.revokeGrant({ conversationId: grant.threadId, threadId: grant.threadId, turnId: grant.turnId }).then(function (result) {
          // A response for an old turn must not overwrite a newer panel state.
          if (state.grant && state.grant !== priorGrant && state.grant.turnId !== grant.turnId) return;
          if (result && result.revoked === true) {
            if (state.grant && state.grant.turnId === grant.turnId) state.grant.revoked = true;
            state.trustedHostChoices.clear();
            state.trustedHostEpoch += 1;
            state.grantStatusSeq = (state.grantStatusSeq || 0) + 1;
            state.grantStatusPending = false; state.grantStatusError = null; state.grantStatusAt = Date.now();
            state.grantedAccess = { threadId: grant.threadId, turnId: grant.turnId,
              state: "none", agents: [], trustedHost: null, retainedForkCount: 0, retainedForks: [],
              observedAt: new Date().toISOString() };
            resetCouncil(state, key, "ACP access revoked for this turn and council selection reset. Running child work is not cancelled. Saved presets remain available.");
          } else {
            revoke.disabled = false;
            state.note = "Revocation not confirmed: " + (result && result.error ? result.error : "unknown error");
            state.noteTone = "error";
            // A newer turn may have replaced the one shown in this panel.
            // Re-read the host's current access instead of claiming success.
            refreshGrantStatus(key, true);
            render(key);
          }
        }, function (error) { revoke.disabled = false; state.note = "Revocation failed: " + (error && error.message ? error.message : "unknown error"); state.noteTone = "error"; render(key); });
      });
      var revokeActions = el("div"); revokeActions.setAttribute("data-acp-revoke-actions", "");
      revokeActions.appendChild(revoke); accessGroup.appendChild(revokeActions);
    }
    preview.appendChild(accessGroup);
    var diffGroup = renderGrantDiff(state, key);
    if (diffGroup) {
      diffGroup.setAttribute("data-acp-advanced-view", "");
      preview.appendChild(diffGroup);
    }
    details.appendChild(preview);
    function renderTrustedHostChoice(tuple, choice) {
      var trustedHostBox = el("fieldset");
      trustedHostBox.setAttribute("data-acp-trusted-host", "");
      trustedHostBox.setAttribute("data-acp-trusted-host-model", tuple.key);
      var trustedHostLegend = el("legend", "Access mode for next Send · ");
      var legendModel = el("span", tuple.modelId);
      if (tuple.modelColor !== undefined) legendModel.setAttribute("data-acp-model-color", String(tuple.modelColor));
      var legendEffort = el("span", tuple.effortId);
      legendEffort.setAttribute("data-acp-access-legend-effort", "");
      trustedHostLegend.append(legendModel, document.createTextNode(" / "), legendEffort);
      trustedHostLegend.appendChild(createHelpButton("process access mode",
        "Sandboxed keeps the agent process inside the workspace boundaries below. Trusted full host runs with your desktop account permissions outside the sandbox.",
        "trusted-host-help-" + tuple.key));
      trustedHostBox.appendChild(trustedHostLegend);
      // Name the execution mode in one line. A sandboxed run and a trusted
      // full host run must never look alike, whatever else is selected.
      var modeBadge = el("strong", "Agent process runs inside the sandbox");
      modeBadge.setAttribute("data-acp-execution-mode-badge", "");
      // The workspace setting and process access are separate dimensions. Name
      // both before the owner picks either, and say that process access can
      // reach past the workspace setting.
      var accessNote = el("small", "Choose how the agent runs; its workspace and write settings are below.");
      accessNote.setAttribute("data-acp-access-model-note", "");
      trustedHostBox.appendChild(accessNote);
      // Say when each mode is the right one, so the owner can compare the two
      // before picking.
      var trustedWhen = el("small", "Choose the sandbox for most tasks. Use trusted full host when the agent needs " +
        "files, processes or network access beyond the sandbox.");
      trustedWhen.setAttribute("data-acp-trusted-host-when", "");
      trustedHostBox.appendChild(trustedWhen);
      if (trustedHostRouteCache.checkingAgents.includes(tuple.agentKind)) {
        trustedHostBox.appendChild(el("small", "Checking this agent’s trusted-host runtime…"));
      } else if (trustedHostRouteCache.error) {
        var trustedHostError = el("small", trustedHostRouteCache.routes.length
          ? "Could not refresh trusted-host routes. Showing the last checked routes; Send rechecks access."
          : "Trusted-host routes unavailable: " + trustedHostRouteCache.error);
        trustedHostError.setAttribute("data-acp-severity", "error");
        trustedHostBox.appendChild(trustedHostError);
      }
      var tupleKey = tuple.tupleKey || tuple.key;
      var matching = trustedHostRouteCache.routes.filter(function (route) {
        return route.agentKind === tuple.agentKind && route.accessModes.includes("trusted-full-host") &&
          (tuple.agentKind !== "deepseek" || (route.routeId === "deepseek-teamwork-trusted-host") === state.deepSeekTeamworkChoices.has(tupleKey));
      });
      var chosenRoute = state.trustedHostChoices.get(tuple.key) || null;
      if (chosenRoute && tuple.agentKind === "deepseek") chosenRoute = state.deepSeekTeamworkChoices.has(tupleKey)
        ? "deepseek-teamwork-trusted-host" : "deepseek-trusted-host";
      var hostTarget = trustedHostTarget(state, tuple.key);
      var name = "codex-acp-trusted-host-" + (++writerTargetSequence);
      state.accessModeDetails = state.accessModeDetails || new Map();
      state.accessModeCardOpen = state.accessModeCardOpen || new Map();
      var sandboxDetailKey = tuple.key + ":sandboxed";
      var trustedDetailKey = tuple.key + ":trusted-full-host";
      var sandboxExpanded = state.accessModeDetails.get(sandboxDetailKey) === true;
      var trustedExpanded = state.accessModeDetails.get(trustedDetailKey) === true;
      var modeCards = el("div"), sandboxCard = el("div"), trustedCard = el("div");
      modeCards.setAttribute("data-acp-mode-cards", "");
      function buildModeCard(card, modeId, modeLabel, selected, expanded, detailKey) {
        var collapsed = !(state.accessModeCardOpen.get(detailKey) ?? selected);
        var content = el("div");
        content.id = pickerDisclosureId("codex-acp-access-content", ++accessDetailSerial);
        content.hidden = collapsed;
        content.setAttribute("data-acp-mode-content", "");
        var header = el("div");
        header.setAttribute("data-acp-mode-card-header", "");
        var radioList = el("div");
        radioList.setAttribute("data-acp-mode-radio-list", "");
        var detailsId = pickerDisclosureId("codex-acp-access-details", ++accessDetailSerial);
        var details = el("div");
        details.id = detailsId;
        details.hidden = !expanded;
        details.setAttribute("data-acp-mode-details", modeId);
        var detailsTitle = el("strong", "Access details");
        detailsTitle.setAttribute("data-acp-mode-details-title", "");
        details.appendChild(detailsTitle);
        var toggle = el("button", expanded ? "Hide details" : "Show details");
        toggle.type = "button";
        toggle.setAttribute("data-acp-mode-toggle", modeId);
        toggle.setAttribute("data-acp-focus", "trusted-host-details-" + tuple.key + "-" + modeId);
        toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
        toggle.setAttribute("aria-controls", detailsId);
        toggle.setAttribute("aria-label", (expanded ? "Hide " : "Show ") + modeLabel +
          " access details for " + tuple.modelId + " / " + tuple.effortId);
        toggle.addEventListener("click", function () {
          state.accessModeDetails = state.accessModeDetails || new Map();
          state.accessModeDetails.set(detailKey, !expanded);
          render(key, null, true); signal();
        });
        toggle.hidden = collapsed;
        var collapse = el("button", collapsed ? "Expand" : "Collapse");
        collapse.type = "button";
        collapse.setAttribute("data-acp-mode-collapse", modeId);
        collapse.setAttribute("data-acp-focus", "access-mode-collapse-" + detailKey);
        collapse.setAttribute("aria-expanded", String(!collapsed));
        collapse.setAttribute("aria-controls", content.id);
        collapse.setAttribute("aria-label", (collapsed ? "Expand " : "Collapse ") + modeLabel + " settings");
        collapse.addEventListener("click", function () {
          state.accessModeCardOpen.set(detailKey, collapsed);
          if (collapsed && !selected) state.accessModeDetails.set(detailKey, true);
          render(key, null, true); signal();
        });
        var actions = el("div");
        actions.setAttribute("data-acp-mode-actions", "");
        actions.append(toggle, collapse);
        header.append(radioList, actions);
        card.setAttribute("data-acp-mode-card", modeId);
        card.setAttribute("data-acp-mode-selected", selected ? "true" : "false");
        card.setAttribute("data-acp-mode-expanded", collapsed ? "false" : "true");
        card.appendChild(header);
        return { radioList: radioList, details: details, content: content };
      }
      var sandboxParts = buildModeCard(sandboxCard, "sandboxed", "Sandboxed", chosenRoute === null, sandboxExpanded, sandboxDetailKey);
      var trustedParts = buildModeCard(trustedCard, "trusted-full-host", "Trusted full host", chosenRoute !== null, trustedExpanded, trustedDetailKey);
      modeCards.append(sandboxCard, trustedCard); trustedHostBox.appendChild(modeCards);
      var trustedRouteUsable = chosenRoute !== null && matching.some(function (route) {
        return route.routeId === chosenRoute && route.selectable && route.launchState === "ready" &&
          routeSupportsTarget(route, hostTarget);
      });
      var selectedRouteCopies = [];
      [{ route: null, label: "Sandboxed (default)" }].concat(matching.map(function (route) {
        return { route: route, label: route.selectable && routeSupportsTarget(route, hostTarget) ?
          "Trusted full host" + (matching.length > 1 ? " · " + route.routeId : "") :
          "Trusted full host unavailable · " + (route.selectable && !routeSupportsTarget(route, hostTarget)
            ? "target unsupported" : route.launchReason || "route-unavailable") };
      })).forEach(function (option) {
        var route = option.route, label = el("label"), radio = el("input");
        radio.type = "radio"; radio.name = name; radio.value = route ? route.routeId : "ordinary";
        radio.checked = route ? chosenRoute === route.routeId : chosenRoute === null;
        radio.disabled = state.submitting === true || !!route && (!route.selectable || route.launchState !== "ready" ||
          !routeSupportsTarget(route, hostTarget));
        radio.setAttribute("type", "radio");
        radio.setAttribute("data-acp-trusted-host-choice", route ? route.routeId : "read-only");
        if (route) radio.title = "Runs outside the sandbox with your desktop account's permissions, so it can change " +
          trustedHostReach(state, tuple.key) + ", and use the account's processes and network. It does not grant root.";
        radio.setAttribute("data-acp-focus", "trusted-host-" + tuple.key + "-" + (route ? route.routeId : "default"));
        radio.addEventListener("change", function () {
          if (radio.disabled || !radio.checked) return;
          if (route) {
            state.trustedHostChoices.set(tuple.key, route.routeId);
            if (state.toolNetworkDisabled) state.toolNetworkDisabled.delete(tuple.key);
          }
          else state.trustedHostChoices.delete(tuple.key);
          state.trustedHostEpoch += 1; render(key, null, true); signal();
        });
        label.appendChild(radio); label.appendChild(el("span", option.label));
        var targetParts = route ? trustedParts : sandboxParts;
        targetParts.radioList.appendChild(label);
        if (route) {
          var routeCopy = el("small", route.selectable && !routeSupportsTarget(route, hostTarget)
            ? hostTarget === "read-only" && (route.targetModes || []).some(function (mode) { return mode !== "read-only"; })
              ? "This agent's trusted-host route requires writes enabled and a supported write target. Full host access can change files available to your account."
              : "This route does not support trusted host with the selected " + hostTarget + " target."
            : routeCopyText(route));
          routeCopy.setAttribute("data-acp-trusted-host-state",
            route.selectable && routeSupportsTarget(route, hostTarget) ? route.launchState : "unavailable");
          routeCopy.title = "Retained runtime SHA-256: " + route.runtimeDigest;
          if (route.routeId === chosenRoute && !trustedRouteUsable) selectedRouteCopies.push(routeCopy);
          else trustedParts.details.appendChild(routeCopy);
        }
      });
      if (!matching.length) {
        var unavailableLabel = el("label"), unavailableRadio = el("input");
        unavailableRadio.type = "radio"; unavailableRadio.name = name;
        unavailableRadio.disabled = true;
        unavailableRadio.setAttribute("data-acp-trusted-host-choice", "unavailable");
        unavailableLabel.appendChild(unavailableRadio);
        unavailableLabel.appendChild(el("span", "Trusted full host · unavailable"));
        trustedCard.setAttribute("data-acp-mode-unavailable", "true");
        trustedParts.radioList.appendChild(unavailableLabel);
        trustedParts.details.appendChild(el("small", "No trusted-host route is currently available for this agent."));
      }
      if (chosenRoute && !trustedRouteUsable) {
        trustedHostBox.setAttribute("data-acp-execution-mode", "trusted-full-host-unavailable");
        trustedCard.setAttribute("data-acp-mode-unavailable", "true");
        modeBadge.textContent = "Trusted full host is selected but not available for this target";
        modeBadge.setAttribute("data-acp-severity", "error");
        trustedCard.appendChild(modeBadge);
        var held = el("small", "The selected trusted-host route is unavailable for this target. Choose sandboxed access, change the target, or refresh routes.");
        held.setAttribute("data-acp-severity", "error");
        trustedCard.appendChild(held);
        selectedRouteCopies.forEach(function (copy) { trustedCard.appendChild(copy); });
      } else if (chosenRoute === null) {
        // Ordinary access is the effective state: the agent stays inside the
        // adapter sandbox and only its workspace mount follows the write
        // choice.
        trustedHostBox.setAttribute("data-acp-execution-mode", "sandboxed");
        modeBadge.textContent = "Agent process runs inside the sandbox";
        sandboxCard.appendChild(modeBadge);
        var ordinarySummary = el("small", ordinaryAccessCopy(state, tuple.key, tuple.writable === true,
          tuple.capabilities, tuple.settled === true));
        ordinarySummary.setAttribute("data-acp-trusted-host-summary", "");
        ordinarySummary.setAttribute("data-acp-trusted-host-mode", "ordinary");
        sandboxParts.details.appendChild(ordinarySummary);
      } else {
        // Trusted full host leaves the sandbox. Keep its warning visible even
        // when secondary route details are collapsed.
        trustedHostBox.setAttribute("data-acp-execution-mode", "trusted-full-host");
        modeBadge.textContent = "Agent process runs outside the sandbox, as your desktop account";
        modeBadge.setAttribute("data-acp-severity", "warning");
        trustedCard.appendChild(modeBadge);
        var trustedWarning = el("small");
        var warningLabel = el("strong", "Warning");
        warningLabel.setAttribute("data-acp-trusted-host-warning-label", "");
        trustedWarning.appendChild(warningLabel);
        trustedWarning.appendChild(document.createTextNode(" " + trustedHostAccessCopy(state, tuple.key)));
        trustedWarning.setAttribute("data-acp-trusted-host-warning", "");
        trustedWarning.setAttribute("data-acp-trusted-host-mode", "trusted-full-host");
        trustedWarning.setAttribute("data-acp-severity", "warning");
        trustedCard.appendChild(trustedWarning);
      }
      if (chosenRoute !== null) {
        var inactiveOrdinary = el("small", "Not selected. If Sandboxed is selected: " +
          ordinaryAccessCopy(state, tuple.key, tuple.writable === true, tuple.capabilities, tuple.settled === true));
        inactiveOrdinary.setAttribute("data-acp-mode-description", "sandboxed");
        sandboxParts.details.appendChild(inactiveOrdinary);
      }
      if (chosenRoute === null) {
        var trustedPreview = el("small", "If selected, runs outside the sandbox with your desktop account's permissions: " +
          "it can change " + trustedHostReach(state, tuple.key) + ", even with workspace writes off. " +
          "A folder or worktree is only a starting point, not a confinement boundary. It does not grant root.");
        trustedPreview.setAttribute("data-acp-mode-description", "trusted-full-host");
        trustedParts.details.appendChild(trustedPreview);
      }
      sandboxParts.content.appendChild(sandboxParts.details);
      trustedParts.content.appendChild(trustedParts.details);
      sandboxCard.appendChild(sandboxParts.content);
      trustedCard.appendChild(trustedParts.content);
      var trustedHostRefresh = el("button", "Refresh trusted-host routes"); trustedHostRefresh.type = "button";
      trustedHostRefresh.disabled = state.submitting === true || trustedHostRouteCache.pending !== null;
      trustedHostRefresh.setAttribute("data-acp-focus", "refresh-trusted-host-routes-" + tuple.key);
      trustedHostRefresh.addEventListener("click", function () {
        refreshTrustedHostRoutes(true, { refresh: true, kind: tuple.agentKind, projectRoot: state.projectRoot })
          .then(function () { render(key); signal(); });
      });
      var trustedHostActions = el("div");
      trustedHostActions.setAttribute("data-acp-trusted-host-actions", "");
      trustedHostActions.appendChild(trustedHostRefresh);
      if (choice?.collapseFromFooter) {
        var collapseChoice = el("button", "Collapse");
        collapseChoice.type = "button";
        collapseChoice.setAttribute("data-acp-trusted-host-collapse", "");
        collapseChoice.setAttribute("data-acp-focus", "collapse-trusted-host-" + tuple.key);
        collapseChoice.setAttribute("aria-label", "Collapse " + choice.ariaLabel);
        collapseChoice.addEventListener("click", choice.collapseFromFooter);
        trustedHostActions.appendChild(collapseChoice);
      }
      trustedHostBox.appendChild(trustedHostActions);
      return trustedHostBox;
    }
    if (state.turnPolicy && state.councilPreferences || typeof list.host?.readPlanAutoApproval === "function" ||
        state.autoApproval.enabled === true ||
        state.autoApproval.revocationUnconfirmed || state.autoApproval.recheckNotice) {
      var approvalBox = el("fieldset"), approvalLabel = el("label"), approvalToggle = el("input");
      approvalBox.setAttribute("data-acp-plan-approval", "");
      var approvalLegend = el("legend", "Plan approval for this task");
      approvalLegend.appendChild(createHelpButton("Plan approval for this task",
        "When ACP is enabled, the orchestrator plans and coordinates the selected agents. With auto-approval off, you approve each round before dispatch. Turning it on applies automatic approval within the current grant, including for unassigned agents.",
        "plan-approval-help"));
      approvalBox.appendChild(approvalLegend);
      approvalToggle.type = "checkbox";
      approvalToggle.setAttribute("aria-label", "Auto-approve ACP round plans");
      approvalToggle.setAttribute("data-acp-focus", "auto-approve-plans");
      approvalToggle.checked = state.autoApproval.enabled === true;
      approvalToggle.disabled = state.autoApproval.pending === true && !approvalToggle.checked || state.submitting === true && !approvalToggle.checked;
      approvalToggle.addEventListener("change", function (event) {
        var toggle = event.currentTarget, control = state.autoApproval;
        var enabled = toggle.checked;
        if (toggle.disabled || control.pending && enabled) return;
        control.touched = true;
        control.readUnconfirmed = false;
        control.epoch = (control.epoch || 0) + 1;
        var choiceEpoch = control.epoch;
        if (enabled) {
          if (typeof key !== "string") { control.enabled = true; control.recheckNotice = false; render(key); signal(); return; }
          var enableHost = bridge();
          if (!enableHost || typeof enableHost.setPlanAutoApproval !== "function") {
            control.revocationUnconfirmed = true;
            state.note = "Automatic approval could not be confirmed."; state.noteTone = "error";
            render(key); signal(); return;
          }
          var operation;
          try { operation = { id: newPlanApprovalOperation(), revision: null }; }
          catch (_) { control.revocationUnconfirmed = true; state.note = "Automatic approval could not be confirmed."; state.noteTone = "error"; render(key); signal(); return; }
          control.activeEnable = operation; control.enabled = true; control.recheckNotice = false;
          beginApprovalOperation(control);
          var enabling = Promise.resolve().then(async function () {
            operation.revision = await approvalRevision(enableHost, key, control);
            return boundedPlanApproval(function () {
              if (control.epoch !== choiceEpoch || !control.enabled) throw new Error("Automatic approval choice changed");
              control.revision = operation.revision;
              return enableHost.setPlanAutoApproval({ conversationId: key, enabled: true, expectedRevision: operation.revision, operationId: operation.id });
            });
          })
            .then(function (result) {
              if (!result || result.enabled !== true || !validPlanApprovalRevision(result.revision)) throw new Error(result && result.error || "host did not confirm");
              if (control.epoch !== choiceEpoch) return;
              control.revision = result.revision;
              control.enabled = true; control.persistedTaskId = key; control.recheckNotice = false;
              control.nextSendNotice = !!state.grant && state.grant.revoked !== true;
              control.revocationUnconfirmed = false; control.disablePromise = null;
            }).catch(async function () {
              if (control.epoch !== choiceEpoch) return;
              // Cancel only this attempt: a different renderer may already
              // have committed a newer owner choice for the same task.
              control.enabled = false; control.revocationUnconfirmed = true;
              try {
                var disableHost = bridge();
                var off = disableHost && typeof disableHost.disablePlanAutoApproval === "function" && validPlanApprovalRevision(operation.revision) ?
                  await boundedPlanApproval(function () { return disableHost.disablePlanAutoApproval({ conversationId: key, intentId: control.intentId || null,
                    expectedRevision: operation.revision, relatedOperationId: operation.id }); }) : null;
                if (control.epoch !== choiceEpoch) return;
                if (off && off.disabled === true && validPlanApprovalRevision(off.revision)) {
                  control.revocationUnconfirmed = false; control.revision = off.revision;
                } else if (off && off.conflict === true && validPlanApprovalRevision(off.revision) && typeof off.enabled === "boolean") {
                  control.revocationUnconfirmed = false; control.revision = off.revision;
                  control.enabled = off.enabled; if (off.enabled) { control.persistedTaskId = key; control.disablePromise = null; }
                } else if (off && off.conflict === true) {
                  control.revision = null;
                }
              } catch (_) { /* The persistent warning below remains authoritative. */ }
              if (control.epoch !== choiceEpoch) return;
              state.note = control.revocationUnconfirmed ? "Automatic approval could not be confirmed." :
                control.enabled ? "Automatic approval is enabled for this task." : "Automatic approval could not be saved, so it remains off.";
              state.noteTone = control.enabled && !control.revocationUnconfirmed ? "success" : "error";
            })
            .finally(function () { endApprovalOperation(control); if (control.enablePromise === enabling) control.enablePromise = null;
              if (control.activeEnable === operation) control.activeEnable = null; render(key); signal(); });
          control.enablePromise = enabling;
          render(key); return;
        }
        control.enabled = false;
        control.recheckNotice = false;
        control.nextSendNotice = false;
        if (!enabled) {
          var host = bridge(), conversationId = typeof key === "string" ? key : control.threadId || null;
          var intentId = control.intentId || null, relatedOperationId = control.activeEnable && control.activeEnable.id || null;
          if (conversationId || intentId) {
            if (!host || typeof host.disablePlanAutoApproval !== "function") {
              control.revocationUnconfirmed = true;
              state.note = "Could not confirm automatic approval is off for the active turn. Revoke this turn's ACP access to stop it.";
              state.noteTone = "error";
            } else {
              control.revocationUnconfirmed = true;
              control.disabling = choiceEpoch;
              beginApprovalOperation(control);
              var disable = Promise.resolve().then(async function () {
                var revision = conversationId === null ? null : await approvalRevision(host, conversationId, control);
                return boundedPlanApproval(function () {
                  if (control.epoch !== choiceEpoch || control.enabled) return { superseded: true };
                  return host.disablePlanAutoApproval({ conversationId: conversationId, intentId: intentId,
                    expectedRevision: revision, relatedOperationId: relatedOperationId });
                });
              })
                .then(function (result) {
                  if (control.epoch !== choiceEpoch) return;
                  if (result && result.conflict === true && validPlanApprovalRevision(result.revision) && typeof result.enabled === "boolean") {
                    control.revision = result.revision; control.enabled = result.enabled;
                    if (result.enabled) control.persistedTaskId = conversationId;
                  } else if (result && result.conflict === true) {
                    control.revision = null;
                  }
                  if (!result || result.disabled !== true || conversationId !== null && !validPlanApprovalRevision(result.revision)) throw new Error(result && result.error || "the task setting changed in another panel");
                  if (conversationId !== null) control.revision = result.revision;
                  control.revocationUnconfirmed = false;
                }).catch(function (error) {
                  if (control.epoch !== choiceEpoch) return;
                  control.revocationUnconfirmed = true;
                  state.note = "Could not confirm automatic approval is off for the active turn: " + error.message + ". Revoke this turn's ACP access to stop it.";
                  state.noteTone = "error";
                  throw error;
                }).finally(function () {
                  if (control.disabling === choiceEpoch) control.disabling = null;
                  endApprovalOperation(control); render(key);
                });
              control.disablePromise = disable;
              disable.catch(function () {});
            }
          }
        }
        render(key); signal();
      });
      approvalLabel.appendChild(approvalToggle);
      approvalLabel.appendChild(el("span", "Auto-approve ACP round plans"));
      approvalBox.appendChild(approvalLabel);
      if (disablingCurrentApproval) {
        var disablingNotice = el("small", "Turning off automatic approval…");
        disablingNotice.setAttribute("data-acp-plan-disabling", ""); disablingNotice.setAttribute("role", "status");
        approvalBox.appendChild(disablingNotice);
      }
      if (state.autoApproval.recheckNotice && !state.autoApproval.enabled) {
        var recheckNotice = el("small", "Automatic approval needs to be checked again for this task. Check it here to enable it on the next Send.");
        recheckNotice.setAttribute("data-acp-plan-recheck", ""); recheckNotice.setAttribute("role", "status");
        approvalBox.appendChild(recheckNotice);
      }
      var currentAutoApproval = state.grantedAccess && state.grantedAccess.state === "active"
        ? state.grantedAccess.autoApproval : null;
      if (state.autoApproval.enabled && (state.autoApproval.nextSendNotice === true ||
          currentAutoApproval && currentAutoApproval.selectedForTurn === false)) {
        var nextSendNotice = el("small", "Automatic approval is selected for the next Send; it is not active for this turn.");
        nextSendNotice.setAttribute("data-acp-plan-next-send", ""); nextSendNotice.setAttribute("role", "status");
        nextSendNotice.setAttribute("data-acp-severity", "warning"); approvalBox.appendChild(nextSendNotice);
      } else if (state.autoApproval.enabled && currentAutoApproval && currentAutoApproval.selectedForTurn) {
        var approvalHeld = currentAutoApproval.hold !== null;
        var currentApprovalNotice = el("small", approvalHeld
          ? "Automatic approval is held for this turn. A decision or access check needs attention."
          : "Automatic approval is selected for this turn.");
        currentApprovalNotice.setAttribute("data-acp-plan-current-turn", "");
        currentApprovalNotice.setAttribute("data-acp-severity", approvalHeld ? "warning" : "success");
        currentApprovalNotice.setAttribute("role", "status"); approvalBox.appendChild(currentApprovalNotice);
      } else if (state.autoApproval.nextSendNotice === "unknown" && state.autoApproval.enabled &&
          state.grant && state.grant.revoked !== true) {
        var unknownApprovalNotice = el("small", "Automatic approval for this turn could not be confirmed; it may still require approval.");
        unknownApprovalNotice.setAttribute("data-acp-plan-next-send", ""); unknownApprovalNotice.setAttribute("role", "status");
        unknownApprovalNotice.setAttribute("data-acp-severity", "warning"); approvalBox.appendChild(unknownApprovalNotice);
      }
      approvalBox.appendChild(el("small", typeof key === "string"
        ? "With this off, the orchestrator asks you to approve each round before dispatch. Turning it on applies on the next Send and stays on for this task. Turning it off stops new automatic approvals in the active turn. If the saved setting cannot be verified after an unclean shutdown, check it again."
        : "With this off, the orchestrator asks you to approve each round before dispatch. Turn it on to apply automatic approval on the first Send for the new chat. The selected roles, access, and write permissions still apply."));
      details.appendChild(approvalBox);
    }
    var attentionAlertsBox = taskAttentionAlertsFieldset(key, state);
    if (layout === "classic") details.appendChild(attentionAlertsBox);
    var autopilot = autopilotPanel(state, key);
    if (autopilot) {
      autopilot.setAttribute("data-acp-advanced-view", "");
      details.appendChild(autopilot);
    }
    if (concerns.length) {
      details.setAttribute("data-acp-has-notices", "");
      var notices = el("details"); notices.setAttribute("data-acp-council-notices", "");
      notices.open = state.councilNoticesOpen !== undefined
        ? state.councilNoticesOpen : concerns.some(function (issue) { return issue.severity === "error"; });
      var noticesSummary = el("summary", "ACP notices · " + concerns.length);
      noticesSummary.addEventListener("click", function () { state.councilNoticesOpen = !notices.open; });
      notices.appendChild(noticesSummary);
      appendHelpRow(notices, "ACP notices",
        "Summarizes agent readiness errors, credential expiry, and configuration warnings. Errors open by default; collapsing preserves your count and rows.",
        "council-notices-help");
      concerns.forEach(function (issue) {
        var noticeRow = el("span"); noticeRow.setAttribute("data-acp-council-notice-row", "");
        var line = el("span", (issue.severity === "error" ? "Error: " : "Warning: ") + issue.message);
        line.setAttribute("data-acp-council-notice", "");
        line.setAttribute("data-acp-severity", issue.severity);
        line.setAttribute("title", issue.message);
        noticeRow.appendChild(line);
        if (issue.severity === "error") noticeRow.appendChild(errorCopyButton(issue.message));
        notices.appendChild(noticeRow);
      });
      noticesSlot.appendChild(notices);
    }
    if (!state.loadingCouncil && (state.selected.size || hasMainRoles(state))) {
      var rolesGroup = el("fieldset"); rolesGroup.setAttribute("data-acp-council-roles", "");
      var readyTitle = el("legend", "Council roles");
      readyTitle.setAttribute("data-acp-ready-state", "");
      readyTitle.appendChild(createHelpButton("Council roles",
        "Group selected models into council roles, choose task vs. next-turn scope, or restore project defaults without starting agents.",
        "council-roles-help"));
      rolesGroup.appendChild(readyTitle);
      if (state.councilPreferences) {
        var scopeBar = el("div"); scopeBar.setAttribute("data-acp-selection-scope", "");
        var rolesHint = el("small", "Roles group selected agents by the work they can do, such as Workhorse or Code reviewer. Selecting a role does not start an agent.");
        rolesHint.setAttribute("data-acp-council-roles-hint", ""); scopeBar.appendChild(rolesHint);
        var scopeControls = el("div"); scopeControls.setAttribute("data-acp-council-scope-controls", "");
        var restore = el("button", "Restore project defaults"); restore.type = "button";
        restore.setAttribute("data-acp-focus", "restore-role-members"); restore.disabled = state.submitting === true;
        restore.addEventListener("click", function () {
          state.councilPreferences.mainRoles = [];
          state.councilPreferences.selectedMembers = defaultCouncilMembers(state);
          state.councilPreferences.parallelAgents = Object.fromEntries(COUNCIL_ROLES.map(function (role) {
            return [role[0], state.councilPreferences.selectedMembers[role[0]].length
              ? state.turnPolicy.roles[role[0]].parallelAgents : 0];
          }));
          state.councilPreferences.rankWorkhorses = false; state.councilPreferences.newPlanningTask = false;
          render(key); signal();
        });
        scopeControls.appendChild(restore); scopeBar.appendChild(scopeControls);
        rolesGroup.appendChild(scopeBar);
      }
      if (roleSelector) rolesGroup.appendChild(roleSelector);
      nextGroup.appendChild(rolesGroup);
      var choiceList = el("div");
      choiceList.setAttribute("data-acp-choice-list", "");
      var enabledRoleCount = state.councilPreferences ? COUNCIL_ROLES.filter(function (role) {
        var count = state.councilPreferences.parallelAgents && state.councilPreferences.parallelAgents[role[0]];
        return Number.isInteger(count) && count > 0 && (mainOwnsRole(state, role[0]) ||
          !state.councilPreferences.selectedMembers || liveRoleMembers(state, role[0]).length > 0);
      }).length : 0;
      if (members.length && enabledRoleCount === 0) {
        var roleIntent = el("p", "Unassigned agents can work directly on your request with their selected read-only, write-target, or trusted-host access. They use the same round-plan approval setting as agents with roles.");
        roleIntent.setAttribute("data-acp-role-intent", "unassigned");
        choiceList.appendChild(roleIntent);
      }
      var roleSeats = state.projectRoleRoot === state.projectRoot && Array.isArray(state.projectRoleSeats) ? state.projectRoleSeats.slice() : [];
      function memberKey(member) { return roleMemberKey(member); }
      var assignedKeys = new Set();
      COUNCIL_ROLES.forEach(function (role) {
        ((state.councilPreferences && state.councilPreferences.selectedMembers || {})[role[0]] || []).forEach(function (member) {
          assignedKeys.add(memberKey(member));
        });
      });
      members.forEach(function (member, index) {
        COUNCIL_ROLES.forEach(function (role) {
          if (!roleSeats.some(function (seat) { return seat.role === role[0] && memberKey(seat) === memberKey(member); }))
            roleSeats.push(Object.assign({}, member, { role: role[0], rank: null, order: index }));
        });
      });
      var unassignedMembers = members.filter(function (member) { return !assignedKeys.has(memberKey(member)); });
      var bulkMembers = projectView ? unassignedMembers : members;
      var expandedRoles = state.expandedRoles || (state.expandedRoles = new Map());
      var bulkExpanded = expandedRoles.get('unassigned') === true;
      var bulkSection = createCollapsibleSection({
        sectionAttr: 'data-acp-unassigned-list',
        ariaLabel: 'Unassigned selections',
        headerAttr: 'data-acp-unassigned-header',
        summaryAttr: 'data-acp-unassigned-summary',
        title: 'Unassigned selections',
        countText: unassignedMembers.length + ' unassigned' + (projectView ? '' : ' · ' + members.length + ' models'),
        countState: unassignedMembers.length ? 'warning' : 'inactive',
        countAttr: 'data-acp-unassigned-count',
        help: {
          text: 'Shows selected models without role assignments. Uncheck a model to add it to all roles, or check it to clear role memberships without starting agents.',
          focusId: 'unassigned-help'
        },
        toggleAttr: 'data-acp-role-toggle',
        toggleVal: 'unassigned',
        toggleFocusId: 'role-toggle-unassigned',
        toggleLabel: 'unassigned selections',
        bodyAttr: 'data-acp-role-body',
        bodyVal: 'unassigned',
        expanded: bulkExpanded,
        onToggle: function (nextOpen) { expandedRoles.set('unassigned', nextOpen); render(key, null, true); }
      });
      var bulk = bulkSection.section, bulkBody = bulkSection.body;
      if (state.councilPreferences && state.turnPolicy) {
        bulkBody.appendChild(el('p', projectView
          ? 'Uncheck a model to select it in all roles, then refine its assignments in the role roster.'
          : 'Uncheck a model to select it in all roles. Check it to clear its role assignments.'));
      } else {
        bulkBody.appendChild(el('p', 'These models are available for your next send without role assignments.'));
      }
      if ((!state.councilPreferences || !state.turnPolicy) && state.councilPresence !== false) {
        var enableRoles = el('button', 'Enable role controls'); enableRoles.type = 'button';
        enableRoles.disabled = state.submitting === true || state.loadingCouncil || !!state.presetSettingsPromise || !state.projectRoot || state.projectContextPending || state.councilPresence === false || state.councilPresenceError || !list.host || typeof list.host.loadCouncilDefaults !== 'function';
        explainCouncilControl(enableRoles, 'Load role limits from this local project. Keep the selected models, start them unassigned, and grant no access. A local project with council settings is required.');
        enableRoles.addEventListener('click', function () { loadCustomRoleSettings(key, true); });
        bulkBody.appendChild(enableRoles);
      }
      var bulkList = el('div'); bulkList.setAttribute('data-acp-unassigned-models', '');
      function persistedRoleMember(choice) {
        return { kind: choice.kind, modelId: choice.modelId, effortId: choice.effortId,
          accessMode: choice.accessMode, targetMode: choice.targetMode,
          ...(choice.projectFolder === undefined ? {} : { projectFolder: choice.projectFolder }),
          ...(choice.workspace === undefined ? {} : { workspace: { ...choice.workspace } }) };
      }
      function assignAllRoles(choice, unassigned) {
        if (!state.councilPreferences || !state.turnPolicy) return;
        if (!state.councilPreferences.selectedMembers) state.councilPreferences.selectedMembers = defaultCouncilMembers(state);
        COUNCIL_ROLES.forEach(function (role) {
          var selected = state.councilPreferences.selectedMembers[role[0]].filter(function (member) { return !roleMemberMatches(member, choice); });
          if (!unassigned) {
            selected.push(persistedRoleMember(choice));
            if (!state.councilPreferences.parallelAgents[role[0]]) state.councilPreferences.parallelAgents[role[0]] = 1;
          }
          state.councilPreferences.selectedMembers[role[0]] = selected;
        });
      }
      bulkMembers.forEach(function (choice) {
        var row = el('label'), check = el('input'); check.type = 'checkbox';
        row.setAttribute('data-acp-unassigned-model', memberKey(choice));
        check.setAttribute('aria-label', 'Unassigned: ' + choice.modelLabel + ' / ' + choice.effortLabel);
        check.setAttribute('data-acp-focus', 'unassigned-' + memberKey(choice));
        check.checked = !assignedKeys.has(memberKey(choice)); check.disabled = state.submitting === true || !state.councilPreferences || !state.turnPolicy;
        explainCouncilControl(row, 'Checked means this model has no saved role assignments. Uncheck to add it to all six roles. Check to clear its assignments from all roles, including paused Main-owned roles. This changes the next Send draft and never starts an agent.', check);
        check.addEventListener('change', function () { assignAllRoles(choice, check.checked); render(key); signal(); });
        row.appendChild(check);
        var identity = el('span'), model = el('strong', choice.modelLabel + ' / ' + choice.effortLabel);
        identity.setAttribute('data-acp-unassigned-identity', '');
        model.setAttribute('data-acp-model-color', String(modelColors.get(choice.modelId)));
        identity.appendChild(model); identity.appendChild(el('small', choice.agentLabel));
        var count = state.councilPreferences ? COUNCIL_ROLES.filter(function (role) { return roleMemberSelected(state, role[0], choice); }).length : 0;
        identity.appendChild(el('small', count ? 'Selected in ' + count + (count === 1 ? ' role' : ' roles') : 'Unassigned'));
        var writerAgent = list.rows.find(function (agent) { return agent.kind === choice.kind; });
        var writerConfig = writerAgent && currentConfig(state, writerAgent);
        var writerMatches = writerConfig ? [writerConfig].concat(writerConfig.alternatives || []).filter(function (entry) {
          return entry.modelId === choice.modelId && entry.effortId === choice.effortId;
        }) : [];
        var writerChoice = writerMatches.find(function (entry) {
          return authorWriteState(state, writerAgent, entry) === "selected";
        }) || writerMatches[0];
        var writeState = writerChoice ? authorWriteState(state, writerAgent, writerChoice) : 'unavailable';
        var writeStatus = el('small', writeState === 'selected' ? (writerTargetFor(state, choiceStateKey(choice.kind, writerChoice)) === 'current-branch' ? 'Writes enabled · current checkout' : 'Writes enabled · isolated checkout') :
          writeState === 'not-selected' ? 'Write available · read-only this turn' : 'Read-only');
        writeStatus.setAttribute('data-acp-unassigned-write-state', writeState);
        writeStatus.setAttribute('data-acp-severity', writeState === 'selected' ? 'success' : 'neutral');
        identity.appendChild(writeStatus);
        row.appendChild(identity); bulkList.appendChild(row);
      });
      bulkBody.appendChild(bulkList);
      if (members.some(function (member) { return !assignedKeys.has(memberKey(member)); })) {
        var assignAll = el('button', 'Assign all to roles'); assignAll.type = 'button'; assignAll.disabled = state.submitting === true || !state.councilPreferences || !state.turnPolicy;
        explainCouncilControl(assignAll, 'Add every currently unassigned model to all six roles, preserving existing choices. No agent starts until Send and an approved ACP plan.');
        assignAll.addEventListener('click', function () {
          members.filter(function (member) { return !assignedKeys.has(memberKey(member)); }).forEach(function (member) { assignAllRoles(member, false); });
          render(key); signal();
        }); bulkBody.appendChild(assignAll);
      }
      if (!projectView || bulkMembers.length) choiceList.appendChild(bulk);
      function roleBox(role, label, entries) {
        var box = el("section"); box.setAttribute("data-acp-member-role", role); box.setAttribute("aria-label", label);
        box.setAttribute("data-acp-role-enabled", "true");
        var roleHeader = el("div"); roleHeader.setAttribute("data-acp-role-header", "");
        var roleTitle = el("div"); roleTitle.setAttribute("data-acp-role-header-title", "");
        var roleActions = el("div"); roleActions.setAttribute("data-acp-role-header-actions", "");
        var roleHeading = el("h3", label);
        var roleColorIndex = COUNCIL_ROLES.findIndex(function (entry) { return entry[0] === role; });
        if (roleColorIndex >= 0) roleHeading.setAttribute("data-acp-role-title-color", String(roleColorIndex));
        roleTitle.appendChild(roleHeading);
        roleHeader.appendChild(roleTitle); roleHeader.appendChild(roleActions); box.appendChild(roleHeader);
        var expanded = expandedRoles.get(role) === true;
        box.setAttribute('data-acp-expanded', String(expanded));
        var roleId = pickerDisclosureId('codex-acp-role', ++roleSettingsSerial);
        var roleToggle = el('button', expanded ? 'Collapse' : 'Expand'); roleToggle.type = 'button';
        roleToggle.setAttribute('data-acp-role-toggle', role);
        roleToggle.setAttribute('data-acp-focus', 'role-toggle-' + role);
        roleToggle.setAttribute('aria-label', (expanded ? 'Collapse ' : 'Expand ') + label);
        roleToggle.setAttribute('aria-expanded', String(expanded)); roleToggle.setAttribute('aria-controls', roleId);
        roleToggle.addEventListener('click', function () { expandedRoles.set(role, !expanded); render(key, null, true); });
        var roleBody = el('div'); roleBody.id = roleId; roleBody.hidden = !expanded;
        roleBody.setAttribute('data-acp-disclosure-body', '');
        roleBody.setAttribute('data-acp-role-body', role); box.appendChild(roleBody);
        appendHelpRow(roleBody, label + ' role',
          'Set maximum parallel agents for ' + label + ', inspect quorum/width caps, edit candidate models, or hand ' + label + ' to Main.',
          'role-help-' + role);
        var policy = state.projectRoleRoot === state.projectRoot && state.turnPolicy && state.turnPolicy.roles[role];
        if (policy && state.councilPreferences) {
          var mainLabel = el('label'), main = el('input'); main.type = 'checkbox';
          mainLabel.setAttribute('data-acp-main-label', ''); main.setAttribute('data-acp-main-role', role);
          main.setAttribute('aria-label', 'Main owns ' + label); main.setAttribute('data-acp-focus', 'main-' + role);
          main.checked = mainOwnsRole(state, role); main.disabled = state.submitting === true;
          explainCouncilControl(mainLabel, 'Explicitly assign ' + label + ' to Main for this task/turn (Main must assume the role and read its brief; saved agents pause). Leave Main unchecked to let Main work as orchestrator without forcing a role persona while using enabled ACP roles. Task permissions still apply. Main reviewing its own work is self-review, not independent approval.', main);
          main.addEventListener('change', function () { setMainRole(state, role, main.checked); render(key); signal(); });
          mainLabel.appendChild(main); mainLabel.appendChild(el('span', 'Main')); roleActions.appendChild(mainLabel);
          var candidates = roleSeats.filter(function (seat) { return seat.role === role; });
          var selectedCount = 0, readReady = 0, writeAdmitted = 0, writesSelected = 0, blockers = [];
          candidates.forEach(function (seat) {
            if (!state.selected.has(seat.kind) || !roleMemberSelected(state, role, seat)) return;
            var agent = list.rows.find(function (agent) { return agent.kind === seat.kind; });
            var config = agent ? currentConfig(state, agent) : state.configs.get(seat.kind);
            var matchingChoices = config ? [config].concat(config.alternatives || []).filter(function (choice) {
              return choice.modelId === seat.modelId && choice.effortId === seat.effortId;
            }) : [];
            var choice = matchingChoices.find(function (entry) {
              return agent && authorWriteState(state, agent, entry) === "selected";
            }) || matchingChoices[0];
            if (!choice) return;
            selectedCount++;
            var model = agent && agent.modelOptions.find(function (model) { return model.id === seat.modelId; });
            if (!agent || !agent.eligible || choice.catalogRevision !== agent.catalogRevision || choice.runtimeRevision !== agent.runtimeRevision ||
                !model || !model.effortOptions.some(function (effort) { return effort.id === seat.effortId; }) ||
                agent.credentialExpiry && Date.parse(agent.credentialExpiry.expiresAt) <= Date.now()) {
              blockers.push((agent && agent.label || seat.kind) + ": " + (agent && agent.reason || "Runtime or model choice unavailable")); return;
            }
            readReady++;
            var writeState = authorWriteState(state, agent, choice);
            if (writeState !== "unavailable") writeAdmitted++;
            if (writeState === "selected") writesSelected++;
            if (AUTHOR_ROLES.includes(role) && writeState !== "selected") blockers.push(agent.label + ": " +
              (writeState === "unavailable" ? "Write access unavailable" : "Write access off this turn"));
          });
          var off = !candidates.length && policy.quorum === 0;
          var readyCount = AUTHOR_ROLES.includes(role) ? writesSelected : readReady;
          var readiness = el("div"); readiness.setAttribute("data-acp-role-readiness", role);
          var readyState = off ? "Off" : checkingInventory ? "Checking" : readyCount >= Math.max(1, policy.quorum) ? "Ready" : "Blocked";
          readiness.setAttribute("data-acp-role-state", readyState);
          var roleBadge = el("span", readyState); roleBadge.setAttribute("data-acp-role-badge", "");
          roleBadge.setAttribute("data-acp-severity", readyState === "Ready" ? "success" : readyState === "Blocked" ? "warning" : "neutral");
          roleTitle.appendChild(roleBadge);
          var readCounts = el("strong");
          var selectedMetric = el("span", "Selected " + selectedCount); selectedMetric.setAttribute("data-acp-role-metric", "selected");
          var readMetric = el("span", "Read ready " + readReady); readMetric.setAttribute("data-acp-role-metric", "read-ready");
          readCounts.appendChild(selectedMetric); readCounts.appendChild(el("span", " · ")); readCounts.appendChild(readMetric);
          readiness.appendChild(readCounts);
          if (AUTHOR_ROLES.includes(role) || role === "workhorse") {
            var writeCounts = el("span");
            var availableMetric = el("span", "Write available " + writeAdmitted); availableMetric.setAttribute("data-acp-role-metric", "write-available");
            var selectedWriteMetric = el("span", "Writes selected " + writesSelected); selectedWriteMetric.setAttribute("data-acp-role-metric", "writes-selected");
            writeCounts.appendChild(availableMetric); writeCounts.appendChild(el("span", " · ")); writeCounts.appendChild(selectedWriteMetric);
            readiness.appendChild(writeCounts);
          }
          var roleProblem = !state.councilStartupPending && activeRoleSelectionProblems(state).find(function (item) { return item.role === role; });
          if (readyState === "Blocked" && !roleProblem) {
            // One warning row per distinct reason in agent order; repeated choices for one agent share a row.
            var blockerRows = blockers.filter(function (reason, index) { return blockers.indexOf(reason) === index; });
            var blockedList = el("ul"); blockedList.setAttribute("data-acp-role-blockers", "");
            (blockerRows.length ? blockerRows : ["Not enough ready selected members for this role"]).forEach(function (reason) {
              var row = el("li", reason); row.setAttribute("data-acp-severity", "warning"); blockedList.appendChild(row);
            });
            readiness.appendChild(blockedList);
          }
          if (off && !roleProblem) readiness.appendChild(el("small", "No agents requested for this role. Required gates unchanged."));
          if (roleProblem) {
            var roleError = el("small", roleProblem.message);
            roleError.setAttribute("data-acp-role-selection-error", role);
            roleError.setAttribute("data-acp-severity", "error");
            readiness.appendChild(roleError);
          }
          readiness.title = "Observed readiness only; the current grant and runtime are checked at dispatch.";
          box.setAttribute("data-acp-role-summary-state", readyState);
          if (roleProblem) box.setAttribute("data-acp-role-problem", "true");
          // Keep the counts and any readiness warning visible when collapsed.
          box.insertBefore(readiness, roleBody);
          var controls = el("div"); controls.setAttribute("data-acp-role-controls", role);
          var limits = el("span");
          var quorum = explainCouncilControl(el("span", "Quorum " + policy.quorum),
            "Minimum eligible selected seats for this role. All dispatched results and dissent must still be read.");
          quorum.setAttribute("data-acp-focus", "quorum-" + role);
          var width = explainCouncilControl(el("span", "Width " + policy.width), "Maximum eligible candidates considered for this role.");
          width.setAttribute("data-acp-focus", "width-" + role);
          limits.appendChild(quorum); limits.appendChild(el("span", " · ")); limits.appendChild(width); controls.appendChild(limits);
          var parallelLabel = el("label", "Maximum at once");
          var parallel = el("select"); parallel.setAttribute("aria-label", label + " parallel agents");
          parallel.setAttribute("data-acp-focus", "parallel-" + role);
          for (var count = 0; count <= policy.parallelAgents; count++) {
            var option = el("option", String(count)); option.value = String(count);
            option.title = count === 0 ? "No agents requested for this role; required gates remain held." :
              "At most " + count + " agents for this role at once this turn.";
            parallel.appendChild(option);
          }
          parallel.value = String(state.councilPreferences.parallelAgents[role]);
          parallel.disabled = state.submitting === true;
          parallel.addEventListener("change", function () {
            setRoleParallelCount(state, role, Number(parallel.value));
            render(key); signal();
          });
          var parallelHelp = explainCouncilControl(el("span"),
            "Maximum simultaneous agents this turn, from 0 through the project cap. Zero requests none; required gates remain held.", parallel);
          parallelHelp.setAttribute("data-acp-tooltip-align", "end");
          parallelHelp.appendChild(parallel); parallelLabel.appendChild(parallelHelp);
          var cap = el("span", "Cap " + policy.parallelAgents); cap.setAttribute("data-acp-role-cap", "");
          explainCouncilControl(cap, "Project-configured ceiling for parallel agents; this panel cannot raise it.");
          cap.setAttribute("data-acp-focus", "cap-" + role); cap.setAttribute("data-acp-tooltip-align", "end");
          parallelLabel.appendChild(cap); controls.appendChild(parallelLabel);
          if (role === "planner") {
            var newPlanLabel = el("label"), newPlan = el("input"); newPlan.type = "checkbox";
            newPlanLabel.setAttribute("data-acp-new-planning-task", "");
            newPlan.setAttribute("data-acp-focus", "new-planning-task");
            newPlan.setAttribute("aria-label", "New planning task");
            newPlan.checked = state.councilPreferences.newPlanningTask === true;
            newPlan.disabled = state.submitting === true || !canRequestNewPlanningTask(state, list.rows);
            explainCouncilControl(newPlanLabel,
              "Prefer a fresh ACP Planner session for genuinely new work after Main checks owned planning history. Needs 3+ eligible selected Planner choices and parallel agents above 2; grants no new access.", newPlan);
            if (newPlan.disabled) newPlanLabel.setAttribute("tabindex", "0");
            newPlan.addEventListener("change", function () {
              state.councilPreferences.newPlanningTask = newPlan.checked && canRequestNewPlanningTask(state, list.rows);
              render(key); signal();
            });
            newPlanLabel.appendChild(newPlan); newPlanLabel.appendChild(el("span", "New planning task")); controls.appendChild(newPlanLabel);
          }
          roleBody.appendChild(controls);
        }
        var editingMembers = projectView && state.roleMemberEditors && state.roleMemberEditors.has(role);
        if (projectView && policy && state.councilPreferences) {
          var editMembers = el('button', editingMembers ? 'Done' : 'Edit members'); editMembers.type = 'button';
          editMembers.setAttribute('data-acp-edit-members', role);
          editMembers.setAttribute('data-acp-focus', 'edit-members-' + role);
          editMembers.setAttribute('aria-label', (editingMembers ? 'Finish editing ' : 'Edit ') + label + ' members');
          editMembers.setAttribute('aria-expanded', String(!!editingMembers));
          editMembers.disabled = state.submitting === true;
          explainCouncilControl(editMembers, 'Show all selected models available for ' + label + '. Check models to add them to this role. Done hides unchecked candidates without changing memberships, Main ownership, or access.');
          editMembers.addEventListener('click', function () {
            if (!state.roleMemberEditors) state.roleMemberEditors = new Set();
            if (state.roleMemberEditors.has(role)) state.roleMemberEditors.delete(role); else state.roleMemberEditors.add(role);
            render(key);
          });
          roleBody.appendChild(editMembers);
        }
        var roster = el("ol");
        entries.filter(function (choice) { return !projectView || editingMembers || roleMemberSelected(state, role, choice); }).forEach(function (choice) {
          var chip = el("li");
          chip.setAttribute("data-acp-model-chip", "");
          chip.setAttribute("data-acp-model-color", String(modelColors.get(choice.modelId)));
          var rank = el("span", choice.rank == null ? "" : String(choice.rank)); rank.setAttribute("data-acp-member-rank", "");
          if (choice.rank != null) rank.setAttribute("aria-label", "Rank " + choice.rank);
          if (policy && state.councilPreferences) {
            var memberToggle = el("input"); memberToggle.type = "checkbox";
            memberToggle.setAttribute("aria-label", "Allow " + choice.modelLabel + " / " + choice.effortLabel + " as " + label);
            memberToggle.setAttribute("data-acp-role-member", role);
            memberToggle.setAttribute("data-acp-focus", "member-" + role + "-" + memberKey(choice));
            memberToggle.checked = roleMemberSelected(state, role, choice); memberToggle.disabled = state.submitting === true || mainOwnsRole(state, role);
            memberToggle.addEventListener("change", function () {
              if (!state.councilPreferences.selectedMembers) state.councilPreferences.selectedMembers = defaultCouncilMembers(state);
              var selected = state.councilPreferences.selectedMembers[role].filter(function (member) {
                return !roleMemberMatches(member, choice);
              });
              if (memberToggle.checked) selected.push(persistedRoleMember(choice));
              state.councilPreferences.selectedMembers[role] = selected;
              render(key); signal();
            });
            chip.appendChild(memberToggle);
          } else chip.appendChild(rank);
          var content = el("span"); content.setAttribute("data-acp-member-name", "");
          var name = el("span", choice.modelLabel); name.setAttribute("data-acp-model-name", ""); content.appendChild(name);
          if (choice.effortLabel) {
            var effortName = el("span", " / " + choice.effortLabel); effortName.setAttribute("data-acp-member-effort", ""); content.appendChild(effortName);
          }
          var agentName = el("span", choice.agentLabel); agentName.setAttribute("data-acp-member-agent", ""); content.appendChild(agentName);
          chip.appendChild(content);
          if (policy && state.councilPreferences) {
            var memberInfo = el("button", "ⓘ"); memberInfo.type = "button";
            memberInfo.setAttribute("data-acp-member-info", "");
            memberInfo.setAttribute("aria-label", "About " + choice.modelLabel + " / " + choice.effortLabel + " as " + label);
            explainCouncilControl(memberInfo, 'Allow this exact model and effort as a candidate for ' + label + '. Clearing its last role checks it in Unassigned selections. Main pauses saved choices for this role. Selection never starts an agent or grants write access.');
            chip.appendChild(memberInfo);
          }
          if (AUTHOR_ROLES.includes(role)) {
            var writerAgent = list.rows.find(function (agent) { return agent.kind === choice.kind; });
            var writerConfig = writerAgent && currentConfig(state, writerAgent);
            var writerChoice = writerConfig && [writerConfig].concat(writerConfig.alternatives || []).find(function (entry) {
              return entry.modelId === choice.modelId && entry.effortId === choice.effortId;
            });
            var writeState = writerChoice ? authorWriteState(state, writerAgent, writerChoice) : "unavailable";
            var memberAllowed = roleMemberSelected(state, role, choice);
            var writeStatus = el("small", !memberAllowed ? "Not selected" : writeState === "selected" ? "Writes selected" :
              writeState === "not-selected" ? "Write access off" : "Write access unavailable");
            writeStatus.setAttribute("data-acp-role-write-state", writeState);
            writeStatus.setAttribute("data-acp-severity", !memberAllowed ? "neutral" : writeState === "selected" ? "success" : "warning");
            chip.appendChild(writeStatus);
          }
          roster.appendChild(chip);
        });
        roleBody.appendChild(roster);
        if (!entries.some(function (entry) { return roleMemberSelected(state, role, entry); })) { var empty = el("span", "No selected members"); empty.setAttribute("data-acp-member-empty", ""); roleBody.appendChild(empty); }
        if (mainOwnsRole(state, role)) {
          box.setAttribute('data-acp-role-owner', 'main');
          var mainReadiness = box.querySelector('[data-acp-role-readiness]');
          if (mainReadiness) { mainReadiness.replaceChildren(el('strong', 'Main handles this role directly'),
            el('span', entries.length ? 'Agent selections are saved and paused.' : 'No agent dispatch is needed for this role.'));
            mainReadiness.setAttribute('data-acp-role-state', 'Main'); }
          var mainBadge = box.querySelector('[data-acp-role-badge]'); if (mainBadge) mainBadge.hidden = true;
          box.querySelectorAll('[data-acp-role-controls] input, [data-acp-role-controls] select').forEach(function (control) { control.disabled = true; });
          box.querySelectorAll('[data-acp-role-write-state]').forEach(function (status) { status.textContent = 'Paused'; status.setAttribute('data-acp-severity', 'neutral'); });
          var mainEmpty = box.querySelector('[data-acp-member-empty]'); if (mainEmpty) mainEmpty.remove();
          box.setAttribute('data-acp-role-summary-state', 'Main');
        }
        roleActions.appendChild(roleToggle);
        roleDetailList.appendChild(box);
      }
      if (roleSeats.length || state.turnPolicy) COUNCIL_ROLES.forEach(function (role) {
        if (!state.councilPreferences || state.councilPreferences.parallelAgents[role[0]] === 0) return;
        var entries = roleSeats.filter(function (seat) { return seat.role === role[0]; }).map(function (seat) {
          var member = members.find(function (entry) { return memberKey(entry) === memberKey(seat); });
          if (!member) return null;
          return Object.assign({}, member, { rank: seat.rank, order: seat.order });
        }).filter(Boolean).sort(function (a, b) {
          return (a.rank == null ? Infinity : a.rank) - (b.rank == null ? Infinity : b.rank) || a.order - b.order;
        });
        roleBox(role[0], role[1], entries);
      });
      if (roleDetailList.children.length > 0) {
        var readyRoster = 0, blockedRoster = 0, mainRoster = 0, errorRoster = 0;
        Array.from(roleDetailList.children).forEach(function (card) {
          var st = card.getAttribute('data-acp-role-summary-state');
          if (st === 'Ready') readyRoster++;
          else if (st === 'Blocked') blockedRoster++;
          else if (st === 'Main') mainRoster++;
          if (card.getAttribute('data-acp-role-problem') === 'true') errorRoster++;
        });
        var rosterSummary = [roleDetailList.children.length + ' active'];
        if (readyRoster) rosterSummary.push(readyRoster + ' Ready');
        if (mainRoster) rosterSummary.push(mainRoster + ' Main');
        var rosterBadges = [], rosterWarnings = [];
        if (blockedRoster) rosterWarnings.push(blockedRoster + ' Blocked');
        if (errorRoster) rosterWarnings.push(errorRoster + ' selection error' + (errorRoster === 1 ? '' : 's'));
        if (rosterWarnings.length) {
          var rosterWarning = el('span', rosterWarnings.join(' · '));
          rosterWarning.setAttribute('data-acp-disclosure-warning', '');
          rosterWarning.setAttribute('data-acp-role-roster-warning', '');
          rosterWarning.setAttribute('data-acp-severity', errorRoster > 0 ? 'error' : 'warning');
          rosterBadges.push(rosterWarning);
        }
        var roleRoster = createCollapsibleSection({
          sectionAttr: 'data-acp-role-roster',
          headerAttr: 'data-acp-role-roster-header',
          summaryAttr: 'data-acp-role-roster-summary',
          title: 'Role roster',
          countText: rosterSummary.join(' · '),
          countState: rosterWarnings.length ? 'warning' : 'selected',
          countAttr: 'data-acp-role-roster-count',
          badges: rosterBadges,
          help: {
            text: 'Lists detailed role cards for active Next Send roles, including Ready/Blocked counts, quorum limits, and candidate models. Collapsing leaves your role draft unchanged.',
            focusId: 'role-roster-help'
          },
          toggleAttr: 'data-acp-role-roster-toggle',
          toggleFocusId: 'role-roster-toggle',
          toggleLabel: 'role roster',
          bodyNode: roleDetailList,
          expanded: state.roleRosterOpen === true,
          onToggle: function (nextOpen) { state.roleRosterOpen = nextOpen; render(key, null, true); }
        });
        // The badge is in the disclosure summary now, so the array must not
        // keep that node referenced for the rest of the render.
        rosterBadges.length = 0;
        rolesGroup.appendChild(roleRoster.section);
      }
      var mainNames = COUNCIL_ROLES.filter(function (role) { return mainOwnsRole(state, role[0]); }).map(function (role) { return role[1]; });
      var ownership = el('p', mainNames.length ? 'Main: ' + mainNames.join(', ') + ' (explicitly assigned; brief required). Other enabled roles use your selected agents.' :
        'Check Main only when Main should take on that role and its brief.');
      ownership.setAttribute('data-acp-role-ownership', '');
      if (state.councilPreferences) rolesGroup.appendChild(ownership);
      if (['investigator', 'planner', 'architect', 'workhorse'].some(function (role) { return mainOwnsRole(state, role); }) &&
          ['critic', 'code-reviewer'].some(function (role) { return mainOwnsRole(state, role); })) {
        var selfReview = el('p', 'Main contributed to this work and is also reviewing it. That review is self-review, not an independent verdict.');
        selfReview.setAttribute('data-acp-self-review', ''); rolesGroup.appendChild(selfReview);
      }
      if (choiceList.children.length) rolesGroup.appendChild(choiceList);
    } else if (roleSelector) {
      nextSummary.insertBefore(roleSelector, turnStatus);
    }
    var presetActions = el("div");
    presetActions.setAttribute("data-acp-presets", "");
    var previousPreset = readPreset("previous"), favouritePreset = readPreset("favourite");
    var projectFavouriteAvailable = !!state.projectRoot && !state.projectContextPending &&
      !!list.host && typeof list.host.projectCouncilFavourite === "function";
    var loadCouncil = el("button", state.loadingCouncil ? "Loading project council…" : "Load project council");
    loadCouncil.type = "button";
    loadCouncil.setAttribute("data-acp-preset-action", "project-council");
    loadCouncil.setAttribute("data-acp-focus", "load-project-council");
    loadCouncil.disabled = state.loadingCouncil || state.projectContextPending || !state.projectRoot || state.councilPresence === false || state.councilPresenceError || !list.host ||
      typeof list.host.loadCouncilDefaults !== "function";
    loadCouncil.title = state.projectContextPending ? "Waiting for this composer's project metadata" : state.loadingCouncil ? "Reading and validating this project's council preferences" :
      !state.projectRoot ? "Available in a Local task with a repository checkout" :
      !list.host || typeof list.host.loadCouncilDefaults !== "function" ? "Project council import is unavailable in this Desktop runtime" :
      "Reset this draft to the currently available choices from the project council config.jsonc; no ACP access is granted";
    loadCouncil.addEventListener("click", function () { loadProjectCouncil(key); });
    presetActions.appendChild(loadCouncil);
    var refreshCouncil = el("button", inventoryInFlight || state.refreshing ? "Checking council…" : "Refresh council");
    refreshCouncil.type = "button";
    refreshCouncil.setAttribute("data-acp-preset-action", "refresh-council");
    refreshCouncil.setAttribute("data-acp-focus", "refresh-council");
    refreshCouncil.disabled = state.loadingCouncil || state.refreshing || inventoryInFlight !== null || !list.host || typeof list.host.refreshEligibleAgents !== "function";
    refreshCouncil.title = "Recheck ACP readiness now; this does not send a prompt or grant access";
    refreshCouncil.addEventListener("click", function () { checkProjectBranch(key, true); checkProjectCouncilPresence(key, true); refresh(key, true); });
    presetActions.appendChild(refreshCouncil);
    var unhealthyKinds = list.rows.filter(needsAgentRetry).map(function (agent) { return agent.kind; });
    if (unhealthyKinds.length && list.host && typeof list.host.retryAgent === 'function') {
      var retryUnhealthy = el('button', 'Retry unavailable agents'); retryUnhealthy.type = 'button';
      retryUnhealthy.setAttribute('data-acp-preset-action', 'retry-unhealthy');
      retryUnhealthy.disabled = unhealthyKinds.some(function (kind) { return state.loadingModels.has(kind); });
      retryUnhealthy.addEventListener('click', function () { void retryUnhealthyAgents(key, unhealthyKinds); });
      presetActions.appendChild(retryUnhealthy);
    }
    if (previousPreset) {
      var fillPrevious = el("button", "Fill from previous");
      fillPrevious.type = "button";
      fillPrevious.setAttribute("data-acp-preset-action", "previous");
      fillPrevious.setAttribute("data-acp-focus", "fill-previous");
      fillPrevious.title = "Fill the most recent successfully sent ACP council; no agent is called";
      fillPrevious.addEventListener("click", function () { fillPreset(state, key, "previous"); });
      presetActions.appendChild(fillPrevious);
    }
    if (favouritePreset || projectFavouriteAvailable) {
      var useFavourite = el("button", "Use favourite");
      useFavourite.type = "button";
      useFavourite.setAttribute("data-acp-preset-action", "favourite");
      useFavourite.setAttribute("data-acp-focus", "use-favourite");
      useFavourite.title = projectFavouriteAvailable ? "Load the project favourite, or use the Desktop favourite when the project has none" :
        "Fill the saved favourite ACP council";
      useFavourite.disabled = !!state.projectFavouriteBusy;
      useFavourite.addEventListener("click", function () {
        if (projectFavouriteAvailable) void useProjectFavourite(state, key, false);
        else fillPreset(state, key, "favourite");
      });
      presetActions.appendChild(useFavourite);
    }
    var saveFavourite = el("button", favouritePreset ? "Replace favourite with current council" : "Save current council as favourite");
    saveFavourite.type = "button";
    saveFavourite.setAttribute("data-acp-preset-action", "save");
    saveFavourite.setAttribute("data-acp-focus", "save-favourite");
    saveFavourite.disabled = !councilReady;
    saveFavourite.title = councilReady ? "Save selected models, role settings and access modes; folders, routes and ACP grants are never stored" :
      "Choose current eligible agents, models, and efforts first";
    saveFavourite.addEventListener("click", function () {
      var selected = Array.from(state.selected);
      var configs = configsWithAccess(state, selected.map(function (kind) { return [kind, state.configs.get(kind)]; }));
      var saved = writePreset("favourite", selected, configs, savedTurnSettings(state));
      state.note = saved ?
        "Favourite council saved. Use favourite fills a future draft; Send still rechecks and grants only one turn." :
        "Favourite could not be saved. Review the selected model and effort.";
      state.noteTone = saved ? "success" : "error";
      render(key);
      signal();
    });
    presetActions.appendChild(saveFavourite);
    var saveProjectFavourite = null;
    if (projectFavouriteAvailable) {
      saveProjectFavourite = el("button", "Save as project favourite");
      saveProjectFavourite.type = "button";
      saveProjectFavourite.setAttribute("data-acp-preset-action", "save-project-favourite");
      saveProjectFavourite.setAttribute("data-acp-focus", "save-project-favourite");
      saveProjectFavourite.disabled = !councilReady || !!state.projectFavouriteBusy;
      saveProjectFavourite.title = "Create or update .codex-council/config/favourite-council-config.jsonc in this project";
      saveProjectFavourite.addEventListener("click", function () { void useProjectFavourite(state, key, true); });
      presetActions.appendChild(saveProjectFavourite);
    }
    // Checking six boxes one at a time is six renders and six separate model
    // discoveries, and on a fresh chat every route needs that discovery before
    // it can be granted. Select all takes exactly the rows this panel would
    // let the owner check itself -- admitted, or admitted-pending-discovery --
    // and starts the same discovery the per-row checkbox starts, so one action
    // loads every catalog. It selects nothing the host has not admitted, calls
    // no agent, and grants nothing: Send is still the only thing that does.
    var selectable = list.rows.filter(function (agent) {
      return agent.eligible || (agent.status === "model-discovery-required" &&
        list.host && typeof list.host.refreshAgentModels === "function");
    });
    var selectAll = el("button", "Select all");
    selectAll.type = "button";
    selectAll.setAttribute("data-acp-preset-action", "select-all");
    selectAll.setAttribute("data-acp-focus", "select-all");
    selectAll.disabled = state.refreshing || selectable.length === 0 ||
      selectable.every(function (agent) { return state.selected.has(agent.kind); });
    selectAll.title = selectAll.disabled && selectable.length ?
      "Every available ACP agent is already selected" :
      "Select every available ACP agent and load any model choices still missing; no agent is called and no ACP access is granted";
    selectAll.addEventListener("click", function () {
      var added = [], discover = [];
      for (var si = 0; si < selectable.length; si++) {
        var candidate = selectable[si];
        if (state.selected.has(candidate.kind)) continue;
        state.selected.add(candidate.kind);
        added.push(candidate.kind);
        // Eager open may already cover this kind: skip in-flight attempts
        // and completed ones (a failed attempt re-arms itself, so a retry
        // here still fires exactly when one is needed).
        if (!candidate.eligible && !state.loadingModels.has(candidate.kind) &&
            !state.autoModelRefreshAttempted.has(candidate.kind)) discover.push(candidate.kind);
      }
      if (!added.length) return;
      armNewChatDraft(key, state);
      // Each discovery renders and writes its own progress note; set the
      // summary after them so what the owner reads is this action, not
      // whichever route happened to start last.
      for (var d = 0; d < discover.length; d++) loadModels(key, discover[d]);
      state.note = "Selected " + selectable.length + " ACP agent(s)" +
        (discover.length ? "; loading model choices for " + discover.join(", ") + "." :
          ". Choose each model and reasoning effort, then Send.");
      render(key);
      signal();
      if (!state.turnPolicy) loadCustomRoleSettings(key);
    });
    presetActions.appendChild(selectAll);
    var taskCouncilActions = null;
    if (typeof key === "string") {
      var revokeTaskCouncil = el("button", "Revoke saved task council");
      revokeTaskCouncil.type = "button";
      revokeTaskCouncil.setAttribute("data-acp-preset-action", "revoke-task");
      revokeTaskCouncil.setAttribute("data-acp-focus", "revoke-task-council");
      revokeTaskCouncil.title = "Remove the host-owned council selection retained for this task. Active turn access and running child work are not changed.";
      revokeTaskCouncil.addEventListener("click", function () {
        var host = bridge();
        if (!host || typeof host.readTaskCouncil !== "function" || typeof host.revokeTaskCouncil !== "function") {
          state.note = "Saved task council revocation is unavailable in this Desktop runtime.";
          state.noteTone = "error"; render(key); return;
        }
        revokeTaskCouncil.disabled = true;
        boundedPlanApproval(function () {
          return host.readTaskCouncil({ conversationId: key }).then(function (current) {
            if (!current || current.conversationId !== key ||
                !["none", "saved", "stale", "revoked", "invalid"].includes(current.state))
              throw new Error("the host did not confirm the saved task council");
            if (current.state === "none" || current.state === "revoked") return { state: current.state };
            if (typeof current.revision !== "string") throw new Error("the saved task council has no current revision");
            return host.revokeTaskCouncil({ conversationId: key, expectedRevision: current.revision }).then(function (result) {
              if (!result || result.revoked !== true || result.conversationId !== key)
                throw new Error(result && result.error || "the host did not confirm revocation");
              return { state: "revoked" };
            });
          });
        }, "Saved task council revocation timed out").then(function (result) {
          state.note = result.state === "none" ? "No saved task council was present for this task." :
            "The saved task council was revoked for this task. Active turn access was not changed.";
          state.noteTone = "success";
          render(key);
        }, function (error) {
          state.note = "Saved task council revocation failed: " + (error && error.message ? error.message : "unknown error");
          state.noteTone = "error"; render(key);
        }).finally(function () {
          revokeTaskCouncil.disabled = false;
          if (revokeTaskCouncil.isConnected) render(key);
        });
      });
      taskCouncilActions = el("div");
      taskCouncilActions.setAttribute("data-acp-revoke-actions", "");
      taskCouncilActions.setAttribute("data-acp-task-council-actions", "");
      taskCouncilActions.appendChild(revokeTaskCouncil);
    }
    var resetAll = el("button", "Reset all");
    resetAll.type = "button";
    resetAll.setAttribute("data-acp-preset-action", "reset");
    resetAll.setAttribute("data-acp-focus", "reset-all");
    resetAll.disabled = state.selected.size === 0 && state.configs.size === 0 &&
      (!state.writerTargets || state.writerTargets.size === 0) &&
      (!state.outputFolders || state.outputFolders.size === 0) &&
      (!state.trustedHostChoices || state.trustedHostChoices.size === 0) &&
      !state.loadingCouncil && !state.councilStartupPending && !state.startupRestore;
    resetAll.title = "Clear this council's selected agents, models and efforts; saved presets, a saved task council and active turn access remain unchanged";
    resetAll.addEventListener("click", function () {
      resetCouncil(state, key, "Council selection reset. Saved favourite and previous council remain available. Use Revoke saved task council to remove task retention; active turn ACP access was not revoked.");
      if (state.autopilot.loaded || state.autopilot.enabled) loadTaskAutopilot(key, state);
    });
    presetActions.appendChild(resetAll);
    if (taskCouncilActions) presetActions.appendChild(taskCouncilActions);
    actionsSlot.appendChild(presetActions);
    var noteText = state.note || "", noteTone = state.noteTone || "neutral";
    if (initialApprovalReadUnavailable) {
      noteText = (noteText ? noteText + " " : "") + "Automatic approval status is unavailable; checking again.";
    } else if (state.autoApproval.revocationUnconfirmed) {
      if (disablingCurrentApproval) {
        if (noteText.startsWith("Could not confirm automatic approval is off")) { noteText = ""; noteTone = "neutral"; }
      } else {
        noteText = (noteText ? noteText + " " : "") + uncertainRevocation;
        noteTone = "error";
      }
    }
    var grantNote = state.grantNote;
    var showGrantNote = grantNote && grantNote.message === state.note && noteText.startsWith(state.note);
    var note = el("div", showGrantNote ? "" : noteText);
    if (showGrantNote) {
      var trustedItems = Array.isArray(grantNote.trustedChoiceItems) && grantNote.trustedChoiceItems.length
        ? grantNote.trustedChoiceItems
        : Array.isArray(grantNote.trustedChoices) && grantNote.trustedChoices.length
          ? grantNote.trustedChoices.map(function (entry) {
              if (entry && typeof entry === "object") return buildTrustedChoiceItem(state, entry, list);
              var parts = String(entry || "").split(" / ");
              return buildTrustedChoiceItem(state, {
                agentKind: parts[0] || "",
                modelId: parts[1] || "",
                effortId: parts.slice(2).join(" / ") || ""
              }, list);
            })
          : [];
      if (trustedItems.length) {
        var trustedSection = el("section");
        trustedSection.setAttribute("data-acp-trusted-host-section", "");
        var trustedHeading = el("strong", "Trusted full host");
        trustedHeading.setAttribute("data-acp-trusted-host-section-title", "");
        trustedSection.appendChild(trustedHeading);
        var trustedLead = el("p", "The following choices run with your ordinary host account's access.");
        trustedLead.setAttribute("data-acp-trusted-host-section-lead", "");
        trustedSection.appendChild(trustedLead);
        var trustedChoices = el("ul");
        trustedChoices.setAttribute("data-acp-trusted-host-warning-list", "");
        var sepText = function () {
          return typeof document !== "undefined" && typeof document.createTextNode === "function"
            ? document.createTextNode(" ") : el("span", " ");
        };
        trustedItems.forEach(function (choice, choiceIdx) {
          var row = el("li");
          row.setAttribute("data-acp-trusted-host-warning-row", "");
          function appendField(kind, labelText, valueText, emphasize) {
            var field = el("div");
            field.setAttribute("data-acp-trusted-host-field", kind);
            var fieldLabel = el("span", labelText);
            fieldLabel.setAttribute("data-acp-trusted-host-field-label", "");
            var fieldValue = el(emphasize ? "strong" : "span", valueText);
            fieldValue.setAttribute("data-acp-trusted-host-field-value", "");
            field.append(fieldLabel, sepText(), fieldValue);
            row.appendChild(field);
          }
          appendField("harness", "Harness", choice.harnessLabel || choice.agentKind || "Unknown", true);
          row.appendChild(sepText());
          appendField("model", "Model", choice.modelLabel || choice.modelId || "Not set", false);
          row.appendChild(sepText());
          appendField("effort", "Effort", choice.effortLabel || choice.effortId || "Not set", false);
          if (choiceIdx + 1 < trustedItems.length) row.appendChild(sepText());
          trustedChoices.appendChild(row);
        });
        trustedSection.appendChild(trustedChoices);
        note.appendChild(trustedSection);
      } else note.appendChild(el("p", grantNote.accessText));
      var extraNote = noteText.slice(state.note.length).trim();
      var retentionList = Array.isArray(grantNote.retention) ? grantNote.retention : [];
      if (retentionList.length || extraNote) {
        var noteParagraphs = el("div");
        noteParagraphs.setAttribute("data-acp-council-note-paragraphs", "");
        retentionList.forEach(function (paragraph) { noteParagraphs.appendChild(el("p", paragraph)); });
        if (extraNote) noteParagraphs.appendChild(el("p", extraNote));
        note.appendChild(noteParagraphs);
      }
    }
    note.setAttribute("data-acp-council-note", "");
    // An in-flight failure is rendered again when its controls unlock. Defer
    // its live announcement to that final render so it is announced once.
    var announceError = state.submitting !== true && noteTone === "error" && !!noteText && state.lastAnnouncedNote !== noteText;
    if (announceError) state.lastAnnouncedNote = noteText;
    else if (noteTone !== "error" || !noteText) state.lastAnnouncedNote = "";
    if (announceError) note.setAttribute("role", "alert");
    else if (noteTone !== "error") note.setAttribute("role", "status");
    note.setAttribute("data-acp-severity", noteTone);
    note.setAttribute("aria-live", noteTone === "error" && !announceError ? "off" : "polite");
    var hasCouncilWarnings = state.councilLoadWarnings && state.councilLoadWarnings.length;
    var isWarningPanel = noteTone !== "error" && (noteTone === "warning" || !!hasCouncilWarnings);
    var noteKind = noteTone === "error" ? "error" : isWarningPanel ? "warning" : "status";
    var councilNoteKey = (noteText || hasCouncilWarnings)
      ? JSON.stringify([
          noteKind,
          noteTone,
          noteText,
          hasCouncilWarnings ? state.councilLoadWarnings : null
        ])
      : "";
    var noteGroup = null;
    if (noteText || hasCouncilWarnings) {
      if (state.councilNoteKey !== councilNoteKey) {
        state.councilNoteKey = councilNoteKey;
        state.councilNoteText = noteText;
        state.councilNoteOpen = !isWarningPanel;
      }
      noteGroup = el("details");
      noteGroup.setAttribute("data-acp-council-note-panel", "");
      noteGroup.setAttribute("data-acp-note-kind", noteKind);
      noteGroup.open = state.councilNoteOpen !== false;
      var noteAccent = noteTone === "error" ? "var(--acp-status-error,CanvasText)" :
        isWarningPanel ? "var(--acp-status-warning,CanvasText)" : "CanvasText";
      noteGroup.setAttribute("style", "--acp-note-accent:" + noteAccent);
      var noteTitle = noteTone === "error" ? "ACP selection error" :
        isWarningPanel ? "ACP warnings" : "ACP status";
      var noteSummary = el("summary", noteTitle);
      noteSummary.addEventListener("click", function () { state.councilNoteOpen = !noteGroup.open; });
      noteGroup.addEventListener("toggle", function () {
        if (noteGroup.isConnected && state.councilNoteKey === councilNoteKey) {
          state.councilNoteOpen = noteGroup.open;
        }
      });
      noteGroup.appendChild(noteSummary);
      var noteContent = el("div");
      noteContent.setAttribute("data-acp-council-note-content", "");
      appendHelpRow(noteContent, noteTitle,
        "Reports selection errors, active trusted-host notices, and project council warnings. Expand Technical details below when raw diagnostics are shown.",
        "council-note-help");
      if (!showGrantNote) note.setAttribute("style", "white-space:pre-wrap;");
      if (noteText) noteContent.appendChild(note);
      noteGroup.appendChild(noteContent);
      var diagnostic = state.noteDiagnostic;
      if (diagnostic && diagnostic.message === state.note && diagnostic.diagnostic) {
        var technical = el("details");
        technical.setAttribute("data-acp-council-technical-details", "");
        technical.setAttribute("style", "margin-top:8px;");
        technical.open = state.councilTechnicalOpen === true;
        var technicalSummary = el("summary", "Technical details");
        technicalSummary.addEventListener("click", function () { state.councilTechnicalOpen = !technical.open; });
        technical.appendChild(technicalSummary);
        appendHelpRow(technical, "Technical details",
          "Raw host diagnostic text for bug reports or support. Reading or copying it does not change any choice or grant.",
          "council-technical-help");
        var technicalText = el("div", diagnostic.diagnostic);
        technicalText.setAttribute("style", "margin-top:6px;line-height:1.5;overflow-wrap:anywhere;white-space:pre-wrap;");
        technical.appendChild(technicalText);
        noteContent.appendChild(technical);
      }
    } else {
      state.councilNoteKey = "";
      state.councilNoteText = "";
      state.councilNoteOpen = true;
      details.appendChild(note);
    }
    if (state.councilLoadWarnings && state.councilLoadWarnings.length) {
      var warning = el("div");
      warning.setAttribute("role", "alert");
      warning.setAttribute("data-acp-severity", "warning");
      warning.setAttribute("data-acp-council-warnings", "");
      warning.appendChild(el("strong", "Project council choices not loaded"));
      var reasons = el("ul");
      state.councilLoadWarnings.forEach(function (reason) { reasons.appendChild(el("li", reason)); });
      warning.appendChild(reasons);
      noteContent.appendChild(warning);
    }
    if (noteGroup) details.appendChild(noteGroup);
    var agentsStatus = el("div");
    agentsStatus.setAttribute("data-acp-agents-status", "");
    if (checkingInventory) {
      var inventoryStatus = el("small", list.rows.some(function (row) { return row.status !== "startup-pending"; }) ?
        "Updating ACP agent availability…" : "Checking available ACP agents…");
      inventoryStatus.setAttribute("role", "status");
      inventoryStatus.setAttribute("aria-live", "polite");
      inventoryStatus.setAttribute("data-acp-inventory-status", "");
      body.setAttribute("aria-busy", "true");
      agentsStatus.appendChild(inventoryStatus);
    }
    if (inventoryError || list.unavailable) {
      var inventoryWarning = el("small", "ACP council check failed: " + (inventoryError || list.unavailable) +
        ". Automatic checks are paused. Your choices and draft are preserved; use Refresh council to retry.");
      inventoryWarning.setAttribute("role", "alert");
      inventoryWarning.setAttribute("data-acp-severity", "error");
      agentsStatus.appendChild(inventoryWarning);
    }
    if (unavailableSelected.length && !checkingInventory) {
      var unavailableChoice = el("small", "Selected agents without live model choices cannot be granted ACP access. Wait for loading, refresh models, or clear the selection.");
      unavailableChoice.setAttribute("data-acp-severity", failedSelected.length ? "error" : "warning");
      agentsStatus.appendChild(unavailableChoice);
      var clearUnavailable = el("button", "Clear unavailable selection");
      clearUnavailable.type = "button";
      clearUnavailable.setAttribute("data-acp-preset-action", "clear-unavailable");
      clearUnavailable.setAttribute("data-acp-focus", "clear-unavailable");
      clearUnavailable.addEventListener("click", function () {
        for (var kind of unavailableSelected) {
          clearWriteAgent(state, kind);
          state.selected.delete(kind); state.configs.delete(kind);
          if (state.expandedAgents) state.expandedAgents.delete(kind);
        }
        render(key, null, true);
        signal();
      });
      agentsStatus.appendChild(clearUnavailable);
    }
    if (list.rows.length === 0 && !checkingInventory)
      agentsStatus.appendChild(el("small", list.unavailable ? "ACP agents unavailable: " + list.unavailable :
        configuredAgentStates && state.projectRoot ? "No agents are enabled. Edit the project council’s agents.json and refresh the council." :
        list.host ? "No eligible ACP agents are available." : "ACP host bridge unavailable."));
    for (var i = 0; i < list.rows.length; i++) {
      var agent = list.rows[i];
      var row = el("section"), label = el("label"), input = el("input");
      row.setAttribute("data-acp-agent-card", agent.kind);
      row.setAttribute("data-acp-agent-selected", state.selected.has(agent.kind) ? "true" : "false");
      row.setAttribute("aria-label", agent.label + " ACP agent");
      var agentHeader = el("div");
      agentHeader.setAttribute("data-acp-agent-header", "");
      input.type = "checkbox";
      input.setAttribute("data-acp-focus", agent.kind + ":select-agent");
      input.value = agent.kind;
      input.checked = state.selected.has(agent.kind);
      // A version-admitted agent may be selected to trigger model discovery.
      // It cannot be granted until the host returns exact model choices.
      var pauseAll = agent.pausePolicy && agent.pausePolicy.scope === "all";
      var pauseInvalid = agent.pausePolicy && agent.pausePolicy.state === "invalid";
      var pauseSome = agent.pausePolicy && agent.pausePolicy.scope === "some";
      var readinessRetry = agent.status === "readiness-check-timed-out" || agent.status === "readiness-check-failed" ||
        agent.kind === "pi" && agent.status === "pending";
      var canDiscover = !pauseAll && (needsModelDiscovery(agent) || readinessRetry) && list.host && typeof list.host.refreshAgentModels === "function";
      var observedModelsAt = modelCatalogRefreshedAt(agent);
      var staleCompositeCatalog = ["opencode", "pi"].includes(agent.kind) &&
        Number.isFinite(observedModelsAt) && (observedModelsAt > Date.now() ||
          Date.now() - observedModelsAt >= (agent.kind === "pi" ? PI_WARM_MS : INVENTORY_FRESH_MS));
      // Claude is gated exactly like every other route: the host reads the
      // confined CLI's own login and reports eligibility, and its credential
      // deadline renders on this row. An owner checkbox asserting "logged in"
      // could only ever agree with that reading or contradict it, so it is
      // not asked for.
      var piTimeoutCanRetry = !pauseAll && agent.kind === "pi" && agent.status === "readiness-check-timed-out";
      var isProjectlessChat = state.projectRoot === null && !state.projectContextPending;
      var isEligibilityCheckRequired = agent.status === "projectless-check-required" || agent.status === "project-check-required";
      var isProjectlessBlocked = agent.projectlessBlocked === true || (agent.evaluated && agent.evaluated.blocked === true);
      var projectlessNeedsCheck = isProjectlessChat &&
        (agent.status === "projectless-check-required" || isProjectlessBlocked || agent.projectlessCheckRequired === true);
      var checkingEligibility = state.checkingEligibility?.has(agent.kind) === true;
      var eligibilityPending = checkingEligibility && !pauseAll;
      var showProjectlessCheck = isProjectlessChat && !pauseAll && typeof list.host?.checkProjectlessAgent === "function" &&
        (checkingEligibility || projectlessNeedsCheck ||
          (!agent.eligible && agent.status !== "ready" && agent.status !== "model-discovery-required"));
      var showProjectCheck = (projectChecksEligibilityOnDemand(state) ||
        (state.projectRoot && !state.projectContextPending && (isEligibilityCheckRequired || checkingEligibility))) &&
        !pauseAll && (!agent.eligible || checkingEligibility) &&
        typeof list.host?.retryAgent === "function";
      var waitingForEligibility = !pauseAll && isEligibilityCheckRequired && !showProjectlessCheck && !showProjectCheck;
      var eligibilitySetupError = waitingForEligibility && state.councilPresenceError === true;
      var eligibilitySetupMessage = eligibilitySetupError
        ? "Could not prepare eligibility. Refresh the project council to retry."
        : "Preparing eligibility check…";
      input.disabled = projectlessNeedsCheck || (!agent.eligible && !canDiscover && !input.checked && !piTimeoutCanRetry);
      if (projectlessNeedsCheck) {
        input.checked = false;
        row.setAttribute("data-acp-agent-selected", "false");
      }
      input.addEventListener("change", (function (kind, needsDiscovery) { return function (event) {
        state.expandedAgents = state.expandedAgents || new Set();
        clearAgentRoleSelections(state, kind, !event.currentTarget.checked);
        if (event.currentTarget.checked) {
          state.selected.add(kind);
          state.expandedAgents.add(kind);
          // Explicit selection may retry an automatic attempt that settled
          // without a usable catalog. Only an active flight suppresses it.
          if (needsDiscovery) loadModels(key, kind);
        }
        else { state.expandedAgents.delete(kind); clearWriteAgent(state, kind); state.selected.delete(kind); state.configs.delete(kind); }
        armNewChatDraft(key, state);
        render(key, null, true);
        signal();
        if (event.currentTarget.checked && !state.turnPolicy)
          loadCustomRoleSettings(key);
        scheduleInventoryRefresh();
      }; })(agent.kind, (canDiscover || staleCompositeCatalog) &&
        list.host && typeof list.host.refreshAgentModels === "function" && !state.loadingModels.has(agent.kind)));
      label.appendChild(input);
      var agentName = el("span", agent.label);
      agentName.setAttribute("data-acp-picker-agent-name", agent.kind);
      label.appendChild(agentName);
      explainCouncilControl(label, 'Select this harness and choose exact models and efforts below. Manually added models start checked in Unassigned selections. Uncheck them there to assign all roles, then refine each role. This draft takes effect on Send and starts no provider session.', input);
      agentHeader.appendChild(label);
      var readinessBadges = el("div");
      readinessBadges.setAttribute("data-acp-readiness-badges", "");
      var checkingAgent = agent.status === "startup-pending" ||
        agent.kind === "pi" && ["pending", "readiness-check-timed-out"].includes(agent.status);
      var readNeedsSetup = canDiscover || piTimeoutCanRetry;
      var readBadge = el("span", pauseAll ? (pauseInvalid ? "Read held" : "Read paused") :
        eligibilityPending ? "Read checking" : isEligibilityCheckRequired ? "Not checked" :
          agent.eligible ? "Read ready" : checkingAgent ? "Read checking" :
            agent.kind === "pi" && agent.status === "auth-failed" ? "Credential not ready" :
              readNeedsSetup ? "Read setup needed" : "Read unavailable");
      readBadge.setAttribute("data-acp-severity", pauseAll ? "warning" :
        eligibilityPending || isEligibilityCheckRequired ? "neutral" :
          agent.eligible ? "success" : checkingAgent || readNeedsSetup ? "warning" : "error");
      readinessBadges.appendChild(readBadge);
      var writeReady = !!(agent.capabilities && agent.capabilities.isolatedWorktree) &&
        (agent.kind !== "pi" || agent.writeState == null || agent.writeState === "available");
      var writeBadge = el("span", pauseAll ? (pauseInvalid ? "Writes held" : "Writes paused") :
        eligibilityPending ? "Writes checking" : isEligibilityCheckRequired ? "Writes not checked" :
          writeReady ? "Writes available" : checkingAgent || agent.kind === "pi" && agent.writeState === "checking" ? "Writes checking" :
            agent.kind === "pi" && agent.writeState === "needs-refresh" ? "Writes need refresh" : "Writes unavailable");
      writeBadge.title = pauseAll ? "The owner pause policy withholds this route" :
        eligibilityPending ? "Checking this agent's write capability" :
        isEligibilityCheckRequired ? "Choose Check eligibility to verify write availability" :
        writeReady ? "Select an access mode to allow this agent to write" :
          checkingAgent || agent.kind === "pi" && agent.writeState === "checking" ? "Checking this agent's write capability" :
            agent.kind === "pi" && agent.writeState === "needs-refresh" ? "Refresh Pi models before enabling writes" :
              agent.kind === "pi" && agent.writeState === "unknown" ? "Pi write availability has not been confirmed" :
                agent.kind === "pi" && agent.capabilities && agent.capabilities.isolatedWorktree ? "Pi provider is not ready for writes" :
                "This adapter does not provide a writable route";
      writeBadge.setAttribute("data-acp-severity", pauseAll ? "warning" : eligibilityPending || isEligibilityCheckRequired ? "neutral" : writeReady ? "success" : "warning");
      readinessBadges.appendChild(writeBadge);
      var agentHeaderActions = el("div");
      agentHeaderActions.setAttribute("data-acp-agent-header-actions", "");
      state.expandedAgents = state.expandedAgents || new Set();
      var agentExpanded = state.expandedAgents.has(agent.kind);
      row.setAttribute("data-acp-expanded", String(agentExpanded));
      var settingsId = pickerDisclosureId("codex-acp-agent-settings", ++agentSettingsSerial);
      var agentToggle = el("button", agentExpanded ? "Hide settings" : "Show settings");
      agentToggle.type = "button";
      agentToggle.setAttribute("data-acp-agent-toggle", "");
      agentToggle.setAttribute("data-acp-focus", agent.kind + ":settings-toggle");
      agentToggle.setAttribute("aria-label", (agentExpanded ? "Hide " : "Show ") + agent.label + " settings");
      agentToggle.setAttribute("aria-expanded", agentExpanded ? "true" : "false");
      agentToggle.setAttribute("aria-controls", settingsId);
      agentToggle.addEventListener("click", (function (kind) { return function () {
        state.expandedAgents = state.expandedAgents || new Set();
        if (state.expandedAgents.has(kind)) state.expandedAgents.delete(kind);
        else {
          state.expandedAgents.add(kind);
          state.choiceCollapsed = state.choiceCollapsed || new Map();
          var count = Math.max(1, choiceCount(state.configs.get(kind)));
          for (var index = 0; index < count; index++) state.choiceCollapsed.set(kind + ":" + index, true);
        }
        render(key, null, true);
      }; })(agent.kind));
      if (!agentExpanded && state.selected.has(agent.kind)) {
        var config = state.configs.get(agent.kind);
        var modelCount = choiceCount(config)
          ? new Set([config].concat(config.alternatives || []).map(function (choice) {
            return choice.modelId;
          }).filter(Boolean)).size : 0;
        var countSummary = el("small", modelCount + (modelCount === 1 ? " model selected" : " models selected"));
        countSummary.setAttribute("data-acp-selected-model-count", "");
        agentHeaderActions.appendChild(countSummary);
      }
      agentHeaderActions.appendChild(readinessBadges);
      agentHeaderActions.appendChild(agentToggle);
      agentHeader.appendChild(agentHeaderActions);
      row.appendChild(agentHeader);
      var agentAlerts = el("div");
      agentAlerts.setAttribute("data-acp-agent-alerts", "");
      row.appendChild(agentAlerts);
      var agentBody = el("div");
      agentBody.id = settingsId;
      agentBody.hidden = !agentExpanded;
      agentBody.setAttribute("data-acp-agent-settings", "");
      row.appendChild(agentBody);
      var meta = el("small");
      var parts = [];
      if (pauseAll) parts.push(pauseInvalid ? "Pause policy unavailable; ACP routes are held" : "Paused by owner");
      else if (waitingForEligibility) parts.push(eligibilitySetupMessage);
      else if (agent.eligible) parts.push("Eligible");
      else if (agent.status === "model-discovery-required") parts.push("Check to load live model choices; no child task is sent");
      else parts.push(typeof agent.reason === "string" && agent.reason ? agent.reason : (agent.status || "Unavailable"));
      if (!pauseAll && !agent.eligible && agent.status === "ready") parts.push("Model or reasoning choices unavailable from this ACP session");
      var agyUsesCli = agent.kind === "agy" && agent.expectedCliVersion &&
        agent.expectedCliVersion === agent.expectedVersion &&
        agent.cliInstalledVersion && agent.cliInstalledVersion === agent.installedVersion;
      if (agent.kind === "agy") {
        var agyServer = agent.serverInstalledVersion || agent.installedVersion;
        var expectedAgyServer = agent.expectedServerVersion || agent.expectedVersion;
        if (agyUsesCli) parts.push("ACP via AGY CLI " + agent.cliInstalledVersion);
        else {
          if (agyServer) parts.push("ACP server " + agyServer);
          else if (expectedAgyServer) parts.push("Tested ACP server " + expectedAgyServer);
          parts.push(agent.cliInstalledVersion ? "Terminal AGY " + agent.cliInstalledVersion + " (separate)" : "Terminal AGY runs separately");
        }
      } else {
        if (agent.expectedVersion) parts.push("Tested adapter " + agent.expectedVersion);
        if (agent.installedVersion) parts.push("Adapter " + agent.installedVersion);
        if (agent.expectedCliVersion) parts.push("Tested CLI " + agent.expectedCliVersion);
        if (agent.cliInstalledVersion) parts.push((agent.kind === "codex-acp" ? "System CLI " : "CLI ") + agent.cliInstalledVersion);
        if (agent.expectedServerVersion) parts.push("Tested native ACP server " + agent.expectedServerVersion);
        if (agent.serverInstalledVersion) parts.push("Native ACP server " + agent.serverInstalledVersion);
      }
      if (agent.capabilities) {
        var modes = [];
        if (agent.capabilities.readOnly) modes.push("read-only");
        if (agent.capabilities.isolatedWorktree) modes.push("worktree");
        if (agent.capabilities.currentBranch) modes.push("current branch");
        if (modes.length) parts.push(modes.join(", "));
      }
      var hasEligibilityError = eligibilityErrors.some(function (error) { return error.kind === agent.kind; });
      text(meta, hasEligibilityError ? "Check the Errors section." : parts.join(" · "));
      meta.setAttribute("data-acp-severity", pauseAll || eligibilitySetupError ? "warning" : waitingForEligibility ? "neutral" : agent.eligible ? "success" : checkingAgent || canDiscover ? "warning" : "error");
      // The snapshot still describes the previous probe until the new check settles.
      if (!eligibilityPending) (pauseAll || !agent.eligible || checkingAgent ? agentAlerts : agentBody).appendChild(meta);
      var versionDifferences = [];
      if (agent.expectedVersion && agent.installedVersion && agent.expectedVersion !== agent.installedVersion)
        versionDifferences.push((agent.kind === 'agy' ? (agyUsesCli ? 'ACP CLI ' : 'ACP server ') : 'adapter ') + agent.installedVersion + ' (tested ' + agent.expectedVersion + ')');
      if (!agyUsesCli && agent.expectedCliVersion && agent.cliInstalledVersion && agent.expectedCliVersion !== agent.cliInstalledVersion)
        versionDifferences.push('CLI ' + agent.cliInstalledVersion + ' (tested ' + agent.expectedCliVersion + ')');
      if (!eligibilityPending && versionDifferences.length && !hasEligibilityError) {
        var driftNotice = el('small', 'Version differs from the tested build: ' + versionDifferences.join(' · ') + '.');
        driftNotice.setAttribute('data-acp-severity', 'warning');
        driftNotice.setAttribute('data-acp-version-drift', '');
        agentAlerts.appendChild(driftNotice);
      }
      if (!eligibilityPending && state.projectRoot === null && !state.projectContextPending && agent.evaluated && agent.evaluated.versionState === "newer-advisory" && agent.evaluated.reason) {
        var a = el("small", agent.evaluated.reason);
        a.setAttribute("data-acp-severity", "warning");
        a.setAttribute("data-acp-projectless-advisory", "");
        agentAlerts.appendChild(a);
      }
      if (pauseSome) {
        var pauseNotice = el("small", "Some model or reasoning choices are paused by the owner.");
        pauseNotice.setAttribute("data-acp-severity", "warning");
        agentAlerts.appendChild(pauseNotice);
      }
      var authDeadline = authDeadlineLine(agent, Date.now());
      if (authDeadline) {
        (authDeadline.getAttribute("data-acp-severity") === "neutral" ? agentBody : agentAlerts).appendChild(authDeadline);
      }
      if (agent.kind === "agy") {
        // Desktop offers no Connect button and never uses selecting AGY or
        // Refresh models as an OAuth trigger. The owner completes Connect from
        // a terminal; the host reports only a coarse phase, never a URL.
        var ownerConnect = agent.ownerConnect && typeof agent.ownerConnect === "object" ? agent.ownerConnect : {};
        var connectPhase = typeof ownerConnect.phase === "string" && /^[a-z][a-z-]{0,31}$/.test(ownerConnect.phase) ? ownerConnect.phase : "unavailable";
        var connectText = connectPhase === "ready"
          ? "AGY is ready."
          : "Open Antigravity settings and expand Auth help for terminal sign-in.";
        var connectStatus = el("small", connectText);
        connectStatus.setAttribute("role", "status");
        connectStatus.setAttribute("aria-live", "polite");
        connectStatus.setAttribute("data-acp-agy-connect-status", connectPhase);
        connectStatus.setAttribute("data-acp-severity", connectPhase === "ready" ? "success" : "error");
        (connectPhase === "ready" ? agentBody : agentAlerts).appendChild(connectStatus);
        agentBody.appendChild(createAgyAuthHelp(state));
      }
      // Projectless per-agent Check eligibility: verifies the required
      // installed CLI and, where applicable, the separate ACP adapter.
      // Initially every supported projectless card is disabled/unchecked
      // until this check passes installed-version gating. Missing or
      // outdated stays unselectable with tested-version guidance pointing
      // to ACP-INSTALL.md; newer stays advisory and remains selectable.
      // The check is kept available after failed installs and is shared
      // to inline, Workbench, classic and New picker via this factory.
      if (waitingForEligibility || showProjectlessCheck || showProjectCheck) {
        var checkLabel = checkingEligibility ? "Checking eligibility…" : "Check eligibility";
        var checkButton = el("button", checkLabel);
        checkButton.type = "button";
        checkButton.setAttribute("data-acp-agent-action", "check-eligibility");
        if (showProjectlessCheck) checkButton.setAttribute("data-acp-projectless-check", "");
        checkButton.setAttribute("data-acp-focus", agent.kind + ":check-eligibility");
        checkButton.setAttribute("aria-label", checkLabel + " for " + agent.label);
        checkButton.title = waitingForEligibility ? eligibilitySetupMessage : showProjectCheck
          ? "Recheck " + agent.label + " readiness for this project."
          : "Verify the installed CLI and separate adapter for " + agent.label + " before it can be selected (projectless)";
        checkButton.disabled = waitingForEligibility || state.loadingModels.has(agent.kind);
        if (!waitingForEligibility) checkButton.addEventListener("click", (function(kind, inProject) { return function() {
          if (inProject) void retryAgent(key, kind, true);
          else void checkProjectlessEligibility(key, kind);
        }; })(agent.kind, showProjectCheck));
        agentHeaderActions.insertBefore(checkButton, agentToggle);
      }
      var refreshModels = el("button", "Refresh models");
      refreshModels.type = "button";
      refreshModels.setAttribute("data-acp-agent-action", "models");
      refreshModels.setAttribute("data-acp-focus", agent.kind + ":refresh-models");
      var modelsLoading = state.loadingModels.has(agent.kind);
      if (modelsLoading) {
        text(refreshModels, "Loading models…");
        row.setAttribute("aria-busy", "true");
      }
      var piCandidateRetry = agent.kind === "pi" && agent.status === "not-ready";
      refreshModels.disabled = pauseAll || modelsLoading || !(agent.status === "ready" || agent.status === "model-discovery-required" || agent.eligible || piCandidateRetry || readinessRetry) || !list.host || typeof list.host.refreshAgentModels !== "function";
      refreshModels.title = pauseAll ? "This route is paused by the owner" : modelsLoading ? "Checking this agent's live model and reasoning options" :
        refreshModels.disabled ? "Available after this ACP agent is admitted" :
        readinessRetry ? "Retry this agent's failed readiness and model check" :
        piCandidateRetry ? "Retry Pi's provider routes omitted at startup; newly admitted routes join this row" : "Ask this agent for its current ACP model and reasoning options";
      refreshModels.addEventListener("click", (function (kind) { return function () {
        compositeUnofferedAttempts.forEach(function (_, sig) {
          if (sig.indexOf(kind + "␟") === 0) compositeUnofferedAttempts.delete(sig);
        });
        loadModels(key, kind, false, true);
      }; })(agent.kind));
      var agentActions = el("div");
      agentActions.setAttribute("data-acp-agent-actions", "");
      agentActions.appendChild(refreshModels);
      if (!showProjectCheck && needsAgentRetry(agent) && list.host && typeof list.host.retryAgent === 'function') {
        var retryButton = el('button', modelsLoading ? 'Retrying…' : 'Retry agent'); retryButton.type = 'button';
        retryButton.setAttribute('data-acp-agent-action', 'retry');
        retryButton.setAttribute('aria-label', 'Retry ' + agent.label);
        retryButton.disabled = modelsLoading;
        retryButton.addEventListener('click', (function (kind) { return function () { void retryAgent(key, kind); }; })(agent.kind));
        agentActions.appendChild(retryButton);
      }
      agentBody.appendChild(agentActions);
      if (modelsLoading) agentBody.appendChild(el("small", "Checking live models and reasoning options for " + agent.label + "…"));
      var otherPiProviders = agent.availableProviderCatalog.filter(function (provider) {
        return provider.id !== "xai" && provider.id !== "meta";
      });
      if (agent.kind === "pi" && otherPiProviders.length) {
        var piProviders = el("details");
        piProviders.setAttribute("data-acp-pi-provider-status", "");
        piProviders.open = state.piProviderStatusOpen === true;
        var piSummary = el("summary", "Unavailable Pi provider routes");
        piSummary.addEventListener("click", function () { state.piProviderStatusOpen = !piProviders.open; });
        piProviders.appendChild(piSummary);
        appendHelpRow(piProviders, "Unavailable Pi provider routes",
          "Shows Pi providers whose CLI or credentials were not available at discovery. Resolve their setup or login, then refresh Pi models.",
          "pi-providers-help");
        otherPiProviders.forEach(function (provider) {
          piProviders.appendChild(el("small", provider.label + ": " + provider.reason));
        });
        agentBody.appendChild(piProviders);
      }
      if (agent.kind === "claude-code" && typeof list.host?.openClaudeSignIn === "function") {
        var claudeSignIn = el("button", "Refresh sign-in");
        claudeSignIn.type = "button";
        claudeSignIn.disabled = state.loadingAuth.has("claude-code");
        claudeSignIn.setAttribute("data-acp-focus", "claude-code:refresh-sign-in");
        claudeSignIn.setAttribute("data-acp-agent-action", "session");
        explainCouncilControl(claudeSignIn, "Opens Claude Code’s sign-in in a terminal. Complete OAuth there, then check eligibility again.");
        claudeSignIn.addEventListener("click", function () {
          if (state.loadingAuth.has("claude-code")) return;
          state.loadingAuth.add("claude-code");
          Promise.resolve().then(function () { return list.host.openClaudeSignIn(); }).then(function (result) {
            state.note = result?.ok === true ? "Complete Claude Code sign-in in the terminal, then check sign-in." :
              result?.error || "Could not open Claude Code sign-in.";
            state.noteTone = result?.ok === true ? "neutral" : "error";
          }, function () {
            state.note = "Could not open Claude Code sign-in."; state.noteTone = "error";
          }).finally(function () {
            state.loadingAuth.delete("claude-code"); render(key, null, true);
          });
        });
        agentActions.appendChild(claudeSignIn);
        if (typeof list.host.checkClaudeSignIn === "function") {
          var checkClaude = el("button", "Check sign-in");
          checkClaude.type = "button";
          checkClaude.disabled = state.loadingAuth.has("claude-code");
          checkClaude.setAttribute("data-acp-focus", "claude-code:check-sign-in");
          checkClaude.setAttribute("data-acp-agent-action", "session");
          checkClaude.addEventListener("click", function () {
            if (state.loadingAuth.has("claude-code")) return;
            state.loadingAuth.add("claude-code");
            render(key, null, true);
            Promise.resolve().then(function () { return list.host.checkClaudeSignIn(); }).then(function (result) {
              if (result?.ok !== true) throw new Error("Could not check Claude Code sign-in.");
              state.claudeSignInStatus = result.json || { loggedIn: false };
            }, function () {
              state.claudeSignInStatus = { error: "Could not check Claude Code sign-in." };
            }).catch(function () {
              state.claudeSignInStatus = { error: "Could not check Claude Code sign-in." };
            }).finally(function () {
              state.loadingAuth.delete("claude-code"); render(key, null, true);
            });
          });
          agentActions.appendChild(checkClaude);
          if (state.claudeSignInStatus) {
            var result = state.claudeSignInStatus;
            var signInSummary = result.error || (result.loggedIn ? (result.loginExpiresAt ?
              "Sign-in valid until " + new Date(result.loginExpiresAt).toLocaleString() : "Signed in") : "Sign-in needed");
            var signInNote = el("small", signInSummary);
            signInNote.setAttribute("role", "status");
            agentBody.appendChild(signInNote);
          }
        }
      }
      if (["grok-build", "mcode"].indexOf(agent.kind) >= 0 && list.host && typeof list.host.refreshAgentAuth === "function" &&
          (agent.kind === "grok-build" || agent.authRefresh)) {
        var authControls = el("div");
        authControls.setAttribute("data-acp-auth-controls", agent.kind);
        var authBusy = state.loadingAuth.has(agent.kind) || agent.authRefresh && agent.authRefresh.status === "refreshing";
        var authButton = el("button", authBusy ? "Refreshing session…" : agent.authRefresh ? "Refresh session" : "Recheck Grok login");
        authButton.type = "button";
        authButton.setAttribute("aria-label", authBusy ? "Refreshing session" : agent.authRefresh ? "Refresh session" : "Recheck Grok login");
        authButton.setAttribute("data-acp-agent-action", "session");
        authButton.setAttribute("data-acp-focus", agent.kind + ":refresh-auth");
        authButton.disabled = !!authBusy;
        if (agent.authRefresh) explainCouncilControl(authButton,
          "Check or renew the session using the installed CLI in a sandbox. Sends no model prompts.");
        authButton.addEventListener("click", (function (kind) { return function () { refreshAgentAuth(key, kind); }; })(agent.kind));
        authControls.appendChild(authButton);
        if (agent.authRefresh && typeof list.host.setAgentAuthAutomatic === "function") {
          var autoLabel = el("label");
          autoLabel.setAttribute("data-acp-auth-toggle", "");
          var autoAuth = el("input"); autoAuth.type = "checkbox";
          autoAuth.setAttribute("aria-label", "Auto refresh");
          autoAuth.checked = agent.authRefresh.automatic;
          autoAuth.disabled = state.loadingAuthSettings.has(agent.kind);
          autoAuth.setAttribute("data-acp-focus", agent.kind + ":auto-auth");
          explainCouncilControl(autoLabel, "Renew this session near expiry while Desktop is running. This app-wide preference persists across restarts and sends no model prompts.", autoAuth);
          autoAuth.addEventListener("change", (function (kind, input) { return function () { setAgentAuthAutomatic(key, kind, input.checked); }; })(agent.kind, autoAuth));
          autoLabel.appendChild(autoAuth); autoLabel.appendChild(el("span", "Auto refresh")); authControls.appendChild(autoLabel);
        }
        agentActions.appendChild(authControls);
        if (agent.authRefresh) {
          var messages = { unknown: "", current: "Auth current", refreshed: "Auth refreshed", refreshing: "Refreshing auth…",
            "needs-login": "Sign in from a terminal, then refresh your session.", "retry-later": "Session refresh failed. Check the connection or retry.", paused: "Automatic refresh is paused; settings need attention." };
          var authText = messages[agent.authRefresh.status] || "";
          if (agent.authRefresh.cleanupUnconfirmed) authText = (authText ? authText + " · " : "") + "Process cleanup unconfirmed";
          if (!agent.authRefresh.automatic && agent.authRefresh.status !== "paused") authText = (authText ? authText + " · " : "") + "Auto refresh off";
          if (authText) {
            var authStatus = el("small", authText); authStatus.setAttribute("role", "status");
            authStatus.setAttribute("data-acp-auth-refresh-status", agent.authRefresh.status);
            if (agent.authRefresh.reasonCode) authStatus.title = agent.authRefresh.reasonCode;
            (agent.authRefresh.cleanupUnconfirmed || ["needs-login", "retry-later", "paused"].includes(agent.authRefresh.status) ? agentAlerts : agentBody).appendChild(authStatus);
          }
        }
      }
      // One block per model choice holds its card, folder, write target,
      // process access and options. Agent-level notes stay in the agent body.
      var choices = [];
      var noModelChoices = !!(state.configs.get(agent.kind) && state.configs.get(agent.kind).noChoices);
      if (state.selected.has(agent.kind) && !noModelChoices && (agent.eligible || state.configs.has(agent.kind))) {
        choices[0] = createChoiceBlock(state, key, agent, 0, currentConfig(state, agent), modelColors);
        agentBody.appendChild(choices[0].block);
      }
      if (agent.eligible && state.selected.has(agent.kind) && !noModelChoices) {
        var current = currentConfig(state, agent) || { modelId: "", effortId: "" };
        var savedOpenCodeProvider = savedOpenCodeProviderToCheck(agent, current);
        if (agent.kind === "opencode" && !pauseAll && !state.loadingModels.has(agent.kind)) {
          // A collapsed saved choice has no visible provider select to trigger its check.
          var uncheckedProvider = [current].concat(current.alternatives || []).map(function (choice) {
            return savedOpenCodeProviderToCheck(agent, choice);
          }).find(function (providerId) {
            return providerId && !openCodeProviderStatus(state, providerId) &&
              !state.openCodeCheckedProviders?.has(openCodeProviderKey(state, providerId));
          });
          if (uncheckedProvider) checkDisplayedOpenCodeProvider(key, agent, row, uncheckedProvider);
        }
        var configRow = choices[0].fields;
        var selectedProvider = agent.kind === "opencode" ?
          current.providerId || (current.modelId ? current.modelId.split("/")[0] : "") : "";
        if (agent.kind === "opencode") {
          var providerModels = agent.availableModelCatalog.concat(agent.modelOptions.filter(function (model) {
            return !agent.availableModelCatalog.some(function (listed) { return listed.id === model.id; });
          }));
          var providerIds = Array.from(new Set(providerModels.map(function (model) {
            return typeof model.id === "string" ? model.id.split("/")[0] : "";
          }).filter(Boolean))).sort();
          var callableProviderIds = {};
          agent.modelOptions.forEach(function (model) {
            if (model && typeof model.id === "string") callableProviderIds[model.id.split("/")[0]] = true;
          });
          var providerSelect = el("select"), providerEmpty = el("option", "Choose provider");
          providerEmpty.value = "";
          providerSelect.setAttribute("aria-label", "OpenCode provider");
          providerSelect.setAttribute("data-acp-focus", agent.kind + ":provider");
          providerSelect.appendChild(providerEmpty);
          for (var pi = 0; pi < providerIds.length; pi++) {
            var providerOption = el("option",
              openCodeProviderLabel(state, providerIds[pi], callableProviderIds[providerIds[pi]]));
            providerOption.value = providerIds[pi];
            providerSelect.appendChild(providerOption);
          }
          providerSelect.value = providerIds.includes(selectedProvider) ? selectedProvider : "";
          providerSelect.setAttribute("data-acp-provider", "");
          providerSelect.addEventListener("change", (function (agent) { return function (event) {
            var kind = agent.kind, providerId = event.currentTarget.value;
            var previous = state.configs.get(kind) || {};
            var nextPrimary = Object.assign({}, previous, { providerId: providerId, modelId: "", effortId: "",
              catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision });
            delete nextPrimary.choiceId;
            state.configs.set(kind, nextPrimary);
            clearWriteChoice(state, kind, previous);
            state.note = ""; state.noteTone = "neutral";
            render(key, null, true);
            signal();
            checkMissingOpenCodeProvider(key, agent, providerId);
          }; })(agent));
          var providerField = el("label", "Provider");
          providerField.setAttribute("data-acp-field", "");
          providerField.setAttribute("data-acp-provider-field", "");
          providerField.appendChild(providerSelect);
          configRow.appendChild(providerField);
          var providerStatusNote = !callableProviderIds[providerSelect.value] && openCodeProviderStatusNote(state, providerSelect.value);
          if (providerStatusNote) configRow.appendChild(providerStatusNote);
          if (agentExpanded && !choices[0].body.hidden) checkDisplayedOpenCodeProvider(key, agent, providerSelect);
        }
        var modelSelect = el("select"), modelEmpty = el("option", "Choose model");
        modelEmpty.value = "";
        modelSelect.setAttribute("aria-label", agent.label + " model");
        modelSelect.setAttribute("data-acp-focus", agent.kind + ":model");
        modelSelect.appendChild(modelEmpty);
        var shownModels = ["opencode", "claude-code"].includes(agent.kind) && agent.availableModelCatalog.length
          ? agent.availableModelCatalog.concat(agent.modelOptions.filter(function (model) {
              return !agent.availableModelCatalog.some(function (listed) { return listed.id === model.id; });
            })) : agent.modelOptions;
        var callableModels = new Map(agent.modelOptions.map(function (model) { return [model.id, model]; }));
        for (var mi = 0; mi < shownModels.length; mi++) {
          var offeredModel = shownModels[mi];
          if (!offeredModel || typeof offeredModel.id !== "string") continue;
          if (isHiddenModelOption(agent, offeredModel.id, current.modelId)) continue;
          if (agent.kind === "opencode" && offeredModel.id.split("/")[0] !== selectedProvider) continue;
          var callableModel = callableModels.get(offeredModel.id);
          var callable = !!callableModel;
          var claudeCheckFailed = agent.kind === "claude-code" && offeredModel.selectionFailure?.code === "REMOTE_ERROR";
          var modelOption = el("option", (offeredModel.label || offeredModel.id) +
            (callable ? "" : claudeCheckFailed ? " · Model check failed" :
              agent.kind === "claude-code" ? " · Needs ACP check" : " · CLI-listed only"));
          modelOption.value = offeredModel.id;
          modelOption.disabled = !callable;
          if (!callable) modelOption.title = claudeCheckFailed
            ? "Claude listed this model, but selecting it failed during the last ACP model check. Refresh models to retry."
            : agent.kind === "claude-code" ? "Refresh models to check whether Claude accepts this model over ACP."
              : "Listed by OpenCode CLI; refresh to make this selection available";
          modelSelect.appendChild(modelOption);
        }
        modelSelect.value = current.modelId;
        modelSelect.disabled = agent.kind === "opencode" && !selectedProvider;
        modelSelect.addEventListener("change", (function (kind, providerId, catalogRevision, runtimeRevision, options) { return function (event) {
          // A model the host offers with exactly one reasoning effort states a
          // fact, not a choice: Haiku 4.5 advertises only "Not adjustable".
          // Requiring the owner to pick that non-choice made the model
          // unusable, because submission refuses any agent whose effort is
          // still unset. Adopt the sole option; leave a real choice unset.
          var picked = options.find(function (entry) { return entry.id === event.currentTarget.value; });
          var sole = picked && picked.effortOptions && picked.effortOptions.length === 1 &&
            typeof picked.effortOptions[0].id === "string" ? picked.effortOptions[0].id : "";
          var previous = state.configs.get(kind) || {};
          clearModelRoleSelections(state, kind, previous);
          var nextPrimary = Object.assign({}, previous, { providerId: providerId, modelId: event.currentTarget.value, effortId: sole, catalogRevision: catalogRevision, runtimeRevision: runtimeRevision });
          if (nextPrimary.modelId !== previous.modelId) delete nextPrimary.allowedReasoningEfforts;
          ensureDistinctChoiceId(state.configs, kind, nextPrimary, -1);
          state.configs.set(kind, nextPrimary);
          clearWriteChoice(state, kind, previous);
          state.note = ""; state.noteTone = "neutral";
          render(key, null, true);
          signal();
        }; })(agent.kind, selectedProvider, agent.catalogRevision, agent.runtimeRevision, agent.modelOptions));
        var modelField = el("label", "Model");
        modelField.setAttribute("data-acp-field", "");
        modelField.appendChild(modelSelect);
        configRow.appendChild(modelField);
        var selectedModel = agent.modelOptions.find(function (model) { return model.id === current.modelId; });
        var effortSelect = el("select"), effortEmpty = el("option", "Choose reasoning effort");
        effortEmpty.value = "";
        effortSelect.setAttribute("aria-label", agent.label + " reasoning effort");
        effortSelect.setAttribute("data-acp-focus", agent.kind + ":effort");
        effortSelect.appendChild(effortEmpty);
        var displayEfforts = displayReasoningEfforts(agent, selectedModel);
        for (var ei = 0; ei < displayEfforts.length; ei++) {
          var offeredEffort = displayEfforts[ei];
          if (!offeredEffort || typeof offeredEffort.id !== "string") continue;
          var effortOption = el("option", offeredEffort.label || offeredEffort.id);
          effortOption.value = offeredEffort.id;
          effortSelect.appendChild(effortOption);
        }
        effortSelect.value = current.effortId;
        effortSelect.disabled = !selectedModel;
        effortSelect.addEventListener("change", (function (kind, providerId, modelId, catalogRevision, runtimeRevision) { return function (event) {
          var previous = state.configs.get(kind) || {};
          clearModelRoleSelections(state, kind, previous);
          var nextPrimary = Object.assign({}, previous, { providerId: providerId, modelId: modelId, effortId: event.currentTarget.value, catalogRevision: catalogRevision, runtimeRevision: runtimeRevision });
          if (Array.isArray(nextPrimary.allowedReasoningEfforts))
            nextPrimary.allowedReasoningEfforts = nextPrimary.allowedReasoningEfforts.filter(function (id) { return id !== nextPrimary.effortId; });
          ensureDistinctChoiceId(state.configs, kind, nextPrimary, -1);
          state.configs.set(kind, nextPrimary);
          clearWriteChoice(state, kind, previous);
          state.note = ""; state.noteTone = "neutral";
          render(key, null, true);
          signal();
        }; })(agent.kind, selectedProvider, current.modelId, agent.catalogRevision, agent.runtimeRevision));
        var effortField = el("label", "Reasoning effort");
        effortField.setAttribute("data-acp-field", "");
        effortField.appendChild(effortSelect);
        configRow.appendChild(effortField);
        renderAllowedReasoningEfforts(configRow, agent, selectedModel, current, agent.kind,
          (function (kind) { return function (allowed) {
            var previous = state.configs.get(kind);
            if (!previous) return;
            state.configs.set(kind, Object.assign({}, previous, {
              allowedReasoningEfforts: allowed, effortAccess: reasoningEffortAccess(state, kind, previous),
            }));
            signal();
          }; })(agent.kind));
       if (agent.kind === "codex-acp") {
          var fastSupportedPrimary = !!(selectedModel && (selectedModel.supportsFastMode === true || (Array.isArray(selectedModel.fastModeOptions) && selectedModel.fastModeOptions.length > 0)));
          if (fastSupportedPrimary) {
            var fastCheck = el("input");
            fastCheck.type = "checkbox";
            fastCheck.setAttribute("data-acp-fast-mode-toggle", "");
            fastCheck.setAttribute("aria-label", "Fast mode");
            fastCheck.setAttribute("data-acp-focus", agent.kind + ":fast-mode");
            fastCheck.checked = current.fastMode === true;
            fastCheck.disabled = !agent.eligible || !current.modelId || !current.effortId;
            fastCheck.addEventListener("change", (function (kind, providerId, modelId, effortId, catalogRevision, runtimeRevision) { return function (event) {
              var previous = state.configs.get(kind) || {};
              clearModelRoleSelections(state, kind, previous);
              var next = Object.assign({}, previous, { providerId: providerId, modelId: modelId, effortId: effortId, catalogRevision: catalogRevision, runtimeRevision: runtimeRevision });
              if (event.currentTarget.checked) next.fastMode = true;
              else delete next.fastMode;
              state.configs.set(kind, next);
              clearWriteChoice(state, kind, previous);
              state.note = ""; state.noteTone = "neutral";
              render(key, null, true);
              signal();
            }; })(agent.kind, selectedProvider, current.modelId, current.effortId, agent.catalogRevision, agent.runtimeRevision));
            configRow.appendChild(fastModeRow(fastCheck));
          } else if (current.fastMode === true && current.modelId) {
            // Model changed to one that no longer advertises fast-mode: clear the stale opt-in.
            var cleared = Object.assign({}, current); delete cleared.fastMode;
            state.configs.set(agent.kind, cleared);
          }
        }
        var primarySlowChoice = modelWaitChoice(agent, current.modelId);
        if (primarySlowChoice) configRow.appendChild(primarySlowChoice);
        var primaryAutoChoice = autoCompactChoice(agent, current.modelId);
        if (primaryAutoChoice) configRow.appendChild(primaryAutoChoice);
        var selectedStillOffered = selectedModel && selectedModel.effortOptions.some(function (entry) { return entry.id === current.effortId; });
        if (current.modelId && current.effortId && selectedStillOffered && current.runtimeRevision !== agent.runtimeRevision) {
          agentAlerts.appendChild(el("small", "This agent's runtime changed. Review and confirm its model and effort before sending."));
          var confirmChoice = el("button", "Confirm " + agent.label + " selection");
          confirmChoice.type = "button";
          confirmChoice.setAttribute("data-acp-focus", agent.kind + ":confirm");
          confirmChoice.addEventListener("click", (function (kind, choice, catalogRevision, runtimeRevision) { return function () {
            state.configs.set(kind, Object.assign({}, choice, { catalogRevision: catalogRevision, runtimeRevision: runtimeRevision }));
            render(key);
            signal();
          }; })(agent.kind, current, agent.catalogRevision, agent.runtimeRevision));
          choices[0].body.appendChild(confirmChoice);
        } else if (savedOpenCodeProvider) {
          agentAlerts.appendChild(openCodeProviderStatusNote(state, savedOpenCodeProvider, true));
        } else if (current.modelId && !selectedModel) {
          var invalidModel = el("small", "The selected model is no longer offered. Choose an available model before sending.");
          invalidModel.setAttribute("data-acp-severity", "error");
          agentAlerts.appendChild(invalidModel);
        } else if (current.effortId && !selectedStillOffered) {
          var invalidEffort = el("small", "The selected reasoning effort is no longer offered. Choose an available effort before sending.");
          invalidEffort.setAttribute("data-acp-severity", "error");
          agentAlerts.appendChild(invalidEffort);
        }
        if (agent.kind === "opencode" && agent.availableModelCatalog.length)
          choices[0].body.appendChild(el("small", agent.availableModelCatalog.length + " models listed by OpenCode at " + agent.availableModelCatalogObservedAt + ". " + agent.modelOptions.length + " are selectable with the current provider routes."));
        choices[0].body.appendChild(el("small", agent.modelDiscovery && agent.modelDiscovery.observedAt ? "Options from ACP session at " + agent.modelDiscovery.observedAt : "Live ACP model options unavailable"));
      } else if (state.selected.has(agent.kind) && state.configs.has(agent.kind) && !noModelChoices) {
        // A catalog or admission can lapse while the user is composing. Keep
        // the exact saved choice visible, but never present it as callable.
        var saved = state.configs.get(agent.kind);
        var savedFields = el("div");
        savedFields.setAttribute("data-acp-config", "");
        savedFields.setAttribute("data-acp-saved-config", "");
        if (agent.kind === "opencode" && saved.providerId) {
          var savedProvider = el("label", "Provider");
          savedProvider.setAttribute("data-acp-field", "");
          savedProvider.setAttribute("data-acp-provider-field", "");
          var savedProviderSelect = el("select");
          savedProviderSelect.setAttribute("aria-label", agent.label + " saved provider");
          var savedProviderOption = el("option", saved.providerId);
          savedProviderOption.value = saved.providerId;
          savedProviderSelect.appendChild(savedProviderOption);
          savedProviderSelect.value = saved.providerId;
          savedProviderSelect.disabled = true;
          savedProvider.appendChild(savedProviderSelect);
          savedFields.appendChild(savedProvider);
        }
        for (var savedField of [{ title: "Saved model (refresh to edit)", value: saved.modelId, label: agent.label + " saved model" },
          { title: "Saved reasoning effort (refresh to edit)", value: saved.effortId, label: agent.label + " saved reasoning effort" }]) {
          var field = el("label", savedField.title);
          field.setAttribute("data-acp-field", "");
          var select = el("select");
          select.setAttribute("aria-label", savedField.label);
          var option = el("option", savedField.value || "Not chosen");
          option.value = savedField.value || "";
          select.appendChild(option);
          select.value = option.value;
          select.disabled = true;
          field.appendChild(select);
          savedFields.appendChild(field);
        }
        choices[0].body.appendChild(savedFields);
        choices[0].body.appendChild(el("small", checkingAgent ? "Saved choice; checking this agent before it can be used." :
          "Saved choice, not currently callable. Refresh models or resolve this agent's status; Send will recheck its runtime."));
      }
      if (state.selected.has(agent.kind))
        renderAlternativeChoices(state, key, agent, currentConfig(state, agent), agentBody, choices, modelColors);
      if (state.selected.has(agent.kind) && !noModelChoices) {
        var writeChoice = currentConfig(state, agent);
        state.nativeWrites = state.nativeWrites || new Map();
        var writeIndex = -1;
        for (var writeTuple of writeChoice ? [writeChoice].concat(writeChoice.alternatives || []) : []) {
          writeIndex += 1;
          var tupleBody = choices[writeIndex] ? choices[writeIndex].body : agentBody;
          var writable = !!(!state.projectContextPending && agent.eligible &&
            agent.capabilities && agent.capabilities.isolatedWorktree);
          // A pending project or an agent that is still being checked leaves
          // the mount undecided. A settled agent keeps whatever it has.
          var writesSettled = state.projectContextPending !== true && agent.eligible === true &&
            checkingAgent !== true;
          var writeKey = choiceStateKey(agent.kind, writeTuple);
          var rawTupleKey = JSON.stringify([agent.kind, writeTuple.modelId, writeTuple.effortId]);
          // The process access choice decides whether a sandbox applies at
          // all, so it is resolved first. The workspace and write options are
          // then titled for the mode this choice actually runs in, and never
          // read as the process access choice itself.
          var renderedChoice = choices[writeIndex];
          var trustedBox = optId(writeTuple.modelId) && optId(writeTuple.effortId)
            ? renderTrustedHostChoice({ agentKind: agent.kind, modelId: writeTuple.modelId,
              effortId: writeTuple.effortId, key: writeKey, writable: writable,
              capabilities: agent.capabilities, settled: writesSettled,
              modelColor: modelColors.get(writeTuple.modelId) }, renderedChoice)
            : null;
          var executionMode = trustedBox ? trustedBox.getAttribute("data-acp-execution-mode") : "sandboxed";
          var trustedRun = executionMode === "trusted-full-host";
          var trustedUnavailable = executionMode === "trusted-full-host-unavailable";
          if (renderedChoice && renderedChoice.access && trustedBox) {
            renderedChoice.access.textContent = trustedUnavailable ? "Trusted full host unavailable"
              : !writesSettled ? (checkingAgent || state.projectContextPending ? "Access pending" : "Access unavailable")
              : trustedRun ? "Trusted full host · desktop-account access" : "Sandboxed";
            var readinessTone = checkingAgent || state.projectContextPending ? "pending" : "unavailable";
            renderedChoice.access.setAttribute("data-acp-choice-summary-state", trustedUnavailable ? "unavailable"
              : !writesSettled ? readinessTone
              : trustedRun ? "trusted-full-host" : "ordinary");
            var workspaceSummary = writesSettled
              ? choiceWorkspaceSummary(state, writeKey, writable, agent.capabilities)
              : { label: "Workspace pending or unavailable", tone: readinessTone };
            renderedChoice.workspace.textContent = workspaceSummary.label;
            renderedChoice.workspace.setAttribute("data-acp-choice-summary-state", workspaceSummary.tone);
          }
          if (trustedBox) tupleBody.appendChild(trustedBox);
          if (agent.kind === "deepseek" && choices[writeIndex] && optId(writeTuple.modelId) && optId(writeTuple.effortId))
            tupleBody.appendChild(renderDeepSeekTeamwork(state, key, agent, rawTupleKey, writeIndex + 1));
          var sandboxBox = el("fieldset");
          sandboxBox.setAttribute("data-acp-sandbox-options", "");
          sandboxBox.setAttribute("data-acp-sandbox-options-key", writeKey);
          sandboxBox.setAttribute("data-acp-sandbox-mode", executionMode);
          sandboxBox.appendChild(el("legend", "Workspace and file edits"));
          var assignedWriteFolder = assignedFolderFor(state, writeKey);
          var pickingExistingFolder = !state.projectRoot &&
            (assignedWriteFolder !== null || state.workspaceFolderDrafts?.has(writeKey));
          var selectedWriterTarget = assignedWriteFolder ? "isolated-worktree" : writerTargetFor(state, writeKey);
          var writesOn = writable && assignedWriteFolder === null && state.nativeWrites.get(writeKey) === true;
          var savedOutputPath = state.outputFolders?.get(writeKey);
          var separateOutputAvailable = !trustedRun && !trustedUnavailable && !pickingExistingFolder && assignedWriteFolder === null &&
            (writesOn ? selectedWriterTarget === "isolated-worktree" : !!state.projectRoot && writesSettled);
          if (renderedChoice) {
            appendProjectCheckoutDetails(renderedChoice.workspaceSummary, state, "Source branch",
              "checkout-copy-" + writeKey);
            appendWorkspacePaths(renderedChoice.workspaceSummary, assignedWriteFolder?.path,
              separateOutputAvailable ? savedOutputPath : null, "checkout-copy-" + writeKey,
              projectScopeLine(state, writeKey));
          }
          var editBox = el("fieldset");
          editBox.setAttribute("data-acp-file-edits", "");
          editBox.setAttribute("data-acp-writer-target", "");
          editBox.setAttribute("data-acp-writer-target-key", writeKey);
          editBox.hidden = !!state.projectRoot && assignedWriteFolder !== null;
          var workspaceLegend = el("legend", trustedRun ? "Working folder and edit target" : "Workspace access");
          if (trustedRun && state.projectRoot) {
            workspaceLegend.appendChild(createHelpButton("the working folder and edit target",
              "The agent session starts in the selected folder, just like changing to it in a terminal before launching the agent. The current-checkout edit option starts in the same project folder and records it as the ACP edit target. The isolated worktree option starts in a separate Git worktree. All choices use your desktop account’s file permissions.",
              "workspace-project-help-" + writeKey));
          }
          editBox.appendChild(workspaceLegend);
          var accessName = "codex-acp-writer-target-" + (++writerTargetSequence);
          var checkoutCapable = !!(agent.capabilities && agent.capabilities.nativeCurrentBranch);
          var accessOptions = trustedRun
            ? (state.projectRoot
              ? [["read-only", "Project folder as working directory",
                  "The agent starts in " + state.projectRoot + ". Trusted full host still lets the agent edit files your account can write.",
                  "Use this when you want commands and relative paths to start in the project folder. Choose Request edits in the current checkout when you want ACP to record that checkout as the edit target. Both choices use your desktop account’s permissions."],
                ["isolated-worktree", "Request edits in an isolated worktree", "Start in a separate worktree.",
                  "Use this for project changes you want to review before bringing them into your checkout. ACP prepares a separate Git worktree and starts the agent there. The process retains your desktop account’s permissions."],
                ["current-branch", "Request edits in the current checkout",
                  checkoutCapable ? "ACP also records this same checkout as the destination for the agent’s edits, including edits to uncommitted files." : "Unavailable until this ACP route supports checkout writes.",
                  "Use this when edits should go directly into your checked-out files. ACP starts the agent in the project checkout and records it as the edit target. Existing local changes are part of that checkout."]]
              : [["read-only", "Private starting folder", "Desktop creates a working folder for this chat when the agent starts.",
                  "Use this when you want Desktop to provide the initial working folder. Relative paths start there. To place reports somewhere specific, give the agent an absolute path your desktop account can write."],
                ["existing-folder", "Existing folder", "Start in a folder you choose.",
                  "Use this when you already have the files or tools you want to work from. Enter the folder’s absolute path below. The agent starts there and keeps the access of your desktop account."]])
            : (state.projectRoot
              ? [["read-only", projectCheckoutReadLabel(state), "The sandbox mounts the project read-only."],
                ["isolated-worktree", "Edit in an isolated worktree", "Edits go to a separate copy of the project."],
                ["current-branch", "Edit current checkout",
                  checkoutCapable ? "Edits go directly into your checked-out files." : "Unavailable until this ACP route supports checkout writes."]]
              : [["read-only", "Review or discuss", "Review without a writable host workspace. The sandbox can still use its own temporary and session files.",
                  "Choose this for analysis, planning or a response in chat. ACP leaves host workspace writes and the report mount off. The sandbox can still keep temporary and session files. Each adapter controls which tools the agent can use."],
                ["isolated-worktree", "Create files in a private workspace", "Desktop prepares a writable workspace for this agent at launch. Use it for drafts, reports or other files.",
                  "Choose this for drafts, scripts or reports without a project. Desktop prepares an empty writable folder at /workspace when the agent launches. To keep reports in a location you choose, set the parent folder under Separate report output. For your own working folder, select Work in an existing folder."],
                ["existing-folder", "Work in an existing folder", "Choose your own existing folder, then pick read-only or read and write.",
                  "Choose this to inspect or edit files in a folder you already have. Pick it with the folder picker. The sandbox starts with read-only access. Select Read and write if this agent supports it and you want edits there. Use the private workspace option if you need a separate report folder."]]);
          accessOptions.forEach(function (option) {
            var value = option[0];
            var label = el("label");
            label.setAttribute("data-acp-workspace-option", value);
            if (value === "isolated-worktree") label.setAttribute("data-acp-write-choice", "");
            var radio = el("input");
            radio.type = "radio"; radio.name = accessName; radio.value = value;
            radio.checked = pickingExistingFolder ? value === "existing-folder"
              : value === "read-only" ? !writesOn || trustedRun && !state.projectRoot
                : writesOn && selectedWriterTarget === value;
            radio.disabled = state.submitting === true ||
              ((value === "isolated-worktree" || value === "current-branch") && !writable) ||
              (value === "current-branch" && !checkoutCapable);
            radio.setAttribute("data-acp-writer-target-choice", value);
            radio.setAttribute("data-acp-workspace-access", value);
            radio.setAttribute("data-acp-focus", "writer-target-" + writeKey + "-" + value);
            radio.addEventListener("change", (function (tupleKey, target, input) { return function () {
              if (input.disabled || !input.checked) return;
              if (target === "existing-folder") {
                var owner = Array.from(state.nodes).find(function (node) { return node.contains(input); });
                state.workspaceFolderDrafts = state.workspaceFolderDrafts || new Set();
                state.workspaceFolderDrafts.add(tupleKey);
                if (state.projectFolders) state.projectFolders.delete(tupleKey);
                render(key, null, true);
                focusInOwner(owner, [tupleKey + ":workspace-path"]);
                signal();
                return;
              }
              if (!state.projectRoot) {
                state.workspaceFolderDrafts?.delete(tupleKey);
                state.assignedFolders?.delete(tupleKey);
              }
              if (target === "read-only") state.nativeWrites.delete(tupleKey);
              else {
                if (assignedFolderFor(state, tupleKey) !== null) {
                  state.assignedFolders.delete(tupleKey);
                  if (state.writerTargets) state.writerTargets.delete(tupleKey);
                }
                state.nativeWrites.set(tupleKey, true);
                state.writerTargets = state.writerTargets || new Map();
                if (target === "current-branch") state.writerTargets.set(tupleKey, target);
                else state.writerTargets.delete(tupleKey);
              }
              state.writePreferences = state.writePreferences || new Map();
              state.writePreferences.set(tupleKey, target !== "read-only");
              state.projectWriteOverrides = state.projectWriteOverrides || new Set();
              state.projectWriteOverrides.add(tupleKey);
              render(key, null, true);
              signal();
            }; })(writeKey, value, radio));
            label.appendChild(radio);
            var title = el("span", option[1]);
            title.setAttribute("data-acp-workspace-option-title", "");
            label.appendChild(title);
            var desc = el("small", option[2]);
            desc.setAttribute("data-acp-workspace-option-desc", "");
            label.appendChild(desc);
            if (state.projectRoot && value !== "existing-folder") {
              var checkoutMeta = el("span");
              checkoutMeta.setAttribute("data-acp-checkout-meta", "");
              // A sandboxed read-only mount shows files from this source checkout, so it
              // names the same source branch as the choice preview. The trusted folder
              // option keeps its path-only row.
              var checkoutBranchLabel = value === "read-only" ? (trustedRun ? null : "Source branch")
                : value === "isolated-worktree" ? "Source branch" : "Current branch";
              appendProjectCheckoutDetails(checkoutMeta, state, checkoutBranchLabel);
              label.appendChild(checkoutMeta);
            }
            if (option[3]) {
              var optionRow = el("div");
              optionRow.setAttribute("data-acp-workspace-option-with-help", "");
              optionRow.appendChild(label);
              optionRow.appendChild(createHelpButton(option[1], option[3], "workspace-choice-help-" + writeKey + "-" + value));
              editBox.appendChild(optionRow);
            } else editBox.appendChild(label);
          });
          if (!state.projectRoot)
            editBox.appendChild(el("small", "Isolated worktree and current checkout require a project chat."));
          var accessHint = el("small", !writable && !writesOn
            ? "Waiting for this model to become ready before its write target can be used."
            : selectedWriterTarget === "current-branch" && writesOn
              ? (checkoutCapable ? "This model can change the current checkout, including uncommitted files."
                : "Current checkout is unavailable for this model. Choose the isolated option before Send.")
              : "");
          accessHint.setAttribute("data-acp-writer-target-hint", "");
          accessHint.setAttribute("aria-live", "polite");
          if (accessHint.textContent) editBox.appendChild(accessHint);
          sandboxBox.appendChild(editBox);
          var workspaceDisabledReason = state.projectRoot || pickingExistingFolder ? null
            : trustedRun ? "Select Existing folder to choose your own starting directory."
              : writesOn ? "Desktop prepares this workspace. Select Work in an existing folder to use your own."
                : "Review or discuss uses the sandbox’s default workspace. Select Work in an existing folder to choose one.";
          sandboxBox.appendChild(renderAssignedFolder(state, key, agent, writeKey, workspaceDisabledReason, render, signal));
          var projectFolderBox = renderProjectFolder(state, key, agent, writeKey, render, signal);
          if (projectFolderBox) sandboxBox.appendChild(projectFolderBox);
          var reportDisabledReason = separateOutputAvailable ? null
            : trustedRun || trustedUnavailable ? "This field supplies a sandbox mount. In Trusted full host, give the agent an absolute report destination your desktop account can write."
              : state.projectRoot ? "Use the read-only project checkout or an isolated worktree with the default workspace to enable a separate report folder."
                : pickingExistingFolder ? "This option uses the existing folder as the workspace. Select Create files in a private workspace to enable a separate report folder."
                  : "Review or discuss leaves report output off. Select Create files in a private workspace to enable it.";
          sandboxBox.appendChild(renderOutputFolder(state, key, agent, writeKey, reportDisabledReason, trustedRun || trustedUnavailable, render, signal));
          var extras = el("details");
          extras.setAttribute("data-acp-workspace-extras", "");
          extras.appendChild(el("summary", "Tool settings"));
          state.workspaceExtras = state.workspaceExtras || new Map();
          extras.open = state.workspaceExtras.get(writeKey) === true;
          extras.addEventListener("toggle", (function (details, tupleKey) {
            return function () { state.workspaceExtras.set(tupleKey, details.open); };
          })(extras, writeKey));
          if (agent.capabilities && agent.capabilities.toolNetworkIsolation) {
            state.toolNetworkDisabled = state.toolNetworkDisabled || new Map();
            var networkGroup = el("fieldset"); networkGroup.setAttribute("data-acp-tool-network-group", "");
            networkGroup.appendChild(el("legend", "Tool networking"));
            var networkLabel = el("label"); networkLabel.setAttribute("data-acp-tool-network-choice", "");
            var networkCheck = el("input"); networkCheck.type = "checkbox";
            networkCheck.checked = state.toolNetworkDisabled.get(writeKey) === true;
            // Trusted full host runs outside the sandbox, so its tool network cannot be isolated.
            var networkTrusted = !!(state.trustedHostChoices && state.trustedHostChoices.has(writeKey));
            // Session start enforces this policy. A verified sandbox whose model catalog
            // only needs a refresh may record it now; Send still requires readiness.
            var networkPolicyPending = agent.eligible !== true && agent.capabilities.toolNetworkPolicyPending === true;
            networkCheck.disabled = !(agent.eligible === true || networkPolicyPending) || state.submitting === true || networkTrusted;
            networkCheck.setAttribute("data-acp-tool-network-disabled", writeKey);
            networkCheck.addEventListener("change", (function (tupleKey) { return function (event) {
              if (event.currentTarget.checked) state.toolNetworkDisabled.set(tupleKey, true);
              else state.toolNetworkDisabled.delete(tupleKey);
              render(key); signal();
            }; })(writeKey));
            networkLabel.appendChild(networkCheck);
            networkLabel.appendChild(el("span", " Disable tool networking"));
            networkGroup.appendChild(networkLabel);
            networkGroup.appendChild(el("small", "Model connections stay available. Web search, external MCP servers, and host diagnostics are unavailable when tool networking is disabled."));
            var networkNote = networkTrusted ? "Unavailable with trusted full host, which runs outside the sandbox, so tool networking cannot be isolated. Choose the sandbox to use this option." :
              state.submitting === true ? "Available after the current send finishes." :
              networkPolicyPending ? "Saved for this choice. It applies when the sandboxed session starts after " + agent.label + " models are refreshed." :
              !agent.eligible ? "Available after " + agent.label + " is ready." : "";
            if (networkNote) {
              var networkStatus = el("small", networkNote);
              networkStatus.setAttribute("data-acp-tool-network-state", networkTrusted ? "trusted-full-host" : networkPolicyPending ? "pending" : "unavailable");
              networkGroup.appendChild(networkStatus);
            }
            extras.appendChild(networkGroup);
          }
          if (extras.children.length > 1) sandboxBox.appendChild(extras);
          var nextWorkspace = choiceWorkspaceSummary(state, writeKey, writable, agent.capabilities);
          var nextSend = el("div");
          nextSend.setAttribute("data-acp-workspace-plan", "");
          nextSend.setAttribute("aria-live", "polite");
          nextSend.appendChild(el("strong", "On next Send"));
          nextSend.appendChild(el("span", trustedUnavailable
            ? "Trusted full host is unavailable. Choose an available mode or target."
            : (trustedRun ? "Trusted full host · " : "Sandboxed · ") + nextWorkspace.label));
          appendWorkspacePaths(nextSend, assignedWriteFolder?.path, separateOutputAvailable ? savedOutputPath : null,
            undefined, projectScopeLine(state, writeKey));
          var workspacePlanHint = el("small", trustedRun
            ? "The process has your desktop account’s file, Git, and network access."
            : trustedUnavailable ? "Send is held until this access choice is resolved."
              : "The sandbox enforces this workspace choice. Git metadata stays read-only.");
          if (!trustedRun && !trustedUnavailable) workspacePlanHint.setAttribute("data-acp-workspace-plan-hint", "");
          nextSend.appendChild(workspacePlanHint);
          sandboxBox.appendChild(nextSend);
          // Nest Workspace and writes inside the selected Sandboxed or Trusted
          // full host option as a keyboard-accessible, collapsed-by-default accordion.
          var workspaceExpanded = state.workspaceDetails && state.workspaceDetails.get(writeKey) === true;
          var workspaceBodyId = pickerDisclosureId("codex-acp-workspace-body", ++accessDetailSerial);
          var workspaceAccordion = el("div");
          workspaceAccordion.setAttribute("data-acp-workspace-accordion", "");
          workspaceAccordion.setAttribute("data-acp-workspace-key", writeKey);
          workspaceAccordion.setAttribute("data-acp-workspace-mode", executionMode);
          workspaceAccordion.setAttribute("data-acp-expanded", String(workspaceExpanded));
          var workspaceHeader = el("div");
          workspaceHeader.setAttribute("data-acp-workspace-header", "");
          var workspaceToggle = el("button", workspaceExpanded ? "Hide workspace and writes" : "Show workspace and writes");
          workspaceToggle.type = "button";
          workspaceToggle.setAttribute("data-acp-workspace-toggle", writeKey);
          workspaceToggle.setAttribute("data-acp-focus", "workspace-toggle-" + writeKey);
          workspaceToggle.setAttribute("aria-expanded", String(workspaceExpanded));
          workspaceToggle.setAttribute("aria-controls", workspaceBodyId);
          workspaceToggle.setAttribute("aria-label", (workspaceExpanded ? "Hide " : "Show ") + "Workspace and writes for " + writeTuple.modelId + " / " + writeTuple.effortId);
          workspaceToggle.addEventListener("click", (function (tupleKey) { return function () {
            var current = state.workspaceDetails && state.workspaceDetails.get(tupleKey) === true;
            if (!state.workspaceDetails) state.workspaceDetails = new Map();
            state.workspaceDetails.set(tupleKey, !current);
            if (!current) checkProjectBranch(key, true);
            render(key, null, true); signal();
          }; })(writeKey));
          workspaceHeader.appendChild(workspaceToggle);
          workspaceAccordion.appendChild(workspaceHeader);
          var workspaceBody = el("div");
          workspaceBody.id = workspaceBodyId;
          workspaceBody.hidden = !workspaceExpanded;
          workspaceBody.setAttribute("data-acp-workspace-body", "");
          workspaceBody.appendChild(sandboxBox);
          workspaceAccordion.appendChild(workspaceBody);
          if (trustedBox) {
            var selectedMode = executionMode === "sandboxed" ? "sandboxed" : "trusted-full-host";
            var modeCard = null;
            (function findSelectedCard(node) {
              if (modeCard) return;
              for (var i = 0; i < (node.children || []).length; i++) {
                var child = node.children[i];
                if (child.getAttribute && child.getAttribute("data-acp-mode-card") === selectedMode &&
                    child.getAttribute("data-acp-mode-selected") === "true") { modeCard = child; return; }
                findSelectedCard(child);
              }
            })(trustedBox);
            var modeContent = modeCard && Array.from(modeCard.children).find(function (child) { return child.hasAttribute("data-acp-mode-content"); });
            if (modeContent) modeContent.appendChild(workspaceAccordion);
            else trustedBox.appendChild(workspaceAccordion);
          } else {
            tupleBody.appendChild(workspaceAccordion);
          }
          if (!writable) tupleBody.appendChild(el("small", state.projectContextPending ? "Waiting for project details before enabling writes." :
            checkingAgent ? "Write capability is being checked." :
            agent.capabilities && agent.capabilities.isolatedWorktree ? "Writes are available after this agent becomes ready."
              : "This adapter does not currently provide a writable route."));
        }
      }
      body.appendChild(row);
      // The choice descriptors hold the block, actions, body, fields, summary,
      // access and workspace nodes of this render. Nothing reads them once the
      // row is built, so the references are released here: a closure that
      // outlives the render must not keep a whole generation of detached
      // choice DOM alive.
      choices.length = 0;
    }
    var agentsGroup = el("fieldset");
    agentsGroup.setAttribute("data-acp-access-group", "agents");
    if (checkingInventory) agentsGroup.setAttribute("aria-busy", "true");
    var agentsLegend = el("legend", "ACP agents");
    agentsLegend.appendChild(createHelpButton("ACP agents",
      "Select agents for your next Send, monitor readiness and auth alerts, and expand individual agent settings independently.",
      "agents-help"));
    agentsGroup.appendChild(agentsLegend);
    if (agentsStatus.children.length) agentsGroup.appendChild(agentsStatus);
    if (list.rows.length > 0) {
      var issueAgents = list.rows.filter(function (row) {
        var rechecking = row.pausePolicy?.scope !== "all" && state.checkingEligibility?.has(row.kind);
        return (!rechecking && !row.eligible) || (row.credentialExpiry && Date.parse(row.credentialExpiry.expiresAt) <= Date.now());
      }).length;
      var agentBadges = [];
      if (issueAgents > 0) {
        var agentWarn = el("span", issueAgents + " need attention");
        agentWarn.setAttribute("data-acp-disclosure-warning", "");
        agentWarn.setAttribute("data-acp-severity", failedSelected.length ? "error" : "warning");
        agentBadges.push(agentWarn);
      }
      var agentsRoster = createCollapsibleSection({
        sectionAttr: "data-acp-agents-roster",
        headerAttr: "data-acp-agents-roster-header",
        summaryAttr: "data-acp-agents-roster-summary",
        title: "Agent cards",
        countText: visibleSelected.size + " selected · " + list.rows.length + " available",
        countState: visibleSelected.size ? "selected" : "inactive",
        countAttr: "data-acp-agents-roster-count",
        badges: agentBadges,
        help: {
          text: "Shows agent selection cards and readiness badges. Collapsing hides the agent list while keeping inventory errors and Clear unavailable selection visible above.",
          focusId: "agents-roster-help"
        },
        toggleAttr: "data-acp-agents-roster-toggle",
        toggleFocusId: "agents-roster-toggle",
        toggleLabel: "agent cards",
        bodyNode: body,
        expanded: !state.collapsedAgentRosters?.has(node),
        onToggle: (function (ownerNode) {
          return function (nextOpen) {
            state.collapsedAgentRosters ||= new WeakSet();
            if (nextOpen) state.collapsedAgentRosters.delete(ownerNode);
            else state.collapsedAgentRosters.add(ownerNode);
            render(key, null, true);
          };
        })(node)
      });
      // The badge is in the disclosure summary now, so the array must not keep
      // that node referenced for the rest of the render.
      agentBadges.length = 0;
      agentsGroup.appendChild(agentsRoster.section);
    } else {
      agentsGroup.appendChild(body);
    }
    details.appendChild(agentsGroup);
    var providerUsageSection = createProviderUsageSection(key, state, list.host);
    if (layout === "classic") {
      if (providerUsageSection) details.appendChild(providerUsageSection.section);
      var supportSections = el("div");
      supportSections.setAttribute("data-acp-classic-support", "");
      var commandHelp = createCollapsibleSection({
        sectionAttr: "data-acp-council-help",
        title: "Help",
        toggleFocusId: "council-help-toggle",
        expanded: state.councilCommandHelpOpen === true,
        bodyNode: createCouncilCommandHelp(state),
        onToggle: function (open) { state.councilCommandHelpOpen = open; render(key, null, true); }
      });
      var errorSection = createCollapsibleSection({
        sectionAttr: "data-acp-eligibility-errors",
        title: "Errors",
        toggleFocusId: "council-errors-toggle",
        expanded: state.councilErrorsOpen === true,
        bodyNode: createEligibilityErrors(eligibilityErrors),
        onToggle: function (open) { state.councilErrorsOpen = open; render(key, null, true); }
      });
      supportSections.append(commandHelp.section, errorSection.section);
      details.appendChild(supportSections);
    }
    var openPanel = el("button", "Open council");
    openPanel.type = "button";
    openPanel.setAttribute("data-acp-open-panel", "");
    openPanel.setAttribute("aria-expanded", details.open ? "true" : "false");
    if (classicCollapse) classicCollapse.addEventListener("click", (function (node, details, openPanel, classicHeaderSync) {
      return function () {
        details.open = false;
        recordDisclosureOpen(state, node, false);
        classicHeaderSync.fn(false);
        openPanel.setAttribute("aria-expanded", "false");
        if (typeof openPanel.focus === "function") openPanel.focus({ preventScroll: true });
      };
    })(node, details, openPanel, classicHeaderSync));
    openPanel.addEventListener("click", (function (node, details, summary, openPanel, workbenchCopy, layout, classicHeaderSync) {
      return function (event) {
        event.preventDefault();
        // Open the exact council surface the accordion expander opens,
        // even when the collapsed preview initially says No council.
        // Delegate to native summary activation so the browser applies
        // the same disclosure behavior, and persist the intent in state
        // so a background re-render cannot drop it.
        state.openByNode.set(node, true);
        if (!workbenchCopy) state.councilOpen = true;
        if (!details.open) {
          if (typeof summary.click === "function") summary.click();
          if (!details.open) details.open = true;
        }
        openPanel.setAttribute("aria-expanded", details.open ? "true" : "false");
        if (layout === "classic" && typeof classicHeaderSync.fn === "function") classicHeaderSync.fn(details.open);
        if (typeof summary.focus === "function") summary.focus({ preventScroll: true });
      };
    })(node, details, summary, openPanel, workbenchCopy, layout, classicHeaderSync));
    details.addEventListener("toggle", (function (node, details, summary, openPanel, workbenchAction, layout, classicHeaderSync, agentsRoster) {
      return function () {
        // A queued toggle event can arrive after a background refresh replaced
        // this disclosure. Acting on the replaced row would append its old
        // launch action next to the rebuilt one, so repeated refreshes used to
        // add duplicate Workbench buttons. Only the node's current disclosure
        // may move the current action.
        if (typeof node.querySelector === "function" && node.querySelector("details") !== details) return;
        recordDisclosureOpen(state, node, details.open);
        if (!details.open && layout === "classic" && agentsRoster) agentsRoster.expandInPlace();
        if (!details.open && activeCouncilTooltip && details.contains(activeCouncilTooltip.owner)) hideCouncilTooltip();
        openPanel.setAttribute("aria-expanded", details.open ? "true" : "false");
        if (layout === "classic" && typeof classicHeaderSync.fn === "function") {
          classicHeaderSync.fn(details.open);
        } else if (workbenchAction) {
          if (details.open) {
            workbenchAction.style.marginLeft = "auto";
            workbenchAction.style.display = "";
            workbenchAction.style.flexDirection = "";
            workbenchAction.style.justifyContent = "";
            workbenchAction.style.flex = "none";
            if (workbenchAction.parentNode !== summary) summary.appendChild(workbenchAction);
          } else {
            workbenchAction.style.display = "flex";
            workbenchAction.style.flexDirection = "row-reverse";
            workbenchAction.style.justifyContent = "flex-start";
            workbenchAction.style.marginLeft = "0";
            workbenchAction.style.flex = "none";
            if (workbenchAction.querySelector) {
              var wbStatus2 = workbenchAction.querySelector("[data-acp-workbench-status]");
              if (wbStatus2) wbStatus2.style.display = wbStatus2.textContent && wbStatus2.textContent.trim() ? "inline" : "none";
            }
            if (workbenchAction.parentNode !== node) node.appendChild(workbenchAction);
          }
        }
      };
    })(node, details, summary, openPanel, workbenchAction, layout, classicHeaderSync, agentsRoster));
    // Build the replacement off-screen, then swap it in one operation. An
    // empty intermediate panel can shift the surrounding chat during refresh.
    // Collapsed header keeps Workbench as a sibling after Open council at far
    // right; expanded header already has it inside summary.
    var searchRoot = node;
    var scroller = null;
    if (layout === "ledger") {
      var grantedListWrites = accessState === "active" && granted && Array.isArray(granted.agents)
        ? granted.agents.filter(function (agent) { return agent.targetMode === "isolated-worktree" || agent.targetMode === "current-branch"; }).length
        : 0;
      var grantedTrustedNum = accessState === "active" && granted && Array.isArray(granted.agents)
        ? granted.agents.filter(function (agent) { return agent.accessMode === "trusted-full-host"; }).length
        : 0;
      var accessSummaryLabel = accessState === "active"
        ? granted.agents.length + (granted.agents.length === 1 ? " choice" : " choices") +
          (grantedListWrites > 0 ? " · " + grantedListWrites + " write" : "")
        : initialAccessTimeout ? "Checking (timed out)"
        : state.grantStatusError ? "Not confirmed"
        : accessState === "checking" ? "Checking host"
        : accessState === "retained" ? retainedSessions.length + " retained session" + (retainedSessions.length === 1 ? "" : "s")
        : accessState === "none" ? "No agents granted"
        : "Not checked";
      var accessSummarySeverity = state.grantStatusError && !initialAccessTimeout ? "error"
        : accessState === "active" ? (grantedTrustedNum > 0 || grantedListWrites > 0 ? "warning" : "success")
        : accessState === "retained" ? "warning"
        : "neutral";
      var roleRosterSummaryText = "";
      if (roleDetailList && roleDetailList.children && roleDetailList.children.length > 0) {
        var rReady = 0, rMain = 0;
        Array.from(roleDetailList.children).forEach(function (card) {
          var st = card.getAttribute("data-acp-role-summary-state");
          if (st === "Ready") rReady++;
          else if (st === "Main") rMain++;
        });
        var rParts = [roleDetailList.children.length + " active"];
        if (rReady) rParts.push(rReady + " Ready");
        if (rMain) rParts.push(rMain + " Main");
        roleRosterSummaryText = rParts.join(" · ");
      }
      var nextLegendFirst = nextGroup && nextGroup.firstChild ? nextGroup.firstChild : null;
      var nextHelpNode = nextLegendFirst && typeof nextLegendFirst.querySelector === "function" ? nextLegendFirst.querySelector("[data-acp-council-hint]") : null;
      var draftScopeNode = nextGroup && typeof nextGroup.querySelector === "function" ? nextGroup.querySelector("[data-acp-draft-scope-bar]") : null;
      var restoreNode = rolesGroup && typeof rolesGroup.querySelector === "function" ? rolesGroup.querySelector('[data-acp-focus="restore-role-members"]') : null;
      var rolesHintNode = rolesGroup && typeof rolesGroup.querySelector === "function" ? rolesGroup.querySelector("[data-acp-council-roles-hint]") : null;
      var rosterWarnNode = roleRoster && roleRoster.section && typeof roleRoster.section.querySelector === "function"
        ? roleRoster.section.querySelector("[data-acp-role-roster-warning]") : null;
      var ledgerView = buildLedgerCouncilView({
        node: node,
        key: key,
        state: state,
        isOpen: details.open,
        summarySeverity: summarySeverity,
        statusText: statusText,
        source: source,
        selectedCount: visibleSelected.size,
        rowsCount: list.rows.length,
        issueAgents: typeof issueAgents === "number" ? issueAgents : 0,
        failedSelectedCount: failedSelected.length,
        draftWrites: draftWrites,
        draftTrustedCount: draftTrustedHosts && draftTrustedHosts.selected ? draftTrustedHosts.selected.length : 0,
        autoApproveOn: state.autoApproval.enabled === true,
        autopilotOn: state.autopilot.enabled === true,
        workbenchAction: workbenchAction,
        workbenchCopy: workbenchCopy,
        panelViewElement: ledgerPanelViewHost,
        composerStatsElement: ledgerComposerStatsHost,
        nextHelp: nextHelpNode,
        turnStatus: turnStatus,
        accessSummaryLabel: accessSummaryLabel,
        accessSummarySeverity: accessSummarySeverity,
        grantedTurnId: accessState === "active" && granted && granted.turnId ? granted.turnId : "",
        scopeBar: draftScopeNode,
        setupNotice: setupNotice,
        notices: notices,
        noteGroup: noteGroup,
        eligibilityErrors: eligibilityErrors,
        note: note,
        noteText: noteText,
        agentsToggle: agentsRoster ? agentsRoster.toggle : null,
        agentsStatus: agentsStatus,
        agentsBodyNode: agentsRoster ? agentsRoster.body : body,
        providerUsageSection: providerUsageSection,
        enabledRolesCount: typeof enabledRoleCount === "number" ? enabledRoleCount : 0,
        restoreBtn: restoreNode,
        rolesGroup: rolesGroup,
        rolesHint: rolesHintNode,
        roleSelector: roleSelector,
        roleDetailList: roleDetailList,
        roleRosterSummaryText: roleRosterSummaryText,
        roleRosterWarning: rosterWarnNode,
        ownership: ownership,
        selfReview: selfReview,
        choiceList: choiceList,
        disabledRoles: disabledRoles,
        accessGroup: accessGroup,
        revokeActions: revokeActions,
        revoke: revoke,
        loadCouncil: loadCouncil,
        refreshCouncil: refreshCouncil,
        retryUnhealthy: retryUnhealthy,
        fillPrevious: fillPrevious,
        useFavourite: useFavourite,
        saveFavourite: saveFavourite,
        saveProjectFavourite: saveProjectFavourite,
        selectAll: selectAll,
        resetAll: resetAll,
        revokeTaskCouncil: revokeTaskCouncil,
        approvalBox: approvalBox,
        attentionAlertsBox: attentionAlertsBox,
        autopilot: autopilot,
        diffGroup: diffGroup,
        startupGroup: startupGroup
      });
      node.replaceChildren(style, ledgerView, announcer);
      scroller = ledgerView.querySelector?.("[data-acp-ledger-scroll]") || ledgerView;
      searchRoot = ledgerView;
    } else {
      if (details.open && classicHeader) {
        node.replaceChildren(style, classicSummaryActions, details, openPanel, announcer);
      } else if (details.open || !workbenchAction) node.replaceChildren(style, details, openPanel, announcer);
      else node.replaceChildren(style, details, openPanel, workbenchAction, announcer);
      scroller = workbenchScroller || details;
      searchRoot = details;
    }
    applyLayoutAnnouncement(announcer, announcement);
    // The replacement scroll body needs the last jump's room again before the
    // old position is restored. Reopening the panel starts without any.
    if (!wasOpen) state.ledgerJumpTargets?.delete(node);
    var jumpedSection = layout === "ledger" ? state.ledgerJumpTargets?.get(node) : null;
    if (jumpedSection) fitLedgerJumpRoom(scroller, searchRoot.querySelector?.('[data-acp-ledger-section="' + jumpedSection + '"]'));
    if (scroller) scroller.scrollTop = previousScroll;
    var nextGrantDiff = typeof searchRoot.querySelector === "function" ? searchRoot.querySelector("[data-acp-grant-diff]") : null;
    if (nextGrantDiff) nextGrantDiff.scrollTop = previousGrantScroll;
    if (scrollAnchor && scroller && typeof scroller.getBoundingClientRect === "function" && typeof searchRoot.querySelectorAll === "function") {
      var restoredAnchor = Array.from(searchRoot.querySelectorAll("[" + scrollAnchor.attribute + "]")).find(function (element) {
        return element.getAttribute(scrollAnchor.attribute) === scrollAnchor.value;
      });
      if (restoredAnchor && typeof restoredAnchor.getBoundingClientRect === "function") {
        var offset = restoredAnchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        if (Number.isFinite(offset)) scroller.scrollTop += offset - scrollAnchor.top;
      }
    }
    var restoreKey = restoreSwitchFocus ? "acp-layout-switch" : focused;
    if (restoreKey && typeof node.querySelectorAll === "function") {
      var focusTargets = Array.from(node.querySelectorAll("[data-acp-focus]"));
      var nextFocus = focusTargets.find(function (control) {
        return control.getAttribute("data-acp-focus") === restoreKey;
      });
      // A collapsed ledger has no layout switch; focus stays on Open council.
      if (!nextFocus && restoreSwitchFocus) nextFocus = focusTargets.find(function (control) {
        return control.getAttribute("data-acp-focus") === "summary";
      });
      if (nextFocus && !nextFocus.disabled && typeof nextFocus.focus === "function" && !isHiddenNode(nextFocus)) {
        nextFocus.focus({ preventScroll: true });
        if (restoreSwitchFocus) pendingLayoutFocusNode = null;
      }
    }
    }
    activeRenderPickerToken = "";
  }
  function councilMetadataContext(state) {
    if (!state.turnPolicy || !state.councilPreferences || state.projectRoleRoot !== state.projectRoot ||
        savedPreferencesAreUnassigned(state.councilPreferences)) return null;
    return { root: state.projectRoot, revision: state.turnPolicy.revision, loadSeq: state.councilLoadSeq,
      settingsSeq: state.presetSettingsSeq, draft: councilDraftSignature(state) };
  }
  async function refreshCouncilMetadata(key, context) {
    var state = stateFor(key), host = bridge(), root = state.projectRoot;
    if (!context || !host || typeof host.loadCouncilDefaults !== "function") return;
    function stillCurrent() {
      var current = councilMetadataContext(state);
      return current && current.root === context.root && current.revision === context.revision &&
        current.loadSeq === context.loadSeq && current.settingsSeq === context.settingsSeq && current.draft === context.draft;
    }
    if (!stillCurrent()) return;
    var timeout;
    try {
      var result = await Promise.race([host.loadCouncilDefaults({ projectRoot: root }), new Promise(function (_, reject) {
        timeout = setTimeout(function () { reject(new Error("Project council policy check timed out. Try Send again.")); }, 15000);
      })]);
      if (!stillCurrent()) return "Council choices changed while checking project policy. Review them and send again.";
      if (!result || result.loaded !== true || !validCouncilTurnPolicy(result.turnPolicy))
        return "Cannot read the current project council policy. Check the project configuration and try Send again.";
      var policy = result.turnPolicy;
      if (policy.revision !== context.revision) {
        var preferences = state.councilPreferences;
        // Keep the owner's exact role choices. A changed file can reduce the
        // cap, but new defaults cannot add seats, concurrency or access.
        var parallelAgents = Object.fromEntries(COUNCIL_ROLES.map(function (entry) {
          var role = entry[0];
          return [role, Math.min(preferences.parallelAgents[role], policy.roles[role].parallelAgents)];
        }));
        state.councilPreferences = Object.assign({}, preferences, { revision: policy.revision,
          selectedMembers: preferences.selectedMembers || defaultCouncilMembers(state), parallelAgents: parallelAgents });
        setProjectRoleDefaults(state, result);
      }
      normalizeCouncilPreferences(state, catalog(state).rows);
    } catch (error) {
      if (stillCurrent()) return error.message || "Project council policy check failed. Try Send again.";
    } finally { clearTimeout(timeout); }
  }
  function refresh(key, force) {
    var state = stateFor(key), host = bridge();
    scheduleProjectConfigRefresh();
    if (!acpIsEnabled(key)) { render(key); return; }
    if (force === true) activateAgentProject(state, host);
    var councilContext = force === true ? councilMetadataContext(state) : null;
    refreshGrantStatus(key, force === true);
    if (!host || typeof host.refreshEligibleAgents !== "function" || state.refreshing) { render(key); return; }
    var retryProject = force === true && state.councilLoadWarnings && state.councilLoadWarnings.length &&
      state.projectCouncilSignature === councilDraftSignature(state) ? state.projectCouncilSignature : null;
    // The bridge performs one initial inventory load. New composer mounts and
    // panel opens consume that cache synchronously instead of blanking a usable
    // council while every CLI is probed again.
    if (force !== true && host.agentInventoryReady === true) {
      state.initialDiscoveryPending = false;
      noteLoadedInventory();
      render(key);
      refreshPendingModels(key);
      restoreStartupSelections();
      scheduleInventoryRefresh();
      return;
    }
    state.refreshing = true;
    if (force !== true) state.initialDiscoveryPending = true;
    render(key);
    var request = force === true ? refreshInventory("manual") :
      Promise.resolve().then(function () { return host.refreshEligibleAgents(); });
    Promise.resolve(request).then(async function () {
      if (force !== true) {
        var error = inventoryFailure(host);
        if (error) { inventoryError = error; inventorySuspended = true; }
        else noteLoadedInventory();
      }
      if (force === true) {
        var metadataError = await refreshCouncilMetadata(key, councilContext);
        if (metadataError) { state.note = metadataError; state.noteTone = "error"; }
      }
      state.refreshing = false;
      render(key);
      if (retryProject && retryProject === councilDraftSignature(state) && !state.loadingCouncil)
        loadProjectCouncil(key, false, true);
      // If the initial snapshot is late, its inventory-change event can
      // schedule discovery for rows that need it after the panel opens.
      if (force !== true && !inventoryError && host.agentInventoryReady !== false) {
        state.initialDiscoveryPending = false;
        refreshPendingModels(key);
      }
      restoreStartupSelections();
      scheduleInventoryRefresh();
    }, function (error) {
      state.refreshing = false;
      state.note = "ACP agent check failed: " + (error && error.message ? error.message : "unknown error");
      state.noteTone = "error";
      render(key);
    });
  }
  function wrap(submit, taskId) {
    if (typeof submit !== "function") return submit;
    var key = typeof taskId === "string" && taskId ? taskId : NEW_CHAT_DRAFT_KEY;
    var prior = wrappers.get(submit);
    if (prior && prior.key === key) return prior.wrapped;
    var wrapped = async function () {
      var sendStartedAt = Date.now();
      if (!acpIsEnabled(key)) {
        var startupHost = bridge();
        if (startupHost && typeof startupHost.syncAcpEnabled === "function") {
          var startupStatus = await startupHost.syncAcpEnabled(typeof key === "string" ? key : undefined);
          if (!startupStatus || startupStatus.error) throw new Error(startupStatus && startupStatus.error || "ACP switch status could not be confirmed");
          if (typeof key === "string") applyStartupChange(acpIsEnabled(key), key);
        }
      }
      if (!acpIsEnabled(key)) return await submit.apply(this, arguments);
      var state = stateFor(key);
      if (state.selected.size || hasMainRoles(state)) activateAgentProject(state, bridge());
      var list = catalog(state);
      var preSubmitToken = {}, preflightActive = true;
      preSubmitToken.cancelled = new Promise(function (resolve) { preSubmitToken.cancel = resolve; });
      function waitPreflight(operation) {
        return Promise.race([operation, preSubmitToken.cancelled.then(function () {
          throw new Error("This Send was superseded by a later plain Send.");
        })]);
      }
      function renderSubmissionNote() {
        render(key);
        if (state.pendingFirstSendTarget) {
          state.pendingFirstSendTarget.note = state.note; state.pendingFirstSendTarget.noteTone = state.noteTone;
          render(state.pendingFirstSendTask);
        }
      }
      function assertSendOrderingCurrent() {
        if (!acpIsEnabled(key)) throw new Error("ACP was turned off in this chat while preparing this Send. Your prompt was not submitted.");
        if (preflightActive && state.preSubmitFlight !== preSubmitToken)
          throw new Error("This Send was superseded by a later plain Send.");
        if (typeof key === "string" && state.pendingFirstSend && state.pendingFirstSend.inFlight > 0)
          throw new Error("The first Send is still completing its ACP grant. Wait before sending another prompt in this task.");
      }
      function assertProjectContextCurrent() {
        assertSendOrderingCurrent();
        if (hasCouncilSelection && (state.projectContextPending || state.projectRoot !== submittedProjectRoot)) {
          render(key);
          throw new Error("ACP selection needs confirmed project metadata before Send. Your choices are retained; wait for the project or review the changed checkout.");
        }
      }
      function assertCouncilResetCurrent() {
        if (state.councilResetEpoch !== submittedCouncilResetEpoch) {
          state.note = "Council selection changed while preparing. Prompt not submitted; review the next-Send choices.";
          state.noteTone = "error"; render(key);
          throw new Error(state.note);
        }
      }
      if (state.preSubmitFlight && (state.selected.size || hasMainRoles(state)))
        throw new Error("The previous Send is still preparing ACP access. Wait or reset the council to send without it.");
      if (state.preSubmitFlight) state.preSubmitFlight.cancel();
      state.preSubmitFlight = preSubmitToken;
      state.autoApproval.observationSeq = (state.autoApproval.observationSeq || 0) + 1;
      try {
      assertSendOrderingCurrent();
      if (state.optionalRoleSettingsPromise && state.presetSettingsPromise === state.optionalRoleSettingsPromise) {
        state.presetSettingsSeq = (state.presetSettingsSeq || 0) + 1;
        state.presetSettingsPromise = null; state.optionalRoleSettingsPromise = null;
        // Give a concurrent Reset/plain Send the same supersession boundary as
        // other preflight work, without waiting for optional role metadata.
        await waitPreflight(Promise.resolve());
        assertSendOrderingCurrent();
      }
      if (state.presetSettingsPromise) { await waitPreflight(state.presetSettingsPromise); list = catalog(state); }
      if (!state.councilLoadInvalidated && (state.loadingCouncil || state.councilStartupPending) && state.councilLoadPromise) {
        await waitPreflight(state.councilLoadPromise);
        list = catalog(state);
      }
      if (state.presetSettingsPromise) { await waitPreflight(state.presetSettingsPromise); list = catalog(state); }
      if ((state.selected.size || hasMainRoles(state)) && state.presetSettingsError) throw new Error(state.presetSettingsError);
      assertSendOrderingCurrent();
      // Send is the last moment the council can still be recovered, and the
      // only one whose failure the owner pays for. If no composer drew this
      // thread between the choice and this click, claim the slot here.
      if (adoptNewChatDraft(key, state)) { render(key); signal(); }
      var councilContext = councilMetadataContext(state);
      if (councilContext) {
        var metadataError = await waitPreflight(refreshCouncilMetadata(key, councilContext));
        assertSendOrderingCurrent();
        if (metadataError) throw new Error(metadataError);
        list = catalog(state);
      }
      var agentStatesForSend = list.agentStates;
      var chosen = turnAgentKinds(state, agentStatesForSend);
      var roleProblems = activeRoleSelectionProblems(state);
      if (roleProblems.length) {
        state.note = "ACP role selection cannot be sent: " + roleProblems.map(function (item) { return item.message; }).join(" ");
        state.noteTone = "error"; render(key); signal();
        throw new Error(state.note);
      }
      var approvalNeededForSend = chosen.length > 0 || hasMainRoles(state);
      if (approvalNeededForSend && state.autoApproval.loadPromise) await waitPreflight(state.autoApproval.loadPromise);
      if (approvalNeededForSend && state.autoApproval.enablePromise) await waitPreflight(state.autoApproval.enablePromise);
      assertSendOrderingCurrent();
      if (approvalNeededForSend && typeof key === "string" && state.autoApproval.enabled === true && state.autoApproval.persistedTaskId === key) {
        var readControl = state.autoApproval, readEpoch = readControl.epoch || 0;
        state.preSendApprovalRead = preSubmitToken;
        try {
          if (!list.host || typeof list.host.readPlanAutoApproval !== "function") throw new Error("host route unavailable");
          var currentApproval = await waitPreflight(boundedPlanApproval(function () { return list.host.readPlanAutoApproval({ conversationId: key }); }));
          assertSendOrderingCurrent();
          if (!currentApproval || currentApproval.available !== true || typeof currentApproval.enabled !== "boolean" || !validPlanApprovalRevision(currentApproval.revision)) throw new Error("host did not confirm");
          if (state.autoApproval === readControl && (readControl.epoch || 0) === readEpoch) {
            readControl.revision = currentApproval.revision;
            if (!currentApproval.enabled) { readControl.enabled = false; readControl.persistedTaskId = null; readControl.recheckNotice = true; }
          }
        } catch (_) {
          assertSendOrderingCurrent();
          if (state.autoApproval === readControl && (readControl.epoch || 0) === readEpoch) {
            readControl.enabled = false; readControl.revocationUnconfirmed = true; readControl.readUnconfirmed = true;
          }
        } finally { if (state.preSendApprovalRead === preSubmitToken) state.preSendApprovalRead = null; }
        render(key); signal();
      }
      if (approvalNeededForSend && typeof key === "string" && state.autoApproval.enabled === true && state.autoApproval.persistedTaskId !== key) {
        // A task without a confirmed, saved choice cannot inherit home
        // consent. The owner may explicitly re-check it in this task.
        state.autoApproval.enabled = false; state.autoApproval.recheckNotice = true; render(key); signal();
      }
      var allowedTurnChoices = turnChoiceKeys(state, agentStatesForSend);
      // Each Send grants the complete diagnostic set. Legacy saved subsets do
      // not silently suppress visibility after the selector is removed.
      var submittedDiagnostics = HOST_DIAGNOSTICS.map(function (item) { return item[0]; });
      var submittedCouncilResetEpoch = state.councilResetEpoch;
      var selectedAgentNeedsInventory = function (kind) {
        return !list.allowed.has(kind) || !list.rows.some(function (agent) { return agent.kind === kind; });
      };
      var trustedHostDraft = selectedTrustedHosts(state, allowedTurnChoices);
      if (trustedHostDraft.invalid.length && !chosen.some(selectedAgentNeedsInventory)) {
        state.note = "Trusted full host is no longer available for a selected model. Choose ordinary access or refresh trusted-host routes.";
        state.noteTone = "error"; render(key);
        throw new Error(state.note);
      }
      // Bind process access again after any needed inventory refresh, while
      // keeping the original choice epoch so changes cannot slip through.
      var submittedTrustedHosts = trustedHostDraft.selected;
      var submittedTrustedHostEpoch = state.trustedHostEpoch;
      // Saved-task Auto-approve must reach the host grant. When the draft
      // preferences are transiently null (after navigation/reset, before
      // task-council restore) but the saved task council still matches the
      // current policy and live Auto-approve is on, promote the saved
      // record as the draft. This carries only the saved roles plus live
      // approval (below) and never invents roles; the host still validates
      // revision, roles, snapshot generation, and policy.
      if (!state.councilPreferences && state.autoApproval.enabled === true &&
          validSavedTurnPreferences(state.taskCouncilPreferences) && state.turnPolicy &&
          state.taskCouncilPreferences.revision === state.turnPolicy.revision)
        state.councilPreferences = JSON.parse(JSON.stringify(state.taskCouncilPreferences));
      var hasCouncilSelection = chosen.length > 0 || hasMainRoles(state);
      var hasActiveRoleSettings = !!state.councilPreferences && (state.autoApproval.enabled === true ||
        hasMainRoles(state) || COUNCIL_ROLES.some(function (entry) {
          if (!(state.councilPreferences.parallelAgents[entry[0]] > 0)) return false;
          // Match the Send projection: a role whose saved members are all
          // stale is off for this Send, while a genuinely empty role is not.
          var saved = state.councilPreferences.selectedMembers && state.councilPreferences.selectedMembers[entry[0]];
          return !Array.isArray(saved) || !saved.length || liveRoleMembers(state, entry[0]).length > 0;
        }));
      // Inactive role settings remain a draft, not a dependency of an
      // unassigned turn. A chosen auto-approval preference remains explicit.
      var submittedCouncilSelectionScope = onePromptDraft(state) ? "prompt" : hasCouncilSelection && hasActiveRoleSettings &&
        typeof key === "string" && state.councilSelectionScope !== "turn" ? "task" : "turn";
      var submittedProjectRoot = state.projectRoot;
      assertProjectContextCurrent();
      if (state.submitting && !(!hasCouncilSelection && state.preparingCouncil)) {
        state.note = "This prompt is already being submitted. Wait for prompt submission before sending again.";
        state.noteTone = "warning";
        render(key);
        throw new Error(state.note);
      }
      var submissionGeneration = (state.submissionGeneration || 0) + 1;
      state.submissionGeneration = submissionGeneration;
      state.submitting = true;
      state.preparingCouncil = hasCouncilSelection;
      state.inFlight += 1;
      preflightActive = false;
      } finally { if (state.preSubmitFlight === preSubmitToken) state.preSubmitFlight = null; }
      var intentId = null;
      var openCodeSendChecks = new Map();
      function recheckOpenCodeForSend(modelIds) {
        var key = JSON.stringify(modelIds.slice().sort());
        if (!openCodeSendChecks.has(key)) {
          openCodeSendChecks.set(key, boundedPlanApproval(function () {
            return list.host.refreshAgentModels({ kind: "opencode", automatic: true, modelIds: modelIds });
          }, "selected OpenCode model discovery timed out", 26000));
        }
        return openCodeSendChecks.get(key);
      }
      try {
      // Send rechecks only selected rows that need readiness. The complete
      // council inventory is independent of preparing the exact turn grant.
      var kindsToRecheck = chosen.filter(selectedAgentNeedsInventory);
      if (kindsToRecheck.length) {
        state.note = "Rechecking the selected ACP agents before Send…";
        state.noteTone = "warning";
        render(key);
        try {
          if (!list.host || typeof list.host.retryAgent !== "function") {
            throw new Error("the ACP host cannot recheck selected agents");
          }
          await boundedPlanApproval(function () {
            return Promise.all(kindsToRecheck.map(function (kind) {
              return list.host.retryAgent({ kind: kind, forSend: true });
            }));
          }, "selected agent readiness timed out", 32000);
        }
        catch (error) {
          if (submissionGeneration !== state.submissionGeneration) return;
          state.note = "ACP council check failed before Send: " + error.message +
            ". Your prompt and choices remain here. Use Refresh council to retry.";
          state.noteTone = "error";
          state.submitting = false; state.preparingCouncil = false;
          render(key);
          throw new Error(state.note);
        }
        if (submissionGeneration !== state.submissionGeneration) return;
        list = catalog(state);
      }
      if (chosen.includes("opencode") && !list.allowed.has("opencode") && list.host &&
          typeof list.host.refreshAgentModels === "function") {
        var savedOpenCodeIds = selectedSendModelIds(turnConfigForSend(state, "opencode", state.configs.get("opencode")));
        if (savedOpenCodeIds.length) {
          state.note = "Rechecking OpenCode's saved model choices before Send…";
          state.noteTone = "warning";
          render(key);
          try { await recheckOpenCodeForSend(savedOpenCodeIds); }
          catch (error) { /* The exact unavailable row below reports the refusal. */ }
          if (submissionGeneration !== state.submissionGeneration) return;
          list = catalog(state);
        }
      }
      if (chosen.some(function (kind) { return !list.allowed.has(kind); })) {
        var unavailable = chosen.filter(function (kind) { return !list.allowed.has(kind); });
        if (unavailable.length) {
          state.note = "ACP selection cannot be sent: " + unavailable.map(function (kind) {
            var row = list.rows.find(function (agent) { return agent.kind === kind; });
            return kind + (row && row.reason ? " (" + row.reason + ")" : " (no current model and effort catalog)");
          }).join(", ") + ". Your draft remains selected; refresh models or clear unavailable choices.";
          state.noteTone = "error";
          state.submitting = false; state.preparingCouncil = false;
          render(key);
          throw new Error(state.note);
        }
      }
      if (hasCouncilSelection && (!list.host || typeof list.host.prepareGrant !== "function" ||
          typeof list.host.grantCommit !== "function" || typeof list.host.abortGrant !== "function")) {
        state.note = "ACP turn grants are unavailable. Prompt not submitted.";
        state.noteTone = "error";
        render(key);
        throw new Error(state.note);
      }
      var agentConfigs = [], presetConfigs = [];
      for (var ci = 0; ci < chosen.length; ci++) {
        var agent = list.rows.find(function (row) { return row.kind === chosen[ci]; });
        var choice = agent && turnConfigForSend(state, agent.kind, currentConfig(state, agent));
        var model = agent && choice && agent.modelOptions.find(function (entry) { return entry.id === choice.modelId; });
        var incompleteIndex = choice && (choice.alternatives || []).findIndex(function (entry) {
          return !entry.modelId || !entry.effortId || (agent.kind === "opencode" && !entry.providerId);
        });
        if (incompleteIndex >= 0) {
          state.note = "Complete " + agent.label + " choice " + (incompleteIndex + 2) +
            " by selecting a model and reasoning effort, or remove that unfinished choice before Send. Your other selections are preserved.";
          state.noteTone = "error";
          render(key);
          throw new Error(state.note);
        }
        if (!choice || !choice.modelId || !choice.effortId) {
          state.note = "Complete " + (agent ? agent.label : chosen[ci]) + " choice 1 by selecting a model and reasoning effort before Send. Your other selections are preserved.";
          state.noteTone = "error";
          render(key);
          throw new Error(state.note);
        }
        // OpenCode's provider catalog can expire while any checked choice is
        // still displayed. Retry the exact choices once through the host before
        // refusing Send; never substitute a different model or effort.
        if (agent && agent.kind === "opencode" && choice &&
            [choice].concat(choice.alternatives || []).some(function (entry) {
              var offered = agent.modelOptions.find(function (option) { return option.id === entry.modelId; });
              return !offered || !offered.effortOptions.some(function (effort) { return effort.id === entry.effortId; });
            }) &&
            list.host && typeof list.host.refreshAgentModels === "function") {
          state.note = "Rechecking OpenCode's exact model and effort before Send…";
          state.noteTone = "warning";
          render(key);
          try { await recheckOpenCodeForSend(selectedSendModelIds(choice)); }
          catch (error) { /* The exact validation below reports the refusal. */ }
          if (submissionGeneration !== state.submissionGeneration) return;
          list = catalog(state);
          agent = list.rows.find(function (row) { return row.kind === "opencode"; });
          choice = agent && turnConfigForSend(state, agent.kind, currentConfig(state, agent));
          model = agent && choice && agent.modelOptions.find(function (entry) { return entry.id === choice.modelId; });
        }
        if (!agent || !model || !model.effortOptions.some(function (entry) { return entry.id === choice.effortId; }) ||
            choice.catalogRevision !== agent.catalogRevision || choice.runtimeRevision !== agent.runtimeRevision ||
            !/^[0-9a-f]{64}$/.test(agent.catalogRevision || "") || !/^[0-9a-f]{64}$/.test(agent.runtimeRevision || "")) {
          state.note = "ACP selection for " + chosen[ci] +
            " is not currently valid. Refresh its models and choose an offered model and reasoning effort; your other selections are preserved.";
          state.noteTone = "error";
          render(key);
          throw new Error(state.note);
        }
        if (choiceCount(choice) > MAX_COUNCIL_CHOICES || hasDuplicateChoice(choice, state, agent.kind)) {
          state.note = "ACP selection for " + agent.kind + " exceeds ten choices or repeats an exact model and effort with the same access. Remove, change access, or edit choices before Send.";
          state.noteTone = "error";
          render(key); throw new Error(state.note);
        }
        var primaryFastMode = choice.fastMode === true && modelSupportsFastMode(agent.kind, model);
        var sendChoiceKeys = sendChoiceKeys || new Map();
        var primaryKey = choiceStateKey(agent.kind, choice);
        var primarySent = withAssignedFolder(state, { kind: agent.kind, modelId: choice.modelId, effortId: choice.effortId,
          ...effortGrantFields(agent, model, choice),
          catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision,
          ...(primaryFastMode ? { fastMode: true } : {}) }, primaryKey);
        sendChoiceKeys.set(primarySent, primaryKey);
        agentConfigs.push(primarySent);
        for (var extra of choice.alternatives || []) {
          var extraModel = agent.modelOptions.find(function (entry) { return entry.id === extra.modelId; });
          if (!extraModel || !extraModel.effortOptions.some(function (entry) { return entry.id === extra.effortId; }) ||
              extra.catalogRevision !== agent.catalogRevision || extra.runtimeRevision !== agent.runtimeRevision) {
            state.note = agent.label + " choice " + ((choice.alternatives || []).indexOf(extra) + 2) +
              " (" + extra.modelId + " / " + extra.effortId +
              ") is no longer offered or its runtime changed. Refresh models and review this exact choice before Send; your other selections are preserved.";
            state.noteTone = "error";
            render(key); throw new Error(state.note);
          }
          var extraFastMode = extra.fastMode === true && modelSupportsFastMode(agent.kind, extraModel);
          var extraKey = choiceStateKey(agent.kind, extra);
          var extraSent = withAssignedFolder(state, { kind: agent.kind, modelId: extra.modelId, effortId: extra.effortId,
            ...effortGrantFields(agent, extraModel, extra),
            catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision,
            ...(extraFastMode ? { fastMode: true } : {}) }, extraKey);
          sendChoiceKeys.set(extraSent, extraKey);
          agentConfigs.push(extraSent);
        }
        var savedChoice = configsWithAccess(state, [[agent.kind, choice]])[0][1];
        var savedAlternatives = (savedChoice.alternatives || []).map(function (extra) {
          var extraModel = agent.modelOptions.find(function (entry) { return entry.id === extra.modelId; });
          var cleaned = Object.assign({}, extra);
          delete cleaned.choiceId;
          if (extra.fastMode === true && !modelSupportsFastMode(agent.kind, extraModel)) {
            delete cleaned.fastMode;
          }
          return cleaned;
        });
        presetConfigs.push([agent.kind, { alternatives: savedAlternatives, providerId: choice.providerId || "",
          modelId: choice.modelId, effortId: choice.effortId,
          ...(savedChoice.access === undefined ? {} : { access: savedChoice.access }),
          ...effortGrantFields(agent, model, choice),
          ...(choice.effortAccess === undefined ? {} : { effortAccess: choice.effortAccess }),
          ...(primaryFastMode ? { fastMode: true } : {}),
          catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision }]);
      }
      var heldConfig = agentConfigs.find(function (config) {
        return folderChoiceRequired(state, (sendChoiceKeys && sendChoiceKeys.get(config)) || choiceStateKey(config.kind, config));
      });
      if (heldConfig) {
        state.note = heldConfig.kind + " / " + heldConfig.modelId + " / " + heldConfig.effortId +
          " lost its folder at restart. Choose the folder again, choose the default workspace for it, or remove the choice before Send.";
        state.noteTone = "error";
        render(key); throw new Error(state.note);
      }
      restoreWritePreferences(state, list.rows);
      restoreProjectWrites(state, list.rows);
      if (state.trustedHostEpoch !== submittedTrustedHostEpoch) {
        state.note = "Process access or agent teamwork changed during preparation. Review your choices before Send.";
        state.noteTone = "error"; state.submitting = false; state.preparingCouncil = false;
        render(key); throw new Error(state.note);
      }
      var currentTrustedHosts = selectedTrustedHosts(state, turnChoiceKeys(state, agentStatesForSend));
      if (currentTrustedHosts.invalid.length) {
        state.note = "Trusted full host is no longer available for a selected model and target. Choose ordinary access or refresh trusted-host routes.";
        state.noteTone = "error"; state.submitting = false; state.preparingCouncil = false;
        render(key); throw new Error(state.note);
      }
      // A route can become ready while inventory is refreshed. Bind the
      // still-current explicit choice, never the earlier incomplete draft.
      submittedTrustedHosts = currentTrustedHosts.selected;
      var sendTupleCounts = new Map();
      agentConfigs.forEach(function (config) {
        var tKey = JSON.stringify([config.kind, config.modelId, config.effortId]);
        sendTupleCounts.set(tKey, (sendTupleCounts.get(tKey) || 0) + 1);
      });
      agentConfigs = agentConfigs.map(function (config) {
        var writeKey = (sendChoiceKeys && sendChoiceKeys.get(config)) || JSON.stringify([config.kind, config.modelId, config.effortId]);
        var tupleKey = JSON.stringify([config.kind, config.modelId, config.effortId]);
        var repeatedTuple = (sendTupleCounts.get(tupleKey) || 0) > 1;
        var agent = list.rows.find(function (row) { return row.kind === config.kind; });
        var labels = choiceDisplayLabels(agent, config);
        function rejectChoice(message) {
          state.note = (agent?.label || config.kind) + " · " + labels.modelLabel + " / " + labels.effortLabel + " — " + message;
          state.noteTone = "error"; render(key); throw new Error(state.note);
        }
        var trusted = state.trustedHostChoices?.has(writeKey) === true;
        var accessFields = trusted ? { accessMode: "trusted-full-host" }
          : (repeatedTuple ? { accessMode: "sandboxed" } : {});
        if (!state.projectRoot && state.workspaceFolderDrafts?.has(writeKey) && !config.workspace) {
          rejectChoice("Enter an existing workspace folder or choose the private workspace before Send.");
        }
        // The saved folder belongs to the sandbox. Trusted host can write to
        // host paths directly and has no separate report mount.
        var outputPath = trusted ? null : state.outputFolders?.get(writeKey);
        var folders = [["workspace", config.workspace?.path]];
        if (!trusted) folders.push(["report", outputPath]);
        var projectEntry = projectFolderEntry(state, writeKey);
        if (projectEntry && !projectFolderCurrent(state, projectEntry)) {
          rejectChoice("The project changed. Choose the project subfolder again or clear it before Send.");
        }
        if (projectEntry && config.workspace) {
          rejectChoice("Use either an existing folder or a project subfolder, not both.");
        }
        if (state.folderValidations?.get("project:" + writeKey)?.pending) {
          rejectChoice("Finish or cancel the project folder choice before Send.");
        }
        var folderNeedsValidation = folders.some(function (entry) {
          var draft = state.folderValidations?.get(entry[0] + ":" + writeKey);
          return draft && (draft.pending || draft.value.trim() !== (entry[1] || ""));
        });
        if (folderNeedsValidation) {
          rejectChoice("Finish or cancel the folder choice before Send.");
        }
        if (config.kind === "deepseek" && state.deepSeekTeamworkChoices.has(tupleKey))
          config = Object.assign({}, config, { deepSeekTeamwork: true });
        if (state.toolNetworkDisabled && state.toolNetworkDisabled.get(writeKey) === true) {
          if (!agent || !agent.capabilities || !agent.capabilities.toolNetworkIsolation ||
              agent.eligible !== true && agent.capabilities.toolNetworkPolicyPending !== true ||
              trusted) {
            rejectChoice("Tool network isolation is unavailable. Review access before Send.");
          }
          config = Object.assign({}, config, { toolNetworkDisabled: true });
        }
        if (config.workspace) {
          if (outputPath) rejectChoice("Separate output folders require the default workspace. Clear the output folder or remove the workspace override.");
          return Object.assign({}, config, accessFields);
        }
        var wantsWrite = state.nativeWrites && state.nativeWrites.get(writeKey) === true ||
          state.writePreferences && state.writePreferences.get(writeKey) === true;
        if (!wantsWrite) {
          if (!outputPath) return Object.assign({}, config, accessFields);
          if (!state.projectRoot) rejectChoice("Select the sandboxed read-only project checkout or clear the separate output folder before Send.");
          return Object.assign({}, config, accessFields, { outputFolder: { path: outputPath } });
        }
        var targetMode = writerTargetFor(state, writeKey);
        if (!agent || !agent.eligible || !agent.capabilities || !agent.capabilities.isolatedWorktree ||
            targetMode === "current-branch" && !agent.capabilities.nativeCurrentBranch) {
          rejectChoice("The selected write target is unavailable. Review access before Send.");
        }
        if (outputPath && targetMode !== "isolated-worktree") {
          rejectChoice("Switch to sandboxed read-only or an isolated worktree to use the separate report folder.");
        }
        return Object.assign({}, config, accessFields, { targetMode: targetMode }, outputPath ? { outputFolder: { path: outputPath } } : {});
      });
      if (submittedTrustedHosts.some(function (item) { return !agentConfigs.some(function (config) {
        return config.kind === item.agentKind && config.modelId === item.modelId && config.effortId === item.effortId;
      }); })) {
        state.note = "A trusted-host selection no longer matches a selected model and effort. Review process access before Send.";
        state.noteTone = "error"; render(key);
        throw new Error(state.note);
      }
      var submittedSettings = savedTurnSettings(state, true);
      var submittedDraftSettings = savedTurnSettings(state);
      var submittedAutoApproval = state.autoApproval.enabled === true;
      var submittedGrantSettings = hasActiveRoleSettings ? submittedSettings : null;
      // Older role preferences omit selectedMembers: the host binds the
      // project seats in that case. Capture the same seats before awaiting
      // preparation, so the next comparison can show role changes.
      var submittedRoleRoster = submittedGrantSettings && submittedGrantSettings.preferences.selectedMembers ||
        (submittedGrantSettings && Array.isArray(state.projectRoleSeats) ? defaultCouncilMembers(state) : null);
      if (submittedRoleRoster) submittedRoleRoster = JSON.parse(JSON.stringify(submittedRoleRoster));
      var autoApprovalEpoch = state.autoApproval.epoch || 0;
      assertProjectContextCurrent();
      var deepSeekTrustedSend = submittedTrustedHosts.some(function (item) {
        return item.agentKind === "deepseek" && item.accessMode === "trusted-full-host";
      });
      var pendingDeepSeekSelection = deepSeekTrustedSend ? deepSeekPendingSendSelection(state, agentStatesForSend) : null;
      function deepSeekSendSelectionChanged() {
        return deepSeekTrustedSend && (state.trustedHostEpoch !== submittedTrustedHostEpoch ||
          deepSeekPendingSendSelection(state, agentStatesForSend) !== pendingDeepSeekSelection);
      }
      if (list.host && typeof list.host.prepareGrant === "function") {
        if (chosen.length) {
          state.note = deepSeekTrustedSend
            ? "Send pending while verifying the selected DeepSeek trusted-host route and preparing the ACP turn grant…"
            : "Preparing ACP turn grant…";
          state.noteTone = "warning";
          render(key);
        }
        var prepared, prepareHost = list.host;
        var preparationStartedAt = Date.now();
        var preparation = Promise.resolve().then(function () { return prepareHost.prepareGrant({ conversationId: typeof key === "string" ? key : null,
          rendererPreflightMs: Math.max(0, Date.now() - sendStartedAt),
          agentKinds: chosen, agentConfigs: agentConfigs, diagnostics: submittedDiagnostics,
          trustedHosts: submittedTrustedHosts, projectRoot: state.projectRoot,
          councilPreferences: hasCouncilSelection && submittedGrantSettings ? submittedGrantSettings.preferences : null,
          autoApprovePlans: hasCouncilSelection && submittedAutoApproval,
          councilSelectionScope: submittedCouncilSelectionScope }); });
        // The council path is bounded too: a stalled host must never
        // leave Send unsettled. A timeout settles with no submit; the
        // late empty preparation is aborted/retired below, never kept as
        // an orphan intent.
        // Selected agents can legitimately need bounded runtime and model
        // checks that exceed the ordinary 10-second control-plane timeout.
        // Empty sends retain the short timeout and supersede slow preparation.
        try { prepared = await boundedPlanApproval(function () { return preparation; }, "ACP host preparation timed out", chosen.length ? 120000 : 10000); }
        catch (error) {
          // A late empty preparation must never become an orphan grant intent.
          // The wait that ended here belongs in the diagnostics. The host
          // records how long its own preparation took; this records how long
          // the owner waited for it, so the difference names the delay that
          // was not the host's grant preparation.
          var preparationWaitedMs = Math.max(0, Date.now() - preparationStartedAt);
          // Name the selection that was waiting. A council Send and a plain
          // Send fail the same way, but the owner reads this reason, so it has
          // to say which one ran out of time.
          var preparationScope = chosen.length ? "council Send" : "plain Send";
          preparation.then(function (late) {
            try {
              if (late && late.prepared === true && late.intentId && typeof prepareHost.abortGrant === "function")
                Promise.resolve(prepareHost.abortGrant({ intentId: late.intentId,
                  reason: preparationScope + " preparation timed out after " + preparationWaitedMs + " ms" })).catch(function () {});
            } catch (_) { /* The host intent also expires. */ }
          }, function () {});
          prepared = { error: error && error.message ? error.message : "unknown error" };
        }
        if (submissionGeneration !== state.submissionGeneration) {
          intentId = prepared && prepared.prepared === true ? prepared.intentId : null;
          return;
        }
        var staleComposite = /^'(opencode|pi)' does not offer the selected model and effort; no grant was committed$/.exec(prepared && prepared.error || "");
        if (staleComposite && chosen.includes(staleComposite[1]) &&
            typeof list.host.refreshAgentModels === "function") {
          // A provider sibling may change a composite catalog between the
          // picker's warm inventory and host prepare. Reconcile once before
          // submitting the prompt; never substitute a model, effort, or
          // admission, and never retry a provider call or committed grant.
          state.note = "Rechecking " + staleComposite[1] + " after its model catalog changed…";
          render(key);
          var exactConfigs = agentConfigs.filter(function (config) { return config.kind === staleComposite[1]; });
          var modelRecheck;
          try {
            var recheckModels = function () {
              return list.host.refreshAgentModels({ kind: staleComposite[1],
                modelIds: Array.from(new Set(exactConfigs.map(function(config) { return config.modelId; }))) });
            };
            modelRecheck = staleComposite[1] === "opencode"
              ? await boundedPlanApproval(recheckModels, "selected OpenCode model recheck timed out", 26000)
              : await recheckModels();
          }
          catch (error) {
            modelRecheck = { error: error.message || "unknown error" };
          }
          if (submissionGeneration !== state.submissionGeneration) return;
          if (!modelRecheck || modelRecheck.refreshed !== true) {
            prepared = { error: "Council model recheck failed: " +
              (modelRecheck && modelRecheck.error || "host did not confirm discovery") };
          } else {
            list = catalog(state);
            var refreshedAgent = list.rows.find(function (row) { return row.kind === staleComposite[1]; });
            var sameRuntime = refreshedAgent && exactConfigs.every(function (config) {
              return config.runtimeRevision === refreshedAgent.runtimeRevision;
            });
            var stillOffered = refreshedAgent && refreshedAgent.eligible && exactConfigs.every(function (config) {
              var model = refreshedAgent.modelOptions.find(function (entry) { return entry.id === config.modelId; });
              return model && model.effortOptions.some(function (entry) { return entry.id === config.effortId; });
            });
            if (!sameRuntime) prepared = { error: staleComposite[1] + " runtime changed; review this council choice before Send" };
            else if (!stillOffered || !/^[0-9a-f]{64}$/.test(refreshedAgent.catalogRevision || ""))
              prepared = { error: staleComposite[1] + " no longer offers the selected model and effort; review this council choice before Send" };
            else {
              agentConfigs = agentConfigs.map(function (config) {
                return config.kind === staleComposite[1]
                  ? Object.assign({}, config, { catalogRevision: refreshedAgent.catalogRevision }) : config;
              });
              presetConfigs = presetConfigs.map(function (entry) {
                if (entry[0] !== staleComposite[1]) return entry;
                return [entry[0], Object.assign({}, entry[1], {
                  catalogRevision: refreshedAgent.catalogRevision,
                  alternatives: (entry[1].alternatives || []).map(function (option) {
                    return Object.assign({}, option, { catalogRevision: refreshedAgent.catalogRevision });
                  }) })];
              });
              // The stale-composite retry is bounded like the first attempt:
              // a stalled host must settle, never keep Send spinning.
              var retryPreparationStartedAt = Date.now();
              var retryPreparation = Promise.resolve().then(function () { return list.host.prepareGrant({ conversationId: typeof key === "string" ? key : null,
                rendererPreflightMs: Math.max(0, Date.now() - sendStartedAt),
                agentKinds: chosen, agentConfigs: agentConfigs, diagnostics: submittedDiagnostics,
                trustedHosts: submittedTrustedHosts, projectRoot: state.projectRoot,
                councilPreferences: hasCouncilSelection && submittedGrantSettings ? submittedGrantSettings.preferences : null,
                autoApprovePlans: hasCouncilSelection && submittedAutoApproval,
                councilSelectionScope: submittedCouncilSelectionScope }); });
              try { prepared = await boundedPlanApproval(function () { return retryPreparation; }, "ACP host preparation timed out", chosen.length ? 120000 : 10000); }
              catch (error) {
                var retryWaitedMs = Math.max(0, Date.now() - retryPreparationStartedAt);
                retryPreparation.then(function (late) {
                  try {
                    if (late && late.prepared === true && late.intentId && typeof list.host.abortGrant === "function")
                      Promise.resolve(list.host.abortGrant({ intentId: late.intentId,
                        reason: "council recheck preparation timed out after " + retryWaitedMs + " ms" })).catch(function () {});
                  } catch (_) { /* The host intent also expires. */ }
                }, function () {});
                prepared = { error: error && error.message ? error.message : "unknown error" };
              }
            }
          }
        }
        // An empty-council Send supersedes slow preparation. Its late result
        // must neither submit an older draft nor overwrite the current UI.
        if (submissionGeneration !== state.submissionGeneration) {
          intentId = prepared && prepared.prepared === true ? prepared.intentId : null;
          return;
        }
        if (!prepared || prepared.prepared !== true || typeof prepared.intentId !== "string" || !prepared.intentId) {
          state.noteDiagnostic = grantPreparationFeedback(prepared && prepared.error);
          state.note = state.noteDiagnostic.message;
          state.noteTone = "error";
          // Real permission/auth refusals stay blocked. Catalog recovery above
          // is single-flight and never resubmits a prompt or committed grant.
          render(key);
          scheduleInventoryRefresh();
          throw new Error(state.note);
        }
        intentId = prepared.intentId;
        state.autoApproval.intentId = intentId;
        state.autoApproval.generation = submissionGeneration;
        if (submittedAutoApproval &&
            (state.autoApproval.epoch || 0) !== autoApprovalEpoch) {
          if (typeof list.host.disablePlanAutoApproval !== "function") throw new Error("Could not disable automatic approval for the pending ACP selection");
          var retired = await boundedPlanApproval(function () { return list.host.disablePlanAutoApproval({ conversationId: null, intentId: intentId }); });
          if (!retired || retired.disabled !== true) throw new Error("Could not disable automatic approval for the pending ACP selection");
        }
      }
      assertProjectContextCurrent();
      assertCouncilResetCurrent();
      if (deepSeekSendSelectionChanged()) {
        state.note = "Model, effort, provider, teamwork, or process access changed while Send was pending. Review the current choices and send again.";
        state.noteTone = "error";
        render(key);
        throw new Error(state.note);
      }
      // The grant remains exact-turn scoped, but model and effort choices are
      // a reusable draft. Keeping them visible does not authorize another
      // agent call; the next Send must prepare and commit a new grant.
      state.note = chosen.length ? "Submitting with " + chosen.length + " allowed agent(s)…" : "No ACP agent selected for this turn.";
      state.noteTone = "warning";
      render(key);
      var result;
      state.preparingCouncil = false;
      var draftWorkbenchId = typeof key !== "string" && state.workbenchDraftId &&
        Array.from(state.nodes).some(function (node) { return node.isConnected && node.hasAttribute?.("data-codex-acp-workbench"); })
        ? state.workbenchDraftId : null;
      var submitStartedAt = Date.now();
      try { result = await submit.apply(this, arguments); }
      catch (error) {
        if (submissionGeneration === state.submissionGeneration) {
          state.note = "Prompt submission failed; no ACP grant was created. Your model and effort choices remain selected.";
          state.noteTone = "error";
          render(key);
        }
        throw error;
      }
      var rendererSubmitMs = Math.max(0, Date.now() - submitStartedAt);
      // The first new-chat Send remains ordered until its grant settles.
      // Other commits also use the host's per-thread intent ordering.
      if (submissionGeneration !== state.submissionGeneration) return result;
      if (!acpIsEnabled(key)) {
        state.note = "Prompt sent after ACP was turned off in this chat; no new ACP grant was committed.";
        state.noteTone = "warning"; renderSubmissionNote(); return result;
      }
      if (state.councilResetEpoch !== submittedCouncilResetEpoch) {
        state.note = "Prompt sent, but the council selection changed before access was committed. No new ACP grant was committed for this submission; existing turn access may remain.";
        state.noteTone = "error"; renderSubmissionNote(); return result;
      }
      if (state.trustedHostEpoch !== submittedTrustedHostEpoch || deepSeekSendSelectionChanged()) {
        state.note = "Prompt sent. Model, effort, provider, teamwork, or process access changed before the grant was committed. No new ACP grant was committed for this submission. Existing turn access may remain.";
        state.noteTone = "error"; renderSubmissionNote(); return result;
      }
      // A home draft can select full host before the task exists. Carry that
      // choice only when this submit reports a newly created task and the
      // accepted first turn with matching identities. The host still binds the
      // one-use intent and revalidates every route at grant commit.
      var confirmedNewTask = typeof key !== "string" && result && result.creation?.status === "created" &&
        result.creation.conversationId === result.threadId && result.creation.firstTurn?.status === "accepted" &&
        result.creation.firstTurn.turnId === result.turnId && typeof result.threadId === "string" && !!result.threadId &&
        typeof result.turnId === "string" && !!result.turnId;
      if (typeof key !== "string" && submittedTrustedHosts.length && !confirmedNewTask) {
        state.note = "Prompt sent, but its new task and first turn could not be confirmed. Trusted full host was not granted.";
        state.noteTone = "error"; renderSubmissionNote(); return result;
      }
      state.confirmedFirstSendTask = confirmedNewTask ? result.threadId : null;
      state.autoApproval.threadId = result && typeof result.threadId === "string" ? result.threadId : null;
      if (typeof key !== "string" && state.autoApproval.threadId) {
        var targetState = stateFor(state.autoApproval.threadId);
        targetState.pendingFirstSend = state;
        state.pendingFirstSendTarget = targetState;
        state.pendingFirstSendTask = state.autoApproval.threadId;
        var targetCouncilResetEpoch = targetState.councilResetEpoch;
        if (confirmedNewTask && !hasCouncilSelection && state.draftAcpEnabled === true &&
            !acpIsEnabled(result.threadId) && typeof list.host?.setAcpEnabled === "function") {
          try {
            var activation = await boundedPlanApproval(function () {
              return list.host.setAcpEnabled({ enabled: true, conversationId: result.threadId,
                projectRoot: submittedProjectRoot || null });
            }, "ACP activation for the new chat timed out");
            if (!activation || activation.error || !acpIsEnabled(result.threadId))
              throw new Error(activation?.error || "ACP could not be enabled for the new chat.");
          } catch (_) {
            targetState.firstSendActivationError = "Prompt sent. ACP could not be carried into the new chat. Enable ACP in this chat to retry.";
          }
          render(result.threadId); signal();
        }
        if (confirmedNewTask && submittedAutoApproval && targetState.autoApproval.loadPromise)
          await targetState.autoApproval.loadPromise;
        if (adoptNewChatDraft(state.autoApproval.threadId, targetState, false, state)) { render(state.autoApproval.threadId); signal(); }
        // The submitted home draft is consumed even if the target already has
        // a council or the host later refuses the grant.
        if (drafts.get(NEW_CHAT_DRAFT_KEY) === state) resetHomeAfterTransfer(state);
        if (targetState.autoApproval !== state.autoApproval) {
          var homeControl = state.autoApproval, taskControl = targetState.autoApproval;
          if (homeControl.disablePromise) await homeControl.disablePromise;
          // The submit result does not prove this is a newly created task.
          // Retire only the unbound intent; never save or change the returned
          // task's preference as a side effect of an older home draft.
          if (submittedAutoApproval && intentId) {
            if (!list.host || typeof list.host.disablePlanAutoApproval !== "function")
              throw new Error("Could not disable automatic approval for the pending ACP selection");
            var retiredHome = await boundedPlanApproval(function () {
              return list.host.disablePlanAutoApproval({ conversationId: null, intentId: intentId });
            });
            if (!retiredHome || retiredHome.disabled !== true)
              throw new Error("Could not disable automatic approval for the pending ACP selection");
          }
          // The home Send and task-local controls have independent lifetimes.
          // Never let cleanup or a late status read for this Send mutate a
          // newer task operation just because their numeric counters match.
          if (submittedAutoApproval && !taskControl.enabled)
            taskControl.recheckNotice = true;
          render(state.pendingFirstSendTask); signal();
        }
      }
      state.submitting = false;
      render(key);
      // The task activity filter follows the actual composer turn, including
      // sends with an empty council. This is renderer-lifetime identity only;
      // it stores neither a grant nor a child conversation.
      if (result && typeof result.threadId === "string" && result.threadId &&
          typeof result.turnId === "string" && result.turnId &&
          (typeof key !== "string" || result.threadId === key)) {
        var turns = globalThis.__codexLinuxAcpLatestComposerTurn;
        if (!(turns instanceof Map)) turns = globalThis.__codexLinuxAcpLatestComposerTurn = new Map();
        turns.delete(result.threadId);
        turns.set(result.threadId, result.turnId);
        try {
          var turnEvt = typeof CustomEvent === "function"
            ? new CustomEvent("codex-acp-turn-change", { detail: { taskId: result.threadId } })
            : { type: "codex-acp-turn-change", detail: { taskId: result.threadId } };
          document.dispatchEvent(turnEvt);
        } catch (err) { }
      }
      function reopenDraftWorkbench() {
        if (!confirmedNewTask || !draftWorkbenchId || !acpIsEnabled(result.threadId)) return;
        var workbench = globalThis.__codexLinuxAcpWorkbenchV1;
        if (!workbench?.open || workbench.readClosed?.(draftWorkbenchId, "council") ||
            workbench.readClosed?.(result.threadId, "council") ||
            Array.from(targetState.nodes).some(function (node) {
              return node.isConnected && node.hasAttribute?.("data-codex-acp-workbench");
            })) return;
        workbench.open("council", result.threadId).catch(function () {
          targetState.note = "The ACP council could not reopen in Workbench. Open it again from this chat.";
          targetState.noteTone = "warning";
          render(result.threadId);
        });
      }
      if (intentId === null) {
        reopenDraftWorkbench();
        return result;
      }
      if (!result || typeof result.threadId !== "string" || !result.threadId || typeof result.turnId !== "string" || !result.turnId) {
        if (typeof key !== "string" && result && typeof result.threadId === "string" &&
            state.autoApproval.enabled && state.autoApproval.persistedTaskId !== result.threadId) {
          state.autoApproval.enabled = false; state.autoApproval.recheckNotice = true;
        }
        state.note = "Prompt submission returned without an exact turn ID. It may have started, but no ACP access was granted; no ACP agent was called by this selection.";
        state.noteTone = "error";
        renderSubmissionNote();
        return result;
      }
      if (typeof key === "string" && result.threadId !== key) {
        state.note = "Prompt outcome changed task identity; no ACP grant was created.";
        state.noteTone = "error";
        render(key);
        return result;
      }
      if (hasCouncilSelection && state.autoApproval.disablePromise) {
        try { await state.autoApproval.disablePromise; }
        catch { state.note = "Prompt sent, but automatic approval could not be turned off; no ACP grant was created.";
          state.noteTone = "error"; renderSubmissionNote(); return result; }
      }
      if (typeof key !== "string" && state.pendingFirstSendTarget &&
          state.pendingFirstSendTarget.councilResetEpoch !== targetCouncilResetEpoch) {
        state.note = "Prompt sent, but this chat's council selection changed before access was committed. No new ACP grant was committed.";
        state.noteTone = "error"; renderSubmissionNote(); return result;
      }
      // After native submit the commit wait is bounded: a timeout means the
      // outcome is UNKNOWN (the host may still commit). The composer
      // settles without claiming no grant exists, and the exact late
      // result is reconciled below against thread/turn and supersession.
      var commitIntentId = intentId;
      var commitWork = Promise.resolve().then(async function () {
        if (confirmedNewTask && hasCouncilSelection && !acpIsEnabled(result.threadId) &&
            typeof list.host.setAcpEnabled === "function") {
          var activation = await list.host.setAcpEnabled({ enabled: true, conversationId: result.threadId,
            priorityKinds: chosen, projectRoot: state.projectRoot || null });
          if (!activation || activation.error || !acpIsEnabled(result.threadId)) {
            return { error: activation && activation.error || "ACP could not be enabled for the new chat" };
          }
        }
        reopenDraftWorkbench();
        return list.host.grantCommit({ conversationId: result.threadId, threadId: result.threadId,
        rendererSubmitMs: rendererSubmitMs,
        turnId: result.turnId, intentId: commitIntentId, agentKinds: chosen, agentConfigs: agentConfigs,
        diagnostics: submittedDiagnostics, trustedHosts: submittedTrustedHosts, councilSelectionScope: submittedCouncilSelectionScope,
        newTaskCreation: confirmedNewTask ? { status: "created", conversationId: result.threadId,
          firstTurn: { status: "accepted", turnId: result.turnId } } : null }); })
        .then(function (g) { return g; }, function (e) { return { error: e && e.message ? e.message : "unknown error" }; });
      var grant = null, grantPending = false;
      try { grant = await boundedPlanApproval(function () { return commitWork; }, "ACP grant commit timed out"); }
      catch (error) { grantPending = true; }
      // Late reconciliation: apply a committed result only when the exact
      // thread/turn matches and this submission is still current. A newer
      // Send keeps its UI: the older result never overwrites it and never
      // locks the next Send. A refusal aborts (bounded, never blocking).
      var reconcileLateGrant = function (late) {
        try {
          var lateCommitted = late && late.committed === true && late.threadId === result.threadId && late.turnId === result.turnId;
          if (lateCommitted) {
            Promise.resolve(applyCommittedGrant(late)).then(function (applied) {
              if (applied !== true) return;
              state.note = "(Late confirmation) " + state.note;
              render(result.threadId); render(key);
            }, function () {});
          } else {
            if (submissionGeneration === state.submissionGeneration) {
              state.note = "Prompt sent, but ACP access could not be confirmed for this turn: " +
                (late && late.error ? late.error : "host did not confirm") + ". Check current access before retrying.";
              state.noteTone = "error"; renderSubmissionNote();
            }
            if (typeof list.host.abortGrant === "function")
              Promise.resolve().then(function () {
                return list.host.abortGrant({ intentId: commitIntentId, reason: "grant commit refused after renderer timeout" });
              }).catch(function () {});
          }
        } catch (_) {}
      };
      // Committed-grant application shared by the prompt path and late
      // reconciliation. Returns true when applied; false when superseded.
      var applyCommittedGrant = async function (grantResult) {
        if (!grantResult || grantResult.committed !== true || grantResult.threadId !== result.threadId || grantResult.turnId !== result.turnId) return false;
        loadTaskAutopilot(result.threadId, stateFor(result.threadId));
        var grant = grantResult;
        if (confirmedNewTask && grant.autoApprovePlans === true && validPlanApprovalRevision(grant.planAutoApprovalRevision) &&
            (state.autoApproval.epoch || 0) === autoApprovalEpoch && state.autoApproval.enabled) {
          state.autoApproval.revision = grant.planAutoApprovalRevision;
          state.autoApproval.persistedTaskId = result.threadId;
          state.autoApproval.recheckNotice = false;
        }
        if ((typeof key === "string" || confirmedNewTask && state.pendingFirstSendTarget?.autoApproval === state.autoApproval) &&
            grant.autoApprovePlans === false && submittedAutoApproval &&
            (state.autoApproval.epoch || 0) === autoApprovalEpoch && state.autoApproval.enabled) {
          var committedControl = state.autoApproval, committedEpoch = committedControl.epoch || 0;
          try {
            var savedApproval = await boundedPlanApproval(function () { return list.host.readPlanAutoApproval({ conversationId: result.threadId }); });
            if (!savedApproval || savedApproval.available !== true || typeof savedApproval.enabled !== "boolean" || !validPlanApprovalRevision(savedApproval.revision))
              throw new Error("host did not confirm");
            if (submissionGeneration !== state.submissionGeneration) return false;
            if (state.autoApproval === committedControl && (committedControl.epoch || 0) === committedEpoch) {
              committedControl.enabled = savedApproval.enabled; committedControl.revision = savedApproval.revision;
              committedControl.persistedTaskId = savedApproval.enabled ? result.threadId : null;
              committedControl.recheckNotice = !savedApproval.enabled; committedControl.nextSendNotice = savedApproval.enabled;
            }
          } catch (_) {
            if (submissionGeneration !== state.submissionGeneration) return false;
            if (state.autoApproval === committedControl && (committedControl.epoch || 0) === committedEpoch)
              committedControl.revocationUnconfirmed = true;
          }
        }
        if (submissionGeneration !== state.submissionGeneration) return false;
        if (typeof key !== "string" && grant.autoApprovePlans === false && state.pendingFirstSendTarget) {
          var targetControl = state.pendingFirstSendTarget.autoApproval;
          if (targetControl.enabled && targetControl.persistedTaskId === result.threadId && !targetControl.pending)
            targetControl.nextSendNotice = true;
        }
        if (grant.autoApprovePlans === true) state.autoApproval.nextSendNotice = false;
        intentId = null;
        if (chosen.length) writePreset("previous", chosen, presetConfigs, submittedDraftSettings);
        if (state.grant) state.grant.revoked = true;
        var grantState = stateFor(result.threadId);
        // Carry a council only if the confirmed task has no settings of its
        // own. Never overwrite choices made there while the Send was pending.
        if (typeof key !== "string" && grantState !== state && state.adoptedBy !== grantState && !grantState.blockHomeAdoption &&
            grantState.selected.size === 0 && !hasMainRoles(grantState) && !grantState.turnPolicy && !grantState.grant) {
          grantState.selected = new Set(state.selected);
          grantState.configs = new Map(state.configs);
          carryCouncilTurnSettings(state, grantState, false, true);
          persistTaskDrafts();
        }
        if (typeof key !== "string" && drafts.get(NEW_CHAT_DRAFT_KEY) === state) resetHomeAfterTransfer(state);
        grantState.grant = { threadId: result.threadId, turnId: result.turnId, revoked: false };
        grantState.grantStatusSeq = (grantState.grantStatusSeq || 0) + 1;
        grantState.grantStatusPending = false; grantState.grantStatusError = null; grantState.grantStatusAt = Date.now();
        grantState.grantedAccess = { threadId: result.threadId, turnId: result.turnId,
          state: agentConfigs.length ? "active" : "none", observedAt: new Date().toISOString(),
          diagnostics: submittedDiagnostics.slice(),
          trustedHost: grant.trustedHost || null,
          trustedHosts: grant.trustedHosts || [],
          agents: agentConfigs.map(function (config) {
            var isTrusted = config.accessMode !== undefined
              ? config.accessMode === "trusted-full-host"
              : submittedTrustedHosts.some(function (item) {
                return item.agentKind === config.kind && item.modelId === config.modelId && item.effortId === config.effortId;
              });
            return { kind: config.kind, modelId: config.modelId,
              effortId: config.effortId, targetMode: config.targetMode || "read-only",
              accessMode: isTrusted ? "trusted-full-host" : "ordinary" };
          }) };
        // The panel has not been redrawn from this grant yet, so the status the
        // DOM still shows is not this one: the next poll has to redraw.
        grantState.grantedAccessSignature = null;
        var committedTuples = agentConfigs.map(function (config) {
          var isTrusted = config.accessMode !== undefined
            ? config.accessMode === "trusted-full-host"
            : submittedTrustedHosts.some(function (item) {
              return item.agentKind === config.kind && item.modelId === config.modelId && item.effortId === config.effortId;
            });
          var isNetOff = config.toolNetworkDisabled === true;
          return {
            kind: config.kind,
            modelId: config.modelId,
            effortId: config.effortId,
            targetMode: config.targetMode || "read-only",
            workspace: config.workspace ? { path: config.workspace.path, access: config.workspace.access } : null,
            outputFolder: config.outputFolder ? config.outputFolder.path : null,
            accessMode: isTrusted ? "trusted-full-host" : "ordinary",
            toolNetwork: isNetOff ? "disabled" : "enabled",
            teamwork: config.kind === "deepseek" ? (config.deepSeekTeamwork === true ? "enabled" : "standard") : null,
            key: config.kind + " / " + config.modelId + " / " + config.effortId
          };
        });
        var submittedPrefs = submittedGrantSettings && submittedGrantSettings.preferences;
        var priorSnapshot = {
          threadId: result.threadId,
          turnId: result.turnId,
          committedAt: new Date().toISOString(),
          isAuthoritative: false,
          tuples: committedTuples,
          trustedHosts: (grant.trustedHosts || submittedTrustedHosts || []).map(function (th) {
            return { agentKind: th.agentKind, modelId: th.modelId, effortId: th.effortId, accessMode: "trusted-full-host" };
          }),
          roles: submittedPrefs ? {
            roster: submittedRoleRoster,
            parallelCounts: submittedPrefs.parallelAgents ? Object.assign({}, submittedPrefs.parallelAgents) : null,
            mainRoles: Array.isArray(submittedPrefs.mainRoles) ? submittedPrefs.mainRoles.slice() : [],
            activeRoles: submittedPrefs.parallelAgents ? COUNCIL_ROLES.filter(function (r) {
              return (submittedPrefs.parallelAgents && submittedPrefs.parallelAgents[r[0]] > 0) ||
                (submittedPrefs.mainRoles && submittedPrefs.mainRoles.includes(r[0]));
            }).map(function (r) { return r[0]; }) : null
          } : { roster: null, parallelCounts: null, mainRoles: [], activeRoles: [] },
          scope: submittedCouncilSelectionScope || "turn",
          retention: grant.taskCouncil ? (grant.taskCouncil.saved === true ? "saved" : "unsaved") : "turn-only",
          autoApproval: grant.autoApprovePlans === true,
          diagnostics: (submittedDiagnostics || []).slice()
        };
        // A plain prompt has no ACP grant. Keep the last actual selection so
        // clearing the council remains visible instead of erasing the baseline.
        if (agentConfigs.length || submittedPrefs || !grantState.lastObservedPriorGrant) {
          grantState.lastObservedPriorGrant = priorSnapshot;
          state.lastObservedPriorGrant = priorSnapshot;
          try {
            var priorStorage = draftStorage();
            if (priorStorage) {
              priorStorage.setItem(PRIOR_GRANT_PREFIX + result.threadId, JSON.stringify(priorSnapshot));
            }
          } catch (_) {}
        }
        restoreTaskCouncilSelection(state);
        if (grantState !== state) restoreTaskCouncilSelection(grantState);
        persistTaskDrafts();
        refreshGrantStatus(result.threadId, true);
        var retention = [];
        if (submittedCouncilSelectionScope === "task") {
          retention = grant.taskCouncil && grant.taskCouncil.saved === true
            ? ["Your selection is saved for this task. The council stays inactive on later turns until it is granted again.",
              "This Desktop runtime cannot activate councils on mobile-origin turns. Any future supported turn must revalidate configuration, roster, access and approval."]
            : ["Access was granted for this turn. The task selection could not be saved: " +
              (grant.taskCouncil && grant.taskCouncil.reason || "the host did not confirm retention") + "."];
        }
        var noteCatalog = grantState.projectRoot ? catalog(grantState) : (catalog(state) || list);
        if ((!noteCatalog || !noteCatalog.rows || !noteCatalog.rows.length) && list && list.rows && list.rows.length) {
          noteCatalog = list;
        }
        var trustedChoices = submittedTrustedHosts.map(function (item) {
          return item.agentKind + " / " + item.modelId + " / " + item.effortId;
        });
        var trustedChoiceItems = submittedTrustedHosts.map(function (item) {
          return buildTrustedChoiceItem(grantState, item, noteCatalog);
        });
        var accessText = chosen.length ? (trustedChoices.length ?
          "Trusted full host selected for " + trustedChoices.join(", ") +
            ". The selected dispatches run with your ordinary host account's access." :
          "ACP access granted to " + chosen.join(", ") + " for this turn only.") :
          "No ACP agent is allowed for this turn.";
        state.note = [accessText].concat(retention).join(" ");
        state.grantNote = {
          message: state.note,
          accessText: accessText,
          trustedChoices: trustedChoices,
          trustedChoiceItems: trustedChoiceItems,
          retention: retention
        };
        grantState.grantNote = state.grantNote;
        state.noteTone = chosen.length ? (submittedTrustedHosts.length || (submittedCouncilSelectionScope === "task" &&
          (!grant.taskCouncil || grant.taskCouncil.saved !== true)) ? "warning" : "success") : "neutral";
        grantState.note = state.note;
        grantState.noteTone = state.noteTone;
        render(result.threadId);
        return true;
      };
      if (grantPending) {
        intentId = null;
        state.note = "Prompt sent. ACP access is still being confirmed — it may already be granted, so do not assume no grant exists. A new Send is not blocked while it settles.";
        state.noteTone = "warning";
        renderSubmissionNote();
        commitWork.then(reconcileLateGrant, function () {});
        render(key);
        return result;
      }
      if (submissionGeneration !== state.submissionGeneration) return result;

      if (grant && grant.committed === true && grant.threadId === result.threadId && grant.turnId === result.turnId) {
        await applyCommittedGrant(grant);
      } else {
        state.note = "Prompt sent, but ACP access could not be confirmed for this turn: " +
          (grant && grant.error ? grant.error : "host did not confirm") + ". Check current access before retrying.";
        state.noteTone = "error";
        renderSubmissionNote();
      }
      render(key);
      return result;
      } catch (error) {
        if (result && typeof result.threadId === "string" && state.pendingFirstSendTarget && intentId !== null) {
          state.note = "Prompt sent, but ACP access could not be confirmed. Send a new prompt to retry the council selection.";
          state.noteTone = "error"; renderSubmissionNote();
        }
        throw error;
      } finally {
        var needsUnlockedRender = submissionGeneration === state.submissionGeneration && state.submitting === true;
        if (state.autoApproval.generation === submissionGeneration) {
          state.autoApproval.intentId = null; state.autoApproval.threadId = null;
          state.autoApproval.generation = null;
        }
        if (submissionGeneration === state.submissionGeneration) {
          state.submitting = false;
          state.preparingCouncil = false;
        }
        if (intentId !== null && list.host && typeof list.host.abortGrant === "function") {
          // Tell the host why this prepared selection never became a grant, so
          // its diagnostics record names the renderer's reason next to the
          // exact thread and turn the submit reported. Identifiers and the
          // accordion note only; never the prompt.
          var abandoned = (typeof key === "string" ? "task-draft " + key : "new-chat-draft") +
            "; submit result thread=" + (result && typeof result.threadId === "string" ? result.threadId : "none") +
            " turn=" + (result && typeof result.turnId === "string" ? result.turnId : "none") +
            "; note=" + (submissionGeneration === state.submissionGeneration ? state.note || "" : "selection superseded");
          // Bounded: a stalled abort must never hold the composer's
          // promise forever. Cleanup is best-effort here; the host intent
          // also expires, and state.note already tells the truth.
          try { await boundedPlanApproval(function () { return list.host.abortGrant({ intentId: intentId, reason: abandoned.slice(0, 240) }); }, "ACP abort timed out"); }
          catch (_) { /* Host intent also expires. */ }
        }
        state.inFlight -= 1;
        if (state.pendingFirstSendTarget && state.pendingFirstSendTarget.pendingFirstSend === state) {
          state.pendingFirstSendTarget.pendingFirstSend = null;
          render(state.pendingFirstSendTask); signal();
          state.pendingFirstSendTarget = null; state.pendingFirstSendTask = null;
        }
        // Rebuild the controls after an interrupted submission, retaining the
        // same error note and its alert semantics while restoring the choices.
        if (needsUnlockedRender) { render(key); signal(); }
        restoreStartupSelections();
        pruneTaskDrafts();
      }
    };
    wrappers.set(submit, { key: key, wrapped: wrapped });
    return wrapped;
  }
  function Entry(props) {
    if (!props || typeof props.jsx !== "function" || typeof props.submitKey !== "function") return null;
    var taskId = typeof props.taskId === "string" && props.taskId ? props.taskId : null;
    var key = taskId || NEW_CHAT_DRAFT_KEY;
    var confirmedProjectless = taskId !== null && props.projectScope === "projectless";
    var projectRoot = !confirmedProjectless && props.projectScope !== "pending" &&
      typeof props.projectRoot === "string" && props.projectRoot.charAt(0) === "/" &&
      props.projectRoot.length <= 4096 && !/[\0\r\n]/.test(props.projectRoot) ? props.projectRoot : null;
    var mounted = null;
    return props.jsx("div", { ref: function (node) {
      var state = stateFor(key);
      if (props.isNewTask === true || !taskId) {
        state.isNewTask = true;
      }
      // A detached ref holds an older render's project metadata. It owns only
      // its mounted node, never the current composer's role/write settings.
      if (!node) {
        if (mounted) { state.nodes.delete(mounted); state.composerNodes.delete(mounted); homeNodes.delete(mounted); if (state.openByNode) state.openByNode.delete(mounted); }
        mounted = null;
        state.pendingDetach += 1;
        Promise.resolve().then(function () {
          state.pendingDetach -= 1;
          if (!taskId && !Array.from(homeNodes).some(function (owner) { return owner.isConnected; }))
            globalThis.__codexLinuxLiveTaskListDraftV1?.closeDraftPanel?.();
          if (taskId && hasTaskComposer(taskId)) return;
          pruneTaskDrafts();
          signal();
        });
        scheduleInventoryRefresh();
        return;
      }
      // A missing CWD during hydration does not clear a known project. An
      // explicit projectless scope clears even a previously cached project root.
      var removedHomeProject = taskId === null && projectRoot === null && state.projectRoot !== null;
      var foreignSavedProject = false;
      if (state.projectRoot === null && state.savedProjectScope && (projectRoot !== null || confirmedProjectless)) {
        if (projectRoot !== null && projectScopeOf(projectRoot) === state.savedProjectScope) bindSavedProject(state, projectRoot);
        else {
          foreignSavedProject = true;
          state.savedProjectScope = null;
          // A held startup restore belongs to the other project as well.
          if (state.startupRestore) state.startupRestore.projectRoot = "";
        }
      }
      var projectChanged = foreignSavedProject ||
        state.projectRoot !== projectRoot && (projectRoot !== null || taskId === null || confirmedProjectless);
      if (projectChanged) {
        if (!taskId && state.workbenchDraftId) {
          clearDraftWorkbenchId(state);
        }
        if ((removedHomeProject || confirmedProjectless) && typeof state.cancelCouncilLoad === "function") state.cancelCouncilLoad();
        state.councilLoadInvalidated = true; state.councilStartupPending = false;
        state.councilPresenceSeq = (state.councilPresenceSeq || 0) + 1;
        state.councilPresenceRoot = null; state.councilPresence = null; state.councilPresenceError = false;
        state.branchSeq = (state.branchSeq || 0) + 1; state.branchRoot = null; state.branchStatus = null;
        state.branchStale = false; state.branchLookupPending = false; state.projectBranch = null; state.projectGitCheckout = false;
        if (state.projectRoot !== null) state.pendingCustomRoleSettings = false;
        state.presetSettingsSeq = (state.presetSettingsSeq || 0) + 1;
        state.presetSettingsPromise = null; state.optionalRoleSettingsPromise = null; clearRoleSettingsError(state);
        state.projectWriteDefaults = null; state.projectWriteRoot = null;
        state.projectRoleSeats = null; state.projectRoleRoot = null;
        state.projectCouncilSignature = null; state.councilLoadWarnings = null;
        state.turnPolicy = null; state.councilPreferences = null;
        state.roleParallelCounts = null; state.councilSelectionScope = "task"; state.taskCouncilPreferences = null;
        state.projectWriteOverrides = new Set();
        if (state.nativeWrites) state.nativeWrites.clear();
        if (state.toolNetworkDisabled) state.toolNetworkDisabled.clear();
        if (state.deepSeekTeamworkChoices.size) state.trustedHostEpoch += 1;
        state.deepSeekTeamworkChoices.clear();
        if (state.writerTargets) state.writerTargets.clear();
        if (state.outputFolders) state.outputFolders.clear();
        if (state.writePreferences) state.writePreferences.clear();
        if (state.trustedHostChoices && state.trustedHostChoices.size) {
          state.trustedHostChoices.clear();
          state.trustedHostEpoch += 1;
        }
        if (removedHomeProject) {
          state.selected.clear(); state.configs.clear(); state.startupRestore = null;
          state.blockHomeAdoption = true; state.armedAt = 0; state.councilResetEpoch += 1;
          state.note = ""; state.noteTone = "neutral";
        }
        state.projectRoot = projectRoot;
      }
      if ((projectRoot !== null || taskId === null || confirmedProjectless) && bridge() && typeof bridge().setAgentProjectRoot === 'function')
        bridge().setAgentProjectRoot(projectRoot);
      var drawn = renderedKeys.get(node);
      state.projectContextPending = !confirmedProjectless && projectRoot === null &&
        (state.projectRoot !== null || !!state.savedProjectScope || props.projectScope === "project" || props.projectScope === "pending");
      var adopted = !state.projectContextPending && acpIsEnabled(key) && adoptNewChatDraft(key, state, confirmedProjectless);
      var initialized = state.pendingDetach > 0 && drawn === key;
      mounted = node;
      state.nodes.add(node);
      if (taskId) state.composerNodes.add(node);
      else homeNodes.add(node);
      if (projectRoot !== null) checkProjectBranch(key, false);
      if (acpIsEnabled(key) && projectRoot !== null) checkProjectCouncilPresence(key, false);
      if (!initialized) {
        // A node that was already drawing this picker under another key has the
        // catalog; re-fetching it only makes the accordion flicker.
        if (state.nodes.size === 1 && !adopted && drawn === undefined) refresh(key);
        else render(key, node);
      }
      if (acpIsEnabled(key) && state.pendingCustomRoleSettings && !state.turnPolicy && state.projectRoot && !state.projectContextPending)
        loadCustomRoleSettings(key);
      signal();
    }, children: null });
  }
  // The moment the new-chat slot has to be handed over: a composer is drawing a
  // real thread ID for a chat whose council was chosen before that ID existed.
  //
  // This deliberately does not ask whether the same DOM node made both
  // drawings. The first version of this hand-over did, and it was wrong: going
  // from the home composer to a thread is a route change, so the thread's
  // composer is a different element and the council was still lost on the first
  // Send of a new chat. What identifies the hand-over is the slot, not the
  // node -- the owner armed it by choosing a council with no thread ID in
  // sight, and exactly one thread can claim it.
  //
  // The claim is bounded instead: only a thread with no council and no grant of
  // its own may take it, only within NEW_CHAT_HANDOVER_MS of the owner's last
  // choice, and the slot is emptied on the way so a second thread cannot also
  // take it. The cost of that breadth is that an existing task opened with an
  // empty council, minutes after a council was chosen on home and abandoned,
  // inherits it. That is visible in its own accordion before Send and still
  // grants nothing without one; losing the council the owner is actively using
  // is the worse failure, and it is the one that happens.
  function adoptNewChatDraft(key, state, confirmedProjectless, submittedDraft) {
    if (key === NEW_CHAT_DRAFT_KEY) return false;
    var carried = submittedDraft || drafts.get(NEW_CHAT_DRAFT_KEY);
    if (confirmedProjectless && carried && carried.projectRoot !== null) return false;
    if (!carried || carried === state || state.blockHomeAdoption || (!carried.selected.size && !hasMainRoles(carried)) ||
        state.selected.size || hasMainRoles(state) || state.turnPolicy || state.grant) return false;
    // A live first Send can transfer consent only to the exact returned task.
    // Until that identity exists, every mounted task keeps its own control.
    if ((carried.inFlight || carried.preSubmitFlight) && (!carried.autoApproval.threadId || carried.autoApproval.threadId !== key)) return false;
    var armedAt = carried.armedAt;
    if (!Number.isFinite(armedAt) || armedAt <= 0 ||
        Date.now() < armedAt || Date.now() - armedAt > NEW_CHAT_HANDOVER_MS) return false;
    state.selected = new Set(carried.selected);
    state.configs = new Map(carried.configs);
    var carryNewApproval = !!carried.inFlight && carried.confirmedFirstSendTask === key &&
      !state.autoApproval.touched && !state.autoApproval.pending && !state.autoApproval.enabled &&
      !state.autoApproval.revocationUnconfirmed;
    carryCouncilTurnSettings(carried, state, carryNewApproval,
      !!carried.inFlight && carried.autoApproval.threadId === key);
    state.note = carried.note;
    if (!carried.inFlight && carried.autoApproval.enabled && !state.autoApproval.enabled) {
      state.autoApproval.recheckNotice = true;
    }
    state.pendingCustomRoleSettings = Boolean(carried.pendingCustomRoleSettings);
    state.projectCouncilSignature = carried.projectCouncilSignature;
    carried.adoptedBy = state;
    carried.workbenchDraftId = null;
    // Keep an in-flight submit's shared approval control with its adopted task,
    // but give the home composer a fresh draft so a later chat cannot inherit it.
    var homeNodesToRender = carried.nodes;
    if (carried.inFlight) {
      homeNodesToRender = resetHomeAfterTransfer(carried);
    } else {
      carried.selected.clear(); carried.configs.clear();
      if (carried.nativeWrites) carried.nativeWrites.clear();
      if (carried.toolNetworkDisabled) carried.toolNetworkDisabled.clear();
      carried.deepSeekTeamworkChoices.clear();
      if (carried.writerTargets) carried.writerTargets.clear();
      if (carried.outputFolders) carried.outputFolders.clear();
      if (carried.writePreferences) carried.writePreferences.clear();
      if (carried.trustedHostChoices) carried.trustedHostChoices.clear();
      carried.trustedHostEpoch += 1;
      carried.projectWriteDefaults = null; carried.projectWriteRoot = null; carried.projectWriteOverrides = new Set();
      carried.projectCouncilSignature = null;
      carried.turnPolicy = null; carried.councilPreferences = null; carried.projectRoleSeats = null;
      carried.autoApproval = { enabled: false, epoch: 0, pending: false, loadPromise: null };
      carried.pendingCustomRoleSettings = false;
      carried.councilSelectionScope = "task"; carried.taskCouncilPreferences = null;
      carried.note = ""; carried.armedAt = 0;
    }
    persistTaskDrafts();
    if (homeNodesToRender.size) render(NEW_CHAT_DRAFT_KEY);
    return true;
  }
  function beginNewChatDraft() {
    var previous = drafts.get(NEW_CHAT_DRAFT_KEY);
    if (!previous) return;
    var preparing = previous.preSubmitFlight;
    if (preparing) {
      previous.preSubmitFlight = null;
      preparing.cancel();
    }
    previous.cancelCouncilLoad?.();
    resetHomeAfterTransfer(previous, true);
    signal();
  }
  function resetHomeAfterTransfer(carried, keepMountedProjectContext) {
    if (drafts.get(NEW_CHAT_DRAFT_KEY) !== carried) return new Set();
    clearDraftWorkbenchId(carried);
    drafts.delete(NEW_CHAT_DRAFT_KEY);
    var fresh = stateFor(NEW_CHAT_DRAFT_KEY);
    fresh.nodes = new Set(Array.from(homeNodes).filter(function (node) { return carried.nodes.has(node); }));
    fresh.composerNodes = carried.composerNodes;
    if (keepMountedProjectContext && fresh.nodes.size) {
      // The router can reuse the mounted composer when opening another draft
      // in the same project. A different project supplies its own context on ref.
      fresh.projectRoot = carried.projectRoot;
      fresh.projectContextPending = carried.projectContextPending;
    }
    carried.nodes = new Set(); carried.composerNodes = new Set();
    if (fresh.nodes.size) render(NEW_CHAT_DRAFT_KEY);
    return fresh.nodes;
  }
  function hasTaskComposer(taskId) {
    var state = taskDrafts.get(taskId);
    if (!state) return false;
    for (var node of state.composerNodes) {
      if (node.isConnected) return true;
      state.composerNodes.delete(node);
      state.nodes.delete(node);
      if (state.openByNode) state.openByNode.delete(node);
    }
    return false;
  }
  function openHomePicker() {
    for (var node of Array.from(homeNodes).reverse()) {
      if (!node.isConnected) { homeNodes.delete(node); continue; }
      var ledgerSurface = node.querySelector("[data-acp-ledger-surface]");
      if (ledgerSurface) {
        var homeState = stateFor(NEW_CHAT_DRAFT_KEY);
        homeState.openByNode.set(node, true);
        homeState.councilOpen = true;
        render(NEW_CHAT_DRAFT_KEY, node);
        var focusTarget = typeof node.querySelectorAll === "function"
          ? Array.from(node.querySelectorAll("[data-acp-focus]")).find(function (control) {
              var focusAttr = control.getAttribute("data-acp-focus");
              return focusAttr === "collapse-acp" || focusAttr === "open-acp" || focusAttr === "summary";
            })
          : null;
        try {
          if (focusTarget && typeof focusTarget.focus === "function") focusTarget.focus({ preventScroll: true });
          var surfaceAfter = node.querySelector("[data-acp-ledger-surface]");
          if (surfaceAfter && typeof surfaceAfter.scrollIntoView === "function") surfaceAfter.scrollIntoView({ block: "nearest" });
        } catch (error) { }
        return true;
      }
      var disclosure = node.querySelector("details");
      if (!disclosure) continue;
      disclosure.open = true;
      var summary = disclosure.querySelector("summary");
      try {
        if (summary) summary.focus({ preventScroll: true });
        disclosure.scrollIntoView({ block: "nearest" });
      } catch (error) { }
      return true;
    }
    return false;
  }
  function setTaskPickerOpen(taskId, open, targetNode) {
    var state = taskDrafts.get(taskId);
    if (!state) return false;
    if (targetNode)
      state.openByNode.set(targetNode, open === true);
    else if (typeof open === "boolean") {
      state.councilOpen = open;
      state.nodes.forEach(function (candidate) {
        if (!candidate.hasAttribute || !candidate.hasAttribute("data-codex-acp-workbench"))
          state.openByNode.set(candidate, open);
      });
    }
    refresh(taskId);
    return true;
  }
  function clearDraftWorkbenchId(state) {
    state.workbenchDraftId = null;
    try { globalThis.sessionStorage?.removeItem(DRAFT_WORKBENCH_STORAGE_KEY); } catch (err) {}
  }
  function workbenchRecord(id, root) { return { id: id, projectScope: root ? projectScopeOf(root) : null }; }
  function scrubDraftWorkbenchRecord() {
    try {
      var saved = JSON.parse(globalThis.sessionStorage?.getItem(DRAFT_WORKBENCH_STORAGE_KEY) || "null");
      if (!saved || !("projectRoot" in saved)) return;
      globalThis.sessionStorage.setItem(DRAFT_WORKBENCH_STORAGE_KEY, JSON.stringify(
        workbenchRecord(saved.id, isFilesystemPath(saved.projectRoot) ? saved.projectRoot : null)));
    } catch (_) { try { globalThis.sessionStorage?.removeItem(DRAFT_WORKBENCH_STORAGE_KEY); } catch (_) {} }
  }
  scrubDraftWorkbenchRecord();
  function getDraftWorkbenchId() {
    if (!Array.from(homeNodes).some(function (node) { return node.isConnected; })) return null;
    var state = drafts.get(NEW_CHAT_DRAFT_KEY);
    if (!state) return null;
    if (!state.workbenchDraftId) {
      try {
        var saved = JSON.parse(globalThis.sessionStorage?.getItem(DRAFT_WORKBENCH_STORAGE_KEY) || "null");
        var savedScope = isFilesystemPath(saved?.projectRoot) ? projectScopeOf(saved.projectRoot) : saved?.projectScope ?? null;
        if (saved && savedScope === (state.projectRoot ? projectScopeOf(state.projectRoot) : null) &&
            typeof saved.id === "string" && /^[a-z0-9-]{1,80}$/i.test(saved.id)) state.workbenchDraftId = saved.id;
      } catch (err) {}
      if (!state.workbenchDraftId) {
        state.workbenchDraftId = globalThis.crypto?.randomUUID?.() ??
          Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
        try {
          globalThis.sessionStorage?.setItem(DRAFT_WORKBENCH_STORAGE_KEY,
            JSON.stringify(workbenchRecord(state.workbenchDraftId, state.projectRoot)));
        } catch (err) {}
      }
    }
    return state.workbenchDraftId;
  }
  function mountTaskPicker(taskId, node, options) {
    var draft = options?.draft === true;
    if (!node || (draft ? !taskId || getDraftWorkbenchId() !== taskId : !hasTaskComposer(taskId))) return null;
    var key = draft ? NEW_CHAT_DRAFT_KEY : taskId;
    var state = draft ? drafts.get(key) : taskDrafts.get(key);
    if (!state) return null;
    if (options && typeof options.open === "boolean") {
      state.openByNode.set(node, options.open);
      if (typeof node.hasAttribute !== "function" || !node.hasAttribute("data-codex-acp-workbench")) state.councilOpen = options.open;
    }
    if (options && typeof options.onOpenChange === "function") {
      state.openListeners ||= new Map();
      state.openListeners.set(node, options.onOpenChange);
    }
    state.nodes.add(node);
    refresh(key);
    return function () {
      state.nodes.delete(node);
      state.openByNode?.delete(node);
      state.openListeners?.delete(node);
      pruneTaskDrafts();
      scheduleInventoryRefresh();
    };
  }
  // Every council-selected choice for one agent (primary first, then its
  // alternatives) that the current catalog snapshot still offers at the
  // current revisions. Read-only over the loaded snapshot: it never
  // refreshes the catalog, prepares a grant, or widens a selection.
  function getModelChoices(taskId, kind) {
    if (!acpIsEnabled(taskId)) return [];
    var state = taskDrafts.get(taskId);
    if (!state || !hasTaskComposer(taskId) || typeof kind !== "string") return [];
    var listing = catalog(state);
    if (!state.selected.has(kind) || !listing.allowed.has(kind)) return [];
    var agent = listing.rows.find(function (row) { return row.kind === kind; });
    var config = agent && currentConfig(state, agent);
    if (!agent || !config) return [];
    var seen = new Set();
    var choices = [];
    [config].concat(config.alternatives || []).forEach(function (entry) {
      if (!entry || typeof entry.modelId !== "string" || typeof entry.effortId !== "string") return;
      if (folderChoiceRequired(state, choiceStateKey(kind, entry))) return;
      var key = JSON.stringify([entry.modelId, entry.effortId]);
      if (seen.has(key)) return;
      var model = agent.modelOptions.find(function (option) { return option.id === entry.modelId; });
      if (!model || !model.effortOptions.some(function (effort) { return effort.id === entry.effortId; }) ||
          entry.catalogRevision !== agent.catalogRevision ||
          entry.runtimeRevision !== agent.runtimeRevision) return;
      seen.add(key);
      var fastSupported = !!(kind === "codex-acp" && (model.supportsFastMode === true || (Array.isArray(model.fastModeOptions) && model.fastModeOptions.length > 0)));
      // Only advertise fastMode when the model supports it; stale opt-ins for unsupported models are cleared below.
      if (entry.fastMode === true && !fastSupported) {
        // model changed: drop stale fast preference
        var cleared = Object.assign({}, entry); delete cleared.fastMode; entry = cleared;
      }
      choices.push({ kind: kind, modelId: entry.modelId, effortId: entry.effortId,
        ...effortGrantFields(agent, model, entry),
        catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision,
        ...(entry.fastMode === true && fastSupported ? { fastMode: true } : {}) });
    });
    return choices;
  }
  function getSelection(taskId, kind, modelId, effortId) {
    if (!acpIsEnabled(taskId)) return null;
    // An exact tuple request (the direct panel's Model / effort dropdown)
    // resolves only against the council-selected choices above.
    if (typeof modelId === "string" || typeof effortId === "string")
      return getModelChoices(taskId, kind).find(function (entry) {
        return entry.modelId === modelId && entry.effortId === effortId;
      }) || null;
    var state = taskDrafts.get(taskId);
    if (!state || !hasTaskComposer(taskId) || typeof kind !== "string") return null;
    var listing = catalog(state);
    if (!state.selected.has(kind) || !listing.allowed.has(kind)) return null;
    var agent = listing.rows.find(function (row) { return row.kind === kind; });
    var choice = agent && currentConfig(state, agent);
    if (choice && folderChoiceRequired(state, JSON.stringify([kind, choice.modelId, choice.effortId]))) return null;
    var model = agent && choice && agent.modelOptions.find(function (entry) { return entry.id === choice.modelId; });
    if (!model || !model.effortOptions.some(function (entry) { return entry.id === choice.effortId; }) ||
        choice.catalogRevision !== agent.catalogRevision || choice.runtimeRevision !== agent.runtimeRevision) return null;
    var fastMode = choice.fastMode === true ? true : undefined;
    var supportsFast = !!(kind === "codex-acp" && model && (model.supportsFastMode === true || (Array.isArray(model.fastModeOptions) && model.fastModeOptions.length > 0)));
    if (fastMode === true && !supportsFast) fastMode = undefined;
    return { kind: kind, modelId: choice.modelId, effortId: choice.effortId,
      ...effortGrantFields(agent, model, choice),
      catalogRevision: agent.catalogRevision, runtimeRevision: agent.runtimeRevision,
      ...(fastMode === true ? { fastMode: true } : {}) };
  }
  function getSelectedAgentKinds(taskId) {
    if (!acpIsEnabled(taskId)) return [];
    var state = taskDrafts.get(taskId);
    if (!state || !hasTaskComposer(taskId)) return [];
    return Array.from(state.selected);
  }
  function getProjectRoot(taskId) {
    if (!acpIsEnabled(taskId)) return null;
    var state = taskDrafts.get(taskId);
    return state && hasTaskComposer(taskId) && !state.projectContextPending ? state.projectRoot : null;
  }
  if (typeof document !== "undefined" && document && typeof document.addEventListener === "function") {
    document.addEventListener("codex-acp-inventory-change", function () {
      var startupHost = bridge();
      if ((!startupHost || !startupHost.acpStartupPending) && observedStartupEnabled !== acpIsEnabled())
        applyStartupChange(acpIsEnabled(), startupActiveKey);
      if (!acpIsEnabled()) {
        if (trustedHostRouteCache.recheckTimer !== null) clearTimeout(trustedHostRouteCache.recheckTimer);
        trustedHostRouteCache.recheckTimer = null;
        trustedHostRouteCache.checkingAgents = [];
        trustedHostRouteCache.snapshotFailures = 0;
        trustedHostRouteCache.observedRoutesRevision = -1;
        renderMountedCouncils(); scheduleInventoryRefresh(); return;
      }
      var host = bridge();
      var observedAt = host && host.agentInventoryObservedAtMs;
      var routesRevision = host && host.trustedHostRoutesRevision;
      var hasRoutesRevision = Number.isSafeInteger(routesRevision) && routesRevision >= 0;
      var newerRoutes = hasRoutesRevision && routesRevision > trustedHostRouteCache.observedRoutesRevision;
      var newerInventory = Number.isFinite(observedAt) && observedAt > trustedHostRouteCache.observedInventoryAt;
      // Full inventories can arrive every second during startup with no
      // change to the route registry. Refresh when the registry advances.
      // Older bridges without a route revision get one readiness retry.
      if (host && trustedHostRouteCache.attempted && (newerRoutes ||
          !hasRoutesRevision && host.agentInventoryReady === true && newerInventory &&
          trustedHostRouteCache.observedInventoryAt === 0)) {
        if (newerRoutes) {
          trustedHostRouteCache.observedRoutesRevision = routesRevision;
          trustedHostRouteCache.snapshotFailures = 0;
        }
        if (newerInventory) trustedHostRouteCache.observedInventoryAt = observedAt;
        refreshTrustedHostRoutes(true).then(renderMountedCouncils);
      }
      // Only a new successful full inventory can recover a timed-out check.
      // Model-only events preserve that error and never restart its clock.
      if (host && host.agentInventoryReady === true && !inventoryFailure(host) &&
          Number.isFinite(observedAt) && observedAt > inventoryLastObservedAt) {
        inventoryLastObservedAt = observedAt;
        inventoryLastSuccessAt = inventoryLastAttemptAt = observedAt;
        inventoryError = null;
        inventorySuspended = false;
      } else noteLoadedInventory();
      // Snapshot keys: render() updates the task draft's recency order.
      var keys = Array.from(taskDrafts.entries()).filter(function (entry) {
        return entry[1].nodes.size > 0;
      }).map(function (entry) { return entry[0]; });
      var home = drafts.get(NEW_CHAT_DRAFT_KEY);
      if (home && home.nodes.size > 0) keys.push(NEW_CHAT_DRAFT_KEY);
      for (var key of keys) {
        render(key);
        var state = stateFor(key);
        // Run deferred initial discovery exactly once. The flag is set only
        // by an initial refresh and cleared here or when that refresh lands
        // on a snapshot, so ordinary background inventory events (which never
        // set it) still cannot start model discovery on their own. The
        // deferred run uses the same scope and selection as panel open.
        if (acpIsEnabled(key) && (state.initialDiscoveryPending || host && host.agentInventoryInitializing === true)) {
          state.initialDiscoveryPending = host && host.agentInventoryInitializing === true;
          refreshPendingModels(key);
        }
      }
      restoreStartupSelections();
      scheduleInventoryRefresh();
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "hidden") loadCouncilLayoutPreference(true);
      if (!acpIsEnabled()) return;
      if (document.visibilityState !== "hidden") for (var entry of Array.from(taskDrafts.entries()))
        if (acpIsEnabled(entry[0]) && Array.from(entry[1].nodes).some(function (node) { return node.isConnected; })) refreshGrantStatus(entry[0], true);
      if (!visibleCouncil()) { scheduleInventoryRefresh(); return; }
      if (!inventorySuspended && !inventoryInFlight && inventoryLastAttemptAt &&
          Date.now() - inventoryLastAttemptAt >= inventoryFreshMs())
        refreshInventory("automatic").catch(function () { /* Visible status explains the pause. */ });
      else scheduleInventoryRefresh();
    });
  }
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener(COUNCIL_LAYOUT_EVENT, function (event) {
      var next = event && event.detail && event.detail.layout;
      if (next !== "classic" && next !== "ledger") return;
      var normalized = normalizeCouncilLayout(next);
      if (normalized !== councilLayout) {
        councilLayout = normalized;
        renderMountedCouncils();
      }
    });
    globalThis.addEventListener("codex-linux-composer-stats-change", syncComposerStatsControls);
    globalThis.addEventListener("storage", function (event) {
      if (event?.key == null || event.key === "codex-linux-show-composer-acp" ||
          event.key === "codex-linux-show-composer-metrics") syncComposerStatsControls();
      var sectionsOptions = LEDGER_SECTIONS_OPTIONS.filter(function (option) {
        return event && (event.key === option.key || event.key === null);
      });
      if (sectionsOptions.length) {
        sectionsOptions.forEach(function (option) {
          applyStoredLedgerSection(option, event.key === null ? null : event.newValue);
        });
        renderMountedCouncils();
      }
      if (!event || event.key !== COUNCIL_LAYOUT_KEY) return;
      var next = normalizeCouncilLayout(event.newValue);
      if (next !== councilLayout) {
        councilLayoutState.serial += 1;
        councilLayout = next;
        renderMountedCouncils();
      }
    });
  }
  return { Entry: Entry, wrap: wrap, beginNewChatDraft: beginNewChatDraft,
    hasTaskComposer: hasTaskComposer, getDraftWorkbenchId: getDraftWorkbenchId,
    mountTaskPicker: mountTaskPicker, setTaskPickerOpen: setTaskPickerOpen, getSelection: getSelection,
    getModelChoices: getModelChoices,
    getSelectedAgentKinds: getSelectedAgentKinds, getProjectRoot: getProjectRoot, openHomePicker: openHomePicker,
    getCouncilLayout: function () { return councilLayout; },
    setCouncilLayout: function (next, options) { return setCouncilLayout(next, options); } };
}

module.exports = {
  acpTurnPickerFactory,
};

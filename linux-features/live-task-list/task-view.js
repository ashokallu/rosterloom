"use strict";

// Read-only Live Task List view and host-backed state controller.
// All runtime code stays inside `buildTaskListViewModule()` with zero CommonJS
// dependencies so both Node tests / Playwright previews and injected webview
// bundles execute the exact same renderer and state machine.

function buildTaskListViewModule() {
  const MAX_ITEMS_PER_CHAT = 512;
  const MAX_PAGE_ITEMS = 256;
  const MAX_AUTO_PAGES = 16;
  // Reminders ceiling shared by the controller and the view. The view factory
  // keeps its own copy (`MAX_REMINDERS`) because it is serialized standalone
  // into the webview bundle and cannot see module scope; both must stay at
  // 64 to match the store's MAX_REMINDERS.
  const MAX_REMINDERS = 64;

  // Content-free render counters. They answer "what does this feature cost the
  // renderer" - refresh rate, rows rendered, render time - without recording a
  // task title, a thread id, a path or any other private content. The host
  // relays the snapshot with the next read so the numbers survive a restart.
  // The counters are shared per realm the same way the other live task list
  // globals are. The runtime is injected into more than one lazily loaded
  // chunk of the same webview, and those chunks share one global, so a second
  // copy must adopt the first copy's counters. Publishing its own would leave
  // the mounted card counting into an object that nobody reads.
  const perf = (globalThis.__codexLinuxLiveTaskListPerfV1 ||= {
    refreshes: 0,
    fetches: 0,
    rowsFetched: 0,
    renders: 0,
    rowsRendered: 0,
    renderMs: 0,
    lastRenderMs: 0,
    skipped: 0,
    views: 0,
    controllers: 0,
  });
  for (const key of ["refreshes", "fetches", "rowsFetched", "renders", "rowsRendered",
    "renderMs", "lastRenderMs", "skipped", "views", "controllers"]) {
    if (typeof perf[key] !== "number") perf[key] = 0;
  }
  const sharedRowSignatures = new WeakMap();

  function taskListViewFactory(environment = {}) {
    const TASK_DATES = [
      ["createdAt", "Created"],
      ["updatedAt", "Updated"],
      ["completedAt", "Completed"],
    ];
    const TASK_DIMENSIONS = [
      ["acpRole", "Role"],
      ["acpAgent", "Agent"],
      ["status", "Status"],
    ];
    const TASK_SORTS = [
      ["active", "Active first"],
      ["updatedAt", "Recent activity"],
      ["createdAt", "Newest created"],
      ["completedAt", "Recently completed"],
    ];
    const ROUTING_LABELS = new Map([
      ["agy", "Antigravity CLI"], ["codex", "Codex"], ["codex-acp", "Codex CLI"],
      ["claude", "Claude"], ["claude-code", "Claude Code"], ["deepseek", "DeepSeek Harness"],
      ["grok", "Grok Build"], ["grok-build", "Grok Build"], ["mcode", "MiniMax Code"], ["mimo", "MiMo Code"],
      ["minimax", "MiniMax"], ["open-code", "OpenCode"], ["opencode", "OpenCode"],
      ["qwen-code", "Qwen Code"], ["vibe", "Mistral Vibe"],
      ["code-reviewer", "Code reviewer"],
    ]);

    function routingLabel(category) {
      if (category === null) return "Unassigned";
      return ROUTING_LABELS.get(category.toLowerCase()) ??
        category.replace(/[-_]+/g, " ").replace(/^\S/, first => first.toUpperCase());
    }

    function taskDate(value) {
      const time = typeof value === "string" ? Date.parse(value) : NaN;
      return Number.isFinite(time) ? time : null;
    }

    // The factory is evaluated on its own by the source-contract test and by
    // the injected bundle, so the shared counters arrive as an argument
    // instead of a closure variable.
    const perf = environment?.perf ?? null;
    const perfNow = () => (typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now());
    // `mounted` marks a real card view. The module's own defaults view is not
    // a mount and must not inflate the counter.
    if (environment?.mounted === true && perf) perf.views += 1;
    const VALID_STATUSES = ["pending", "in_progress", "blocked", "completed", "cancelled"];
    const STATUS_SET = new Set(VALID_STATUSES);
    // Kept inside the factory: the factory is serialized into the webview
    // bundle on its own, so it cannot see module-level constants. The
    // sibling controller uses the outer MAX_REMINDERS; both are 64.
    const MAX_REMINDERS = 64;
    // Local copy of the UTF-8 byte counter for the same standalone reason.
    const reminderUtf8Bytes = text => {
      if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
      let size = 0;
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        size += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdbff ? 4 : 3;
      }
      return size;
    };
    // Pending post-reset refocus: set when the Reset dialog is confirmed so
    // the next idle render can move focus to the (fresh) Add control. The
    // confirm closes the dialog first; the controller's busy/post-reset
    // repaints then rebuild the section and detach the old Reset node, so a
    // focus of that node before repaint would be lost to the body.
    let resetRefocusPending = false;
    const STYLE_ELEMENT_ID = "codex-live-task-list-styles";

    // A waiting (pending), blocked or cancelled row explains itself in its details.
    const STATUS_REASON_STATUSES = new Set(["pending", "blocked", "cancelled"]);

    const STATUS_META = Object.freeze({
      pending: Object.freeze({ label: "Pending", glyph: "○", order: 2 }),
      in_progress: Object.freeze({ label: "In progress", glyph: "◐", order: 0 }),
      blocked: Object.freeze({ label: "Blocked", glyph: "!", order: 1 }),
      completed: Object.freeze({ label: "Completed", glyph: "✓", order: 3 }),
      cancelled: Object.freeze({ label: "Cancelled", glyph: "⊘", order: 4 }),
    });

    const TASK_GROUPS = Object.freeze([
      Object.freeze({ status: "in_progress", label: "In progress", open: true }),
      Object.freeze({ status: "blocked", label: "Blocked", open: true }),
      Object.freeze({ status: "pending", label: "Waiting", open: true }),
      Object.freeze({ status: "completed", label: "Completed", open: false }),
      Object.freeze({ status: "cancelled", label: "Cancelled", open: false }),
    ]);

    const ERROR_HEADLINES = Object.freeze({
      unsupported_origin: "Task list unavailable in this chat",
      state_identity_mismatch: "Account or profile session changed",
      state_identity_missing: "Desktop host identity missing",
      origin_retired: "Chat session is no longer active",
      reconciliation_required: "Host task storage requires recovery",
      request_unavailable: "Desktop host bridge unavailable",
      invalid_request: "Task list request rejected",
      invalid_page: "Invalid task list page bounds",
      invalid_response: "Host returned an invalid task list",
      snapshot_inconsistent: "Task list changed while loading",
    });

    const TASK_LIST_CSS = `
    :where([data-testid="live-task-list"]) {
      color-scheme: light dark;
      --ctl-surface-1: var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));
      --ctl-surface-2: var(--ctl-surface-1);
      --ctl-surface-3: light-dark(#eae3d4, #181818);
      --ctl-surface-4: light-dark(#ded5c2, #242424);
      --ctl-line: light-dark(#d9d0bf, #25303c);
      --ctl-line-strong: light-dark(#bfb39c, #354354);
      --ctl-bg: var(--ctl-surface-1);
      --ctl-bg-subtle: var(--ctl-surface-2);
      --ctl-bg-hover: color-mix(in srgb, var(--ctl-surface-3) 55%, transparent);
      --ctl-border: var(--ctl-line);
      --ctl-border-strong: var(--ctl-line-strong);
      --ctl-text: light-dark(#23262b, #e9e4d7);
      --ctl-text-muted: light-dark(#575e67, #a9b2bd);
      --ctl-text-faint: light-dark(#7b818a, #7f8996);
      --ctl-brass: light-dark(#8d6525, #d6ad63);
      --ctl-brass-soft: light-dark(#6f4f1c, #f0d29a);
      --ctl-brass-dim: light-dark(rgba(141, 101, 37, 0.10), rgba(214, 173, 99, 0.12));
      --ctl-primary-ink: light-dark(#fbf8f1, #171208);
      --ctl-sage: light-dark(#2f6b4f, #8fc0a4);
      --ctl-sage-dim: light-dark(rgba(47, 107, 79, 0.09), rgba(143, 192, 164, 0.11));
      /* Active work gets the one tinted card surface. Completed keeps its sage
         glyph but stays neutral at card level so the two remain distinguishable. */
      --ctl-active: light-dark(#1d6847, #8ed9ae);
      --ctl-active-strong: light-dark(#175538, #b6ebcb);
      --ctl-clay: light-dark(#9c4b3a, #cf8f79);
      --ctl-clay-dim: light-dark(rgba(156, 75, 58, 0.09), rgba(207, 143, 121, 0.11));
      --ctl-danger-ink: light-dark(#fbf8f1, #1c0f0b);
      --ctl-focus: light-dark(#7a4f00, #f4ce8a);
      --ctl-info: var(--ctl-brass);
      --ctl-info-bg: var(--ctl-brass-dim);
      --ctl-success: var(--ctl-sage);
      --ctl-success-bg: var(--ctl-sage-dim);
      --ctl-warning: var(--ctl-clay);
      --ctl-warning-bg: var(--ctl-clay-dim);
      --ctl-pending: var(--ctl-text-muted);
      --ctl-danger: var(--ctl-clay);
      --ctl-danger-bg: var(--ctl-clay-dim);
      --ctl-frame-outline: light-dark(color-mix(in srgb, #5d7f9d 42%, var(--ctl-line-strong)), color-mix(in srgb, #8fb3d3 34%, var(--ctl-line-strong)));
      --ctl-frame-surface: var(--ctl-surface-1);
      --ctl-card-surface: color-mix(in srgb, var(--ctl-surface-2) 66%, var(--ctl-surface-1));
      --ctl-card-surface-quiet: color-mix(in srgb, var(--ctl-surface-2) 42%, var(--ctl-surface-1));
      --ctl-card-border: light-dark(color-mix(in srgb, #6c7c8c 32%, transparent), color-mix(in srgb, var(--ctl-line-strong) 56%, transparent));
      --ctl-card-border-strong: light-dark(color-mix(in srgb, #5b6a79 46%, transparent), color-mix(in srgb, var(--ctl-line-strong) 78%, transparent));
      --ctl-separator: light-dark(color-mix(in srgb, var(--ctl-line) 76%, transparent), color-mix(in srgb, var(--ctl-line) 62%, transparent));
      --ctl-separator-strong: color-mix(in srgb, var(--ctl-line) 86%, transparent);
      --ctl-task-card: light-dark(color-mix(in srgb, #ffffff 46%, var(--ctl-surface-2)), color-mix(in srgb, var(--ctl-surface-2) 74%, var(--ctl-surface-1)));
      --ctl-task-card-border: light-dark(#c2b79f, #3a4858);
      --ctl-reminder-card: light-dark(#ffffff, #202a38);
      --ctl-reminder-card-border: light-dark(#c7bca6, #425368);
      --ctl-reminder-card-owner: light-dark(#fdf6e4, #282319);
      --ctl-reminder-card-owner-border: light-dark(#b98c3e, #91743b);
      --ctl-reminder-card-shadow: light-dark(0 1px 2px rgba(28, 34, 42, 0.06), 0 1px 2px rgba(0, 0, 0, 0.28));
      --ctl-action-border: light-dark(#a39679, #53647a);
      --ctl-owner: light-dark(#2d5f8a, #9dc8ef);
      --ctl-work: light-dark(#2b6763, #92d3ca);
      --ctl-handoff: light-dark(#6b3cc4, #c9adff);
      --ctl-card-radius: 11px;
      --ctl-frame-radius: 16px;
      container-type: inline-size;
      display: flex;
      flex-direction: column;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      box-sizing: border-box;
      border: 1px solid var(--ctl-frame-outline);
      border-radius: var(--ctl-frame-radius);
      background: var(--ctl-frame-surface);
      color: var(--ctl-text);
      font-family: inherit;
      font-size: 13.5px;
      line-height: 1.45;
      font-variant-numeric: tabular-nums;
      overflow: hidden;
      box-shadow: 0 1px 0 color-mix(in srgb, #ffffff 5%, transparent) inset, 0 22px 54px rgba(3, 8, 14, 0.34);
    }
    :where([data-testid="live-task-list"]) *,
    :where([data-testid="live-task-list"]) *::before,
    :where([data-testid="live-task-list"]) *::after {
      box-sizing: border-box;
    }
    .ctl-details {
      display: block;
      width: 100%;
      min-width: 0;
    }
    .ctl-summary {
      list-style: none;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
      padding: 11px 14px 10px;
      cursor: pointer;
      user-select: none;
      background: transparent;
    }
    .ctl-summary::-webkit-details-marker {
      display: none;
    }
    .ctl-summary:hover {
      background: var(--ctl-bg-hover);
    }
    .ctl-docked {
      flex: 0 0 auto;
      display: flex;
      align-items: baseline;
      flex-wrap: wrap;
      gap: 6px 10px;
      padding: 8px 14px 7px;
      border-bottom: 1px solid var(--ctl-separator);
      background: color-mix(in srgb, var(--ctl-surface-2) 55%, transparent);
    }
    .ctl-docked-title {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 9.5px;
      font-weight: 650;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: var(--ctl-brass-soft);
    }
    .ctl-docked-note {
      font-size: 10.5px;
      font-weight: 450;
      color: var(--ctl-text-faint);
    }
    .ctl-header {
      flex: 0 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
      padding: 11px 14px 10px;
      border-bottom: 1px solid var(--ctl-separator);
      background: transparent;
    }
    .ctl-details[open] > .ctl-summary {
      border-bottom: 1px solid var(--ctl-separator);
    }
    .ctl-header-left {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      min-width: 0;
      flex: 1 1 180px;
    }
    .ctl-header-right {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      min-width: 0;
    }
    .ctl-reminders-head .ctl-header-right {
      flex: 0 1 auto;
      justify-content: flex-end;
      margin-left: auto;
      row-gap: 6px;
    }
    .ctl-title-stack {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .ctl-subtitle {
      font-size: 10.5px;
      font-weight: 450;
      line-height: 1.35;
      color: var(--ctl-text-faint);
    }
    .ctl-chevron {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 15px;
      height: 15px;
      color: var(--ctl-text-muted);
      transition: transform 150ms ease;
      flex-shrink: 0;
    }
    .ctl-details[open] .ctl-chevron {
      transform: rotate(90deg);
    }
    .ctl-title {
      font-size: 15px;
      font-weight: 650;
      line-height: 1.25;
      color: var(--ctl-text);
      letter-spacing: -0.005em;
    }
    .ctl-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.2;
      border: 1px solid var(--ctl-card-border-strong);
      background: var(--ctl-card-surface-quiet);
      color: var(--ctl-text-muted);
      white-space: nowrap;
    }
    .ctl-pill[data-tone="info"] {
      color: var(--ctl-brass-soft);
      background: var(--ctl-brass-dim);
      border-color: color-mix(in srgb, var(--ctl-brass) 42%, var(--ctl-line));
    }
    .ctl-pill[data-tone="success"] {
      color: var(--ctl-sage);
      background: var(--ctl-sage-dim);
      border-color: color-mix(in srgb, var(--ctl-sage) 42%, var(--ctl-line));
    }
    .ctl-pill[data-tone="warning"] {
      color: var(--ctl-clay);
      background: var(--ctl-clay-dim);
      border-color: color-mix(in srgb, var(--ctl-clay) 44%, var(--ctl-line));
    }
    .ctl-pill[data-tone="danger"] {
      color: var(--ctl-clay);
      background: var(--ctl-clay-dim);
      border-color: color-mix(in srgb, var(--ctl-clay) 46%, var(--ctl-line));
    }
    .ctl-pill[data-tone="pending"] {
      color: var(--ctl-text-muted);
      background: transparent;
      border-color: var(--ctl-card-border-strong);
    }
    button.ctl-pill {
      font-family: inherit;
      cursor: pointer;
      transition: border-color 140ms ease, background 140ms ease, color 140ms ease;
    }
    button.ctl-pill:hover {
      background: var(--ctl-bg-hover);
      color: var(--ctl-text);
    }
    button.ctl-pill:is([aria-expanded="true"], [aria-pressed="true"]) {
      border-color: color-mix(in srgb, var(--ctl-brass) 58%, var(--ctl-line));
      background: var(--ctl-brass-dim);
      color: var(--ctl-text);
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ctl-brass) 28%, transparent);
    }
    .ctl-refresh {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 7px;
      border: 1px solid var(--ctl-card-border-strong);
      background: color-mix(in srgb, var(--ctl-surface-2) 55%, transparent);
      color: var(--ctl-text);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      line-height: 1.3;
      cursor: pointer;
    }
    .ctl-refresh:hover:not(:disabled) {
      background: var(--ctl-surface-3);
      border-color: color-mix(in srgb, var(--ctl-text-muted) 46%, var(--ctl-line-strong));
    }
    .ctl-refresh:disabled {
      border-style: dashed;
      background: transparent;
      color: color-mix(in srgb, var(--ctl-text-muted) 58%, transparent);
      cursor: not-allowed;
    }
    .ctl-body {
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 0;
      min-width: 0;
    }
    .ctl-scroll {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 11px 12px 12px;
      min-width: 0;
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) {
      --ctl-task-outline: light-dark(#747474, #777777);
    }
    [data-codex-task-list-panel] {
      --ctl-panel-border: light-dark(color-mix(in srgb, #4f6d8a 46%, #bfb39c), color-mix(in srgb, #89a7c7 40%, #354354));
      --ctl-panel-surface: var(--color-token-main-surface-primary,var(--app-color-background-surface,Canvas));
      --ctl-panel-sep: light-dark(color-mix(in srgb, #d9d0bf 76%, transparent), color-mix(in srgb, #25303c 62%, transparent));
      --ctl-floating-neutral-border: light-dark(color-mix(in srgb, #4f6d8a 48%, #bfb39c), color-mix(in srgb, #89a7c7 42%, #354354));
      --ctl-floating-active-border: light-dark(color-mix(in srgb, #8d6525 60%, #bfb39c), color-mix(in srgb, #d6ad63 56%, #354354));
      --ctl-floating-warning-border: light-dark(color-mix(in srgb, #9c4b3a 58%, #bfb39c), color-mix(in srgb, #cf8f79 56%, #354354));
      --ctl-floating-info-border: light-dark(color-mix(in srgb, #2d5f8a 54%, #bfb39c), color-mix(in srgb, #9dc8ef 48%, #354354));
      border-color: var(--ctl-task-outline) !important;
      border-radius: 16px !important;
      background: var(--ctl-panel-surface) !important;
      color: light-dark(#23262b, #e9e4d7) !important;
      box-shadow: 0 1px 0 color-mix(in srgb, #ffffff 5%, transparent) inset, 0 30px 70px rgba(3, 8, 14, 0.55) !important;
    }
    /* The toolbar and renderer meet here. Only the outer ends round and close the outline. */
    [data-codex-task-list-panel] .ctl-panel-topbar,
    [data-codex-task-list-panel] > [role="status"]:not(:empty),
    [data-codex-task-list-panel] .ctl-header,
    [data-codex-task-list-panel] .ctl-status-section {
      border-inline: 1.2px solid var(--ctl-task-outline);
    }
    [data-codex-task-list-panel] .ctl-panel-topbar {
      border-top: 1.2px solid var(--ctl-task-outline);
      border-radius: 11px 11px 0 0;
      background: var(--ctl-panel-surface);
    }
    [data-codex-task-list-panel] > [role="status"]:empty {
      display: none;
    }
    [data-codex-task-list-panel] > [role="status"]:not(:empty) {
      border-bottom: 1px solid var(--ctl-panel-sep);
      background: var(--ctl-panel-surface);
    }
    [data-codex-task-list-panel] .ctl-panel-btn-primary {
      border-radius: 999px !important;
    }
    [data-codex-task-list-panel] .ctl-panel-btn-primary:hover:not(:disabled) {
      filter: brightness(1.06);
    }
    [data-codex-task-list-panel] .ctl-panel-btn-primary:disabled {
      border-style: dashed !important;
      background: transparent !important;
      color: light-dark(rgba(87, 94, 103, 0.58), rgba(169, 178, 189, 0.58)) !important;
      border-color: light-dark(rgba(108, 124, 140, 0.45), rgba(53, 67, 84, 0.7)) !important;
      cursor: not-allowed !important;
    }
    [data-codex-task-list-panel] .ctl-panel-btn-quiet:hover:not(:disabled) {
      background: light-dark(rgba(234, 227, 212, 0.7), rgba(32, 42, 54, 0.9)) !important;
      color: light-dark(#23262b, #e9e4d7) !important;
    }
    [data-codex-task-list-panel] button:focus-visible {
      outline: 2px solid light-dark(#7a4f00, #f4ce8a);
      outline-offset: 2px;
    }
    [data-codex-task-list-panel] [data-testid="live-task-list"],
    [data-codex-task-list-workbench] [data-testid="live-task-list"] {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      min-height: 0;
      font-size: 13.5px;
    }
    [data-codex-task-list-workbench] [data-testid="live-task-list"] {
      height: 100%;
      max-height: 100%;
    }
    [data-codex-task-list-panel] [data-testid="live-task-list"] {
      border: 0;
      border-radius: 0;
      background: transparent;
      box-shadow: none;
    }
    [data-codex-task-list-panel] .ctl-header {
      padding: 0 12px 9px;
      border-bottom: 1px solid var(--ctl-separator);
      background: var(--ctl-card-surface);
    }
    [data-codex-task-list-panel] [data-testid="live-task-list"]:not([data-status="ready"]) .ctl-header {
      border-bottom: 1.2px solid var(--ctl-task-outline);
      border-radius: 0 0 var(--ctl-card-radius) var(--ctl-card-radius);
      margin-bottom: 8px;
    }
    [data-codex-task-list-panel] .ctl-status-section {
      padding: 9px 12px 10px;
      border-bottom: 1.2px solid var(--ctl-task-outline);
    }
    [data-codex-task-list-panel] .ctl-reminders {
      border-width: 1.2px;
      border-style: solid;
      border-color: var(--ctl-floating-neutral-border);
    }
    [data-codex-task-list-panel] .ctl-reminders[data-reminders-state="danger"] {
      border-color: var(--ctl-floating-warning-border);
    }
    [data-codex-task-list-panel] .ctl-reminders[data-reminders-state="loading"],
    [data-codex-task-list-panel] .ctl-reminders[data-reminders-state="active"] {
      border-color: var(--ctl-floating-info-border);
    }
    [data-codex-task-list-panel] .ctl-reminders[data-reminders-state="owner"] {
      border-color: var(--ctl-floating-active-border);
    }
    [data-codex-task-list-panel] .ctl-reminders[data-reminders-state="neutral"] {
      border-color: var(--ctl-floating-neutral-border);
    }
    [data-codex-task-list-panel] .ctl-banner {
      border: 1.2px solid var(--ctl-floating-neutral-border);
    }
    [data-codex-task-list-panel] .ctl-banner[data-tone="warning"] {
      border: 1.2px dashed var(--ctl-floating-active-border);
    }
    [data-codex-task-list-panel] .ctl-banner[data-tone="danger"] {
      border: 1.2px solid var(--ctl-floating-warning-border);
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) :is(.ctl-tasks-section, .ctl-group) {
      border: 1.2px solid var(--ctl-task-outline);
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-group {
      border-radius: var(--ctl-card-radius);
      background: var(--ctl-card-surface);
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-group-summary {
      padding: 9px 12px 8px;
      border: 0;
      border-radius: var(--ctl-card-radius);
      background: transparent;
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-group-summary:hover {
      background: var(--ctl-card-surface-quiet);
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-group[open] > .ctl-group-summary {
      margin-bottom: 0;
      border-bottom: 1px solid var(--ctl-separator);
      border-radius: var(--ctl-card-radius) var(--ctl-card-radius) 0 0;
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-group-list {
      padding: 8px;
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-row {
      border-color: var(--ctl-task-outline);
    }
    [data-codex-task-list-panel] .ctl-header-left {
      flex: 0 1 auto;
    }
    [data-codex-task-list-panel] .ctl-header-left:not(:has(.ctl-pill)) {
      display: none;
    }
    [data-codex-task-list-panel] .ctl-header-left .ctl-title-stack,
    [data-codex-task-list-panel] .ctl-header-left .ctl-title,
    [data-codex-task-list-panel] .ctl-header-left .ctl-row-icon,
    [data-codex-task-list-panel] .ctl-header-left .ctl-subtitle {
      display: none;
    }
    [data-codex-task-list-panel] .ctl-body,
    [data-codex-task-list-workbench] .ctl-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: hidden;
    }
    [data-codex-task-list-panel] .ctl-scroll,
    [data-codex-task-list-workbench] .ctl-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overflow-x: hidden;
      overscroll-behavior-y: contain;
      scrollbar-gutter: stable;
      scrollbar-width: thin;
      scrollbar-color: var(--ctl-line-strong) transparent;
    }
    .ctl-scroll:focus-visible {
      outline: 2px solid var(--ctl-focus);
      outline-offset: -2px;
    }
    [data-codex-task-list-panel] .ctl-scroll {
      padding: 0 2px 2px 0;
      gap: 8px;
    }
    [data-codex-task-list-panel] .ctl-footer {
      padding: 8px 20px 2px;
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-tasks-section .ctl-list {
      padding: 8px 10px 10px;
      gap: 8px;
    }
    :is([data-codex-task-list-panel], [data-codex-task-list-workbench]) .ctl-list > :is(.ctl-group, .ctl-task-group-card) + :is(.ctl-group, .ctl-task-group-card) {
      margin-top: 0;
    }
    [data-codex-task-list-panel] .ctl-list,
    [data-codex-task-list-workbench] .ctl-list {
      flex: 0 0 auto;
      min-height: 0;
      max-height: none;
      overflow: visible;
    }
    [data-codex-task-list-panel] .ctl-detail-list,
    [data-codex-task-list-workbench] .ctl-detail-list {
      font-size: 11.5px;
    }
    .ctl-status-section {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px 14px 11px;
      border: 1px solid var(--ctl-card-border);
      border-radius: var(--ctl-card-radius);
      background: var(--ctl-card-surface);
      min-width: 0;
    }
    .ctl-ledger-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
      flex-wrap: wrap;
    }
    .ctl-ledger-id {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .ctl-status-heading {
      margin: 0;
      color: var(--ctl-text-faint);
      font-size: 9px;
      font-weight: 650;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      line-height: 1.4;
    }
    .ctl-ledger-figure {
      display: flex;
      align-items: baseline;
      gap: 6px;
    }
    .ctl-ledger-figure strong {
      font-size: 22px;
      font-weight: 700;
      line-height: 1;
      letter-spacing: -0.03em;
      color: var(--ctl-text);
    }
    .ctl-ledger-figure span {
      font-size: 11px;
      color: var(--ctl-text-faint);
    }
    .ctl-progress-track {
      display: flex;
      gap: 2px;
      width: 100%;
      height: 6px;
      border-radius: 4px;
      overflow: hidden;
      background: var(--ctl-surface-4);
    }
    .ctl-progress-seg {
      height: 100%;
      transition: width 180ms ease;
    }
    .ctl-progress-seg[data-status="completed"] { background: var(--ctl-sage); }
    .ctl-progress-seg[data-status="in_progress"] { background: var(--ctl-active); }
    .ctl-progress-seg[data-status="blocked"] { background: var(--ctl-clay); }
    .ctl-progress-seg[data-status="rest"] { background: color-mix(in srgb, var(--ctl-text-faint) 34%, transparent); }
    .ctl-counts {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
    }
    .ctl-task-layout {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
      color: var(--ctl-text-muted);
      font-size: 11.5px;
    }
    .ctl-task-arrange > .ctl-section-title {
      flex: 0 0 100%;
    }
    .ctl-task-layout label {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .ctl-counts,
    .ctl-task-layout [role="group"] {
      gap: 6px;
    }
    .ctl-task-layout [role="group"] {
      display: flex;
      flex: 0 1 auto;
      flex-wrap: wrap;
      align-items: center;
      min-width: 0;
      max-width: 100%;
    }
    .ctl-task-layout select {
      box-sizing: border-box;
      min-height: 28px;
    }
    .ctl-task-layout [role="group"] label,
    .ctl-counts button.ctl-status-filter {
      box-sizing: border-box;
      min-height: 34px;
      gap: 7px;
      padding: 4px 12px 4px 10px;
      font-size: 13px;
      font-weight: 500;
      line-height: 1;
      white-space: nowrap;
    }
    .ctl-task-layout [role="group"] label,
    .ctl-task-layout select {
      border: 1px solid var(--ctl-border-strong);
      border-radius: 999px;
      color: var(--ctl-text);
      background: var(--ctl-bg);
    }
    .ctl-task-layout [role="group"] label {
      position: relative;
      cursor: pointer;
    }
    .ctl-task-layout [role="group"] label::before {
      content: "";
      display: inline-grid;
      place-items: center;
      flex: none;
      width: 14px;
      height: 14px;
      border: 1px solid var(--ctl-line-strong);
      border-radius: 4px;
      background: var(--ctl-surface-1);
      color: var(--ctl-primary-ink);
      font-size: 10px;
      font-weight: 800;
      line-height: 1;
    }
    .ctl-task-layout [role="group"] label:has(:checked) {
      border-color: var(--ctl-brass);
      background: color-mix(in srgb, var(--ctl-brass) 10%, var(--ctl-bg));
    }
    .ctl-task-layout [role="group"] label:has(:checked)::before {
      content: "✓";
      border-color: var(--ctl-brass);
      background: var(--ctl-brass);
    }
    .ctl-task-layout [role="group"] label:has(:focus-visible) {
      outline: 2px solid var(--ctl-focus);
      outline-offset: 2px;
    }
    .ctl-task-layout input {
      position: absolute;
      width: 1px;
      height: 1px;
      margin: 0;
      opacity: 0;
      pointer-events: none;
    }
    .ctl-task-arrange > label {
      flex: 0 1 auto;
      gap: 7px;
      margin-left: auto;
      padding: 0;
      border: 0;
      background: transparent;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--ctl-text-muted);
    }
    .ctl-task-layout select {
      appearance: none;
      min-height: 28px;
      padding: 3px 30px 3px 10px;
      border-radius: 8px;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      line-height: 1.2;
      cursor: pointer;
    }
    .ctl-task-layout select:focus-visible {
      outline: 2px solid var(--ctl-focus);
      outline-offset: 2px;
    }
    .ctl-select-wrap {
      position: relative;
      display: inline-flex;
      flex: 0 1 auto;
      min-width: 0;
    }
    .ctl-select-wrap::after {
      content: "";
      position: absolute;
      top: 50%;
      right: 11px;
      width: 5px;
      height: 5px;
      border-right: 1.5px solid var(--ctl-text-muted);
      border-bottom: 1.5px solid var(--ctl-text-muted);
      transform: translateY(-75%) rotate(45deg);
      pointer-events: none;
    }
    .ctl-task-group-card {
      min-width: 0;
      border: 1px solid color-mix(in srgb, var(--ctl-text) 14%, transparent);
      border-radius: 12px;
      background: color-mix(in srgb, var(--ctl-text) 2.5%, transparent);
    }
    .ctl-task-group-card + .ctl-task-group-card {
      margin-top: 8px;
    }
    .ctl-task-group-card > .ctl-task-category {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 6px;
      margin: 0;
      padding: 7px 10px;
      border: 0;
      border-radius: 11px;
      background: color-mix(in srgb, #3b82f6 7%, transparent);
      overflow-wrap: anywhere;
    }
    .ctl-task-group-card[open] > .ctl-task-category {
      border-bottom: 1px solid var(--ctl-separator);
      border-radius: 11px 11px 0 0;
    }
    .ctl-task-category-dimension,
    .ctl-task-category-value {
      padding: 1px 7px;
      border-radius: 6px;
      color: var(--ctl-category-color, var(--ctl-text));
      background: color-mix(in srgb, var(--ctl-category-color, var(--ctl-text)) 12%, transparent);
      min-width: 0;
    }
    .ctl-task-category-dimension {
      font-size: 0.82em;
      font-weight: 750;
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }
    .ctl-task-category-separator {
      color: var(--ctl-text-faint);
    }
    .ctl-task-group-card[data-dimension="acpRole"] { --ctl-category-color: var(--ctl-handoff); }
    .ctl-task-group-card[data-dimension="acpAgent"] { --ctl-category-color: var(--ctl-owner); }
    .ctl-group > .ctl-task-group-card,
    .ctl-task-group-card > .ctl-task-group-card {
      margin: 8px;
    }
    .ctl-group > .ctl-task-group-card + .ctl-task-group-card,
    .ctl-task-group-card > .ctl-task-group-card + .ctl-task-group-card {
      margin-top: 0;
    }
    .ctl-task-group-card > .ctl-group-list {
      padding: 8px;
    }
    .ctl-task-filters {
      display: grid;
      gap: 7px;
      margin: 9px 12px;
      padding: 8px 10px;
      border: 1px solid var(--ctl-border-strong);
      border-radius: var(--ctl-card-radius);
    }
    .ctl-task-filters.ctl-task-arrange {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px 12px;
    }
    .ctl-task-filters + .ctl-task-arrange {
      margin-top: 0;
    }
    .ctl-pill-glyph {
      font-size: 10.5px;
      line-height: 1;
      color: var(--ctl-text-faint);
    }
    .ctl-pill-glyph[data-status="in_progress"] { color: var(--ctl-active); }
    .ctl-pill-glyph[data-status="blocked"] { color: var(--ctl-clay); }
    .ctl-pill-glyph[data-status="completed"] { color: var(--ctl-sage); }
    .ctl-pill-count {
      font-weight: 700;
      color: var(--ctl-text);
    }
    button.ctl-status-filter[aria-pressed="false"] {
      border-color: var(--ctl-border-strong);
      background: transparent;
      color: var(--ctl-text-muted);
    }
    .ctl-status-filter-check {
      display: inline-grid;
      place-items: center;
      flex: none;
      width: 14px;
      height: 14px;
      border: 1px solid var(--ctl-line-strong);
      border-radius: 4px;
      color: var(--ctl-primary-ink);
      font-size: 10px;
      line-height: 1;
    }
    button.ctl-status-filter[aria-pressed="true"] .ctl-status-filter-check {
      border-color: var(--ctl-brass);
      background: var(--ctl-brass);
    }
    button.ctl-status-filter[aria-pressed="true"] .ctl-status-filter-check::after {
      content: "✓";
    }
    .ctl-reminders {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      border: 1px solid var(--ctl-card-border);
      border-radius: var(--ctl-card-radius);
      background: var(--ctl-card-surface);
      overflow: visible;
      min-width: 0;
    }
    .ctl-reminders-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 9px 12px 9px;
      border-bottom: 1px solid var(--ctl-separator);
      border-radius: var(--ctl-card-radius) var(--ctl-card-radius) 0 0;
      background: color-mix(in srgb, var(--ctl-brass) 13%, var(--ctl-card-surface));
    }
    .ctl-reminders[data-open="false"] .ctl-reminders-head {
      border-bottom-color: transparent;
      border-radius: var(--ctl-card-radius);
    }
    .ctl-reminders-title {
      display: inline-flex;
      align-items: center;
      min-width: 0;
      margin: 0;
    }
    .ctl-reminders .ctl-accordion-label,
    .ctl-reminders .ctl-section-count {
      color: var(--ctl-brass-soft);
    }
    .ctl-reminders .ctl-section-count {
      background: color-mix(in srgb, var(--ctl-brass) 20%, var(--ctl-card-surface));
    }
    .ctl-accordion-toggle {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      padding: 1px 2px 1px 0;
      margin: 0;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--ctl-text);
      font: inherit;
      line-height: 1.3;
      text-align: left;
      cursor: pointer;
    }
    .ctl-accordion-toggle:hover {
      background: color-mix(in srgb, var(--ctl-surface-2) 55%, transparent);
    }
    .ctl-accordion-chevron {
      width: 16px;
      height: 16px;
      flex: none;
      display: inline-grid;
      place-items: center;
      color: var(--ctl-text-muted);
      border: 1px solid var(--ctl-line-strong);
      border-radius: 5px;
      background: color-mix(in srgb, var(--ctl-surface-3) 78%, transparent);
      transition: transform 150ms ease, color 150ms ease;
    }
    .ctl-accordion-toggle[aria-expanded="true"] .ctl-accordion-chevron {
      transform: rotate(90deg);
      color: var(--ctl-text);
    }
    .ctl-accordion-label {
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.01em;
      white-space: nowrap;
      color: var(--ctl-text);
    }
    .ctl-section-count {
      min-width: 20px;
      text-align: center;
      font-size: 10px;
      font-weight: 700;
      color: var(--ctl-text-muted);
      background: color-mix(in srgb, var(--ctl-surface-3) 82%, transparent);
      border: 1px solid var(--ctl-line);
      border-radius: 20px;
      padding: 1px 6px;
      line-height: 1.4;
    }
    .ctl-accordion-affordance {
      margin-left: 1px;
      padding: 2px 7px;
      border: 1px solid var(--ctl-line-strong);
      border-radius: 20px;
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--ctl-text-muted);
      background: color-mix(in srgb, var(--ctl-surface-2) 52%, transparent);
      white-space: nowrap;
    }
    .ctl-accordion-toggle:hover .ctl-accordion-affordance,
    .ctl-accordion-toggle[aria-expanded="true"] .ctl-accordion-affordance {
      color: var(--ctl-text);
      border-color: var(--ctl-line-strong);
      background: color-mix(in srgb, var(--ctl-surface-3) 78%, transparent);
    }
    .ctl-reminders-body {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px 12px 11px;
      min-width: 0;
      border-radius: 0 0 var(--ctl-card-radius) var(--ctl-card-radius);
      background: color-mix(in srgb, var(--ctl-surface-1) 54%, transparent);
    }
    .ctl-reminders-body[hidden] {
      display: none;
    }
    .ctl-reminders-list {
      margin: 0;
      padding: 2px 2px 4px;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ctl-reminder-row {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px 14px 13px;
      border: 1px solid var(--ctl-reminder-card-border);
      border-radius: 10px;
      background: var(--ctl-reminder-card);
      box-shadow: var(--ctl-reminder-card-shadow);
      min-width: 0;
    }
    .ctl-reminder-row[data-source="owner"] {
      border-color: var(--ctl-reminder-card-owner-border);
      background: var(--ctl-reminder-card-owner);
      box-shadow: inset 3px 0 0 var(--ctl-brass), var(--ctl-reminder-card-shadow);
    }
    .ctl-reminder-row[data-pinned="true"] {
      border-color: var(--ctl-brass);
    }
    .ctl-reminder-row[data-drop-target="true"] {
      outline: 2px solid var(--ctl-brass);
      outline-offset: 2px;
    }
    .ctl-reminder-drag {
      cursor: grab;
    }
    .ctl-reminder-actions .ctl-reminder-action.ctl-reminder-order {
      min-width: 32px;
      min-inline-size: 32px;
    }
    .ctl-reminder-order .ctl-row-icon {
      margin-top: 0;
      color: inherit;
    }
    .ctl-reminder-row-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding-bottom: 6px;
      border-bottom: 1px solid color-mix(in srgb, var(--ctl-separator) 72%, transparent);
    }
    .ctl-reminder-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex: none;
    }
    .ctl-reminder-text {
      flex: 1 1 auto;
      min-width: 0;
      font-size: 13.5px;
      font-weight: 450;
      line-height: 1.55;
      color: var(--ctl-text);
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .ctl-reminder-source {
      flex-shrink: 0;
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--ctl-text-muted);
      border: 1px solid var(--ctl-card-border-strong);
      border-radius: 999px;
      background: color-mix(in srgb, var(--ctl-surface-2) 70%, transparent);
      padding: 2px 7px;
      white-space: nowrap;
    }
    .ctl-reminder-source[data-source="owner"] {
      color: var(--ctl-primary-ink);
      border-color: var(--ctl-brass);
      background: var(--ctl-brass);
      font-weight: 700;
    }
    .ctl-reminder-btn {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--ctl-card-border-strong);
      background: color-mix(in srgb, var(--ctl-surface-2) 55%, transparent);
      color: var(--ctl-text);
      font: inherit;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.3;
      cursor: pointer;
    }
    .ctl-reminder-btn:hover:not(:disabled) {
      background: var(--ctl-surface-3);
    }
    .ctl-reminder-btn:disabled {
      border-style: dashed;
      background: transparent;
      color: color-mix(in srgb, var(--ctl-text-muted) 58%, transparent);
      cursor: not-allowed;
    }
    .ctl-reminder-action {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 25px;
      min-width: 50px;
      padding: 2px 9px;
      border-radius: 7px;
      border: 1px solid var(--ctl-action-border);
      background: var(--ctl-surface-2);
      color: var(--ctl-text);
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      line-height: 1.3;
      cursor: pointer;
    }
    .ctl-reminder-action:hover:not(:disabled) {
      background: var(--ctl-surface-3);
      border-color: var(--ctl-brass);
    }
    .ctl-reminder-action:disabled {
      border-style: dashed;
      background: transparent;
      color: color-mix(in srgb, var(--ctl-text-muted) 58%, transparent);
      cursor: not-allowed;
    }
    .ctl-reminder-action-danger {
      border-color: color-mix(in srgb, var(--ctl-clay) 62%, var(--ctl-line));
      background: var(--ctl-clay-dim);
      color: var(--ctl-clay);
    }
    .ctl-reminder-action-danger:hover:not(:disabled) {
      background: color-mix(in srgb, var(--ctl-clay) 18%, transparent);
      border-color: var(--ctl-clay);
      color: var(--ctl-clay);
    }
    .ctl-btn-primary {
      background: var(--ctl-brass);
      border-color: var(--ctl-brass);
      color: var(--ctl-primary-ink);
      font-weight: 650;
    }
    .ctl-btn-primary:hover:not(:disabled) {
      background: color-mix(in srgb, var(--ctl-brass) 88%, var(--ctl-text) 12%);
      border-color: color-mix(in srgb, var(--ctl-brass) 88%, var(--ctl-text) 12%);
    }
    .ctl-btn-text {
      border-color: transparent;
      background: transparent;
      color: var(--ctl-text-muted);
      font-weight: 550;
      padding: 2px 6px;
    }
    .ctl-btn-text:hover:not(:disabled) {
      color: var(--ctl-text);
      background: var(--ctl-surface-3);
    }
    .ctl-btn-danger-text {
      border-color: transparent;
      background: transparent;
      color: var(--ctl-clay);
      font-weight: 600;
      padding: 2px 6px;
    }
    .ctl-btn-danger-text:hover:not(:disabled) {
      background: var(--ctl-clay-dim);
      color: var(--ctl-clay);
    }
    .ctl-btn-danger {
      background: var(--ctl-clay);
      border-color: var(--ctl-clay);
      color: var(--ctl-danger-ink);
      font-weight: 650;
    }
    .ctl-btn-danger:hover:not(:disabled) {
      background: color-mix(in srgb, var(--ctl-clay) 86%, var(--ctl-text) 14%);
    }
    .ctl-reminder-form {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      padding-top: 4px;
    }
    .ctl-form-actions {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
    }
    .ctl-danger-confirm {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      padding: 8px 10px;
      border: 1px solid color-mix(in srgb, var(--ctl-clay) 48%, var(--ctl-line));
      border-radius: 8px;
      background: var(--ctl-clay-dim);
      box-shadow: inset 3px 0 0 var(--ctl-clay);
      font-size: 11.5px;
      color: var(--ctl-text-muted);
    }
    .ctl-danger-confirm .ctl-reminder-text {
      flex: 1 1 200px;
      color: var(--ctl-text-muted);
    }
    .ctl-reminder-input {
      flex: 1 1 160px;
      min-width: 0;
      padding: 5px 8px;
      border-radius: 7px;
      border: 1px solid var(--ctl-card-border-strong);
      background: var(--ctl-card-surface-quiet);
      color: var(--ctl-text);
      font: inherit;
      font-size: 12px;
    }
    .ctl-reminders-empty {
      color: var(--ctl-text-faint);
      font-size: 11.5px;
      margin: 0;
      padding: 2px 0;
    }
    .ctl-reminders-status {
      margin: 0;
      font-size: 11px;
      color: var(--ctl-text-muted);
    }
    .ctl-reminders-status[data-tone="danger"] {
      color: var(--ctl-clay);
    }
    .ctl-tasks-section {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      border: 1px solid var(--ctl-card-border);
      border-radius: var(--ctl-card-radius);
      background: var(--ctl-card-surface);
      overflow: clip;
      min-width: 0;
    }
    .ctl-section-head {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 7px;
      padding: 9px 12px 8px;
    }
    .ctl-tasks-section[data-open="true"] > .ctl-section-head {
      border-bottom: 1px solid var(--ctl-separator);
    }
    .ctl-section-title {
      font-size: 12.5px;
      font-weight: 650;
      color: var(--ctl-text);
      margin: 0;
    }
    .ctl-section-hint {
      font-size: 10.5px;
      font-weight: 450;
      color: var(--ctl-text-faint);
      min-width: 0;
    }
    .ctl-panel-note {
      margin: 0;
      padding: 8px 12px 2px;
      font-size: 10.5px;
      line-height: 1.45;
      color: var(--ctl-text-faint);
    }
    .ctl-list {
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 0;
      max-height: min(50vh, 480px);
      overflow-y: auto;
    }
    .ctl-group {
      border: 0;
      border-radius: 0;
      background: transparent;
      flex: 0 0 auto;
      min-width: 0;
    }
    .ctl-group + .ctl-group {
      margin-top: 12px;
    }
    .ctl-group[data-status="in_progress"] { --ctl-group-accent: var(--ctl-active); }
    .ctl-group[data-status="blocked"] { --ctl-group-accent: var(--ctl-clay); }
    .ctl-group[data-status="pending"] { --ctl-group-accent: var(--ctl-text-muted); }
    .ctl-group[data-status="completed"] { --ctl-group-accent: var(--ctl-sage); }
    .ctl-group[data-status="cancelled"] { --ctl-group-accent: var(--ctl-text-faint); }
    .ctl-group-summary {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px 8px 10px;
      margin: 0;
      cursor: pointer;
      font-weight: 650;
      font-size: 12.5px;
      color: var(--ctl-text);
      list-style: none;
      border: 1px solid var(--ctl-task-card-border);
      border-left: 4px solid var(--ctl-group-accent, var(--ctl-line-strong));
      border-radius: 10px;
      background: color-mix(in srgb, var(--ctl-group-accent, var(--ctl-line-strong)) 9%, var(--ctl-surface-2));
    }
    .ctl-group[open] > .ctl-group-summary {
      margin-bottom: 8px;
    }
    .ctl-group-summary:hover {
      background: color-mix(in srgb, var(--ctl-group-accent, var(--ctl-line-strong)) 16%, var(--ctl-surface-2));
    }
    .ctl-group-summary::-webkit-details-marker { display: none; }
    :is(.ctl-group, .ctl-task-group-card)[open] > .ctl-group-summary .ctl-group-chevron { transform: rotate(90deg); }
    .ctl-group-name {
      font-size: 13px;
      font-weight: 680;
      color: var(--ctl-text);
    }
    .ctl-group-state {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--ctl-group-accent, var(--ctl-text-faint));
    }
    .ctl-group[data-status="in_progress"] .ctl-group-state-glyph { color: var(--ctl-active); }
    .ctl-group[data-status="blocked"] .ctl-group-state-glyph { color: var(--ctl-clay); }
    .ctl-group[data-status="completed"] .ctl-group-state-glyph { color: var(--ctl-sage); }
    .ctl-group-list {
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin: 0;
      padding: 0 2px 2px;
    }
    .ctl-row {
      padding: 10px 12px 11px;
      margin: 0;
      border: 1px solid var(--ctl-task-card-border);
      border-radius: 11px;
      background: var(--ctl-task-card);
      min-width: 0;
    }
    .ctl-row:hover {
      border-color: var(--ctl-border-strong);
    }
    .ctl-row[data-card-tone="active"] {
      border-color: color-mix(in srgb, var(--ctl-active) 42%, var(--ctl-task-card-border));
      background: color-mix(in srgb, var(--ctl-active) 7%, var(--ctl-task-card));
    }
    .ctl-row[data-card-tone="active"]:hover {
      border-color: color-mix(in srgb, var(--ctl-active) 58%, var(--ctl-task-card-border));
      background: color-mix(in srgb, var(--ctl-active) 9%, var(--ctl-task-card));
    }
    .ctl-row-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      margin-top: 2px;
      flex-shrink: 0;
      color: var(--ctl-text-faint);
    }
    .ctl-row[data-status="completed"] .ctl-row-icon { color: var(--ctl-sage); }
    .ctl-row[data-status="in_progress"] .ctl-row-icon { color: var(--ctl-active); }
    .ctl-row[data-status="blocked"] .ctl-row-icon { color: var(--ctl-clay); }
    .ctl-row-text {
      overflow-wrap: anywhere;
      word-break: break-word;
      color: var(--ctl-text);
      font-size: 13.5px;
      font-weight: 520;
      line-height: 1.42;
    }
    .ctl-mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10.5px;
      font-weight: 500;
      color: var(--ctl-text-muted);
    }
    .ctl-detail-toggle {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-top: 6px;
      min-height: 22px;
      padding: 2px 8px;
      border: 1px solid color-mix(in srgb, var(--ctl-owner) 45%, transparent);
      border-radius: 6px;
      background: color-mix(in srgb, var(--ctl-owner) 9%, transparent);
      color: var(--ctl-owner);
      font: inherit;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .ctl-detail-toggle:hover {
      background: color-mix(in srgb, var(--ctl-owner) 17%, transparent);
      text-decoration: underline;
      text-underline-offset: 3px;
    }
    .ctl-detail-toggle[aria-expanded="true"] {
      border-color: var(--ctl-owner);
      background: color-mix(in srgb, var(--ctl-owner) 17%, transparent);
    }
    .ctl-row[data-card-tone="active"] .ctl-detail-toggle {
      border-color: color-mix(in srgb, var(--ctl-active) 46%, transparent);
      background: color-mix(in srgb, var(--ctl-active) 10%, transparent);
      color: var(--ctl-active-strong);
    }
    .ctl-row[data-card-tone="active"] .ctl-detail-toggle:hover {
      background: color-mix(in srgb, var(--ctl-active) 18%, transparent);
    }
    .ctl-row[data-card-tone="active"] .ctl-detail-toggle[aria-expanded="true"] {
      border-color: var(--ctl-active);
      background: color-mix(in srgb, var(--ctl-active) 18%, transparent);
    }
    .ctl-row-detail {
      margin-top: 7px;
      padding: 9px 10px;
      border: 1px solid color-mix(in srgb, var(--ctl-owner) 30%, transparent);
      border-left: 3px solid var(--ctl-owner);
      border-radius: 8px;
      background: color-mix(in srgb, var(--ctl-owner) 6%, transparent);
    }
    .ctl-row[data-card-tone="active"] .ctl-row-detail {
      border-color: color-mix(in srgb, var(--ctl-active) 28%, transparent);
      border-left-color: var(--ctl-active);
      background: color-mix(in srgb, var(--ctl-active) 7%, transparent);
    }
    .ctl-row-detail[hidden] {
      display: none;
    }
    .ctl-detail-list {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      align-items: start;
      gap: 5px 12px;
      margin: 0;
      font-size: 11px;
      line-height: 1.45;
    }
    .ctl-detail-list dt {
      color: var(--ctl-text-faint);
      font-size: 9px;
      letter-spacing: 0.09em;
      text-transform: uppercase;
      font-weight: 650;
      padding-top: 2px;
    }
    .ctl-detail-list dd {
      margin: 0;
      color: var(--ctl-detail-color, var(--ctl-text));
      font-weight: 550;
      overflow-wrap: anywhere;
    }
    .ctl-detail-list [data-field="owner"],
    .ctl-detail-list [data-field="createdAt"] {
      --ctl-detail-color: var(--ctl-owner);
    }
    .ctl-detail-list [data-field="work"],
    .ctl-detail-list [data-field="session"],
    .ctl-detail-list [data-field="commit"] {
      --ctl-detail-color: var(--ctl-work);
    }
    .ctl-detail-list [data-field="role"],
    .ctl-detail-list [data-field="agent"],
    .ctl-detail-list [data-field="handoffs"] {
      --ctl-detail-color: var(--ctl-handoff);
    }
    .ctl-detail-list [data-field="completion"],
    .ctl-detail-list [data-field="completedAt"] {
      --ctl-detail-color: var(--ctl-sage);
    }
    .ctl-detail-list [data-field="updatedAt"] {
      --ctl-detail-color: var(--ctl-brass);
    }
    .ctl-detail-list dd .ctl-mono {
      color: inherit;
    }
    .ctl-detail-list ul {
      margin: 0;
      padding-left: 14px;
    }
    .ctl-detail-status {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .ctl-row-badge {
      flex-shrink: 0;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      border: 1px solid var(--ctl-card-border-strong);
      color: var(--ctl-text-muted);
      background: transparent;
      white-space: nowrap;
      margin-top: 1px;
    }
    .ctl-row[data-status="completed"] .ctl-row-badge {
      color: var(--ctl-sage);
      border-color: color-mix(in srgb, var(--ctl-sage) 40%, var(--ctl-card-border));
    }
    .ctl-row[data-status="in_progress"] .ctl-row-badge {
      color: var(--ctl-active-strong);
      border-color: color-mix(in srgb, var(--ctl-active) 42%, var(--ctl-card-border));
      background: color-mix(in srgb, var(--ctl-active) 8%, transparent);
    }
    .ctl-row[data-status="blocked"] .ctl-row-badge {
      color: var(--ctl-clay);
      border-color: color-mix(in srgb, var(--ctl-clay) 40%, var(--ctl-card-border));
    }
    .ctl-banner {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      padding: 11px 12px;
      border-radius: var(--ctl-card-radius);
      border: 1px solid var(--ctl-card-border);
      background: var(--ctl-card-surface);
      color: var(--ctl-text-muted);
      min-width: 0;
    }
    .ctl-banner[data-tone="warning"] {
      border-style: dashed;
      border-color: color-mix(in srgb, var(--ctl-brass) 42%, var(--ctl-line));
      background: var(--ctl-brass-dim);
      color: var(--ctl-text);
    }
    .ctl-banner[data-tone="danger"] {
      border-color: color-mix(in srgb, var(--ctl-clay) 44%, var(--ctl-line));
      background: var(--ctl-card-surface);
      color: var(--ctl-text);
    }
    .ctl-banner-copy {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .ctl-banner-title {
      font-size: 13px;
      font-weight: 650;
      color: var(--ctl-text);
    }
    .ctl-banner-detail {
      font-size: 11.5px;
      color: var(--ctl-text-muted);
      overflow-wrap: anywhere;
    }
    .ctl-banner-actions {
      margin-top: 4px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .ctl-skeleton-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ctl-skeleton-line {
      height: 22px;
      border-radius: 6px;
      background: var(--ctl-surface-3);
      animation: ctl-pulse 1.4s ease-in-out infinite;
    }
    .ctl-skeleton-line:nth-child(2) { width: 84%; }
    .ctl-skeleton-line:nth-child(3) { width: 68%; }
    .ctl-footer {
      flex: 0 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 6px 12px;
      padding: 9px 14px;
      border-top: 1px solid var(--ctl-separator);
      background: color-mix(in srgb, var(--ctl-surface-2) 55%, transparent);
      font-size: 10.5px;
      color: var(--ctl-text-faint);
    }
    .ctl-readonly-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      border: 1px solid var(--ctl-line);
      font-size: 9.5px;
      font-weight: 600;
      color: var(--ctl-text-muted);
    }
    .ctl-summary:focus-visible,
    .ctl-refresh:focus-visible,
    .ctl-group-summary:focus-visible,
    .ctl-accordion-toggle:focus-visible,
    .ctl-reminder-btn:focus-visible,
    .ctl-reminder-action:focus-visible,
    .ctl-reminder-input:focus-visible,
    .ctl-detail-toggle:focus-visible,
    button.ctl-pill:focus-visible {
      outline: 2px solid var(--ctl-focus);
      outline-offset: 2px;
    }
    .ctl-spin {
      animation: ctl-rotate 0.9s linear infinite;
    }
    @keyframes ctl-rotate {
      to { transform: rotate(360deg); }
    }
    @keyframes ctl-pulse {
      0%, 100% { opacity: 0.45; }
      50% { opacity: 0.85; }
    }
    @media (prefers-reduced-motion: reduce) {
      .ctl-spin,
      .ctl-skeleton-line,
      .ctl-chevron,
      .ctl-accordion-chevron,
      .ctl-progress-seg {
        animation: none !important;
        transition: none !important;
      }
    }
    @media (forced-colors: active) {
      .ctl-pill,
      .ctl-reminders,
      .ctl-tasks-section,
      .ctl-reminder-row,
      .ctl-reminder-action,
      .ctl-group,
      .ctl-group-summary,
      .ctl-task-filters,
      .ctl-task-group-card,
      .ctl-task-category,
      .ctl-row-detail,
      .ctl-detail-toggle,
      .ctl-banner,
      .ctl-row,
      [data-codex-task-list-panel] .ctl-panel-topbar,
      [data-codex-task-list-panel] > [role="status"]:not(:empty),
      [data-codex-task-list-panel] .ctl-header,
      [data-codex-task-list-panel] .ctl-status-section,
      [data-codex-task-list-panel] .ctl-reminders,
      [data-codex-task-list-panel] .ctl-banner,
      [data-codex-task-list-panel] .ctl-tasks-section,
      [data-codex-task-list-panel] .ctl-group,
      [data-codex-task-list-panel] .ctl-group-summary,
      [data-codex-task-list-panel] .ctl-row {
        border-color: ButtonText;
      }
    }
    @container (max-width: 620px) {
      .ctl-title {
        font-size: 14.5px;
      }
      .ctl-section-title,
      .ctl-accordion-label {
        font-size: 12px;
      }
      .ctl-scroll {
        padding: 10px 10px 11px;
      }
      .ctl-section-head,
      .ctl-reminders-head {
        padding: 8px 10px 7px;
      }
      .ctl-reminders-body {
        padding: 8px 10px 9px;
      }
      .ctl-row {
        padding: 8px 10px 9px;
      }
      .ctl-reminder-row {
        padding: 8px 9px 9px;
      }
      .ctl-group-summary {
        padding: 8px 10px 7px;
      }
      .ctl-reminders[data-open="false"] .ctl-section-hint {
        display: none;
      }
    }
    @container (max-width: 440px) {
      .ctl-task-arrange > [role="group"] {
        flex-basis: 100%;
      }
      .ctl-task-arrange > label {
        flex-basis: 100%;
        margin-left: 0;
      }
      .ctl-task-arrange .ctl-select-wrap {
        flex: 1 1 auto;
      }
      .ctl-task-arrange select {
        width: 100%;
      }
      .ctl-ledger-figure strong {
        font-size: 20px;
      }
      .ctl-detail-list {
        column-gap: 8px;
      }
      .ctl-reminder-action {
        min-height: 28px;
        min-width: 56px;
      }
    }
    [data-codex-task-list-panel] [data-testid="live-task-list"] {
      font-size: 15px;
      line-height: 1.5;
    }
    [data-codex-task-list-panel] .ctl-pill,
    [data-codex-task-list-panel] .ctl-refresh {
      font-size: 12.5px;
    }
    [data-codex-task-list-panel] .ctl-status-heading {
      font-size: 10.5px;
    }
    [data-codex-task-list-panel] .ctl-ledger-figure strong {
      font-size: 24px;
    }
    [data-codex-task-list-panel] .ctl-ledger-figure span {
      font-size: 13px;
    }
    [data-codex-task-list-panel] .ctl-accordion-label,
    [data-codex-task-list-panel] .ctl-section-title,
    [data-codex-task-list-panel] .ctl-group-name,
    [data-codex-task-list-panel] .ctl-group-summary {
      font-size: 14.5px;
    }
    [data-codex-task-list-panel] .ctl-section-count {
      font-size: 11.5px;
    }
    [data-codex-task-list-panel] .ctl-accordion-affordance,
    [data-codex-task-list-panel] .ctl-group-state {
      font-size: 10.5px;
    }
    [data-codex-task-list-panel] .ctl-section-hint,
    [data-codex-task-list-panel] .ctl-panel-note,
    [data-codex-task-list-panel] .ctl-reminders-status,
    [data-codex-task-list-panel] .ctl-reminders-empty,
    [data-codex-task-list-panel] .ctl-footer {
      font-size: 12.5px;
    }
    [data-codex-task-list-panel] .ctl-reminder-text,
    [data-codex-task-list-panel] .ctl-reminder-input {
      font-size: 15px;
      line-height: 1.56;
    }
    [data-codex-task-list-panel] .ctl-reminder-source {
      font-size: 11px;
    }
    [data-codex-task-list-panel] .ctl-reminder-btn,
    [data-codex-task-list-panel] .ctl-reminder-action,
    [data-codex-task-list-panel] .ctl-detail-toggle,
    [data-codex-task-list-panel] .ctl-readonly-chip {
      font-size: 12px;
    }
    [data-codex-task-list-panel] .ctl-row-text {
      font-size: 15px;
      line-height: 1.5;
    }
    [data-codex-task-list-panel] .ctl-mono,
    [data-codex-task-list-panel] .ctl-detail-list {
      font-size: 12.5px;
    }
    [data-codex-task-list-panel] .ctl-detail-list dt {
      font-size: 10.5px;
    }
    [data-codex-task-list-panel] .ctl-row-badge {
      font-size: 11px;
    }
    [data-codex-task-list-panel] .ctl-banner-title {
      font-size: 14.5px;
    }
    [data-codex-task-list-panel] .ctl-banner-detail {
      font-size: 13px;
    }
  `.replace(/^(\s*)(?=\.ctl)/gm, '$1:where([data-testid="live-task-list"]) ')
    .replace(/ctl-(rotate|pulse)/g, "codex-live-task-list-$1");

    const doc = (environment && environment.document) ||
      (typeof document !== "undefined" ? document : null);
    const mountStates = new WeakMap();
    const independentMountStates = new WeakMap();
    const mountTaskLayouts = new WeakMap();
    // Each mount keeps the scroll position of its own list, so scrolling one view leaves the
    // others where they are. A view created later starts from the chat's latest position.
    // True when a view renders from the state it shares with other views of the same thread.
    const sharedWith = (view, state) => view.trackUiState !== false && typeof view.uiState === "object" &&
      view.uiState !== null && view.uiState === state;
    const mountRenders = new WeakMap();
    const mountPrefixes = new WeakMap();
    let mountSeq = 0;
    function getMountPrefix(mountNode) {
      let prefix = mountPrefixes.get(mountNode);
      if (!prefix) {
        mountSeq += 1;
        prefix = `m${mountSeq}`;
        mountPrefixes.set(mountNode, prefix);
      }
      return prefix;
    }
    function setHidden(node, hidden) {
      if (!node) return;
      node.hidden = hidden;
      if (hidden) node.setAttribute?.("hidden", "");
      else if (typeof node.removeAttribute === "function") node.removeAttribute("hidden");
      else if (node.attributes && typeof node.attributes === "object") {
        if (typeof node.attributes.delete === "function") node.attributes.delete("hidden");
        else delete node.attributes.hidden;
      }
    }

    function ensureStyles(documentNode) {
      if (!documentNode || !documentNode.head || typeof documentNode.getElementById !== "function" ||
          typeof documentNode.head.appendChild !== "function" || typeof documentNode.createElement !== "function") {
        return;
      }
      if (documentNode.getElementById(STYLE_ELEMENT_ID)) return;
      const style = documentNode.createElement("style");
      if (typeof style.setAttribute === "function") style.setAttribute("id", STYLE_ELEMENT_ID);
      else style.id = STYLE_ELEMENT_ID;
      style.textContent = TASK_LIST_CSS;
      documentNode.head.appendChild(style);
    }

    function setChildren(node, children) {
      const filtered = children.filter(Boolean);
      if (typeof node.replaceChildren === "function") {
        node.replaceChildren(...filtered);
        return;
      }
      while (node.firstChild) {
        node.removeChild(node.firstChild);
      }
      for (const child of filtered) {
        node.appendChild(child);
      }
    }

    function createSvg(documentNode, paths, extraClass, size = "15") {
      if (!documentNode || typeof documentNode.createElementNS !== "function") return null;
      const svg = documentNode.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("width", size);
      svg.setAttribute("height", size);
      svg.setAttribute("fill", "none");
      svg.setAttribute("aria-hidden", "true");
      if (extraClass) svg.setAttribute("class", extraClass);
      for (const spec of paths) {
        const node = documentNode.createElementNS("http://www.w3.org/2000/svg", spec.tag);
        for (const [k, v] of Object.entries(spec.attrs)) node.setAttribute(k, v);
        svg.appendChild(node);
      }
      return svg;
    }

    function createIconNode(documentNode, kind, size = "15") {
      const span = documentNode.createElement("span");
      span.setAttribute("class", kind === "spinner" ? "ctl-row-icon ctl-spin" : "ctl-row-icon");
      span.setAttribute("aria-hidden", "true");
      const svgSpecs = {
        checklist: [
          { tag: "rect", attrs: { x: "2.25", y: "2.25", width: "11.5", height: "11.5", rx: "2.75", stroke: "currentColor", "stroke-width": "1.35" } },
          { tag: "path", attrs: { d: "M5 6.25h6M5 9.75h4", stroke: "currentColor", "stroke-width": "1.35", "stroke-linecap": "round" } },
        ],
        chevron: [
          { tag: "path", attrs: { d: "M6 3.75 10.25 8 6 12.25", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
        ],
        "arrow-up": [
          { tag: "path", attrs: { d: "M8 13.5v-11m-4.5 4.5L8 2.5 12.5 7", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" } },
        ],
        "arrow-down": [
          { tag: "path", attrs: { d: "M8 2.5v11M3.5 9 8 13.5 12.5 9", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" } },
        ],
        refresh: [
          { tag: "path", attrs: { d: "M13 8a5 5 0 1 1-1.35-3.42", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round" } },
          { tag: "path", attrs: { d: "M13 2.75v2.4h-2.4", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round", "stroke-linejoin": "round" } },
        ],
        spinner: [
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.25", stroke: "currentColor", "stroke-width": "1.4", opacity: "0.28" } },
          { tag: "path", attrs: { d: "M8 2.75A5.25 5.25 0 0 1 13.25 8", stroke: "currentColor", "stroke-width": "1.55", "stroke-linecap": "round" } },
        ],
        pending: [
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.25", stroke: "currentColor", "stroke-width": "1.4" } },
        ],
        in_progress: [
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.25", stroke: "currentColor", "stroke-width": "1.4", opacity: "0.35" } },
          { tag: "path", attrs: { d: "M8 2.75A5.25 5.25 0 0 1 13.25 8", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round" } },
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "1.9", fill: "currentColor" } },
        ],
        blocked: [
          { tag: "path", attrs: { d: "M8 2.4 13.6 12.6H2.4L8 2.4Z", stroke: "currentColor", "stroke-width": "1.35", "stroke-linejoin": "round" } },
          { tag: "path", attrs: { d: "M8 6.2v3.1", stroke: "currentColor", "stroke-width": "1.45", "stroke-linecap": "round" } },
          { tag: "circle", attrs: { cx: "8", cy: "11.1", r: "0.7", fill: "currentColor" } },
        ],
        completed: [
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.5", fill: "currentColor", opacity: "0.14" } },
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.25", stroke: "currentColor", "stroke-width": "1.35" } },
          { tag: "path", attrs: { d: "m5.5 8.1 1.75 1.75L10.75 6.3", stroke: "currentColor", "stroke-width": "1.45", "stroke-linecap": "round", "stroke-linejoin": "round" } },
        ],
        cancelled: [
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.25", stroke: "currentColor", "stroke-width": "1.35" } },
          { tag: "path", attrs: { d: "m5.3 10.7 5.4-5.4", stroke: "currentColor", "stroke-width": "1.35", "stroke-linecap": "round" } },
        ],
        error: [
          { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.5", stroke: "currentColor", "stroke-width": "1.4" } },
          { tag: "path", attrs: { d: "M8 4.9v3.8", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" } },
          { tag: "circle", attrs: { cx: "8", cy: "11", r: "0.75", fill: "currentColor" } },
        ],
        workbench: [
          { tag: "rect", attrs: { x: "2.25", y: "2.75", width: "11.5", height: "10.5", rx: "2.25", stroke: "currentColor", "stroke-width": "1.35" } },
          { tag: "path", attrs: { d: "M6.25 3v10", stroke: "currentColor", "stroke-width": "1.35" } },
        ],
        lock: [
          { tag: "rect", attrs: { x: "3.5", y: "7", width: "9", height: "6.25", rx: "1.75", stroke: "currentColor", "stroke-width": "1.35" } },
          { tag: "path", attrs: { d: "M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7", stroke: "currentColor", "stroke-width": "1.35" } },
        ],
        plus: [
          { tag: "path", attrs: { d: "M8 3.25v9.5M3.25 8h9.5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" } },
        ],
      };
      const glyphs = {
        checklist: "☑",
        chevron: "›",
        "arrow-up": "↑",
        "arrow-down": "↓",
        refresh: "↻",
        spinner: "◌",
        pending: "○",
        in_progress: "◐",
        blocked: "!",
        completed: "✓",
        cancelled: "⊘",
        error: "✕",
        workbench: "▤",
        lock: "🔒",
        plus: "+",
      };
      const svg = createSvg(documentNode, svgSpecs[kind] || svgSpecs.pending, undefined, size);
      if (svg) span.appendChild(svg);
      else span.appendChild(documentNode.createTextNode(glyphs[kind] || "•"));
      return span;
    }

    function statusSummaryCounts(items) {
      const counts = { total: items.length, pending: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0 };
      for (const item of items) {
        if (STATUS_SET.has(item.status)) counts[item.status] += 1;
      }
      return counts;
    }

    function resolveViewStatus(view) {
      if (!view || typeof view !== "object" || Array.isArray(view)) return "error";
      if (view.status === "error") return "error";
      if (view.status === "loading") return "loading";
      if (view.status === "empty") return "empty";
      if (view.status === "ready" || (view.status === undefined && Array.isArray(view.items))) {
        return Array.isArray(view.items) && view.items.length > 0 ? "ready" : "empty";
      }
      return "error";
    }

    function setElementText(documentNode, element, text) {
      const textNode = documentNode.createTextNode(String(text));
      setChildren(element, [textNode]);
    }

    function makePill(documentNode, label, tone, interactive = false) {
      const pill = documentNode.createElement(interactive ? "button" : "span");
      if (interactive) pill.type = "button";
      pill.setAttribute("class", "ctl-pill");
      if (tone) pill.setAttribute("data-tone", tone);
      setElementText(documentNode, pill, label);
      return pill;
    }

    function makeRefreshButton(documentNode, view) {
      if (typeof view.onRefresh !== "function") return null;
      const button = documentNode.createElement("button");
      button.setAttribute("type", "button");
      button.setAttribute("class", "ctl-refresh");
      button.setAttribute("data-testid", "live-task-list-refresh");
      button.setAttribute("aria-label", "Refresh task list");
      const busy = view.status === "loading" || view.refreshing === true;
      button.disabled = busy;
      const icon = createIconNode(documentNode, busy ? "spinner" : "refresh");
      if (typeof icon.setAttribute === "function") {
        icon.setAttribute("class", busy ? "ctl-spin" : "");
      }
      button.appendChild(icon);
      const label = documentNode.createElement("span");
      setElementText(documentNode, label, busy ? "Syncing…" : (view.status === "error" ? "Retry" : "Refresh"));
      button.appendChild(label);
      if (typeof button.addEventListener === "function") {
        button.addEventListener("click", (event) => {
          if (event && typeof event.preventDefault === "function") event.preventDefault();
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          view.onRefresh();
        });
      }
      return button;
    }

    function buildHeaderPill(status, counts) {
      if (status === "loading") return makePill(doc, "Loading…", "info");
      if (status === "error") return makePill(doc, "Unavailable", "danger");
      if (status === "empty") return makePill(doc, "No tasks", null);
      const tone = counts.blocked > 0
        ? "warning"
        : counts.in_progress > 0
          ? "info"
          : (counts.completed === counts.total ? "success" : null);
      return makePill(doc, `${counts.completed}/${counts.total} done`, tone);
    }

    // The Reminders section renders as a collapsible accordion (collapsed by default)
    // inside the scrollable ledger body. Reminder text is rendered only through
    // text nodes (setElementText), so markup inside a reminder is inert plain text.
    // The host supplies the reminder priority used by both Tasks surfaces.
    function buildRemindersSection(view, uiState, mountPrefix = "m0", onOpenCollapse = null) {
      const section = doc.createElement("section");
      section.setAttribute("class", "ctl-reminders");
      section.setAttribute("aria-label", "Reminders");
      section.setAttribute("data-testid", "live-task-reminders-section");
      const reminders = view.reminders;
      const ready = reminders && reminders.status === "ready";
      const items = ready && Array.isArray(reminders.items) ? reminders.items : [];
      const pinnedCount = items.filter(item => item.pinned === true).length;
      let draggingId = null;
      let dropRow = null;
      const archivedItems = ready ? reminders.archivedItems ?? [] : [];
      const remindersState = reminders && reminders.status === "error"
        ? "danger"
        : reminders && reminders.status === "loading"
          ? "loading"
          : items.some((item) => item.priority === "owner")
            ? "owner"
            : items.length > 0
              ? "active"
              : "neutral";
      section.setAttribute("data-reminders-state", remindersState);
      // `view.refreshing` is a header-only transient. Keep it out of the body
      // controls: the body-reuse path deliberately keeps the rows for a
      // header-only change, so a body built while the initial refresh was in
      // flight would otherwise keep a disabled Add control forever. The
      // controller still refuses/serialises mutations through its current
      // generation and revision, and `reminders.busy` covers an actual write.
      const busy = Boolean(reminders && reminders.busy);
      let isOpen = uiState.remindersOpen === true;
      section.setAttribute("data-open", isOpen ? "true" : "false");
      const bodyId = `ctl-reminders-body-${mountPrefix}`;

      const toggleAriaLabel = () => {
        const noun = items.length === 1 ? "reminder" : "reminders";
        const summary = ready ? `${items.length} ${noun}` : "unavailable";
        return `Reminders, ${summary}. ${isOpen ? "Hide" : "Show"} list`;
      };

      const head = doc.createElement("div");
      head.setAttribute("class", "ctl-reminders-head");
      const title = doc.createElement("div");
      title.setAttribute("class", "ctl-reminders-title");
      const toggleBtn = doc.createElement("button");
      toggleBtn.setAttribute("type", "button");
      toggleBtn.setAttribute("class", "ctl-accordion-toggle");
      toggleBtn.setAttribute("data-testid", "live-task-reminders-toggle");
      toggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
      toggleBtn.setAttribute("aria-controls", bodyId);
      toggleBtn.setAttribute("aria-label", toggleAriaLabel());

      const accChevron = createIconNode(doc, "chevron", "11");
      accChevron.setAttribute("class", "ctl-accordion-chevron");
      const accLabel = doc.createElement("span");
      accLabel.setAttribute("class", "ctl-accordion-label");
      setElementText(doc, accLabel, "Reminders");
      const accAffordance = doc.createElement("span");
      accAffordance.setAttribute("class", "ctl-accordion-affordance");
      setElementText(doc, accAffordance, isOpen ? "Hide" : "Show");

      toggleBtn.appendChild(accChevron);
      toggleBtn.appendChild(accLabel);
      if (ready) {
        const accCount = doc.createElement("span");
        accCount.setAttribute("class", "ctl-section-count");
        accCount.setAttribute("data-testid", "live-task-reminders-count");
        setElementText(doc, accCount, String(items.length));
        toggleBtn.appendChild(accCount);
      }
      toggleBtn.appendChild(accAffordance);
      title.appendChild(toggleBtn);
      head.appendChild(title);

      const controls = doc.createElement("div");
      controls.setAttribute("class", "ctl-header-right");

      const remindersBody = doc.createElement("div");
      remindersBody.setAttribute("class", "ctl-reminders-body");
      remindersBody.setAttribute("id", bodyId);
      remindersBody.setAttribute("data-testid", "live-task-reminders-body");
      setHidden(remindersBody, !isOpen);

      const setRemindersOpen = next => {
        const wasOpen = isOpen;
        isOpen = Boolean(next);
        uiState.remindersOpen = isOpen;
        section.setAttribute("data-open", isOpen ? "true" : "false");
        toggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
        toggleBtn.setAttribute("aria-label", toggleAriaLabel());
        setElementText(doc, accAffordance, isOpen ? "Hide" : "Show");
        setHidden(remindersBody, !isOpen);
        // Every closed-to-open transition hands the space to Reminders: task
        // groups and expanded details collapse, and the user reopens them.
        if (!wasOpen && isOpen && typeof onOpenCollapse === "function") onOpenCollapse();
      };
      if (typeof toggleBtn.addEventListener === "function") {
        toggleBtn.addEventListener("click", event => {
          event?.preventDefault?.();
          event?.stopPropagation?.();
          setRemindersOpen(!isOpen);
        });
      }

      const makeButton = (label, testId, onClick, disabled, ariaLabel, extraClass) => {
        const button = doc.createElement("button");
        button.setAttribute("class", extraClass ? `ctl-reminder-btn ${extraClass}` : "ctl-reminder-btn");
        button.setAttribute("type", "button");
        button.setAttribute("data-testid", testId);
        button.setAttribute("aria-label", ariaLabel ?? label);
        setElementText(doc, button, label);
        if (disabled) button.setAttribute("disabled", "");
        if (typeof button.addEventListener === "function") {
          button.addEventListener("click", event => {
            event?.preventDefault?.(); event?.stopPropagation?.();
            if (button.disabled) return;
            onClick();
          });
        }
        return button;
      };

      let addForm = null, resetConfirm = null, editRow = null;
      let lastFocused = null;
      // Inline validation note for byte-limit failures: the input's
      // maxlength counts characters, but the store and tool schema count
      // UTF-8 bytes, so multibyte text can pass the box and still be too
      // long. Show an actionable message instead of a host error code.
      const validateReminderText = (form, input, text) => {
        if (!text) { if (typeof input.focus === "function") input.focus(); return false; }
        if (reminderUtf8Bytes(text) > 512) {
          let note = form.querySelector?.('[data-testid="live-task-reminder-input-error"]');
          if (!note) {
            note = doc.createElement("p");
            note.setAttribute("class", "ctl-reminders-status");
            note.setAttribute("data-testid", "live-task-reminder-input-error");
            note.setAttribute("role", "status");
            note.setAttribute("aria-live", "polite");
            note.setAttribute("data-tone", "danger");
            form.appendChild(note);
          }
          setElementText(doc, note, `Reminder must be at most 512 UTF-8 bytes (this is ${reminderUtf8Bytes(text)}).`);
          if (typeof input.focus === "function") input.focus();
          return false;
        }
        return true;
      };
      const closeForms = (restoreFocus = false) => {
        const detach = node => { if (node && typeof node.remove === "function") node.remove(); };
        if (addForm) { detach(addForm); addForm = null; }
        if (resetConfirm) { detach(resetConfirm); resetConfirm = null; }
        if (restoreFocus && lastFocused && typeof lastFocused.focus === "function") lastFocused.focus();
        lastFocused = null;
        // The edit form replaced its row's content; rebuild the row so
        // cancel and close leave the row intact.
        if (editRow) {
          const row = editRow, item = row._reminderItem;
          editRow = null;
          row.replaceChildren();
          fillReminderRow(row, item);
        }
      };
      const openAdd = () => {
        setRemindersOpen(true);
        closeForms();
        lastFocused = doc.activeElement ?? null;
        const form = doc.createElement("div");
        form.setAttribute("class", "ctl-reminder-form");
        const input = doc.createElement("input");
        input.setAttribute("class", "ctl-reminder-input");
        input.setAttribute("type", "text");
        input.setAttribute("maxlength", "512");
        input.setAttribute("aria-label", "New reminder text");
        input.setAttribute("placeholder", "Add a reminder…");
        if (typeof input.setAttribute === "function") input.setAttribute("data-testid", "live-task-reminder-input");
        const formActions = doc.createElement("div");
        formActions.setAttribute("class", "ctl-form-actions");
        const save = makeButton("Save", "live-task-reminder-add-save", () => {
          const text = String(input.value || "").trim();
          if (!validateReminderText(form, input, text)) return;
          if (typeof view.onReminderAdd === "function") view.onReminderAdd(text);
        }, busy, undefined, "ctl-btn-primary");
        const cancel = makeButton("Cancel", "live-task-reminder-add-cancel", () => closeForms(), false, undefined, "ctl-btn-text");
        formActions.appendChild(save);
        formActions.appendChild(cancel);
        form.appendChild(input);
        form.appendChild(formActions);
        if (typeof input.addEventListener === "function") {
          input.addEventListener("keydown", event => {
            if (event?.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (typeof save.click === "function") save.click(); }
            if (event?.key === "Escape") { event.preventDefault(); closeForms(); }
          });
        }
        remindersBody.appendChild(form);
        addForm = form;
        if (typeof input.focus === "function") input.focus();
      };
      const openResetConfirm = () => {
        setRemindersOpen(true);
        closeForms();
        lastFocused = doc.activeElement ?? null;
        const row = doc.createElement("div");
        row.setAttribute("class", "ctl-danger-confirm");
        // A real modal dialog: Tab stays inside, Escape cancels, and focus
        // returns to the Reset button. An inline alertdialog without these
        // traps keyboard and screen-reader users.
        row.setAttribute("role", "dialog");
        row.setAttribute("aria-modal", "true");
        row.setAttribute("aria-label", "Confirm resetting all reminders in this chat");
        const text = doc.createElement("span");
        text.setAttribute("class", "ctl-reminder-text");
        setElementText(doc, text, "Reset all reminders in this chat?");
        const confirmActions = doc.createElement("div");
        confirmActions.setAttribute("class", "ctl-form-actions");
        const confirm = makeButton("Reset all", "live-task-reminder-reset-confirm", () => {
          // Carry focus across the busy/post-reset repaints: the next idle
          // render lands on the fresh (enabled) Add control. Focusing the
          // old Reset node here would be detached by the repaint (Cancel/
          // Escape keep immediate restore; they trigger no repaint).
          resetRefocusPending = true;
          closeForms();
          if (typeof view.onReminderReset === "function") view.onReminderReset();
        }, busy, undefined, "ctl-btn-danger");
        const cancel = makeButton("Cancel", "live-task-reminder-reset-cancel", () => closeForms(true), false, undefined, "ctl-btn-text");
        confirmActions.appendChild(confirm);
        confirmActions.appendChild(cancel);
        row.appendChild(text);
        row.appendChild(confirmActions);
        if (typeof row.addEventListener === "function") {
          row.addEventListener("keydown", event => {
            const key = event?.key;
            if (key === "Escape") { event.preventDefault?.(); event.stopPropagation?.(); closeForms(true); return; }
            if (key === "Tab") {
              event.preventDefault?.();
              const focusables = [confirm, cancel].filter(el => !el.disabled && typeof el.focus === "function");
              if (!focusables.length) return;
              const current = doc.activeElement;
              const index = focusables.indexOf(current);
              const next = event.shiftKey ? focusables[(index - 1 + focusables.length) % focusables.length]
                : focusables[(index + 1) % focusables.length];
              (next ?? confirm).focus();
            }
          });
          // Escape works even when focus is on one of the buttons and the
          // event does not bubble to the row.
          for (const btn of [confirm, cancel]) {
            btn.addEventListener?.("keydown", event => {
              if (event?.key === "Escape") { event.preventDefault?.(); event.stopPropagation?.(); closeForms(true); }
            });
          }
        }
        remindersBody.appendChild(row);
        resetConfirm = row;
        if (typeof cancel.focus === "function") cancel.focus();
      };

      const full = items.length >= MAX_REMINDERS;
      if (typeof view.onReminderLoadDefaults === "function") {
        controls.appendChild(makeButton("Load default reminders", "live-task-reminder-load-defaults", () => {
          setRemindersOpen(true);
          view.onReminderLoadDefaults();
        }, !ready || busy || full));
      }
      controls.appendChild(makeButton("Add", "live-task-reminder-add", openAdd, !ready || busy || full));
      if (typeof view.onReminderArchive === "function") {
        controls.appendChild(makeButton("Archive all", "live-task-reminder-archive", () => {
          setRemindersOpen(true);
          view.onReminderArchive();
        }, !ready || busy || items.length === 0));
      }
      controls.appendChild(makeButton("Reset", "live-task-reminder-reset", openResetConfirm, !ready || busy || items.length === 0, undefined, "ctl-reminder-action ctl-reminder-action-danger"));
      head.appendChild(controls);
      section.appendChild(head);

      if (!ready) {
        const note = doc.createElement("p");
        note.setAttribute("class", "ctl-reminders-status");
        note.setAttribute("data-testid", "live-task-reminders-note");
        note.setAttribute("aria-live", "polite");
        if (reminders && reminders.status === "loading") setElementText(doc, note, "Loading reminders…");
        else if (reminders && reminders.status === "error") {
          setElementText(doc, note, reminders.error || "Reminders unavailable.");
          note.setAttribute("data-tone", "danger");
        } else emptyNote(note);
        remindersBody.appendChild(note);
      } else if (items.length === 0) {
        const empty = doc.createElement("p");
        empty.setAttribute("class", "ctl-reminders-empty");
        empty.setAttribute("data-testid", "live-task-reminders-empty");
        setElementText(doc, empty, "No reminders in this chat yet.");
        remindersBody.appendChild(empty);
      } else {
        const list = doc.createElement("ul");
        list.setAttribute("class", "ctl-reminders-list");
        list.setAttribute("data-testid", "live-task-reminders-list");
        for (const item of items) {
          const row = doc.createElement("li");
          row.setAttribute("class", "ctl-reminder-row");
          row.setAttribute("data-testid", "live-task-reminder-row");
          row.setAttribute("data-source", item.priority);
          if (item.pinned === true) row.setAttribute("data-pinned", "true");
          row._reminderItem = item;
          fillReminderRow(row, item);
          list.appendChild(row);
        }
        remindersBody.appendChild(list);
      }

      function fillReminderRow(row, item) {
        const top = doc.createElement("div");
        top.setAttribute("class", "ctl-reminder-row-top");
        const source = doc.createElement("span");
        source.setAttribute("class", "ctl-reminder-source");
        source.setAttribute("data-source", item.priority);
        const sourceLabel = item.priority === "default" ? "Default" : "Owner";
        setElementText(doc, source, item.pinned === true ? `Pinned · ${sourceLabel}` : sourceLabel);
        top.appendChild(source);

        const actions = doc.createElement("div");
        actions.setAttribute("class", "ctl-reminder-actions");
        if (typeof view.onReminderMove === "function") {
          const peers = items.filter(other => (other.pinned === true) === (item.pinned === true));
          const index = peers.findIndex(other => other.id === item.id);
          const up = makeButton("", `live-task-reminder-up-${item.id}`,
            () => view.onReminderMove(item.id, peers[index - 2]?.id ?? null),
            busy || index === 0, `Move reminder up: ${item.text}`, "ctl-reminder-action ctl-reminder-order");
          up.appendChild(createIconNode(doc, "arrow-up", "16"));
          const down = makeButton("", `live-task-reminder-down-${item.id}`,
            () => view.onReminderMove(item.id, peers[index + 1].id),
            busy || index === peers.length - 1, `Move reminder down: ${item.text}`, "ctl-reminder-action ctl-reminder-order");
          down.appendChild(createIconNode(doc, "arrow-down", "16"));
          if (!busy && peers.length > 1) {
            // The body remains selectable. Only this handle initiates a drag.
            const grip = doc.createElement("span");
            grip.setAttribute("class", "ctl-reminder-drag");
            grip.setAttribute("draggable", "true");
            grip.setAttribute("title", "Drag to reorder");
            grip.setAttribute("aria-hidden", "true");
            setElementText(doc, grip, "⠿");
            grip.addEventListener("dragstart", event => {
              draggingId = item.id;
              if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", "reminder");
              }
            });
            grip.addEventListener("dragend", () => {
              draggingId = null;
              dropRow?.removeAttribute("data-drop-target");
              dropRow = null;
            });
            const acceptsDrop = () => draggingId !== null && draggingId !== item.id &&
              peers.some(other => other.id === draggingId);
            row.addEventListener("dragover", event => {
              if (!acceptsDrop()) return;
              event.preventDefault();
              if (dropRow !== row) dropRow?.removeAttribute("data-drop-target");
              dropRow = row;
              row.setAttribute("data-drop-target", "true");
            });
            row.addEventListener("dragleave", event => {
              if (!row.contains(event.relatedTarget)) row.removeAttribute("data-drop-target");
            });
            row.addEventListener("drop", event => {
              row.removeAttribute("data-drop-target");
              dropRow = null;
              if (!acceptsDrop()) return;
              event.preventDefault();
              const moved = draggingId;
              draggingId = null;
              const bounds = row.getBoundingClientRect();
              const after = event.clientY >= bounds.top + bounds.height / 2;
              const predecessor = after ? item : peers.slice(0, index).filter(other => other.id !== moved).at(-1);
              view.onReminderMove(moved, predecessor?.id ?? null);
            });
            actions.appendChild(grip);
          }
          actions.appendChild(up);
          actions.appendChild(down);
        }
        if (typeof view.onReminderPin === "function") {
          const pinned = item.pinned === true;
          const pin = makeButton(pinned ? "Unpin" : "Pin", `live-task-reminder-pin-${item.id}`,
            () => view.onReminderPin(item.id, !pinned), busy || (!pinned && pinnedCount >= 5),
            `${pinned ? "Unpin" : "Pin"} reminder: ${item.text}`, "ctl-reminder-action");
          if (!pinned && pinnedCount >= 5) pin.setAttribute("title", "Unpin a reminder to pin another");
          actions.appendChild(pin);
        }
        const edit = makeButton("Edit", `live-task-reminder-edit-${item.id}`, () => {
          setRemindersOpen(true);
          closeForms();
          editRow = row;
          const input = doc.createElement("input");
          input.setAttribute("class", "ctl-reminder-input");
          input.setAttribute("type", "text");
          input.setAttribute("maxlength", "512");
          input.setAttribute("aria-label", "Edit reminder text");
          input.value = item.text;
          const form = doc.createElement("div");
          form.setAttribute("class", "ctl-reminder-form");
          const formActions = doc.createElement("div");
          formActions.setAttribute("class", "ctl-form-actions");
          const save = makeButton("Save", `live-task-reminder-edit-save-${item.id}`, () => {
            const text = String(input.value || "").trim();
            if (!validateReminderText(form, input, text)) return;
            if (typeof view.onReminderEdit === "function") view.onReminderEdit(item.id, text);
          }, busy, undefined, "ctl-btn-primary");
          const cancel = makeButton("Cancel", `live-task-reminder-edit-cancel-${item.id}`, () => closeForms(), false, undefined, "ctl-btn-text");
          formActions.appendChild(save);
          formActions.appendChild(cancel);
          form.appendChild(input);
          form.appendChild(formActions);
          if (typeof input.addEventListener === "function") {
            input.addEventListener("keydown", event => {
              if (event?.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (typeof save.click === "function") save.click(); }
              if (event?.key === "Escape") { event.preventDefault(); closeForms(); }
            });
          }
          row.replaceChildren(form);
          if (typeof input.focus === "function") input.focus();
        }, busy, `Edit reminder: ${item.text}`, "ctl-reminder-action");
        const remove = makeButton("Delete", `live-task-reminder-delete-${item.id}`, () => {
          if (typeof view.onReminderDelete === "function") view.onReminderDelete(item.id);
        }, busy, `Delete reminder: ${item.text}`, "ctl-reminder-action ctl-reminder-action-danger");
        actions.appendChild(edit);
        actions.appendChild(remove);
        top.appendChild(actions);
        row.appendChild(top);

        const textSpan = doc.createElement("span");
        textSpan.setAttribute("class", "ctl-reminder-text");
        setElementText(doc, textSpan, item.text);
        row.appendChild(textSpan);
      }

      if (ready && reminders.error) {
        const status = doc.createElement("p");
        status.setAttribute("class", "ctl-reminders-status");
        status.setAttribute("data-testid", "live-task-reminders-status");
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        status.setAttribute("data-tone", "danger");
        setElementText(doc, status, reminders.error);
        remindersBody.appendChild(status);
      }
      if (ready && full) {
        const note = doc.createElement("p");
        note.setAttribute("class", "ctl-reminders-status");
        note.setAttribute("role", "status");
        note.setAttribute("aria-live", "polite");
        setElementText(doc, note, `Reminders list is full (${MAX_REMINDERS}).`);
        remindersBody.appendChild(note);
      }
      section.appendChild(remindersBody);
      if (archivedItems.length) {
        const archive = doc.createElement("details");
        archive.setAttribute("data-testid", "live-task-reminder-archive-list");
        archive.open = uiState.remindersArchiveOpen === true;
        archive.addEventListener("toggle", () => { uiState.remindersArchiveOpen = archive.open; });
        const summary = doc.createElement("summary");
        setElementText(doc, summary, `Archived reminders (${archivedItems.length})`);
        archive.appendChild(summary);
        const list = doc.createElement("ul");
        list.setAttribute("class", "ctl-reminders-list");
        for (const item of archivedItems) {
          const row = doc.createElement("li");
          const text = doc.createElement("p");
          setElementText(doc, text, item.text);
          row.appendChild(text);
          const archivedTime = doc.createElement("time");
          archivedTime.setAttribute("datetime", item.archivedAt);
          setElementText(doc, archivedTime, new Date(item.archivedAt).toLocaleString());
          row.appendChild(archivedTime);
          row.appendChild(makeButton("Restore", "live-task-reminder-restore", () => {
            view.onReminderRestore?.(item.id);
          }, busy || full || typeof view.onReminderRestore !== "function"));
          list.appendChild(row);
        }
        archive.appendChild(list);
        remindersBody.appendChild(archive);
      }
      function emptyNote(note) { setElementText(doc, note, "Reminders will appear here."); }
      return section;
    }

    const mountBodyScrolls = new WeakMap();

    function buildTaskStatusSection(counts) {
      const statusSection = doc.createElement("section");
      statusSection.setAttribute("class", "ctl-status-section");
      statusSection.setAttribute("aria-label", "Task progress and status");
      statusSection.setAttribute("data-testid", "live-task-status-section");

      const ledgerTop = doc.createElement("div");
      ledgerTop.setAttribute("class", "ctl-ledger-top");
      const ledgerId = doc.createElement("div");
      ledgerId.setAttribute("class", "ctl-ledger-id");
      const statusHeading = doc.createElement("h3");
      statusHeading.setAttribute("class", "ctl-status-heading");
      setElementText(doc, statusHeading, "Task status");
      ledgerId.appendChild(statusHeading);
      ledgerTop.appendChild(ledgerId);

      const figure = doc.createElement("div");
      figure.setAttribute("class", "ctl-ledger-figure");
      const pct = counts.total > 0 ? Math.round((counts.completed / counts.total) * 100) : 0;
      const figureStrong = doc.createElement("strong");
      setElementText(doc, figureStrong, `${counts.completed}/${counts.total}`);
      const figureNote = doc.createElement("span");
      setElementText(doc, figureNote, `${pct}% done`);
      figure.appendChild(figureStrong);
      figure.appendChild(figureNote);
      ledgerTop.appendChild(figure);
      statusSection.appendChild(ledgerTop);

      const track = doc.createElement("div");
      track.setAttribute("class", "ctl-progress-track");
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-label", "Completed tasks");
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", String(counts.total));
      track.setAttribute("aria-valuenow", String(counts.completed));
      const restCount = counts.pending + counts.cancelled;
      for (const [segStatus, segCount] of [
        ["completed", counts.completed],
        ["in_progress", counts.in_progress],
        ["blocked", counts.blocked],
        ["rest", restCount],
      ]) {
        if (segCount <= 0) continue;
        const seg = doc.createElement("div");
        seg.setAttribute("class", "ctl-progress-seg");
        seg.setAttribute("data-status", segStatus);
        seg.setAttribute("style", `width:${(segCount / counts.total * 100).toFixed(2)}%`);
        track.appendChild(seg);
      }
      statusSection.appendChild(track);
      return statusSection;
    }

    function buildTasksAccordion(counts, uiState, mountPrefix) {
      const section = doc.createElement("section");
      section.setAttribute("class", "ctl-tasks-section");
      section.setAttribute("aria-label", "Tasks");
      section.setAttribute("data-testid", "live-task-groups-section");
      section.setAttribute("data-tasks-tone", counts.blocked > 0 ? "danger"
        : counts.in_progress > 0 ? "active"
        : counts.completed > 0 && counts.pending === 0 ? "success" : "neutral");

      const head = doc.createElement("div");
      head.setAttribute("class", "ctl-section-head");
      const toggle = doc.createElement("button");
      toggle.type = "button";
      toggle.setAttribute("class", "ctl-accordion-toggle");
      toggle.setAttribute("data-testid", "live-task-tasks-toggle");
      const bodyId = `ctl-tasks-body-${mountPrefix}`;
      toggle.setAttribute("aria-controls", bodyId);
      const chevron = createIconNode(doc, "chevron", "11");
      chevron.setAttribute("class", "ctl-accordion-chevron");
      const title = doc.createElement("span");
      title.setAttribute("class", "ctl-accordion-label");
      setElementText(doc, title, "Tasks");
      const count = doc.createElement("span");
      count.setAttribute("class", "ctl-section-count");
      setElementText(doc, count, String(counts.total));
      const affordance = doc.createElement("span");
      affordance.setAttribute("class", "ctl-accordion-affordance");
      toggle.appendChild(chevron);
      toggle.appendChild(title);
      toggle.appendChild(count);
      toggle.appendChild(affordance);
      head.appendChild(toggle);
      section.appendChild(head);

      const body = doc.createElement("div");
      body.setAttribute("id", bodyId);
      section.appendChild(body);
      const setOpen = open => {
        uiState.tasksOpen = open;
        section.setAttribute("data-open", String(open));
        toggle.setAttribute("aria-expanded", String(open));
        setElementText(doc, affordance, open ? "Hide" : "Show");
        setHidden(body, !open);
      };
      toggle.addEventListener?.("click", event => {
        event.stopPropagation();
        setOpen(!uiState.tasksOpen);
      });
      setOpen(uiState.tasksOpen !== false);
      return { section, body };
    }

    function buildTaskStatusFilters(counts, selectStatus) {
      const filters = doc.createElement("section");
      filters.setAttribute("class", "ctl-task-filters");
      filters.setAttribute("aria-label", "Task status filters");
      const heading = doc.createElement("h4");
      heading.setAttribute("class", "ctl-section-title");
      setElementText(doc, heading, "Status filters");
      filters.appendChild(heading);
      const countsStrip = doc.createElement("div");
      countsStrip.setAttribute("class", "ctl-counts");
      const chipSpecs = [
        ["in_progress", counts.in_progress, "active", "info"],
        ["blocked", counts.blocked, "blocked", "warning"],
        ["pending", counts.pending, "pending", "pending"],
        ["completed", counts.completed, "done", "success"],
        ["cancelled", counts.cancelled, "cancelled", "danger"],
      ];
      const countButtons = new Map();
      for (const [key, count, wordLabel, tone] of chipSpecs) {
        if (count <= 0) continue;
        const chip = doc.createElement("button");
        chip.type = "button";
        chip.setAttribute("class", "ctl-pill ctl-status-filter");
        if (tone) chip.setAttribute("data-tone", tone);
        const check = doc.createElement("span");
        check.setAttribute("class", "ctl-status-filter-check");
        check.setAttribute("aria-hidden", "true");
        chip.appendChild(check);
        const glyph = doc.createElement("span");
        glyph.setAttribute("class", "ctl-pill-glyph");
        glyph.setAttribute("data-status", key);
        glyph.setAttribute("aria-hidden", "true");
        setElementText(doc, glyph, STATUS_META[key]?.glyph || "•");
        const countLabel = doc.createElement("span");
        const countStrong = doc.createElement("span");
        countStrong.setAttribute("class", "ctl-pill-count");
        setElementText(doc, countStrong, String(count));
        countLabel.appendChild(countStrong);
        countLabel.appendChild(doc.createTextNode(` ${wordLabel}`));
        chip.appendChild(glyph);
        chip.appendChild(countLabel);

        chip.setAttribute("data-testid", `live-task-count-${key}`);
        chip.addEventListener?.("click", event => {
          event?.preventDefault?.(); event?.stopPropagation?.();
          selectStatus(key);
        });
        countButtons.set(key, chip);
        countsStrip.appendChild(chip);
      }
      filters.appendChild(countsStrip);
      return { filters, countButtons };
    }

    function buildTaskLayoutControls(layout, refreshList) {
      const controls = doc.createElement("section");
      controls.setAttribute("class", "ctl-task-filters ctl-task-layout ctl-task-arrange");
      controls.setAttribute("aria-label", "Task grouping and sorting");
      const groupingTitle = doc.createElement("h4");
      groupingTitle.setAttribute("class", "ctl-section-title");
      setElementText(doc, groupingTitle, "Group by");
      controls.appendChild(groupingTitle);
      const grouping = doc.createElement("div");
      grouping.setAttribute("class", "ctl-task-layout");
      grouping.setAttribute("role", "group");
      grouping.setAttribute("aria-label", "Group by");
      for (const [dimension, name] of TASK_DIMENSIONS) {
        const label = doc.createElement("label");
        const input = doc.createElement("input");
        input.setAttribute("type", "checkbox");
        input.setAttribute("data-testid", "live-task-group-by-" + dimension);
        input.checked = layout.groupBy.includes(dimension);
        input.addEventListener?.("change", () => {
          const selected = new Set(layout.groupBy);
          if (input.checked) selected.add(dimension);
          else selected.delete(dimension);
          layout.groupBy = [...selected];
          refreshList();
        });
        label.appendChild(input);
        label.appendChild(doc.createTextNode(name));
        grouping.appendChild(label);
      }
      controls.appendChild(grouping);

      const sortLabel = doc.createElement("label");
      sortLabel.appendChild(doc.createTextNode("Sort"));
      const sort = doc.createElement("select");
      sort.setAttribute("data-testid", "live-task-sort");
      for (const [key, name] of TASK_SORTS) {
        const option = doc.createElement("option");
        option.setAttribute("value", key);
        setElementText(doc, option, name);
        sort.appendChild(option);
      }
      sort.value = layout.sort;
      sort.addEventListener?.("change", () => {
        layout.sort = sort.value;
        refreshList();
      });
      const selectWrap = doc.createElement("span");
      selectWrap.setAttribute("class", "ctl-select-wrap");
      selectWrap.appendChild(sort);
      sortLabel.appendChild(selectWrap);
      controls.appendChild(sortLabel);
      return controls;
    }

    function sortedTasks(items, sort) {
      if (sort === "active") {
        return [...items].sort((a, b) => STATUS_META[a.status].order - STATUS_META[b.status].order);
      }
      return items.map(item => ({ item, time: taskDate(item[sort]) ?? -Infinity }))
        .sort((a, b) => a.time === b.time ? 0 : b.time - a.time).map(({ item }) => item);
    }

    function taskBuckets(items, getKey) {
      const buckets = new Map();
      for (const item of items) {
        const key = getKey(item);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(item);
      }
      return buckets;
    }

    let taskDateFormatter;

    function buildTaskRow(item, rowIdx, uiState, mountPrefix, registerCollapse = null) {
      const meta = STATUS_META[item.status] || STATUS_META.pending;
      const row = doc.createElement("li");
      row.setAttribute("class", "ctl-row");
      row.setAttribute("role", "listitem");
      row.setAttribute("data-testid", "live-task-row");
      row.setAttribute("data-status", item.status);
      row.setAttribute("data-card-tone", item.status === "in_progress" ? "active" : "neutral");

      const textSpan = doc.createElement("div");
      textSpan.setAttribute("class", "ctl-row-text");
      setElementText(doc, textSpan, item.text);
      row.appendChild(textSpan);

      const locations = {
        "isolated-worktree": "Isolated worktree",
        "main-checkout": "Main checkout",
        committed: "Committed to main",
      };
      const locationLabel = locations[item.workLocation] || null;
      const hasCompletion = item.status === "completed" &&
        (item.completionOrigin === "end-to-end" || item.completionOrigin === "after-handoff");
      const handoffs = Array.isArray(item.handoffs) ? item.handoffs : [];
      const rowKey = typeof item.id === "string" && item.id ? item.id : `${item.status}-${rowIdx}`;
      const safeRowId = rowKey.replace(/[^a-zA-Z0-9_-]/g, "_");
      const detailId = `ctl-detail-${mountPrefix}-${safeRowId}`;
      let detailOpen = Boolean(uiState.detailsOpen && uiState.detailsOpen[rowKey]);

      const detailToggle = doc.createElement("button");
      detailToggle.setAttribute("type", "button");
      detailToggle.setAttribute("class", "ctl-detail-toggle");
      detailToggle.setAttribute("data-testid", `live-task-detail-toggle-${safeRowId}`);
      detailToggle.setAttribute("aria-expanded", detailOpen ? "true" : "false");
      detailToggle.setAttribute("aria-controls", detailId);
      setElementText(doc, detailToggle, detailOpen ? "Hide details" : "Details");

      const detailBox = doc.createElement("div");
      detailBox.setAttribute("class", "ctl-row-detail");
      detailBox.setAttribute("id", detailId);
      detailBox.setAttribute("data-testid", `live-task-row-detail-${safeRowId}`);
      setHidden(detailBox, !detailOpen);

      const dl = doc.createElement("dl");
      dl.setAttribute("class", "ctl-detail-list");
      const appendDetail = (field, term, value) => {
        const dt = doc.createElement("dt");
        setElementText(doc, dt, term);
        const dd = doc.createElement("dd");
        dd.setAttribute("data-field", field);
        if (typeof value === "string") setElementText(doc, dd, value);
        else value(dd);
        dl.appendChild(dt);
        dl.appendChild(dd);
      };

      appendDetail("status", "Status", dd => {
        dd.setAttribute("class", "ctl-detail-status");
        dd.appendChild(createIconNode(doc, item.status));
        const badge = doc.createElement("span");
        badge.setAttribute("class", "ctl-row-badge");
        setElementText(doc, badge, meta.label);
        dd.appendChild(badge);
      });
      if (STATUS_REASON_STATUSES.has(item.status)) {
        appendDetail("reason", "Reason", item.statusReason ?? "Reason not recorded.");
      }
      if (item.owner) {
        appendDetail("owner", "Owner", item.owner);
      }
      if (locationLabel) {
        appendDetail("work", "Work location", locationLabel);
      }
      if (item.acpRole) {
        appendDetail("role", "ACP role", routingLabel(item.acpRole));
      }
      if (item.acpAgent) {
        const agentLabel = routingLabel(item.acpAgent);
        appendDetail("agent", "ACP agent", item.acpRuntime ? `${agentLabel} · ${item.acpRuntime}` : agentLabel);
      }
      if (item.hasLinkedSession) {
        appendDetail("session", "ACP session", "Linked to this task");
      }
      if (item.commit) {
        appendDetail("commit", "Commit", dd => {
          const code = doc.createElement("code");
          code.setAttribute("class", "ctl-mono");
          setElementText(doc, code, item.commit);
          dd.appendChild(code);
        });
      }
      if (handoffs.length > 0) {
        appendDetail("handoffs", "Handoffs", dd => {
          const ul = doc.createElement("ul");
          for (const h of handoffs) {
            const li = doc.createElement("li");
            setElementText(doc, li, `${h.from} → ${h.to} (${h.kind === "takeover" ? "takeover" : "reassigned"})`);
            ul.appendChild(li);
          }
          dd.appendChild(ul);
        });
      }
      if (hasCompletion) {
        appendDetail("completion", "Completion",
          item.completionOrigin === "end-to-end"
            ? "Owner completed end to end (reported)"
            : "Completed after handoff (reported)");
      }
      for (const [field, label] of TASK_DATES) {
        const value = taskDate(item[field]);
        if (value === null) continue;
        taskDateFormatter ??= new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
        appendDetail(field, label, dd => {
          const time = doc.createElement("time");
          time.setAttribute("datetime", item[field]);
          setElementText(doc, time, taskDateFormatter.format(value));
          dd.appendChild(time);
        });
      }
      detailBox.appendChild(dl);

      if (typeof detailToggle.addEventListener === "function") {
        detailToggle.addEventListener("click", event => {
          event?.preventDefault?.();
          event?.stopPropagation?.();
          detailOpen = !detailOpen;
          (uiState.detailsOpen ||= {})[rowKey] = detailOpen;
          detailToggle.setAttribute("aria-expanded", detailOpen ? "true" : "false");
          setElementText(doc, detailToggle, detailOpen ? "Hide details" : "Details");
          setHidden(detailBox, !detailOpen);
        });
        registerCollapse?.(() => {
          if (!detailOpen) return;
          detailOpen = false;
          (uiState.detailsOpen ||= {})[rowKey] = false;
          detailToggle.setAttribute("aria-expanded", "false");
          setElementText(doc, detailToggle, "Details");
          setHidden(detailBox, true);
        });
      }

      row.appendChild(detailToggle);
      row.appendChild(detailBox);

      return row;
    }

    function buildBodyNodes(status, view, items, counts, uiState, mount, mountPrefix = "m0") {
      const nodes = [];
      const scrollEl = doc.createElement("div");
      scrollEl.setAttribute("class", "ctl-scroll");
      scrollEl.setAttribute("data-testid", "live-task-list-scroll");
      scrollEl.setAttribute("tabindex", "0");
      scrollEl.setAttribute("aria-label", "Tasks and reminders");
      if (typeof scrollEl.addEventListener === "function") scrollEl.addEventListener("scroll", () => {
        if (scrollEl.isConnected === false ||
            (typeof scrollEl.getClientRects === "function" && scrollEl.getClientRects().length === 0)) return;
        const scrollTop = scrollEl.scrollTop || 0;
        mountBodyScrolls.set(mount, { threadId: uiState.threadId, scrollTop });
        uiState.scrollTop = scrollTop;
      });

      if (view.remindersOnly) {
        scrollEl.setAttribute("aria-label", "Draft reminders");
        scrollEl.appendChild(buildRemindersSection(view, uiState, mountPrefix));
        return [scrollEl];
      }

      if (status === "loading") {
        scrollEl.appendChild(buildRemindersSection(view, uiState, mountPrefix));
        const banner = doc.createElement("div");
        banner.setAttribute("class", "ctl-banner");
        banner.setAttribute("data-testid", "live-task-list-loading");
        banner.setAttribute("aria-live", "polite");
        banner.appendChild(createIconNode(doc, "spinner"));
        const copy = doc.createElement("div");
        copy.setAttribute("class", "ctl-banner-copy");
        const title = doc.createElement("div");
        title.setAttribute("class", "ctl-banner-title");
        setElementText(doc, title, "Loading task list from host…");
        const detail = doc.createElement("div");
        detail.setAttribute("class", "ctl-banner-detail");
        setElementText(doc, detail, "Reading host-verified rows for the current chat.");
        copy.appendChild(title);
        copy.appendChild(detail);
        banner.appendChild(copy);
        scrollEl.appendChild(banner);

        const skeleton = doc.createElement("div");
        skeleton.setAttribute("class", "ctl-skeleton-group");
        skeleton.setAttribute("aria-hidden", "true");
        for (let i = 0; i < 3; i += 1) {
          const bar = doc.createElement("div");
          bar.setAttribute("class", "ctl-skeleton-line");
          skeleton.appendChild(bar);
        }
        scrollEl.appendChild(skeleton);
      } else if (status === "error") {
        scrollEl.appendChild(buildRemindersSection(view, uiState, mountPrefix));
        const alert = doc.createElement("div");
        alert.setAttribute("class", "ctl-banner");
        alert.setAttribute("data-tone", "danger");
        alert.setAttribute("data-testid", "live-task-list-error");
        alert.setAttribute("role", "alert");
        alert.appendChild(createIconNode(doc, "error"));
        const copy = doc.createElement("div");
        copy.setAttribute("class", "ctl-banner-copy");
        const title = doc.createElement("div");
        title.setAttribute("class", "ctl-banner-title");
        const code = typeof view.code === "string" && view.code ? view.code : null;
        setElementText(doc, title, (code && ERROR_HEADLINES[code]) || "Could not load task list");
        const detail = doc.createElement("div");
        detail.setAttribute("class", "ctl-banner-detail");
        const errorText = typeof view.error === "string" && view.error
          ? view.error
          : "The host task list request failed.";
        setElementText(doc, detail, code ? `${code}: ${errorText}` : errorText);
        copy.appendChild(title);
        copy.appendChild(detail);
        if (typeof view.onRefresh === "function") {
          const retryRow = doc.createElement("div");
          retryRow.setAttribute("class", "ctl-banner-actions");
          const retry = doc.createElement("button");
          retry.setAttribute("type", "button");
          retry.setAttribute("class", "ctl-reminder-btn ctl-btn-primary");
          retry.setAttribute("data-testid", "live-task-list-error-retry");
          setElementText(doc, retry, "Retry");
          if (typeof retry.addEventListener === "function") {
            retry.addEventListener("click", event => {
              event?.preventDefault?.();
              event?.stopPropagation?.();
              view.onRefresh();
            });
          }
          retryRow.appendChild(retry);
          copy.appendChild(retryRow);
        }
        alert.appendChild(copy);
        scrollEl.appendChild(alert);
      } else if (status === "empty") {
        scrollEl.appendChild(buildRemindersSection(view, uiState, mountPrefix));
        const tasks = buildTasksAccordion(counts, uiState, mountPrefix);
        const empty = doc.createElement("div");
        empty.setAttribute("class", "ctl-banner");
        empty.setAttribute("data-testid", "live-task-list-empty");
        empty.appendChild(createIconNode(doc, "checklist"));
        const copy = doc.createElement("div");
        copy.setAttribute("class", "ctl-banner-copy");
        const title = doc.createElement("div");
        title.setAttribute("class", "ctl-banner-title");
        setElementText(doc, title, Number.isSafeInteger(view.revision) && view.revision > 0
          ? "No remaining tasks in this chat."
          : "No tasks in this chat yet.");
        const detail = doc.createElement("div");
        detail.setAttribute("class", "ctl-banner-detail");
        setElementText(doc, detail, "Tasks added in this chat will appear here.");
        copy.appendChild(title);
        copy.appendChild(detail);
        empty.appendChild(copy);
        tasks.body.appendChild(empty);
        scrollEl.appendChild(tasks.section);
      } else {
        let layout = mountTaskLayouts.get(mount);
        if (!layout || layout.threadId !== uiState.threadId) {
          layout = { threadId: uiState.threadId, groupBy: ["status"], sort: "active", statusFilter: null };
          mountTaskLayouts.set(mount, layout);
        }
        const rowIndices = new Map(items.map((item, index) => [item, index]));
        const list = doc.createElement("div");
        list.setAttribute("class", "ctl-list");
        list.setAttribute("data-testid", "live-task-list-groups");
        scrollEl.appendChild(buildTaskStatusSection(counts));
        const { filters, countButtons } = buildTaskStatusFilters(counts, key => {
          layout.statusFilter = layout.statusFilter === key ? null : key;
          refreshList(layout.groupBy.includes("status") ? layout.statusFilter : null);
        });
        const arrangeControls = buildTaskLayoutControls(layout, refreshList);
        // Expanded task details registered by this body's rows; Reminders opening collapses them.
        const detailCollapsers = [];
        const groupDisclosures = new Map();
        const collapseTaskGroups = () => {
          for (const { status } of TASK_GROUPS) uiState.groups[status] = false;
          for (const [key, group] of groupDisclosures) {
            uiState.groups[key] = false;
            group.open = false;
            group.removeAttribute?.("open");
          }
          for (const collapse of detailCollapsers) collapse();
        };

        scrollEl.appendChild(buildRemindersSection(view, uiState, mountPrefix, collapseTaskGroups));
        const tasks = buildTasksAccordion(counts, uiState, mountPrefix);

        if (view.complete === false || (view.nextOffset !== null && view.nextOffset !== undefined)) {
          const partial = doc.createElement("div");
          partial.setAttribute("class", "ctl-banner");
          partial.setAttribute("data-tone", "warning");
          partial.setAttribute("data-testid", "live-task-list-partial");
          partial.appendChild(createIconNode(doc, "blocked"));
          const text = doc.createElement("div");
          text.setAttribute("class", "ctl-banner-detail");
          setElementText(doc, text, "Showing a partial task list — more tasks exist beyond this page.");
          partial.appendChild(text);
          tasks.body.appendChild(partial);
        }

        tasks.body.appendChild(filters);
        tasks.body.appendChild(arrangeControls);

        const blockedNote = counts.blocked > 0 ? doc.createElement("p") : null;
        if (blockedNote) {
          blockedNote.setAttribute("class", "ctl-panel-note");
          setElementText(doc, blockedNote, counts.blocked === 1
            ? "1 blocked task needs owner or input before work resumes."
            : `${counts.blocked} blocked tasks need owner or input before work resumes.`);
          tasks.body.appendChild(blockedNote);
        }

        function bindGroupDisclosure(details, key, defaultOpen) {
          const isOpen = uiState.groups[key] ?? defaultOpen;
          details.open = isOpen;
          if (isOpen) details.setAttribute("open", "");
          groupDisclosures.set(key, details);
          details.addEventListener?.("toggle", () => {
            if (groupDisclosures.get(key) === details && details.isConnected !== false) {
              uiState.groups[key] = Boolean(details.open);
            }
          });
        }

        function buildStatusGroup(group, groupItems, dimensions) {
          const details = doc.createElement("details");
          details.setAttribute("class", "ctl-group");
          details.setAttribute("data-status", group.status);
          details.setAttribute("data-testid", `live-task-group-${group.status}`);
          bindGroupDisclosure(details, group.status, group.open);

          const summary = doc.createElement("summary");
          summary.setAttribute("class", "ctl-group-summary");
          summary.setAttribute("data-testid", `live-task-group-summary-${group.status}`);
          if (typeof summary.addEventListener === "function") {
            summary.addEventListener("click", event => event.stopPropagation());
            summary.addEventListener("keydown", event => {
              if (event.key === "Enter" || event.key === " ") event.stopPropagation();
            });
          }
          const chevron = createIconNode(doc, "chevron");
          chevron.setAttribute("class", "ctl-row-icon ctl-group-chevron");
          summary.appendChild(chevron);
          const groupName = doc.createElement("span");
          groupName.setAttribute("class", "ctl-group-name");
          setElementText(doc, groupName, group.label);
          summary.appendChild(groupName);
          const groupCount = doc.createElement("span");
          groupCount.setAttribute("class", "ctl-section-count");
          setElementText(doc, groupCount, String(groupItems.length));
          summary.appendChild(groupCount);
          const groupState = doc.createElement("span");
          groupState.setAttribute("class", "ctl-group-state");
          const stateGlyph = doc.createElement("span");
          stateGlyph.setAttribute("class", "ctl-group-state-glyph");
          stateGlyph.setAttribute("aria-hidden", "true");
          setElementText(doc, stateGlyph, STATUS_META[group.status]?.glyph || "•");
          const stateCaption = doc.createElement("span");
          setElementText(doc, stateCaption, group.label);
          groupState.appendChild(stateGlyph);
          groupState.appendChild(stateCaption);
          summary.appendChild(groupState);
          details.appendChild(summary);

          for (const child of buildTaskGroups(groupItems, dimensions, [["status", group.status]])) details.appendChild(child);
          return details;
        }

        function buildTaskGroups(groupItems, dimensions, path = []) {
          const [dimension, ...rest] = dimensions;
          if (dimension) {
            return Array.from(taskBuckets(groupItems, item => item[dimension] ?? null), ([key, rows]) => {
              const groupPath = [...path, [dimension, key]];
              const section = doc.createElement("details");
              section.setAttribute("class", "ctl-task-group-card");
              section.setAttribute("data-dimension", dimension);
              bindGroupDisclosure(section, JSON.stringify(groupPath), true);
              const heading = doc.createElement("summary");
              heading.setAttribute("class", "ctl-group-summary ctl-section-title ctl-task-category");
              heading.setAttribute("data-testid", "live-task-category-" + dimension);
              heading.addEventListener?.("click", event => event.stopPropagation());
              heading.addEventListener?.("keydown", event => {
                if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              });
              const chevron = createIconNode(doc, "chevron");
              chevron.setAttribute("class", "ctl-row-icon ctl-group-chevron");
              heading.appendChild(chevron);
              for (const [part, text] of [
                ["dimension", TASK_DIMENSIONS.find(([name]) => name === dimension)[1]],
                ["separator", " / "],
                ["value", routingLabel(key)],
              ]) {
                const span = doc.createElement("span");
                span.setAttribute("class", "ctl-task-category-" + part);
                setElementText(doc, span, text);
                heading.appendChild(span);
              }
              const count = doc.createElement("span");
              count.setAttribute("class", "ctl-section-count");
              setElementText(doc, count, String(rows.length));
              heading.appendChild(count);
              section.appendChild(heading);
              for (const child of buildTaskGroups(rows, rest, groupPath)) section.appendChild(child);
              return section;
            });
          }
          const groupList = doc.createElement("ul");
          groupList.setAttribute("class", "ctl-group-list");
          groupList.setAttribute("role", "list");
          for (const item of groupItems) {
            groupList.appendChild(buildTaskRow(item, rowIndices.get(item), uiState, mountPrefix,
              collapse => detailCollapsers.push(collapse)));
          }
          return [groupList];
        }

        function refreshList(openStatus = null) {
          detailCollapsers.length = 0;
          for (const [key, group] of groupDisclosures) uiState.groups[key] = Boolean(group.open);
          groupDisclosures.clear();
          if (openStatus) uiState.groups[openStatus] = true;
          const groupedByStatus = layout.groupBy.includes("status");
          const dimensions = TASK_DIMENSIONS.map(([key]) => key)
            .filter(key => key !== "status" && layout.groupBy.includes(key));
          if (!countButtons.has(layout.statusFilter)) layout.statusFilter = null;
          const visibleItems = layout.statusFilter ? items.filter(item => item.status === layout.statusFilter) : items;
          if (blockedNote) setHidden(blockedNote, layout.statusFilter !== null && layout.statusFilter !== "blocked");
          const ordered = sortedTasks(visibleItems, layout.sort);
          const groups = new Map(TASK_GROUPS.map(group => [group.status, group]));
          for (const [key, chip] of countButtons) {
            chip.setAttribute("aria-pressed", String(layout.statusFilter === key));
          }
          const children = groupedByStatus
            ? Array.from(taskBuckets(ordered, item => item.status), ([status, rows]) =>
                buildStatusGroup(groups.get(status), rows, dimensions))
            : buildTaskGroups(ordered, dimensions);
          setChildren(list, children);
        }

        refreshList();
        tasks.body.appendChild(list);
        scrollEl.appendChild(tasks.section);
      }

      nodes.push(scrollEl);

      const footer = doc.createElement("div");
      footer.setAttribute("class", "ctl-footer");
      const metaLeft = doc.createElement("span");
      metaLeft.setAttribute("class", "ctl-readonly-chip");
      metaLeft.appendChild(createIconNode(doc, "lock", "10"));
      const roText = doc.createElement("span");
      setElementText(doc, roText, "Read-only view");
      metaLeft.appendChild(roText);
      const metaRight = doc.createElement("span");
      setElementText(doc, metaRight, status === "ready"
        ? `${items.length} ${items.length === 1 ? "row" : "rows"} · Current chat`
        : "Current chat");
      footer.appendChild(metaLeft);
      footer.appendChild(metaRight);
      nodes.push(footer);

      return nodes;
    }

    // Everything the rows are built from, in one comparable value. A view
    // that cannot be compared is never skipped. The scroll position is left
    // out on purpose: it does not change what the rows are, and the view
    // restores it from the live DOM whenever it does rebuild.
    // Store rows are replaced, not edited, when the list changes, so a row whose fields
    // still hold the same values reuses its serialised form. Every field is still compared,
    // so a changed row is serialised again and the content guarantee is unchanged.
    // A nested value is compared by shape as well: a handoff list that was
    // edited in place is a change, even though the list is the same object.
    // The comparison never serialises, so a shared row keeps its cached form.
    // Nested comparison clones up to depth 10 (settling R4-L6 / R7 conflict:
    // deep in-place mutations up to 10 levels are detected; cycles protected by bound).
    const ROW_NESTED_DEPTH = 10;
    const rowSignatures = environment?.rowSignatures ??
      (typeof sharedRowSignatures !== "undefined" ? sharedRowSignatures : (globalThis.__codexLinuxTaskListSharedRowSignatures ||= new WeakMap()));

    // A copy of a nested value, so a later edit in place is visible to the
    // comparison. The copy is bounded in depth; a value deeper than that is
    // kept by identity.
    function snapshotValue(value, depth) {
      if (value === null || typeof value !== "object" || depth <= 0) return value;
      if (Array.isArray(value)) return value.map(entry => snapshotValue(entry, depth - 1));
      const copy = {};
      for (const key of Object.keys(value)) copy[key] = snapshotValue(value[key], depth - 1);
      return copy;
    }

    // A snapshot against the live value. Equal values are equal by identity
    // first, so a row without nested values costs one comparison per field.
    function sameValue(snapshot, value, depth) {
      if (snapshot === value) return true;
      if (depth <= 0 || snapshot === null || value === null ||
          typeof snapshot !== "object" || typeof value !== "object") return false;
      if (Array.isArray(snapshot) || Array.isArray(value)) {
        if (!Array.isArray(snapshot) || !Array.isArray(value) || snapshot.length !== value.length) return false;
        return snapshot.every((entry, index) => sameValue(entry, value[index], depth - 1));
      }
      const snapshotKeys = Object.keys(snapshot);
      const valueKeys = Object.keys(value);
      if (snapshotKeys.length !== valueKeys.length) return false;
      return snapshotKeys.every((key, index) => key === valueKeys[index] && sameValue(snapshot[key], value[key], depth - 1));
    }

    function rowSignature(row) {
      if (row === null || typeof row !== "object") return JSON.stringify(row);
      const keys = Object.keys(row);
      const cached = rowSignatures.get(row);
      if (cached && cached.keys.length === keys.length &&
          keys.every((key, index) => key === cached.keys[index] && sameValue(cached.values[index], row[key], ROW_NESTED_DEPTH))) {
        return cached.json;
      }
      const json = JSON.stringify(row);
      rowSignatures.set(row, { keys, values: keys.map(key => snapshotValue(row[key], ROW_NESTED_DEPTH)), json });
      return json;
    }

    // Walks rows once to build both the full render signature and the header-free
    // body signature. R7-R21: Dead tool fields removed from body signature.
    function renderSignatures(view) {
      try {
        const rows = Array.isArray(view.items) ? view.items : null;
        const rowsText = rows ? rows.reduce((text, row) => text + "\n" + rowSignature(row), "") : "";
        const rowPart = rows ? rows.length : view.items;
        const uiPart = view.uiState ? [view.uiState.threadId, view.uiState.groups] : null;

        const remindersPart = view.reminders ?? null;
        const placementPart = view.placement ?? null;

        const bodyHead = JSON.stringify([
          view.status, view.revision, view.complete, view.nextOffset,
          view.code, view.error, view.threadId,
          uiPart, rowPart, remindersPart,
        ]);
        const bodySignature = bodyHead + rowsText;

        const fullHead = JSON.stringify([
          view.status, view.revision, view.complete, view.nextOffset,
          view.code, view.error, view.refreshing, view.threadId,
          view.collapsible, view.open, placementPart,
          uiPart, rowPart, remindersPart,
        ]);
        const signature = fullHead + rowsText;

        return { signature, bodySignature };
      } catch {
        return { signature: null, bodySignature: null };
      }
    }
    function renderSignature(view) {
      return renderSignatures(view).signature;
    }
    function renderBodySignature(view) {
      return renderSignatures(view).bodySignature;
    }

    // The rendered row count and the render cost are the two numbers that
    // explain a busy renderer. They are counted here, outside the DOM work,
    // so the measurement never changes what the view draws.
    function renderTaskList(mount, view = {}) {
      const startedAt = perfNow();
      try {
        // Every card in a chat renders the same list. A card that already
        // shows exactly this content does not need its rows rebuilt, so one
        // changed row costs one rebuild in the card that shows it.
        const { signature, bodySignature } = renderSignatures(view);
        const previous = signature === null ? null : mountRenders.get(mount);
        if (previous && previous.signature === signature) {
          if (perf) perf.skipped += 1;
          return previous.result;
        }
        // A header that changed on its own keeps the rows it already shows.
        const reusableBody = previous && bodySignature !== null && previous.bodySignature === bodySignature
          ? previous.body : null;
        const result = renderTaskListImpl(mount, view, reusableBody);
        if (signature !== null) mountRenders.set(mount, { signature, bodySignature, result,
          body: result?.body ?? reusableBody });
        if (perf) {
          perf.renders += 1;
          // Only the rows this render actually built are counted. A header
          // that changed on its own shows the rows it already had.
          if (reusableBody === null && Number.isSafeInteger(result?.rows) && result.rows > 0) {
            perf.rowsRendered += result.rows;
          }
        }
        return result;
      } finally {
        const elapsed = perfNow() - startedAt;
        if (perf) {
          perf.renderMs += elapsed;
          perf.lastRenderMs = elapsed;
        }
      }
    }

    function renderTaskListImpl(mount, view = {}, reusableBody = null) {
      if (!doc || !mount) {
        return { ok: false, status: "error", rows: 0, revision: 0, complete: false, nextOffset: null, element: null };
      }
      ensureStyles(doc);
      const mountPrefix = getMountPrefix(mount);
      const oldState = mountStates.get(mount);
      let uiState;
      if (view.trackUiState === false) {
        uiState = independentMountStates.get(mount);
        if (!uiState || uiState.threadId !== view.threadId) {
          const shared = view.uiState && typeof view.uiState === "object" ? view.uiState : null;
          uiState = {
            threadId: view.threadId,
            groups: { ...(shared?.groups || {}) },
            scrollTop: shared?.scrollTop || 0,
            remindersOpen: Boolean(shared?.remindersOpen),
            tasksOpen: shared?.tasksOpen !== false,
            detailsOpen: { ...(shared?.detailsOpen || {}) },
          };
          independentMountStates.set(mount, uiState);
        }
      } else {
        uiState = view.uiState && typeof view.uiState === "object" ? view.uiState : oldState;
      }
      if (!uiState || uiState.threadId !== view.threadId) {
        uiState = { threadId: view.threadId, groups: {}, scrollTop: 0, remindersOpen: false, detailsOpen: {} };
      } else if (uiState === oldState && typeof mount.querySelector === "function") {
        const oldScroll = mount.querySelector('[data-testid="live-task-list-scroll"]');
        if (oldScroll && (typeof oldScroll.getClientRects !== "function" || oldScroll.getClientRects().length > 0)) {
          const scrollTop = oldScroll.scrollTop || 0;
          mountBodyScrolls.set(mount, { threadId: view.threadId, scrollTop });
          if (!sharedWith(view, uiState)) uiState.scrollTop = scrollTop;
        }
        for (const group of TASK_GROUPS) {
          const oldGroup = mount.querySelector(`[data-testid="live-task-group-${group.status}"]`);
          if (oldGroup) uiState.groups[group.status] = Boolean(oldGroup.open);
        }
      }
      mountStates.set(mount, uiState);
      const status = resolveViewStatus(view);
      const items = status === "ready" && Array.isArray(view.items) ? view.items : [];
      const counts = statusSummaryCounts(items);
      const focused = doc.activeElement;
      const focusWithin = focused && typeof mount.contains === "function" && mount.contains(focused);
      const focusRefresh = focusWithin && focused.getAttribute?.("data-testid") === "live-task-list-refresh";
      const focusSummary = focusWithin && focused.tagName?.toLowerCase() === "summary" &&
        focused.getAttribute?.("class") === "ctl-summary";
      const focusedGroup = focusWithin && focused.getAttribute?.("data-testid")?.match(/^live-task-group-summary-(in_progress|blocked|pending|completed|cancelled)$/)?.[1];
      const focusRemindersToggle = focusWithin && focused.getAttribute?.("data-testid") === "live-task-reminders-toggle";
      const focusErrorRetry = focusWithin && focused.getAttribute?.("data-testid") === "live-task-list-error-retry";
      const focusedControl = focusWithin && focused.getAttribute?.("data-testid")
        ?.match(/^(live-task-(?:detail-toggle-[a-zA-Z0-9_-]+|sort|tasks-toggle|count-[a-z_]+|group-by-(?:acpRole|acpAgent|status)))$/)?.[1];

      const container = doc.createElement("section");
      container.setAttribute("data-testid", "live-task-list");
      container.setAttribute("data-status", status);
      container.setAttribute("data-state", status);
      const summaryTone = status === "error"
        ? "danger"
        : counts.blocked > 0
          ? "warning"
          : counts.in_progress > 0
            ? "active"
            : status === "ready" && counts.completed > 0 && counts.pending === 0
              ? "success"
              : status === "loading"
                ? "info"
                : "neutral";
      container.setAttribute("data-summary-tone", summaryTone);
      const placement = view.placement === "workbench" ? "workbench" : (view.placement === "floating" ? "floating" : "inline");
      container.setAttribute("data-placement", placement);
      if (status === "loading") container.setAttribute("aria-busy", "true");

      if (placement === "workbench") {
        const docked = doc.createElement("div");
        docked.setAttribute("class", "ctl-docked");
        docked.setAttribute("data-testid", "live-task-workbench-strip");
        const dockedTitle = doc.createElement("span");
        dockedTitle.setAttribute("class", "ctl-docked-title");
        dockedTitle.appendChild(createIconNode(doc, "workbench", "12"));
        const dockedName = doc.createElement("span");
        setElementText(doc, dockedName, "Workbench");
        dockedTitle.appendChild(dockedName);
        const dockedNote = doc.createElement("span");
        dockedNote.setAttribute("class", "ctl-docked-note");
        setElementText(doc, dockedNote, "Docked · Full view");
        docked.appendChild(dockedTitle);
        docked.appendChild(dockedNote);
        container.appendChild(docked);
      }

      const headerLeft = doc.createElement("div");
      headerLeft.setAttribute("class", "ctl-header-left");
      if (view.collapsible) {
        const chevron = createIconNode(doc, "chevron");
        chevron.setAttribute("class", "ctl-chevron");
        headerLeft.appendChild(chevron);
      }
      headerLeft.appendChild(createIconNode(doc, "checklist"));
      const titleStack = doc.createElement("div");
      titleStack.setAttribute("class", "ctl-title-stack");
      const title = doc.createElement("span");
      title.setAttribute("class", "ctl-title");
      setElementText(doc, title, "Desktop task list");
      titleStack.appendChild(title);
      if (!view.collapsible) {
        const subtitle = doc.createElement("span");
        subtitle.setAttribute("class", "ctl-subtitle");
        setElementText(doc, subtitle, placement === "workbench"
          ? "Same shared state as the floating panel · changes stay in sync"
          : "Host-verified ledger · current chat");
        titleStack.appendChild(subtitle);
      }
      headerLeft.appendChild(titleStack);
      if (view.refreshing && status !== "loading") {
        headerLeft.appendChild(makePill(doc, "Syncing…", "info"));
      }

      const headerRight = doc.createElement("div");
      headerRight.setAttribute("class", "ctl-header-right");
      headerRight.appendChild(buildHeaderPill(status, counts));
      const refreshBtn = makeRefreshButton(doc, view);
      if (refreshBtn) headerRight.appendChild(refreshBtn);

      const body = reusableBody ?? doc.createElement("div");
      if (reusableBody === null) {
        body.setAttribute("class", "ctl-body");
        for (const child of buildBodyNodes(status, view, items, counts, uiState, mount, mountPrefix)) {
          body.appendChild(child);
        }
      }

      if (view.collapsible) {
        const existingDetails = typeof mount.querySelector === "function"
          ? mount.querySelector("details.ctl-details")
          : null;
        const desiredOpen = typeof view.open === "boolean"
          ? view.open
          : (existingDetails ? existingDetails.open : true);
        const details = doc.createElement("details");
        details.setAttribute("class", "ctl-details");
        details.open = desiredOpen;
        if (desiredOpen) details.setAttribute("open", "");
        if (typeof view.onToggle === "function" && typeof details.addEventListener === "function") {
          let lastOpen = desiredOpen;
          details.addEventListener("toggle", () => {
            const open = Boolean(details.open);
            // Setting the initial open property also queues a toggle event.
            // Only record a later user change, never an event from a removed card.
            if (details.isConnected === false || open === lastOpen) return;
            lastOpen = open;
            view.onToggle(open);
          });
        }

        const summary = doc.createElement("summary");
        summary.setAttribute("class", "ctl-summary");
        if (typeof summary.addEventListener === "function") {
          summary.addEventListener("click", event => event.stopPropagation());
          summary.addEventListener("keydown", event => {
            if (event.key === "Enter" || event.key === " ") event.stopPropagation();
          });
        }
        summary.appendChild(headerLeft);
        summary.appendChild(headerRight);
        details.appendChild(summary);
        details.appendChild(body);
        container.appendChild(details);
      } else {
        const header = doc.createElement("div");
        header.setAttribute("class", "ctl-header");
        header.appendChild(headerLeft);
        header.appendChild(headerRight);
        if (!view.remindersOnly) container.appendChild(header);
        container.appendChild(body);
      }

      setChildren(mount, [container]);
      if (typeof mount.querySelector === "function") {
        const newScroll = mount.querySelector('[data-testid="live-task-list-scroll"]');
        const savedBodyScroll = mountBodyScrolls.get(mount);
        if (newScroll) {
          newScroll.scrollTop = savedBodyScroll && savedBodyScroll.threadId === view.threadId
            ? savedBodyScroll.scrollTop : uiState.scrollTop || 0;
        }
      }
      if ((focusRefresh || focusSummary || focusedGroup || focusRemindersToggle || focusErrorRetry || focusedControl) &&
          typeof mount.querySelector === "function") {
        let nextFocus = focusedGroup
          ? mount.querySelector(`[data-testid="live-task-group-summary-${focusedGroup}"]`)
          : focusedControl
            ? mount.querySelector(`[data-testid="${focusedControl}"]`)
            : focusRemindersToggle
              ? mount.querySelector('[data-testid="live-task-reminders-toggle"]')
              : focusErrorRetry
                ? mount.querySelector('[data-testid="live-task-list-error-retry"]')
                : (focusRefresh ? mount.querySelector('[data-testid="live-task-list-refresh"]') : null);
        if (!nextFocus || nextFocus.disabled) nextFocus = mount.querySelector("summary.ctl-summary");
        if (nextFocus && typeof nextFocus.focus === "function") nextFocus.focus({ preventScroll: true });
      }
      // Post-reset refocus, after the fresh DOM is mounted: only on the first
      // idle, ready render after a confirmed reset, and only when focus was
      // lost to the repaints (body/detached). A live focus elsewhere (the
      // user moved on) is preserved, never stolen. Deferred to here because
      // focusing while buildBodyNodes is still detached is ignored by
      // Chromium. Add (not Reset, which is disabled after an empty reset) is
      // the stable landing control.
      if (resetRefocusPending && typeof mount.querySelector === "function" &&
          view.reminders && view.reminders.status === "ready" && !view.reminders.busy && !view.refreshing) {
        resetRefocusPending = false;
        const active = doc.activeElement ?? null;
        let focusLost = !active || active === doc.body || active.tagName === "BODY" ||
          (typeof active.isConnected === "boolean" && active.isConnected === false);
        if (!focusLost && active && typeof active.isConnected !== "boolean") {
          let cursor = active;
          let reached = false;
          while (cursor) {
            if (cursor === mount) { reached = true; break; }
            cursor = cursor.parent ?? cursor.parentNode ?? null;
          }
          focusLost = !reached;
        }
        if (focusLost) {
          const add = mount.querySelector('[data-testid="live-task-reminder-add"]');
          if (add && !add.disabled && typeof add.focus === "function") add.focus({ preventScroll: true });
        }
      }
      return {
        ok: status !== "error",
        status,
        rows: items.length,
        revision: Number.isSafeInteger(view.revision) ? view.revision : 0,
        complete: status === "ready"
          ? (view.complete !== false && (view.nextOffset === null || view.nextOffset === undefined))
          : true,
        nextOffset: view.nextOffset ?? null,
        element: container,
        body,
      };
    }

    renderTaskList.renderTaskList = renderTaskList;
    renderTaskList.mountTaskListView = renderTaskList;
    renderTaskList.VALID_STATUSES = VALID_STATUSES;
    renderTaskList.STATUS_META = STATUS_META;
    renderTaskList.TASK_LIST_CSS = TASK_LIST_CSS;
    return renderTaskList;
  }

  const _viewDefaults = taskListViewFactory();
  const VALID_STATUSES = _viewDefaults.VALID_STATUSES;
  const STATUS_SET = new Set(VALID_STATUSES);
  const STATUS_META = _viewDefaults.STATUS_META;
  const TASK_LIST_CSS = _viewDefaults.TASK_LIST_CSS;

  // Normalized rows never carry the linked session id. It stays in this map so
  // the controller can look up the session's model without publishing the id.
  const linkedSessions = new WeakMap();

  const ACP_AGENT_ALIASES = new Map([
    ["claude", "claude-code"], ["codex", "codex-acp"], ["grok", "grok-build"], ["open-code", "opencode"],
  ]);
  function canonicalAcpAgent(kind) { return ACP_AGENT_ALIASES.get(kind) ?? kind; }

  function sessionSetting(value) {
    return typeof value === "string" && value.trim() && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value)
      ? value.trim() : null;
  }
  function settingName(value) {
    if (value === "xhigh") return "XHigh";
    return /^[a-z]+$/.test(value) ? value[0].toUpperCase() + value.slice(1) : value;
  }
  // Confirmed (observed) settings win. A saved request is marked as saved.
  function sessionRuntimeText(session) {
    const confirmed = sessionSetting(session.observedModelId);
    const model = confirmed ?? sessionSetting(session.modelId);
    if (!model) return null;
    const observedEffort = sessionSetting(session.currentEffortId) ??
      (confirmed ? sessionSetting(session.observedEffortId) : null);
    const effort = observedEffort ?? sessionSetting(session.effortId);
    if (!effort) return settingName(model);
    return `${settingName(model)} / ${settingName(effort)}${observedEffort ? "" : " (saved)"}`;
  }
  // The saved-record read: scoped to one chat, with no provider contact and no
  // session reconciliation. Absent when the ACP feature is not installed.
  function listSavedAcpSessions(threadId) {
    const bridge = globalThis.__codexLinuxAcpTaskUiBridge;
    return bridge && typeof bridge.list === "function"
      ? bridge.list({ conversationId: threadId, storedFallback: true, freshStored: true })
      : null;
  }

  function normalizeTaskListSnapshot(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    if (!Array.isArray(payload.items)) {
      return null;
    }
    const items = [];
    for (const raw of payload.items) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      if (typeof raw.id !== "string" || raw.id.length === 0 || typeof raw.text !== "string") {
        return null;
      }
      if (!STATUS_SET.has(raw.status)) {
        return null;
      }
      const item = { id: raw.id, text: raw.text, status: raw.status };
      const reason = raw.statusReason;
      if (typeof reason === "string" && reason.trim() && reason.length <= 280 && !/[\x00-\x1f\x7f]/.test(reason)) {
        item.statusReason = reason.trim();
      }
      if (typeof raw.acpChildId === "string" && /^ct_[a-f0-9]{32}$/.test(raw.acpChildId)) {
        item.hasLinkedSession = true;
        linkedSessions.set(item, raw.acpChildId);
      }
      for (const field of ["acpRole", "acpAgent"]) {
        const value = raw[field];
        if (typeof value === "string" && value.trim() && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value)) {
          item[field] = value.trim();
        }
      }
      for (const field of ["createdAt", "updatedAt", "completedAt"]) {
        const value = raw[field];
        if (typeof value === "string" &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
            Number.isFinite(Date.parse(value))) item[field] = value;
      }
      if (raw.owner !== undefined) {
        if (typeof raw.owner !== "string" || !raw.owner.trim() || raw.owner.length > 120 || /[\r\n\0]/.test(raw.owner)) return null;
        item.owner = raw.owner;
      }
      if (raw.workLocation !== undefined) {
        if (!["unknown", "isolated-worktree", "main-checkout", "committed"].includes(raw.workLocation)) return null;
        item.workLocation = raw.workLocation;
      }
      if (raw.commit !== undefined) {
        if (typeof raw.commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(raw.commit)) return null;
        item.commit = raw.commit;
      }
      if ((item.workLocation === "committed") !== (item.commit !== undefined)) return null;
      if (raw.completionOrigin !== undefined) {
        if (!["unknown", "end-to-end", "after-handoff"].includes(raw.completionOrigin)) return null;
        item.completionOrigin = raw.completionOrigin;
      }
      if (raw.handoffs !== undefined) {
        if (!Array.isArray(raw.handoffs) || raw.handoffs.length > 16 || raw.handoffs.some(h => !h ||
            typeof h.from !== "string" || !h.from.trim() || h.from.length > 120 || /[\r\n\0]/.test(h.from) ||
            typeof h.to !== "string" || !h.to.trim() || h.to.length > 120 || /[\r\n\0]/.test(h.to) ||
            !["takeover", "reassigned"].includes(h.kind))) return null;
        item.handoffs = raw.handoffs.map(h => ({ from: h.from, to: h.to, kind: h.kind }));
      }
      items.push(item);
    }
    const revision = Number.isSafeInteger(payload.revision) && payload.revision >= 0 ? payload.revision : 0;
    const generation = typeof payload.generation === "string" && payload.generation.length > 0 ? payload.generation : null;
    const nextOffset = payload.nextOffset === null || payload.nextOffset === undefined
      ? null
      : (Number.isSafeInteger(payload.nextOffset) && payload.nextOffset >= 0 ? payload.nextOffset : null);
    const complete = typeof payload.complete === "boolean"
      ? payload.complete
      : nextOffset === null;
    return {
      generation,
      revision,
      complete,
      nextOffset,
      items,
      freshness: typeof payload.freshness === "string" ? payload.freshness : "snapshot",
    };
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
    let size = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      size += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdbff ? 4 : 3;
    }
    return size;
  }

  function normalizeRemindersSnapshot(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    function rows(input, archived) {
      const maximum = archived ? 256 : 64;
      if (!Array.isArray(input) || input.length > maximum) return null;
      const items = [];
      for (const raw of input) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        if (typeof raw.id !== "string" || raw.id.length === 0 || raw.id.length > 64) return null;
        if (typeof raw.text !== "string" || !raw.text.trim() || utf8Bytes(raw.text) > 512 ||
            raw.text.includes("\0")) return null;
        if (raw.source !== "owner" && raw.source !== "main") return null;
        if (raw.pinned !== undefined && (raw.pinned !== true || archived)) return null;
        if (archived && (typeof raw.archivedAt !== "string" ||
            !Number.isFinite(Date.parse(raw.archivedAt)))) return null;
        const priority = raw.priority === "default" ? "default" : "owner";
        items.push({ id: raw.id, text: raw.text, source: raw.source, priority,
          ...(raw.pinned === true ? { pinned: true } : {}),
          ...(archived ? { archivedAt: raw.archivedAt } : {}) });
      }
      const contentBytes = utf8Bytes(JSON.stringify(items.map(({ priority, ...item }) => item)));
      return contentBytes <= (archived ? 192 : 48) * 1024 ? items : null;
    }
    const items = rows(payload.items, false);
    const archivedItems = rows(payload.archivedItems ?? [], true);
    if (!items || !archivedItems) return null;
    const revision = Number.isSafeInteger(payload.revision) && payload.revision >= 0 ? payload.revision : 0;
    const generation = typeof payload.generation === "string" && payload.generation.length > 0 ? payload.generation : null;
    return { generation, revision, items, ...(archivedItems.length ? { archivedItems } : {}) };
  }

  function parseHostTaskListError(input) {
    if (input && typeof input === "object" && !Array.isArray(input) && input.ok === false) {
      return {
        code: typeof input.code === "string" && input.code ? input.code : "host_error",
        error: typeof input.error === "string" && input.error ? input.error : "Task list request failed",
      };
    }
    if (input instanceof Error || (input && typeof input.message === "string")) {
      const message = String(input.message || "");
      try {
        const parsed = JSON.parse(message);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return {
            code: typeof parsed.code === "string" && parsed.code
              ? parsed.code
              : (typeof input.errorCode === "string" && input.errorCode ? input.errorCode : "host_error"),
            error: typeof parsed.error === "string" && parsed.error
              ? parsed.error
              : (message || "Task list request failed"),
          };
        }
      } catch {
        // Non-JSON transport or DOM exception; keep the plain message safely.
      }
      return {
        code: typeof input.code === "string" && input.code
          ? input.code
          : (typeof input.errorCode === "string" && input.errorCode ? input.errorCode : "request_failed"),
        error: message || "Task list request failed",
      };
    }
    if (typeof input === "string" && input.length > 0) {
      return { code: "request_failed", error: input };
    }
    return { code: "request_failed", error: "Task list request failed" };
  }

  function isRelevantTaskListNotification(notification, activeThreadId) {
    if (!notification || typeof notification !== "object") return { relevant: false };
    const method = notification.method;
    const params = notification.params && typeof notification.params === "object" ? notification.params : {};
    if (method === "account/updated" || method === "account/login/completed") {
      return { relevant: true, clearBeforeLoad: true, immediate: true };
    }
    if (!activeThreadId || params.threadId !== activeThreadId) {
      return { relevant: false };
    }
    if (method === "turn/started" || method === "turn/completed" ||
        method === "thread/archived" || method === "thread/deleted") {
      return { relevant: true, clearBeforeLoad: false, immediate: method === "turn/completed" };
    }
    if (method === "item/started" || method === "item/completed") {
      const item = params.item && typeof params.item === "object" ? params.item : null;
      const tool = item?.tool ?? item?.invocation?.tool;
      if (tool === "desktop_task_list_update" || tool === "desktop_task_list_read" ||
          tool === "desktop_reminders_update" || tool === "desktop_reminders_read") {
        return { relevant: true, clearBeforeLoad: false, immediate: method === "item/completed" };
      }
    }
    return { relevant: false };
  }

  function createLiveTaskListController(options = {}) {
    perf.controllers += 1;
    const fetchPage = options.fetchPage;
    const fetchReminders = options.fetchReminders;
    const mutateRemindersHost = options.mutateReminders;
    let reminderOpSeq = 0;
    let mutationEpoch = 0;
    let suspended = false;
    let remindersMutationInFlight = new Map();
    function hasInFlightMutation(threadId) { return remindersMutationInFlight.has(threadId); }
    function clearMutationSlot(threadId, token) {
      if (remindersMutationInFlight.get(threadId) === token) remindersMutationInFlight.delete(threadId);
    }
    const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : () => {};
    const subscribeNotifications = typeof options.subscribeNotifications === "function"
      ? options.subscribeNotifications
      : null;
    const maxItems = Number.isSafeInteger(options.maxItems) && options.maxItems >= 1 && options.maxItems <= MAX_ITEMS_PER_CHAT
      ? options.maxItems
      : MAX_ITEMS_PER_CHAT;
    const maxPages = Number.isSafeInteger(options.maxPages) && options.maxPages >= 1
      ? options.maxPages
      : MAX_AUTO_PAGES;
    const scheduleTimer = typeof options.setTimeout === "function" ? options.setTimeout : setTimeout;
    const cancelTimer = typeof options.clearTimeout === "function" ? options.clearTimeout : clearTimeout;
    const AbortCtor = typeof options.AbortController === "function"
      ? options.AbortController
      : (typeof AbortController === "function" ? AbortController : null);

    let activeThreadId = typeof options.threadId === "string" && options.threadId.trim().length > 0
      ? options.threadId
      : null;
    let disposed = false;
    let requestSeq = 0;
    let activeAbort = null;
    let debounceHandle = null;
    let unsubscribe = null;

    function remindersIdle() {
      return { status: "idle", generation: null, revision: 0, items: [], error: null, code: null, busy: false };
    }
    function remindersLoading() {
      return { status: "loading", generation: null, revision: 0, items: [], error: null, code: null, busy: false };
    }
    function remindersError(code, error) {
      return { status: "error", generation: null, revision: 0, items: [], error, code, busy: false };
    }

    let state = {
      status: activeThreadId ? "loading" : "error",
      threadId: activeThreadId,
      items: [],
      generation: null,
      revision: 0,
      complete: true,
      nextOffset: null,
      refreshing: false,
      code: activeThreadId ? null : "unsupported_origin",
      error: activeThreadId ? null : "Current chat identity is unavailable for the host task list.",
      reminders: remindersIdle(),
    };

    function emit(next) {
      state = Object.freeze({ ...next });
      if (!disposed) onStateChange(state);
    }

    // Model and effort for linked rows. One saved-session read covers every row
    // of the chat; the last answer is reapplied so refreshes do not flicker.
    const listAcpSessions = typeof options.listAcpSessions === "function"
      ? options.listAcpSessions : listSavedAcpSessions;
    const acpDocument = typeof document !== "undefined" ? document : null;
    let acpSessions = { threadId: null, byChild: new Map() };
    let acpLookup = null;
    let acpRefreshTimer = null;
    let acpViewActive = false;

    function withAcpRuntime(items, threadId) {
      return items.map(item => {
        const childId = linkedSessions.get(item);
        if (!childId || !item.acpAgent) return item;
        const session = acpSessions.threadId === threadId ? acpSessions.byChild.get(childId) : undefined;
        // A row reassigned to another provider must not borrow the old model.
        const runtime = session && session.agent === canonicalAcpAgent(item.acpAgent) ? session.text : undefined;
        if (runtime === item.acpRuntime) return item;
        const next = { ...item };
        if (runtime === undefined) delete next.acpRuntime;
        else next.acpRuntime = runtime;
        linkedSessions.set(next, childId);
        return next;
      });
    }

    function cancelAcpRefreshTimer() {
      if (acpRefreshTimer === null) return;
      cancelTimer(acpRefreshTimer);
      acpRefreshTimer = null;
    }

    function canReadAcpRuntime() {
      return !disposed && !suspended && !acpDocument?.hidden && activeThreadId &&
        state.items?.some(item => item.acpAgent && linkedSessions.has(item));
    }

    function onAcpVisibilityChange() {
      if (acpDocument.hidden) cancelAcpRefreshTimer();
      else void refreshAcpRuntime();
    }

    async function refreshAcpRuntime() {
      cancelAcpRefreshTimer();
      if (!canReadAcpRuntime()) return;
      if (acpLookup) { acpLookup.again = true; return; }
      const threadId = activeThreadId;
      const lookup = { again: false };
      acpLookup = lookup;
      let bridgePresent = true;
      try {
        const result = await listAcpSessions(threadId);
        bridgePresent = result != null;
        if (acpLookup !== lookup || !canReadAcpRuntime() || !Array.isArray(result?.children)) return;
        const byChild = new Map();
        for (const child of result.children) {
          const text = child && typeof child.childId === "string" ? sessionRuntimeText(child) : null;
          if (text) byChild.set(child.childId, { agent: canonicalAcpAgent(child.agentKind), text });
        }
        acpSessions = { threadId, byChild };
        const items = withAcpRuntime(state.items, threadId);
        if (items.some((item, index) => item !== state.items[index])) emit({ ...state, items });
      } catch {
        // These details are optional: rows keep the provider alone.
      } finally {
        if (acpLookup === lookup) {
          acpLookup = null;
          if (lookup.again) void refreshAcpRuntime();
          else if (acpViewActive && acpDocument && bridgePresent && canReadAcpRuntime()) {
            // The saved activity bridge has no direct child-settlement notification.
            acpRefreshTimer = scheduleTimer(refreshAcpRuntime, 15_000);
          }
        }
      }
    }

    function cancelPendingTimer() {
      if (debounceHandle != null) {
        cancelTimer(debounceHandle);
        debounceHandle = null;
      }
    }

    async function fetchRemindersList(targetThreadId, signal) {
      if (typeof fetchReminders !== "function") {
        return remindersError("request_unavailable", "Reminders bridge is unavailable.");
      }
      try {
        const raw = await fetchReminders({ threadId: targetThreadId, offset: 0, limit: MAX_REMINDERS, signal });
        if (raw && typeof raw === "object" && raw.ok === false) {
          const parsed = parseHostTaskListError(raw);
          return remindersError(parsed.code, parsed.error);
        }
        const payload = raw && typeof raw === "object" && raw.ok === true && "json" in raw ? raw.json : raw;
        const normalized = normalizeRemindersSnapshot(payload);
        if (!normalized) return remindersError("invalid_response", "Host returned invalid reminders.");
        return { status: "ready", generation: normalized.generation, revision: normalized.revision,
          items: normalized.items, archivedItems: normalized.archivedItems, error: null, code: null, busy: false };
      } catch (error) {
        const parsed = parseHostTaskListError(error);
        return remindersError(parsed.code, parsed.error);
      }
    }

    async function mutateReminders(operations) {
      if (disposed || !activeThreadId) return false;
      if (!state.reminders || state.reminders.status !== "ready" || state.threadId !== activeThreadId) return false;
      if (hasInFlightMutation(activeThreadId) || (state.reminders && state.reminders.busy)) return false;
      if (typeof mutateRemindersHost !== "function") {
        emit({ ...state, reminders: { ...state.reminders,
          error: "Reminders editing is unavailable.", code: "request_unavailable", busy: false } });
        return false;
      }
      if (!Array.isArray(operations) || operations.length === 0) return false;
      const current = state.reminders;
      reminderOpSeq += 1;
      const myEpoch = mutationEpoch;
      const myThreadId = activeThreadId;
      const token = { threadId: myThreadId, epoch: myEpoch, operationId: `ui-${Date.now().toString(36)}-${reminderOpSeq.toString(36)}`, superseded: false };
      const input = { expectedGeneration: current.generation,
        expectedRevision: current.revision,
        operationId: token.operationId, operations };
      remindersMutationInFlight.set(myThreadId, token);
      emit({ ...state, reminders: { ...current, busy: true, error: null, code: null } });
      const isFencedFromNewChat = () => disposed || myThreadId !== activeThreadId;
      const isFencedFromEpoch = () => disposed || myEpoch !== mutationEpoch || myThreadId !== activeThreadId;
      const canReconcileLateCommit = () => !disposed && !suspended && myThreadId === activeThreadId && myEpoch !== mutationEpoch;
      const isSuspendedCommit = () => suspended && !disposed && myThreadId === activeThreadId;
      try {
        const raw = await mutateRemindersHost({ threadId: myThreadId, input });
        if (raw && typeof raw === "object" && raw.ok === false) {
          throw Object.assign(Error(raw.error ?? "Reminders update failed."), { code: raw.code ?? "request_unavailable" });
        }
        const payload = raw && typeof raw === "object" && raw.ok === true && "json" in raw ? raw.json : raw;
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw Error("Host returned an invalid reminders update.");

        if (isFencedFromNewChat()) {
          return false;
        }
        if (isSuspendedCommit()) {
          // Parked suspension: do not perform background I/O while stopped.
          // Clear the per-thread slot and settle busy so the next resume()
          // owns the fresh read without cached error pollution.
          clearMutationSlot(myThreadId, token);
          if (!disposed && state.reminders && state.reminders.busy && !hasInFlightMutation(activeThreadId)) {
            emit({ ...state, reminders: { ...state.reminders, busy: false } });
          }
          return true;
        }
        if (canReconcileLateCommit()) {
          // Owner UI writes commit after `stop()` bumped mutationEpoch and
          // `resume()` may have already read revision R before R+1 committed.
          // Reconcile the remounted same-chat view with a non-clearing refresh
          // that carries the settling token so only this winning post-write
          // refresh clears busy (or a refresh after the token clears).
          await refresh({ clearBeforeLoad: false, settlingToken: token });
          if (isFencedFromNewChat()) return false;
          if (isSuspendedCommit()) {
            clearMutationSlot(myThreadId, token);
            if (!disposed && state.reminders && state.reminders.busy && !hasInFlightMutation(activeThreadId)) {
              emit({ ...state, reminders: { ...state.reminders, busy: false } });
            }
            return true;
          }
          clearMutationSlot(myThreadId, token);
          if (!disposed && !hasInFlightMutation(activeThreadId) && state.reminders && state.reminders.busy) {
            emit({ ...state, reminders: { ...state.reminders, busy: false } });
          }
          return true;
        }
        if (isFencedFromEpoch() && !canReconcileLateCommit() && !isSuspendedCommit()) return false;
        await refresh({ clearBeforeLoad: false, settlingToken: token });
        if (isFencedFromNewChat()) return false;
        if (isSuspendedCommit()) {
          clearMutationSlot(myThreadId, token);
          if (!disposed && state.reminders && state.reminders.busy && !hasInFlightMutation(activeThreadId)) {
            emit({ ...state, reminders: { ...state.reminders, busy: false } });
          }
          return true;
        }
        if (isFencedFromEpoch()) return false;
        clearMutationSlot(myThreadId, token);
        // Always settle busy when fetch fails: post-write refresh may have
        // hit its catch (fetchPage rejection) or missing-fetchPage path and
        // left busy true. The settling refresh already cleared busy on
        // success; this guarded fallback clears it on failure paths without
        // clobbering a newer write for the same thread or unlocking stale.
        if (!disposed && !hasInFlightMutation(activeThreadId) && state.reminders && state.reminders.busy) {
          emit({ ...state, reminders: { ...state.reminders, busy: false } });
        }
        return true;
      } catch (error) {
        if (isFencedFromNewChat()) {
          return false;
        }
        if (isSuspendedCommit()) {
          clearMutationSlot(myThreadId, token);
          if (!disposed && state.reminders && state.reminders.busy && !hasInFlightMutation(activeThreadId)) {
            emit({ ...state, reminders: { ...state.reminders, busy: false } });
          }
          return false;
        }
        if (canReconcileLateCommit()) {
          await refresh({ clearBeforeLoad: false, settlingToken: token });
          if (isFencedFromNewChat()) return false;
          if (isSuspendedCommit()) {
            clearMutationSlot(myThreadId, token);
            if (!disposed && state.reminders && state.reminders.busy && !hasInFlightMutation(activeThreadId)) {
              emit({ ...state, reminders: { ...state.reminders, busy: false } });
            }
            return false;
          }
          clearMutationSlot(myThreadId, token);
          if (!disposed && !hasInFlightMutation(activeThreadId) && state.reminders && state.reminders.busy) {
            emit({ ...state, reminders: { ...state.reminders, busy: false } });
          }
          return false;
        }
        if (isFencedFromEpoch()) return false;
        const parsed = parseHostTaskListError(error);
        if (parsed.code === "revision_conflict") {
          await refresh({ clearBeforeLoad: false, settlingToken: token });
          if (isFencedFromNewChat() || isFencedFromEpoch()) {
            clearMutationSlot(myThreadId, token);
            return false;
          }
          if (isSuspendedCommit()) {
            clearMutationSlot(myThreadId, token);
            if (!disposed && state.reminders && state.reminders.busy && !hasInFlightMutation(activeThreadId)) {
              emit({ ...state, reminders: { ...state.reminders, busy: false } });
            }
            return false;
          }
          clearMutationSlot(myThreadId, token);
          if (!disposed && !hasInFlightMutation(activeThreadId)) {
            emit({ ...state, reminders: { ...state.reminders,
              busy: false, error: "Reminders changed — showing the current list.", code: parsed.code } });
          } else if (!disposed && state.reminders && state.reminders.busy && token.superseded === true) {
            // Superseded post-write refresh must not unlock stale snapshot nor
            // clobber a newer write's busy/banner; leave busy to the winning refresh.
            clearMutationSlot(myThreadId, token);
            return false;
          }
        } else if (parsed.code === "invalid_operations") {
          clearMutationSlot(myThreadId, token);
          // The store counts UTF-8 bytes while the input's maxlength counts
          // characters; surface a usable message instead of the bare code.
          if (!disposed && !hasInFlightMutation(activeThreadId)) {
            emit({ ...state, reminders: { ...state.reminders, busy: false,
              error: "Reminder text must be at most 512 UTF-8 bytes.", code: parsed.code } });
          }
        } else {
          clearMutationSlot(myThreadId, token);
          if (!disposed && !hasInFlightMutation(activeThreadId)) {
            emit({ ...state, reminders: { ...state.reminders, busy: false, error: parsed.error, code: parsed.code } });
          } else if (!disposed && token.superseded === true) {
            // Do not clear busy on stale; winning refresh owns it.
          }
        }
        // Ensure slot cleared for all error paths not already cleared
        if (remindersMutationInFlight.get(myThreadId) === token) clearMutationSlot(myThreadId, token);
        return false;
      } finally {
        clearMutationSlot(myThreadId, token);
        if (!disposed && myThreadId === activeThreadId && !hasInFlightMutation(activeThreadId) && state.reminders && state.reminders.busy) {
          emit({ ...state, reminders: { ...state.reminders, busy: false } });
        }
      }
    }

    async function fetchAllPages(targetThreadId, seq, signal) {
      let attempt = 0;
      while (attempt < 2) {
        attempt += 1;
        let offset = 0;
        let pageCount = 0;
        let generation = null;
        let revision = 0;
        let complete = true;
        let nextOffset = null;
        let snapshotChanged = false;
        const collected = [];

        while (pageCount < maxPages && collected.length < maxItems) {
          pageCount += 1;
          const remaining = maxItems - collected.length;
          const limit = Math.max(1, Math.min(remaining, MAX_PAGE_ITEMS));
          perf.fetches += 1;
          const raw = await fetchPage({ threadId: targetThreadId, offset, limit, signal });
          if (disposed || seq !== requestSeq || targetThreadId !== activeThreadId) {
            return { stale: true };
          }
          if (raw && typeof raw === "object" && raw.ok === false) {
            return { error: parseHostTaskListError(raw) };
          }
          const payload = raw && typeof raw === "object" && raw.ok === true && "json" in raw ? raw.json : raw;
          const normalized = normalizeTaskListSnapshot(payload);
          if (!normalized) {
            return { error: { code: "invalid_response", error: "Host returned an invalid task-list snapshot." } };
          }
          if (pageCount === 1) {
            generation = normalized.generation;
            revision = normalized.revision;
          } else if (normalized.generation !== generation || normalized.revision !== revision) {
            snapshotChanged = true;
            break;
          }
          perf.rowsFetched += Math.min(normalized.items.length, remaining);
          collected.push(...normalized.items.slice(0, remaining));
          nextOffset = normalized.nextOffset;
          // The host marks only a single-page response complete; after a
          // consistent traversal from offset zero, the final null cursor
          // also proves that every page was read.
          complete = nextOffset === null;
          if (nextOffset === null || nextOffset <= offset) break;
          offset = nextOffset;
        }

        if (snapshotChanged) {
          if (attempt === 1) continue;
          break;
        }
        return { snapshot: { generation, revision, complete, nextOffset, items: collected } };
      }
      return {
        error: {
          code: "snapshot_inconsistent",
          error: "Host task list updated repeatedly while paging; click Retry to reload.",
        },
      };
    }

    async function refresh(refreshOptions = {}) {
      if (disposed) return state;
      perf.refreshes += 1;
      cancelPendingTimer();
      requestSeq += 1;
      const seq = requestSeq;
      if (activeAbort) {
        try { activeAbort.abort(); } catch {}
        activeAbort = null;
      }

      const targetThreadId = activeThreadId;
      if (!targetThreadId || targetThreadId.length > 256) {
        emit({
          status: "error",
          threadId: targetThreadId,
          items: [],
          generation: null,
          revision: 0,
          complete: true,
          nextOffset: null,
          refreshing: false,
          code: "unsupported_origin",
          error: "Current chat identity is unavailable for the host task list.",
          reminders: remindersIdle(),
        });
        return state;
      }
      if (typeof fetchPage !== "function") {
        const threadChanged = state.threadId !== targetThreadId;
        const settlingToken = refreshOptions.settlingToken;
        let baseReminders = threadChanged ? remindersIdle() : state.reminders;
        if (settlingToken && remindersMutationInFlight.get(targetThreadId) === settlingToken) {
          baseReminders = { ...baseReminders, busy: false };
        } else if (hasInFlightMutation(targetThreadId)) {
          baseReminders = { ...baseReminders, busy: true };
        } else if (settlingToken && settlingToken.superseded !== true) {
          // Settling refresh that lost race: do not clear stale; preserve if still in flight
          if (hasInFlightMutation(targetThreadId)) baseReminders = { ...baseReminders, busy: true };
        }
        emit({
          status: "error",
          threadId: targetThreadId,
          items: [],
          generation: null,
          revision: 0,
          complete: true,
          nextOffset: null,
          refreshing: false,
          code: "request_unavailable",
          error: "Desktop host task-list bridge is unavailable.",
          reminders: baseReminders,
        });
        if (settlingToken && settlingToken.threadId === targetThreadId) {
          if (seq !== requestSeq) settlingToken.superseded = true;
        }
        return state;
      }

      const threadChanged = state.threadId !== targetThreadId;
      // A same-chat task-list retry must not reset a usable reminders section
      // to loading: the reminder read is independent, and doing so flipped Add
      // back to disabled between the retry paint and the fresh read. Only an
      // explicit clear (account/mount request) or a real chat change may drop
      // the previous reminders snapshot.
      const clearReminders = refreshOptions.clearBeforeLoad === true || threadChanged;
      const clearBeforeLoad = clearReminders || state.status === "error";
      if (clearBeforeLoad || state.status === "loading") {
        const busyDuringWrite = hasInFlightMutation(targetThreadId);
        const nextReminders = clearReminders
          ? (busyDuringWrite ? { ...remindersLoading(), busy: true } : remindersLoading())
          : state.reminders;
        emit({
          status: "loading",
          threadId: targetThreadId,
          items: [],
          generation: null,
          revision: 0,
          complete: true,
          nextOffset: null,
          refreshing: true,
          code: null,
          error: null,
          reminders: nextReminders,
        });
      } else {
        emit({ ...state, refreshing: true });
      }

      const controller = AbortCtor ? new AbortCtor() : null;
      activeAbort = controller;
      const settlingToken = refreshOptions.settlingToken;
      const markSuperseded = () => {
        if (settlingToken && settlingToken.threadId === targetThreadId && seq !== requestSeq) {
          settlingToken.superseded = true;
        }
      };
      const isWinningSettling = () => settlingToken && remindersMutationInFlight.get(targetThreadId) === settlingToken && seq === requestSeq && targetThreadId === activeThreadId && !disposed;
      try {
        const outcome = await fetchAllPages(targetThreadId, seq, controller ? controller.signal : undefined);
        if (disposed || seq !== requestSeq || targetThreadId !== activeThreadId || outcome.stale) {
          markSuperseded();
          return state;
        }
        if (outcome.error) {
          let reminders = await fetchRemindersList(targetThreadId, controller ? controller.signal : undefined);
          if (disposed || seq !== requestSeq || targetThreadId !== activeThreadId) { markSuperseded(); return state; }
          if (isWinningSettling()) {
            reminders = { ...reminders, busy: false };
          } else if (hasInFlightMutation(targetThreadId)) {
            reminders = { ...reminders, busy: true };
          } else {
            reminders = { ...reminders, busy: false };
          }
          if (seq !== requestSeq && settlingToken && settlingToken.threadId === targetThreadId) settlingToken.superseded = true;
          emit({
            status: "error",
            threadId: targetThreadId,
            items: [],
            generation: null,
            revision: 0,
            complete: true,
            nextOffset: null,
            refreshing: false,
            code: outcome.error.code,
            error: outcome.error.error,
            reminders,
          });
          return state;
        }
        const snap = outcome.snapshot;
        let reminders = await fetchRemindersList(targetThreadId, controller ? controller.signal : undefined);
        if (disposed || seq !== requestSeq || targetThreadId !== activeThreadId) { markSuperseded(); return state; }
        if (isWinningSettling()) {
          reminders = { ...reminders, busy: false };
        } else if (hasInFlightMutation(targetThreadId)) {
          reminders = { ...reminders, busy: true };
        } else {
          reminders = { ...reminders, busy: false };
        }
        if (seq !== requestSeq && settlingToken && settlingToken.threadId === targetThreadId) settlingToken.superseded = true;
        emit({
          status: snap.items.length > 0 ? "ready" : "empty",
          threadId: targetThreadId,
          items: withAcpRuntime(snap.items, targetThreadId),
          generation: snap.generation,
          revision: snap.revision,
          complete: snap.complete,
          nextOffset: snap.nextOffset,
          refreshing: false,
          code: null,
          error: null,
          reminders,
        });
        void refreshAcpRuntime();
        return state;
      } catch (error) {
        if (disposed || seq !== requestSeq || targetThreadId !== activeThreadId) {
          markSuperseded();
          return state;
        }
        const parsed = parseHostTaskListError(error);
        let nextReminders = state.reminders;
        if (isWinningSettling()) {
          nextReminders = { ...nextReminders, busy: false };
        } else if (hasInFlightMutation(targetThreadId)) {
          nextReminders = { ...nextReminders, busy: true };
        } else {
          nextReminders = { ...nextReminders, busy: false };
        }
        if (seq !== requestSeq && settlingToken && settlingToken.threadId === targetThreadId) settlingToken.superseded = true;
        emit({
          status: "error",
          threadId: targetThreadId,
          items: [],
          generation: null,
          revision: 0,
          complete: true,
          nextOffset: null,
          refreshing: false,
          code: parsed.code,
          error: parsed.error,
          reminders: nextReminders,
        });
        return state;
      } finally {
        if (activeAbort === controller) activeAbort = null;
      }
    }

    function scheduleRefresh(refreshOptions = {}) {
      if (disposed) return;
      if (refreshOptions.clearBeforeLoad) {
        refresh(refreshOptions);
        return;
      }
      if (refreshOptions.immediate) {
        refresh(refreshOptions);
        return;
      }
      if (debounceHandle != null) return;
      debounceHandle = scheduleTimer(() => {
        debounceHandle = null;
        refresh(refreshOptions);
      }, 60);
    }

    function setThreadId(nextThreadId) {
      const normalized = typeof nextThreadId === "string" && nextThreadId.trim().length > 0
        ? nextThreadId
        : null;
      if (normalized === activeThreadId) return;
      mutationEpoch += 1;
      cancelAcpRefreshTimer();
      acpLookup = null;
      acpSessions = { threadId: null, byChild: new Map() };
      activeThreadId = normalized;
      refresh({ clearBeforeLoad: true });
    }

    function handleNotification(notification) {
      const decision = isRelevantTaskListNotification(notification, activeThreadId);
      if (!decision.relevant) return;
      scheduleRefresh(decision);
    }

    function start() {
      if (disposed) return;
      suspended = false;
      acpViewActive = true;
      acpDocument?.addEventListener?.("visibilitychange", onAcpVisibilityChange);
      if (!unsubscribe && subscribeNotifications) {
        unsubscribe = subscribeNotifications(handleNotification);
      }
      refresh({ clearBeforeLoad: true });
    }

    function stop() {
      if (disposed) return;
      // Suspension fences the in-flight read. A released view must not have
      // an aborted reminders fetch publish a transient error into the cached
      // state, because the next remount would paint that error (Add disabled)
      // before its fresh read settles. Resume starts a new refresh.
      suspended = true;
      acpViewActive = false;
      acpDocument?.removeEventListener?.("visibilitychange", onAcpVisibilityChange);
      cancelAcpRefreshTimer();
      acpLookup = null;
      requestSeq += 1;
      mutationEpoch += 1;
      if (state.reminders && state.reminders.busy &&
          !hasInFlightMutation(activeThreadId)) {
        emit({ ...state, reminders: { ...state.reminders, busy: false } });
      }
      cancelPendingTimer();
      if (activeAbort) {
        try { activeAbort.abort(); } catch {}
        activeAbort = null;
      }
      if (typeof unsubscribe === "function") {
        try { unsubscribe(); } catch {}
        unsubscribe = null;
      }
    }

    function resume() {
      if (disposed) return;
      suspended = false;
      acpViewActive = true;
      acpDocument?.addEventListener?.("visibilitychange", onAcpVisibilityChange);
      if (!unsubscribe && subscribeNotifications) {
        unsubscribe = subscribeNotifications(handleNotification);
      }
      refresh({ clearBeforeLoad: false });
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      acpDocument?.removeEventListener?.("visibilitychange", onAcpVisibilityChange);
      cancelAcpRefreshTimer();
      acpLookup = null;
      requestSeq += 1;
      mutationEpoch += 1;
      cancelPendingTimer();
      if (activeAbort) {
        try { activeAbort.abort(); } catch {}
        activeAbort = null;
      }
      if (typeof unsubscribe === "function") {
        try { unsubscribe(); } catch {}
        unsubscribe = null;
      }
    }

    return Object.freeze({
      getState: () => state,
      start,
      stop,
      suspend: stop,
      resume,
      refresh,
      setThreadId,
      handleNotification,
      mutateReminders,
      dispose,
    });
  }

  return Object.freeze({
    VALID_STATUSES,
    TASK_VIEW_STATUSES: VALID_STATUSES,
    STATUS_META,
    TASK_LIST_CSS,
    normalizeTaskListSnapshot,
    normalizeRemindersSnapshot,
    parseHostTaskListError,
    isRelevantTaskListNotification,
    taskListViewFactory,
    createLiveTaskListController,
    liveTaskListPerf: () => perf,
    liveTaskListPerfSnapshot: () => ({ ...perf }),
  });
}

const exported = buildTaskListViewModule();

module.exports = {
  ...exported,
  buildTaskListViewModule,
};

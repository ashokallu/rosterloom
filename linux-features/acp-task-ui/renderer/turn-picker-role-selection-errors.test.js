"use strict";

// Stale ACP role-selection Send errors must revalidate immediately on
// selection changes across both "ACP selection error" and "ACP notices",
// keep unresolved role errors on partial correction, preserve unrelated errors,
// isolate chats, and ignore stale async results.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { acpTurnPickerFactory } = require("./turn-picker.js");

const REVISION = "a".repeat(64);
const APPROVAL_REV = "11111111-1111-4111-8111-111111111111";
const PROJECT_ROOT = "/proj";
const ROLES = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
const ROLE_LABELS = {
  investigator: "Investigator",
  planner: "Planner",
  architect: "Architect",
  workhorse: "Workhorse",
  critic: "Critic",
  "code-reviewer": "Code reviewer",
};

function findAll(root, predicate, out = []) {
  for (const child of root?.children || []) {
    if (predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}

const find = (root, predicate) => findAll(root, predicate)[0] ?? null;

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    get length() { return data.size; },
    key: (index) => Array.from(data.keys())[index] ?? null,
    getItem: (key) => data.has(key) ? data.get(key) : null,
    setItem: (key, value) => { data.set(String(key), String(value)); },
    removeItem: (key) => { data.delete(String(key)); },
  };
}

function createDom() {
  class Element {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.parentNode = null;
      this.parentElement = null;
      this.isConnected = false;
      this._text = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.style = { setProperty() {}, removeProperty() {} };
      this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    }
    set textContent(value) { this._text = String(value ?? ""); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    setAttribute(name, value) {
      const text = String(value);
      this.attributes.set(name, text);
      if (name === "open") this.open = true;
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "open") this.open = false;
    }
    appendChild(child) {
      if (child == null) return child;
      if (typeof child === "string") child = { textContent: child, children: [] };
      if (child.remove) child.remove();
      child.parentNode = this;
      child.parentElement = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      return child;
    }
    append(...children) { children.forEach((child) => this.appendChild(child)); }
    replaceChildren(...children) {
      for (const child of this.children) { child.isConnected = false; child.parentNode = null; }
      this._text = "";
      this.children = [];
      this.append(...children);
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index !== -1) this.children.splice(index, 1);
      child.isConnected = false;
      child.parentNode = null;
      return child;
    }
    insertBefore(newNode, reference) {
      if (newNode.remove) newNode.remove();
      newNode.parentNode = this;
      newNode.parentElement = this;
      newNode.isConnected = this.isConnected;
      const index = this.children.indexOf(reference);
      if (index === -1) this.children.push(newNode);
      else this.children.splice(index, 0, newNode);
      return newNode;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    }
    fire(type) {
      const event = {
        type,
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      for (const fn of this.listeners.get(type) || []) fn(event);
    }
    focus() { document.activeElement = this; }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    closest(selector) {
      let cur = this;
      while (cur) { if (matches(cur, selector)) return cur; cur = cur.parentNode; }
      return null;
    }
    querySelector(selector) { return find(this, (node) => matches(node, selector)); }
    querySelectorAll(selector) { return findAll(this, (node) => matches(node, selector)); }
  }

  function matches(node, selector) {
    if (!node || !node.getAttribute) return false;
    const attr = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (!attr) return false;
    const val = node.getAttribute(attr[1]);
    return attr[2] === undefined ? val !== null : val === attr[2];
  }

  const head = new Element("head");
  const body = new Element("body");
  body.isConnected = true;
  const document = {
    head,
    body,
    activeElement: null,
    listeners: new Map(),
    createElement: (tag) => new Element(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent() {},
    querySelector: (sel) => find(body, (node) => matches(node, sel)),
    querySelectorAll: (sel) => findAll(body, (node) => matches(node, sel)),
  };
  return { Element, document };
}

function claudeAgent() {
  return {
    kind: "claude-code",
    label: "Claude Code",
    eligible: true,
    status: "ready",
    catalogRevision: REVISION,
    runtimeRevision: REVISION,
    capabilities: {
      isolatedWorktree: true,
      nativeCurrentBranch: true,
      trustedFullHost: true,
    },
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    modelOptions: [{
      id: "claude-opus-5-6",
      label: "Opus 5.6",
      effortOptions: [{ id: "medium", label: "Medium" }],
    }],
  };
}

function makeTurnPolicy() {
  return {
    revision: REVISION,
    roles: Object.fromEntries(ROLES.map((role) => [role, { quorum: 1, width: 2, parallelAgents: 2 }])),
  };
}

function makeTrustedRoute() {
  return {
    routeId: "route-claude-trusted",
    agentKind: "claude-code",
    accessModes: ["trusted-full-host"],
    targetModes: ["read-only", "current-branch", "isolated-worktree"],
    selectable: true,
    runtimeDigest: REVISION,
    launchState: "ready",
    launchReason: "ready",
  };
}

function makeSavedDraft(taskId, {
  projectRoot = PROJECT_ROOT,
  rolesEnabled = ["architect", "critic"],
  selectedMembers = Object.fromEntries(ROLES.map((role) => [role, []])),
  configs = [[
    "claude-code",
    {
      choiceId: "choice-current",
      modelId: "claude-opus-5-6",
      effortId: "medium",
      accessMode: "trusted-full-host",
      targetMode: "current-branch",
      catalogRevision: REVISION,
      runtimeRevision: REVISION,
      alternatives: [{
        choiceId: "choice-worktree",
        modelId: "claude-opus-5-6",
        effortId: "medium",
        accessMode: "trusted-full-host",
        targetMode: "isolated-worktree",
        catalogRevision: REVISION,
        runtimeRevision: REVISION,
      }],
    },
  ]],
} = {}) {
  const parallelAgents = Object.fromEntries(
    ROLES.map((role) => [role, rolesEnabled.includes(role) ? 2 : 0]),
  );
  const currentKey = JSON.stringify(["claude-code", "claude-opus-5-6", "medium", "choice-current"]);
  const worktreeKey = JSON.stringify(["claude-code", "claude-opus-5-6", "medium", "choice-worktree"]);
  return {
    savedAt: Date.now(),
    selected: ["claude-code"],
    configs,
    turnPolicy: makeTurnPolicy(),
    councilPreferences: {
      version: 1,
      revision: REVISION,
      rankWorkhorses: false,
      newPlanningTask: false,
      autoApprovePlans: false,
      parallelAgents,
      selectedMembers,
    },
    projectRoot,
    writePreferences: [[currentKey, true], [worktreeKey, true]],
    trustedHostChoices: [[currentKey, "route-claude-trusted"], [worktreeKey, "route-claude-trusted"]],
  };
}

function makeAccessPreferences(projectRoot = PROJECT_ROOT) {
  const currentKey = JSON.stringify(["claude-code", "claude-opus-5-6", "medium", "choice-current"]);
  const worktreeKey = JSON.stringify(["claude-code", "claude-opus-5-6", "medium", "choice-worktree"]);
  return {
    version: 1,
    projectRoot,
    writerTargets: [[currentKey, "current-branch"], [worktreeKey, "isolated-worktree"]],
    trustedHostChoices: [[currentKey, "route-claude-trusted"], [worktreeKey, "route-claude-trusted"]],
  };
}

function createHarness({ taskIds = ["chat-a"], draftMap = {}, host = {}, view = "advanced" } = {}) {
  const ui = createDom();
  const agents = [claudeAgent()];
  const storedDrafts = {};
  const initialStorage = {
    "codex-linux-acp-panel-view-v1": view,
  };
  for (const [id, entry] of Object.entries(draftMap)) {
    storedDrafts[id] = entry;
    initialStorage["codex-linux-acp-access-preferences-v1:" + id] = JSON.stringify(makeAccessPreferences(entry.projectRoot));
  }
  initialStorage["codex-linux-acp-turn-picker-drafts-v1"] = JSON.stringify(storedDrafts);
  const localStorage = memoryStorage(initialStorage);
  const sessionStorage = memoryStorage();
  const bridge = {
    acpEnabled: true,
    acpStartupPending: false,
    acpEnabledForChat: () => true,
    agentInventoryReady: true,
    agentInventoryObservedAtMs: Date.now(),
    agents,
    eligibleAgents: agents.map((agent) => ({ kind: agent.kind, label: agent.label })),
    async refreshEligibleAgents() {},
    async readPlanAutoApproval() { return { available: true, enabled: false, revision: APPROVAL_REV }; },
    async readModelWaitPreferences() { return { models: [] }; },
    async readAutoCompactPreferences() { return { version: 2, decisions: [] }; },
    async projectCouncilPresence() { return { present: true, gitCheckout: true }; },
    async loadCouncilDefaults() { return { loaded: true, defaults: [], turnPolicy: makeTurnPolicy() }; },
    async trustedHostRoutes() { return { launchState: "ready", launchReason: "ready", routes: [makeTrustedRoute()] }; },
    async prepareGrant(params) { return { prepared: true, params }; },
    async grantCommit({ threadId, turnId }) { return { committed: true, threadId, turnId }; },
    async abortGrant() {},
    ...host,
  };
  const context = {
    document: ui.document,
    navigator: {},
    localStorage,
    sessionStorage,
    __codexLinuxAcpTaskUiBridge: bridge,
    setTimeout: () => 1,
    clearTimeout() {},
    queueMicrotask: (fn) => queueMicrotask(fn),
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    crypto: webcrypto,
  };
  context.globalThis = context;
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mounts = new Map();
  for (const taskId of taskIds) {
    const mount = new ui.Element("div");
    mount.isConnected = true;
    ui.document.body.appendChild(mount);
    const entry = picker.Entry({ jsx: (_, props) => props, taskId, projectRoot: PROJECT_ROOT, submitKey() {} });
    entry.ref(mount);
    mounts.set(taskId, mount);
  }
  return {
    picker,
    bridge,
    mounts,
    ui,
    async settle(ticks = 60) {
      for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    },
    byFocus(token, taskId = taskIds[0]) {
      return find(mounts.get(taskId), (node) => node.getAttribute?.("data-acp-focus") === token);
    },
    notePanel(taskId = taskIds[0]) {
      return find(mounts.get(taskId), (node) => node.getAttribute?.("data-acp-council-note-panel") != null);
    },
    noteText(taskId = taskIds[0]) {
      const panel = this.notePanel(taskId);
      const note = panel && find(panel, (node) => node.getAttribute?.("data-acp-council-note") != null);
      return note ? note.textContent : "";
    },
    noteKind(taskId = taskIds[0]) {
      const panel = this.notePanel(taskId);
      return panel ? panel.getAttribute("data-acp-note-kind") : null;
    },
    noticesPanel(taskId = taskIds[0]) {
      return find(mounts.get(taskId), (node) => node.getAttribute?.("data-acp-council-notices") != null);
    },
    noticeRows(taskId = taskIds[0]) {
      const panel = this.noticesPanel(taskId);
      return panel ? findAll(panel, (node) => node.getAttribute?.("data-acp-council-notice") != null).map((n) => n.textContent) : [];
    },
    inlineRoleError(role, taskId = taskIds[0]) {
      const node = find(mounts.get(taskId), (n) => n.getAttribute?.("data-acp-role-selection-error") === role);
      return node ? node.textContent : null;
    },
    roleReadiness(role, taskId = taskIds[0]) {
      const node = find(mounts.get(taskId), (n) => n.getAttribute?.("data-acp-role-readiness") === role);
      return node ? node.textContent : "";
    },
    roleState(role, taskId = taskIds[0]) {
      const node = find(mounts.get(taskId), (n) => n.getAttribute?.("data-acp-role-readiness") === role);
      return node ? node.getAttribute("data-acp-role-state") : null;
    },
    summarySeverity(taskId = taskIds[0]) {
      const details = find(mounts.get(taskId), (n) => n.tagName === "DETAILS");
      const summary = details && find(details, (n) => n.tagName === "SUMMARY");
      return summary ? summary.getAttribute("data-acp-severity") : null;
    },
    async send(taskId = taskIds[0]) {
      let prepared = null;
      let caught = null;
      const origPrepare = bridge.prepareGrant;
      bridge.prepareGrant = async (params) => { prepared = params; return { prepared: false, error: "stop after capture" }; };
      try {
        await picker.wrap(async () => {}, taskId)();
      } catch (error) {
        caught = error;
      } finally {
        bridge.prepareGrant = origPrepare;
      }
      return { prepared, error: caught };
    },
  };
}

function roleMissingMsg(role) {
  return ROLE_LABELS[role] + " is enabled but no model is selected for it. Select a model or turn the role off.";
}

function roleMemberCheckboxes(harness, role, taskId = "chat-a") {
  const mount = harness.mounts.get(taskId);
  return findAll(mount, (node) => node.getAttribute?.("data-acp-role-member") === role);
}

test("role selection error narrows on partial correction and clears both ACP surfaces when Architect and Critic are ready", async () => {
  const h = createHarness({
    draftMap: { "chat-a": makeSavedDraft("chat-a") },
  });
  await h.settle();

  // Expand each role card and open member editors so both Claude Code Opus 5.6 Medium variants are listed.
  for (const role of ["architect", "critic"]) {
    const roleToggle = h.byFocus("role-toggle-" + role);
    if (roleToggle) {
      roleToggle.fire("click");
      await h.settle();
    }
    const editBtn = find(h.mounts.get("chat-a"), (n) => n.getAttribute?.("data-acp-edit-members") === role);
    if (editBtn) {
      editBtn.fire("click");
      await h.settle();
    }
  }

  const send1 = await h.send("chat-a");
  await h.settle();
  assert.equal(send1.prepared, null);
  assert.equal(
    send1.error?.message,
    "ACP role selection cannot be sent: " + roleMissingMsg("architect") + " " + roleMissingMsg("critic"),
  );
  assert.equal(h.noteKind("chat-a"), "error");
  assert.equal(h.noteText("chat-a"), send1.error.message);
  assert.deepEqual(h.noticeRows("chat-a"), [
    "Error: " + roleMissingMsg("architect"),
    "Error: " + roleMissingMsg("critic"),
  ]);

  // Partial correction: select both trusted-full-host variants under Architect only.
  const archBoxes = roleMemberCheckboxes(h, "architect");
  assert.equal(archBoxes.length, 2, "Architect lists both current-branch and isolated-worktree choices");
  for (const box of archBoxes) {
    box.checked = true;
    box.fire("change");
    await h.settle();
  }

  assert.equal(h.inlineRoleError("architect"), null);
  assert.equal(h.inlineRoleError("critic"), roleMissingMsg("critic"));
  assert.equal(h.noteKind("chat-a"), "error");
  assert.equal(h.noteText("chat-a"), "ACP role selection cannot be sent: " + roleMissingMsg("critic"));
  assert.deepEqual(h.noticeRows("chat-a"), ["Error: " + roleMissingMsg("critic")]);

  // Full correction: select both trusted-full-host variants under Critic too.
  const criticBoxes = roleMemberCheckboxes(h, "critic");
  assert.equal(criticBoxes.length, 2, "Critic lists both current-branch and isolated-worktree choices");
  for (const box of criticBoxes) {
    box.checked = true;
    box.fire("change");
    await h.settle();
  }

  assert.equal(h.roleState("architect"), "Ready");
  assert.match(h.roleReadiness("architect"), /Selected 2/);
  assert.match(h.roleReadiness("architect"), /Read ready 2/);
  assert.equal(h.roleState("critic"), "Ready");
  assert.match(h.roleReadiness("critic"), /Selected 2/);
  assert.match(h.roleReadiness("critic"), /Read ready 2/);
  assert.equal(h.notePanel("chat-a"), null, "ACP selection error clears immediately");
  assert.equal(h.noticesPanel("chat-a"), null, "ACP notices clears immediately");
  assert.notEqual(h.summarySeverity("chat-a"), "error");

  const send2 = await h.send("chat-a");
  assert.notEqual(send2.prepared, null, "Send now reaches prepareGrant");
});

test("disabling roles via pill, parallel count, Main ownership, or unchecking agent clears stale role errors", async () => {
  const h = createHarness({
    draftMap: { "chat-a": makeSavedDraft("chat-a") },
  });
  await h.settle();

  const send1 = await h.send("chat-a");
  await h.settle();
  assert.equal(h.noteKind("chat-a"), "error");
  assert.match(h.noteText("chat-a"), /Architect is enabled/);
  assert.match(h.noteText("chat-a"), /Critic is enabled/);

  // Disable Architect with the role pill -> Architect clears, Critic remains.
  const archPill = h.byFocus("role-architect");
  assert.ok(archPill, "role-architect toggle exists");
  archPill.checked = false;
  archPill.fire("change");
  await h.settle();
  assert.equal(h.noteText("chat-a"), "ACP role selection cannot be sent: " + roleMissingMsg("critic"));
  assert.deepEqual(h.noticeRows("chat-a"), ["Error: " + roleMissingMsg("critic")]);

  // Disable Critic by setting parallel count to 0 -> both surfaces clear.
  const criticParallel = h.byFocus("parallel-critic");
  assert.ok(criticParallel, "parallel-critic select exists");
  criticParallel.value = "0";
  criticParallel.fire("change");
  await h.settle();
  assert.equal(h.notePanel("chat-a"), null);
  assert.equal(h.noticesPanel("chat-a"), null);

  // Re-enable Architect and Critic, fail Send again, then hand Architect to Main.
  for (const role of ["architect", "critic"]) {
    const pill = h.byFocus("role-" + role);
    pill.checked = true;
    pill.fire("change");
    await h.settle();
  }
  await h.send("chat-a");
  await h.settle();
  assert.match(h.noteText("chat-a"), /Architect is enabled/);
  assert.match(h.noteText("chat-a"), /Critic is enabled/);

  const archMain = h.byFocus("main-architect");
  assert.ok(archMain, "main-architect checkbox exists");
  archMain.checked = true;
  archMain.fire("change");
  await h.settle();
  assert.equal(h.noteText("chat-a"), "ACP role selection cannot be sent: " + roleMissingMsg("critic"));
  assert.deepEqual(h.noticeRows("chat-a"), ["Error: " + roleMissingMsg("critic")]);

  // Turn Main off on Architect and uncheck the last agent -> role error clears.
  archMain.checked = false;
  archMain.fire("change");
  await h.settle();
  const agentBox = h.byFocus("claude-code:select-agent");
  assert.ok(agentBox, "Claude Code agent toggle exists");
  agentBox.checked = false;
  agentBox.fire("change");
  await h.settle();
  assert.equal(h.notePanel("chat-a"), null);
  assert.equal(h.noticesPanel("chat-a"), null);
});

test("unrelated errors remain visible after fixing role selection errors", async () => {
  const h = createHarness({
    draftMap: { "chat-a": makeSavedDraft("chat-a") },
    host: {
      async loadCouncilDefaults() { return { loaded: false, error: "policy unreadable" }; },
    },
  });
  await h.settle();

  // Trigger unrelated error via Load project council.
  const loadBtn = find(h.mounts.get("chat-a"), (n) => n.textContent === "Load project council");
  assert.ok(loadBtn, "Load project council button exists");
  loadBtn.fire("click");
  await h.settle();
  assert.equal(h.noteKind("chat-a"), "error");
  assert.match(h.noteText("chat-a"), /Project council was not loaded: policy unreadable/);

  // Fix Architect and Critic via disabling; unrelated error must stay intact.
  for (const role of ["architect", "critic"]) {
    const pill = h.byFocus("role-" + role);
    pill.checked = false;
    pill.fire("change");
    await h.settle();
  }
  assert.equal(h.noteKind("chat-a"), "error");
  assert.match(h.noteText("chat-a"), /Project council was not loaded: policy unreadable/);
  assert.ok(h.noticeRows("chat-a").some((row) => row.includes("Project council was not loaded: policy unreadable")));
});

test("unrelated unconfirmed automatic approval revocation survives role error clearing", async () => {
  const h = createHarness({
    draftMap: { "chat-a": makeSavedDraft("chat-a", { rolesEnabled: ["architect"] }) },
    host: {
      async readPlanAutoApproval() { return { available: true, enabled: true, revision: APPROVAL_REV }; },
      async setPlanAutoApproval() { throw new Error("revoke failed"); },
    },
  });
  await h.settle();

  // Attempt to turn auto-approval off and fail so revocationUnconfirmed is active.
  const approvalToggle = h.byFocus("auto-approve-plans");
  assert.ok(approvalToggle, "auto-approve-plans checkbox exists");
  approvalToggle.checked = false;
  approvalToggle.fire("change");
  await h.settle();

  await h.send("chat-a");
  await h.settle();
  assert.match(h.noteText("chat-a"), /Architect is enabled/);
  assert.match(h.noteText("chat-a"), /Automatic approval could not be confirmed off/);

  const archPill = h.byFocus("role-architect");
  archPill.checked = false;
  archPill.fire("change");
  await h.settle();
  assert.doesNotMatch(h.noteText("chat-a"), /Architect is enabled/);
  assert.match(h.noteText("chat-a"), /Automatic approval could not be confirmed off/);
  assert.ok(h.noticeRows("chat-a").some((row) => row.includes("Automatic approval could not be confirmed off")));
});

test("role selection errors stay isolated per chat and do not leak as stale neutral notes on handover", async () => {
  const h = createHarness({
    taskIds: ["chat-a", "chat-b"],
    draftMap: {
      "chat-a": makeSavedDraft("chat-a", { rolesEnabled: ["architect"] }),
      "chat-b": makeSavedDraft("chat-b", { rolesEnabled: ["architect"] }),
    },
  });
  await h.settle();

  await h.send("chat-a");
  await h.send("chat-b");
  await h.settle();
  assert.equal(h.noteKind("chat-a"), "error");
  assert.equal(h.noteKind("chat-b"), "error");

  const archB = h.byFocus("role-architect", "chat-b");
  archB.checked = false;
  archB.fire("change");
  await h.settle();
  assert.equal(h.notePanel("chat-b"), null);
  assert.equal(h.noticesPanel("chat-b"), null);
  assert.equal(h.noteKind("chat-a"), "error");
  assert.equal(h.noteText("chat-a"), "ACP role selection cannot be sent: " + roleMissingMsg("architect"));
  assert.deepEqual(h.noticeRows("chat-a"), ["Error: " + roleMissingMsg("architect")]);

  // Verify adoptNewChatDraft drops a carried roleSelectionNote while keeping unrelated notes.
  const source = fs.readFileSync(path.join(__dirname, "turn-picker.js"), "utf8");
  const fn = (name) => {
    const start = source.indexOf(`  function ${name}(`);
    const end = source.indexOf("\n  }\n", start);
    assert.ok(start >= 0 && end > start, name);
    return source.slice(start, end + 4);
  };
  const adopt = (carried) => {
    const state = { selected: new Set(), configs: new Map(), autoApproval: {}, trustedHostChoices: new Set() };
    vm.runInNewContext(
      ["clearEntryAccess", "withholdCarriedTrustedAccess", "adoptNewChatDraft"].map(fn).join("") +
        "adoptNewChatDraft('thread', state);",
      {
        state,
        drafts: new Map([["new", carried]]),
        NEW_CHAT_DRAFT_KEY: "new",
        NEW_CHAT_HANDOVER_MS: 60_000,
        hasMainRoles: () => false,
        persistTaskDrafts() {},
        render() {},
        resetHomeAfterTransfer: () => new Set(),
        choiceStateKey: (kind, entry) => `${kind}:${entry.modelId}:${entry.effortId}`,
        choiceEntries: (draft) => [...draft.configs].flatMap(([kind, config]) =>
          [config, ...(config.alternatives ?? [])].map((entry) => ({ kind, entry }))),
        choiceAccessMode: (_draft, _kind, entry) => entry.accessMode,
        carryCouncilTurnSettings(from, to) {
          to.councilPreferences = JSON.parse(JSON.stringify(from.councilPreferences));
        },
      },
    );
    return state;
  };
  const baseCarried = (extra) => ({
    selected: new Set(["claude-code"]),
    configs: new Map([["claude-code", { modelId: "claude-opus-5-6", effortId: "medium", accessMode: "sandboxed", targetMode: "read-only" }]]),
    armedAt: Date.now(),
    autoApproval: {},
    nodes: new Set(),
    deepSeekTeamworkChoices: new Set(),
    councilPreferences: { parallelAgents: { architect: 1 }, selectedMembers: { architect: [] } },
    ...extra,
  });
  const staleMsg = "ACP role selection cannot be sent: " + roleMissingMsg("architect");
  assert.equal(adopt(baseCarried({ note: staleMsg, noteTone: "error", roleSelectionNote: staleMsg })).note, "");
  assert.equal(adopt(baseCarried({ note: "Project council was not loaded: offline.", noteTone: "error", roleSelectionNote: null })).note,
    "Project council was not loaded: offline.");
});

test("invalidated async loadProjectCouncil clears role errors and ignores stale resolution", async () => {
  let resolveLoad;
  let loadCalls = 0;
  const h = createHarness({
    draftMap: { "chat-a": makeSavedDraft("chat-a") },
    host: {
      loadCouncilDefaults() {
        loadCalls += 1;
        if (loadCalls === 1) return Promise.resolve({ loaded: true, defaults: [], turnPolicy: makeTurnPolicy() });
        return new Promise((resolve) => { resolveLoad = resolve; });
      },
    },
  });
  await h.settle();

  await h.send("chat-a");
  await h.settle();
  assert.equal(h.noteKind("chat-a"), "error");

  const loadBtn = find(h.mounts.get("chat-a"), (n) => n.textContent === "Load project council");
  loadBtn.fire("click");
  await h.settle();
  assert.equal(typeof resolveLoad, "function", "in-flight loadProjectCouncil captured");
  assert.equal(h.noteKind("chat-a"), "warning", "manual load replaces role error with loading notice");

  // Mutate draft (uncheck claude-code) to invalidate the in-flight load.
  const agentBox = h.byFocus("claude-code:select-agent");
  agentBox.checked = false;
  agentBox.fire("change");
  await h.settle();
  assert.doesNotMatch(h.noteText("chat-a"), /ACP role selection cannot be sent/);
  assert.notEqual(h.noteKind("chat-a"), "error");
  assert.equal(h.noticesPanel("chat-a"), null);

  // Resolve the stale load with empty defaults; role error must not reappear
  // (existing loadProjectCouncil reports an unrelated draft-changed error).
  resolveLoad({ loaded: true, defaults: [], turnPolicy: makeTurnPolicy() });
  await h.settle();
  assert.doesNotMatch(h.noteText("chat-a"), /ACP role selection cannot be sent/);
  assert.ok(!h.noticeRows("chat-a").some((row) => /is enabled but no model is selected/.test(row)));
  assert.ok(!h.noticeRows("chat-a").some((row) => /ACP role selection cannot be sent/.test(row)));
});

test("reconcileRoleSelectionNote defers active loads and revalidates invalidated loads before signal()", () => {
  const source = fs.readFileSync(path.join(__dirname, "turn-picker.js"), "utf8");
  const fn = (name) => {
    const start = source.indexOf(`  function ${name}(`);
    const end = source.indexOf("\n  }\n", start);
    assert.ok(start >= 0 && end > start, name);
    return source.slice(start, end + 4);
  };
  const run = (state, problems, currentSig) => {
    vm.runInNewContext(
      ["roleSelectionErrorMessage", "reconcileRoleSelectionNote"].map(fn).join("") +
        "reconcileRoleSelectionNote(state);",
      {
        state,
        activeRoleSelectionProblems: () => problems,
        councilDraftSignature: () => currentSig,
      },
    );
    return state;
  };

  const bothMsg = "ACP role selection cannot be sent: " + roleMissingMsg("architect") + " " + roleMissingMsg("critic");
  const criticMsg = "ACP role selection cannot be sent: " + roleMissingMsg("critic");

  // Active uninvalidated load defers clearing until load completes.
  const active = run(
    { note: bothMsg, noteTone: "error", roleSelectionNote: bothMsg, loadingCouncil: true, councilLoadInvalidated: false, councilLoadDraft: "sig-1" },
    [],
    "sig-1",
  );
  assert.equal(active.note, bothMsg);
  assert.equal(active.roleSelectionNote, bothMsg);

  // Draft changed during render() before signal() flipped councilLoadInvalidated: clears immediately.
  const invalidatedClear = run(
    { note: bothMsg, noteTone: "error", roleSelectionNote: bothMsg, loadingCouncil: true, councilLoadInvalidated: false, councilLoadDraft: "sig-1" },
    [],
    "sig-2",
  );
  assert.equal(invalidatedClear.note, "");
  assert.equal(invalidatedClear.noteTone, "neutral");
  assert.equal(invalidatedClear.roleSelectionNote, null);

  // Partial correction during invalidated load narrows immediately to unresolved role.
  const invalidatedPartial = run(
    { note: bothMsg, noteTone: "error", roleSelectionNote: bothMsg, loadingCouncil: true, councilLoadInvalidated: false, councilLoadDraft: "sig-1" },
    [{ role: "critic", message: roleMissingMsg("critic") }],
    "sig-2",
  );
  assert.equal(invalidatedPartial.note, criticMsg);
  assert.equal(invalidatedPartial.roleSelectionNote, criticMsg);

  // Unrelated error drops stale ownership without touching note or tone.
  const unrelated = run(
    { note: "Host rejected grant", noteTone: "error", roleSelectionNote: bothMsg, loadingCouncil: false },
    [],
    "sig-2",
  );
  assert.equal(unrelated.note, "Host rejected grant");
  assert.equal(unrelated.noteTone, "error");
  assert.equal(unrelated.roleSelectionNote, null);
});

test("stale refreshCouncilMetadata from an earlier Send does not restore a role selection error", async () => {
  let resolveFirst;
  let calls = 0;
  const h = createHarness({
    draftMap: { "chat-a": makeSavedDraft("chat-a", { rolesEnabled: ["architect"] }) },
    host: {
      loadCouncilDefaults() {
        calls += 1;
        if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
        return Promise.resolve({ loaded: true, defaults: [], turnPolicy: makeTurnPolicy() });
      },
    },
  });
  await h.settle();

  const firstSend = h.send("chat-a");
  await h.settle();
  assert.equal(typeof resolveFirst, "function", "Send #1 awaits refreshCouncilMetadata");

  // Change selection while Send #1 is in flight (uncheck claude-code so draft signature changes).
  const agentBox = h.byFocus("claude-code:select-agent");
  agentBox.checked = false;
  agentBox.fire("change");
  await h.settle();

  resolveFirst({ loaded: true, defaults: [], turnPolicy: makeTurnPolicy() });
  const result1 = await firstSend;
  await h.settle();
  assert.match(result1.error?.message || "", /Council choices changed while checking project policy/);
  assert.doesNotMatch(h.noteText("chat-a"), /ACP role selection cannot be sent/);
  assert.equal(h.noticesPanel("chat-a"), null);
});

test("startup hold preserves roleSelectionNote ownership across restore", () => {
  const source = fs.readFileSync(path.join(__dirname, "turn-picker.js"), "utf8");
  const fieldsMatch = source.match(/var startupSelectionFields = \[[\s\S]*?\];/);
  assert.ok(fieldsMatch, "startupSelectionFields defined");
  assert.match(fieldsMatch[0], /"roleSelectionNote"/);
});

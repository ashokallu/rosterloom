"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTurnPickerFactory } = require("./turn-picker.js");

function parseSelector(selector) {
  const attrEq = /^\[([a-z0-9-]+)=["']?([^"'\]]*)["']?\]$/i.exec(selector.trim());
  if (attrEq) return { type: "attrEq", attr: attrEq[1], value: attrEq[2] };
  const attrHas = /^\[([a-z0-9-]+)\]$/i.exec(selector.trim());
  if (attrHas) return { type: "attrHas", attr: attrHas[1] };
  return { type: "tag", tag: selector.trim().toUpperCase() };
}

function matchesSelector(node, parsed) {
  if (!node || !node.attributes) return false;
  if (parsed.type === "attrEq") return node.attributes[parsed.attr] === parsed.value;
  if (parsed.type === "attrHas") return Object.prototype.hasOwnProperty.call(node.attributes, parsed.attr);
  return node.tagName === parsed.tag;
}

function createFakeDom() {
  const queuedToggles = [];
  const docListeners = new Map();
  const winListeners = new Map();

  function setOpen(details, open) {
    details.open = open;
    queuedToggles.push(() => {
      if (!details.isConnected) return;
      const handlers = details.listeners.get("toggle") || [];
      for (const h of [...handlers]) h({ currentTarget: details, target: details });
    });
  }

  function propagateConnected(node, connected) {
    node.isConnected = connected;
    for (const child of node.children || []) {
      if (child && typeof child === "object" && Array.isArray(child.children)) propagateConnected(child, connected);
    }
  }

  class Element {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = {};
      this.listeners = new Map();
      this.style = {};
      this._value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.isConnected = false;
      this.parentNode = null;
      this.parentElement = null;
      this.scrollTop = 0;
      this.scrollIntoViewCalls = 0;
      this._text = "";
      if (this.tagName === "DETAILS") this.open = false;
    }
    get id() { return this.attributes.id || ""; }
    set id(val) { this.setAttribute("id", val); }
    get type() { return this.attributes.type || ""; }
    set type(val) { this.setAttribute("type", val); }
    get firstChild() { return this.children[0] || null; }
    get value() { return this._value; }
    set value(v) { this._value = String(v); }
    get options() { return this.children.filter((c) => c.tagName === "OPTION"); }
    get textContent() {
      return this._text + this.children.map((c) => (c && c.textContent) || "").join("");
    }
    set textContent(value) {
      this._text = String(value);
      for (const child of this.children) {
        if (child && Array.isArray(child.children)) {
          child.parentNode = null;
          child.parentElement = null;
          propagateConnected(child, false);
        }
      }
      this.children = [];
    }
    setAttribute(name, value) {
      this.attributes[name] = String(value);
      if (name === "value") this._value = String(value);
    }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name);
    }
    removeAttribute(name) {
      delete this.attributes[name];
    }
    addEventListener(name, handler) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(handler);
    }
    removeEventListener(name, handler) {
      const set = this.listeners.get(name);
      if (set) set.delete(handler);
    }
    dispatchEvent(event) {
      const ev = event || { type: "unknown" };
      if (!ev.currentTarget) ev.currentTarget = this;
      if (!ev.target) ev.target = this;
      const set = this.listeners.get(ev.type);
      if (set) {
        for (const h of [...set]) h(ev);
      }
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && typeof child.parentNode.removeChild === "function") {
        child.parentNode.removeChild(child);
      }
      if (typeof child === "object" && Array.isArray(child.children)) {
        child.parentNode = this;
        child.parentElement = this;
        propagateConnected(child, this.isConnected);
      }
      this.children.push(child);
      return child;
    }
    append(...items) {
      for (const item of items) this.appendChild(item);
    }
    replaceChildren(...items) {
      for (const child of this.children) {
        if (child && Array.isArray(child.children)) {
          child.parentNode = null;
          child.parentElement = null;
          propagateConnected(child, false);
        }
      }
      this._text = "";
      this.children = [];
      this.append(...items);
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      if (child && Array.isArray(child.children)) {
        child.parentNode = null;
        child.parentElement = null;
        propagateConnected(child, false);
      }
      return child;
    }
    insertBefore(newNode, reference) {
      if (!newNode) return newNode;
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      if (typeof newNode === "object" && Array.isArray(newNode.children)) {
        newNode.parentNode = this;
        newNode.parentElement = this;
        propagateConnected(newNode, this.isConnected);
      }
      const idx = this.children.indexOf(reference);
      if (idx === -1) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
      return newNode;
    }
    querySelectorAll(selector) {
      const parsed = parseSelector(selector);
      const out = [];
      const walk = (root) => {
        for (const child of root.children || []) {
          if (child && child.attributes) {
            if (matchesSelector(child, parsed)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    contains(target) {
      if (!target) return false;
      if (this === target) return true;
      return this.children.some((c) => c && typeof c.contains === "function" && c.contains(target));
    }
    focus() {
      if (this.disabled || this.hidden) return;
      document.activeElement = this;
    }
    scrollIntoView() {
      this.scrollIntoViewCalls += 1;
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, bottom: 100, right: 400, width: 400, height: 100 };
    }
    click() {
      if (this.disabled) return;
      const ev = {
        type: "click",
        currentTarget: this,
        target: this,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      if (this.tagName === "INPUT" && (this.attributes.type === "checkbox" || this.attributes.type === "radio")) {
        if (this.attributes.type === "checkbox") this.checked = !this.checked;
        else this.checked = true;
        this.dispatchEvent({ type: "change", currentTarget: this, target: this });
      }
      this.dispatchEvent(ev);
      if (!ev.defaultPrevented && this.parentNode && this.parentNode.tagName === "DETAILS" && this.tagName === "SUMMARY") {
        setOpen(this.parentNode, !this.parentNode.open);
      }
    }
  }

  const body = new Element("body");
  body.isConnected = true;

  const document = {
    body,
    activeElement: null,
    visibilityState: "visible",
    createElement: (tag) => new Element(tag),
    createTextNode: (val) => ({ textContent: String(val), isConnected: false, children: null }),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener(name, handler) {
      if (!docListeners.has(name)) docListeners.set(name, new Set());
      docListeners.get(name).add(handler);
    },
    removeEventListener(name, handler) {
      const set = docListeners.get(name);
      if (set) set.delete(handler);
    },
    dispatchEvent(event) {
      const set = docListeners.get(event.type);
      if (set) {
        for (const h of [...set]) h(event);
      }
    },
  };

  return {
    document,
    Element,
    winListeners,
    dispatchDoc(type, detail) {
      document.dispatchEvent({ type, detail });
    },
    dispatchWindow(event) {
      const set = winListeners.get(event.type);
      if (set) {
        for (const h of [...set]) h(event);
      }
    },
    flushToggles() {
      while (queuedToggles.length) queuedToggles.shift()();
    },
  };
}

function createStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    snapshot() { return Object.fromEntries(map.entries()); },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function buildRichAgents(rev = "a".repeat(64)) {
  return [
    {
      kind: "codex-acp",
      label: "Codex CLI",
      eligible: true,
      status: "ready",
      catalogRevision: rev,
      runtimeRevision: rev,
      modelOptions: [
        {
          id: "gpt-5.3-codex",
          label: "GPT-5.3 Codex",
          supportsFastMode: true,
          fastModeOptions: [{ id: "off", label: "Off" }, { id: "on", label: "On" }],
          effortOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
        },
        {
          id: "gpt-5.2-slow",
          label: "GPT-5.2 Slow",
          supportsFastMode: false,
          effortOptions: [{ id: "high", label: "High" }],
        },
      ],
      capabilities: {
        readOnly: true,
        isolatedWorktree: true,
        currentBranch: true,
        autoCompact: { supported: true, availability: "available", basis: "estimate", defaultOn: true, models: {} },
      },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      nativeWriteTuples: [
        { modelId: "gpt-5.3-codex", effortId: "high", revision: rev },
        { modelId: "gpt-5.3-codex", effortId: "low", revision: rev },
      ],
      credentialExpiry: null,
      authRefresh: null,
    },
    {
      kind: "muse",
      label: "Muse",
      eligible: true,
      status: "ready",
      catalogRevision: rev,
      runtimeRevision: rev,
      modelOptions: [
        { id: "muse-wonder", label: "Muse Wonder", effortOptions: [{ id: "high", label: "High" }] },
      ],
      capabilities: {
        readOnly: true,
        isolatedWorktree: true,
        currentBranch: false,
        autoCompact: { supported: true, availability: "available", basis: "estimate", defaultOn: false, models: {} },
      },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      nativeWriteTuples: [{ modelId: "muse-wonder", effortId: "high", revision: rev }],
      credentialExpiry: null,
      authRefresh: null,
    },
  ];
}

function buildPolicy(agents, rev = "a".repeat(64)) {
  const roles = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const seats = agents.filter((a) => a.eligible).map((a, idx) => ({
    agent: a.kind,
    model: a.modelOptions[0].id,
    "reasoning-effort": a.modelOptions[0].effortOptions[0].id,
    rank: (idx + 1) * 10,
  }));
  const roleSeats = roles.flatMap((role) =>
    agents.filter((a) => a.eligible).map((a, idx) => ({
      role,
      kind: a.kind,
      modelId: a.modelOptions[0].id,
      effortId: a.modelOptions[0].effortOptions[0].id,
      rank: (idx + 1) * 10,
      order: idx,
    }))
  );
  return {
    loaded: true,
    roles: Object.fromEntries(roles.map((r) => [r, { quorum: 1, width: 4, parallelAgents: 3, seats }])),
    turnPolicy: {
      revision: rev,
      roles: Object.fromEntries(roles.map((r) => [r, { quorum: 1, width: 4, parallelAgents: 3 }])),
    },
    defaults: agents.filter((a) => a.eligible).map((a, idx) => ({
      kind: a.kind,
      modelId: a.modelOptions[0].id,
      effortId: a.modelOptions[0].effortOptions[0].id,
      rank: (idx + 1) * 10,
      roles,
    })),
    roleSeats,
  };
}

function mountEnvironment(options = {}) {
  const ui = createFakeDom();
  const storage = createStorage(options.storageSeed || {});
  const agents = options.agents || buildRichAgents();
  const policy = options.policy || buildPolicy(agents);
  const calls = {
    writeLayout: [],
    readLayout: 0,
    revokeGrant: [],
    revokeTaskCouncil: [],
    retryAgent: [],
    dispatchedEvents: [],
    startup: [],
  };

  let acpEnabled = options.acpEnabled !== false;
  let chatEnabled = options.chatEnabled !== false;
  let hostLayout = options.initialHostLayout || "classic";
  let hostLayoutSource = options.initialHostLayoutSource || "default";
  let grantStatus = options.grantStatus
    ? { observedAt: new Date().toISOString(), ...options.grantStatus }
    : { state: "none", threadId: "task-1", agents: [], observedAt: new Date().toISOString() };
  let taskCouncilRecord = options.hasTaskCouncil === false ? null : { conversationId: "task-1", revision: "task-rev-1" };

  const bridge = {
    get acpEnabled() { return acpEnabled; },
    acpAppWideEnabled: options.acpAppWideEnabled,
    acpStartupPending: false,
    acpStartupError: options.acpStartupError || "",
    acpEnabledForChat: () => acpEnabled && chatEnabled,
    setAcpEnabled: async (args) => {
      calls.startup.push(args);
      if (args && args.conversationId) chatEnabled = args.enabled === true;
      else acpEnabled = args && args.enabled === true;
      return { enabled: acpEnabled, chatEnabled };
    },
    agentInventoryReady: true,
    agentInventoryObservedAtMs: Date.now(),
    agents,
    eligibleAgents: agents.filter((a) => a.eligible),
    refreshEligibleAgents: async () => {},
    retryAgent: async (kind) => { calls.retryAgent.push(kind); return { ok: true }; },
    loadCouncilDefaults: async () => policy,
    projectCouncilPresence: options.projectCouncilPresence || (async () => ({ present: true })),
    readTrustedHostRoutes: async () => ({ routes: [] }),
    readAcpCouncilLayout: options.readAcpCouncilLayout || (async () => {
      calls.readLayout += 1;
      return { layout: hostLayout, source: hostLayoutSource };
    }),
    writeAcpCouncilLayout: options.writeAcpCouncilLayout || (async ({ layout }) => {
      calls.writeLayout.push(layout);
      hostLayout = layout;
      hostLayoutSource = "file";
      return { layout, source: "file", persisted: true };
    }),
    readModelWaitPreferences: async () => ({
      models: options.modelWaitModels || [{ kind: "codex-acp", modelId: "gpt-5.3-codex" }],
    }),
    setModelWaitPreference: async () => ({ models: [] }),
    readAutoCompactPreferences: async () => ({
      version: 2,
      decisions: options.autoCompactDecisions || [{ kind: "codex-acp", modelId: "gpt-5.3-codex", enabled: true }],
    }),
    setAutoCompactPreference: async () => ({ version: 2, decisions: [] }),
    readPlanAutoApproval: async () => ({ conversationId: "task-1", available: true, enabled: options.autoApprovePlans === true, revision: "00000000-0000-4000-8000-000000000001" }),
    readAutopilotMode: async () => ({ conversationId: "task-1", enabled: false, revision: "a".repeat(36), includeUnstarted: false, allowAll: false, choices: [], ...options.autopilotMode }),
    getGrantStatus: async () => grantStatus,
    getGrantChanges: async () => ({
      acpEnabled: true,
      currentState: grantStatus.state,
      source: "host-recorded-grants",
      grantsDispatchAuthority: false,
      changes: { baseline: "none", agentChanges: [], otherChanges: [] },
    }),
    revokeGrant: async (payload) => {
      calls.revokeGrant.push(payload);
      grantStatus = { state: "none", threadId: "task-1", agents: [] };
      return { revoked: true };
    },
    readTaskCouncil: async () => (taskCouncilRecord ? { state: "saved", ...taskCouncilRecord } : { state: "none", conversationId: "task-1" }),
    revokeTaskCouncil: async (payload) => {
      calls.revokeTaskCouncil.push(payload);
      taskCouncilRecord = null;
      return { revoked: true, conversationId: payload.conversationId };
    },
  };
  if (options.omitStartup === true) delete bridge.setAcpEnabled;

  const context = {
    document: ui.document,
    localStorage: storage,
    __codexLinuxAcpTaskUiBridge: bridge,
    __codexLinuxAcpWorkbenchV1: {
      action(_surface, key) {
        if (!key) return null;
        const wrap = ui.document.createElement("span");
        wrap.setAttribute("data-acp-workbench-action", "council");
        const btn = ui.document.createElement("button");
        btn.type = "button";
        btn.textContent = "Open in Workbench";
        btn.setAttribute("data-acp-workbench-button", "council");
        const st = ui.document.createElement("span");
        st.setAttribute("data-acp-workbench-status", "council");
        wrap.append(btn, st);
        return wrap;
      },
    },
    setTimeout: (fn) => globalThis.setTimeout(fn, 0),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    queueMicrotask: (fn) => queueMicrotask(fn),
    addEventListener(name, handler) {
      if (!ui.winListeners.has(name)) ui.winListeners.set(name, new Set());
      ui.winListeners.get(name).add(handler);
    },
    removeEventListener(name, handler) {
      const s = ui.winListeners.get(name);
      if (s) s.delete(handler);
    },
    dispatchEvent(event) {
      calls.dispatchedEvents.push(event);
      ui.dispatchWindow(event);
    },
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
  };
  if (options.composerStats) context.__codexLinuxStatsBar = {};
  context.globalThis = context;

  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const composerNode = ui.document.createElement("div");
  const workbenchHost = ui.document.createElement("div");
  const workbenchNode = ui.document.createElement("div");
  workbenchNode.setAttribute("data-codex-acp-workbench", "");
  ui.document.body.appendChild(composerNode);
  workbenchHost.appendChild(workbenchNode);
  ui.document.body.appendChild(workbenchHost);

  const taskId = options.taskId === undefined ? "task-1" : options.taskId;
  picker.Entry({
    jsx: (_tag, props) => props,
    taskId,
    projectRoot: options.projectRoot !== undefined ? options.projectRoot : "/repo/project",
    projectScope: options.projectScope,
    submitKey() {},
  }).ref(composerNode);
  const unmountWorkbench = picker.mountTaskPicker(taskId, workbenchNode, { open: options.workbenchOpen === true });

  return {
    ui,
    storage,
    bridge,
    calls,
    picker,
    composerNode,
    workbenchNode,
    workbenchHost,
    unmountWorkbench,
    setHostLayout(next, source = "file") { hostLayout = next; hostLayoutSource = source; },
    setGrantStatus(next) { grantStatus = next; },
  };
}

test("Classic keeps Open council before Workbench and shows the layout switch in the expanded action bar", async () => {
  const env = mountEnvironment({ workbenchAction: true });
  await flushMicrotasks();

  assert.equal(env.picker.getCouncilLayout(), "classic");
  assert.equal(env.composerNode.getAttribute("data-acp-layout"), "classic");
  assert.equal(env.workbenchNode.getAttribute("data-acp-layout"), "classic");

  const classicDetails = env.composerNode.children.find((c) => c.tagName === "DETAILS");
  assert.ok(classicDetails, "Classic outer <details> should exist");
  assert.equal(classicDetails.open, false);
  assert.equal(env.composerNode.querySelector("[data-acp-layout-switch]"), null, "collapsed Classic must omit switch");
  assert.equal(env.workbenchNode.querySelector("[data-acp-layout-switch]"), null, "collapsed Workbench Classic must omit switch");

  const openPanelBtn = env.composerNode.querySelector("[data-acp-open-panel]");
  const workbenchAction = env.composerNode.querySelector("[data-acp-workbench-action]");
  assert.ok(openPanelBtn && workbenchAction, "collapsed Classic composer must keep Open council and Workbench");
  const collapsedOrder = env.composerNode.children;
  assert.ok(
    collapsedOrder.indexOf(openPanelBtn) < collapsedOrder.indexOf(workbenchAction),
    "Open council must precede Open in Workbench in collapsed Classic composer"
  );

  openPanelBtn.click();
  env.ui.flushToggles();
  assert.equal(classicDetails.open, true);

  const summary = classicDetails.children.find((c) => c.tagName === "SUMMARY");
  const actionBar = env.composerNode.querySelector("[data-acp-classic-action-bar]");
  assert.ok(actionBar, "expanded Classic must expose its action bar");
  // The layout choice moved to the application settings, so the picker
  // exposes no layout switch at all.
  assert.equal(actionBar.querySelector("[data-acp-layout-switch]"), null,
    "the picker exposes no layout switch");

  const collapseBtn = env.composerNode.querySelector("[data-acp-classic-collapse]");
  assert.ok(collapseBtn, "expanded Classic composer must expose an explicit Collapse button");
  collapseBtn.click();
  env.ui.flushToggles();
  assert.equal(classicDetails.open, false);
  assert.equal(openPanelBtn.getAttribute("aria-expanded"), "false");
  assert.equal(env.composerNode.querySelector("[data-acp-classic-collapse]"), null);
  openPanelBtn.click();
  env.ui.flushToggles();
  assert.equal(classicDetails.open, true);

  summary.click();
  env.ui.flushToggles();
  assert.equal(classicDetails.open, false);
  assert.equal(env.composerNode.querySelector("[data-acp-layout-switch]"), null,
    "the picker exposes no layout switch when collapsed");
  const reCollapsedOrder = env.composerNode.children;
  assert.ok(
    reCollapsedOrder.indexOf(openPanelBtn) < reCollapsedOrder.indexOf(env.composerNode.querySelector("[data-acp-workbench-action]")),
    "Open council must remain before Open in Workbench after collapse"
  );
});

test("switching syncs Composer and Workbench, persists cleanly, announces change, retains focus, and drops stale reads", async () => {
  let resolveStaleRead;
  const staleReadPromise = new Promise((resolve) => { resolveStaleRead = resolve; });
  const env = mountEnvironment({
    readAcpCouncilLayout: () => staleReadPromise,
  });
  await flushMicrotasks();

  // Open Classic Composer so New · ACP council sits inside expanded Classic summary.
  env.composerNode.querySelector("[data-acp-open-panel]").click();
  env.ui.flushToggles();
  // The layout is chosen in the application settings now. The picker keeps
  // the same API, so both surfaces still follow the stored choice.
  assert.equal(env.composerNode.querySelector("[data-acp-layout-switch]"), null,
    "the picker offers no layout switch");
  env.picker.setCouncilLayout("ledger", { ownerNode: env.composerNode });

  assert.equal(env.picker.getCouncilLayout(), "ledger");
  assert.equal(env.composerNode.getAttribute("data-acp-layout"), "ledger");
  assert.equal(env.workbenchNode.getAttribute("data-acp-layout"), "ledger");
  assert.ok(env.composerNode.querySelector('[data-acp-ledger-surface="true"]'));
  assert.ok(env.workbenchNode.querySelector('[data-acp-ledger-surface="true"]'));
  assert.equal(env.storage.getItem("codex-linux-acp-council-layout-v1"), "ledger");
  assert.deepEqual(env.calls.writeLayout, ["ledger"]);

  const layoutEvt = env.calls.dispatchedEvents.find((e) => e.type === "codex-acp-layout-change");
  assert.ok(layoutEvt);
  assert.equal(layoutEvt.detail.layout, "ledger");

  const liveComposer = env.composerNode.querySelector("[data-acp-layout-live]");
  assert.ok(liveComposer);
  assert.match(liveComposer.textContent, /New ACP council layout in Composer and Workbench/);

  // Composer stays expanded in New and exposes Back to classic; Workbench remains collapsed without layout switches.
  // No surface exposes a layout switch any more.
  assert.equal(env.composerNode.querySelector('[data-acp-layout-switch="to-classic"]'), null,
    "the expanded surface exposes no Back to classic");
  assert.equal(env.workbenchNode.querySelector("[data-acp-layout-switch]"), null);

  // Resolve pre-toggle read with "classic": stale read must NOT revert "ledger"!
  resolveStaleRead({ layout: "classic", source: "file" });
  await flushMicrotasks();
  assert.equal(env.picker.getCouncilLayout(), "ledger");

  // Activate Back to classic from expanded Workbench and check focus + announcement
  const workbenchOpen = env.workbenchNode.querySelector('[data-acp-ledger-toggle="expand"]');
  assert.ok(workbenchOpen);
  workbenchOpen.click();
  await flushMicrotasks();
  env.picker.setCouncilLayout("classic", { ownerNode: env.workbenchNode });

  assert.equal(env.picker.getCouncilLayout(), "classic");
  assert.equal(env.composerNode.getAttribute("data-acp-layout"), "classic");
  assert.equal(env.workbenchNode.getAttribute("data-acp-layout"), "classic");
  assert.equal(env.workbenchNode.querySelector("[data-acp-layout-switch]"), null,
    "the workbench exposes no layout switch");
  assert.match(env.workbenchNode.querySelector("[data-acp-layout-live]").textContent, /Classic ACP council layout in Composer and Workbench/);

  // Storage sync event from another window
  env.ui.dispatchWindow({ type: "storage", key: "codex-linux-acp-council-layout-v1", newValue: "ledger" });
  assert.equal(env.picker.getCouncilLayout(), "ledger");
  assert.equal(env.composerNode.getAttribute("data-acp-layout"), "ledger");
  assert.equal(env.workbenchNode.getAttribute("data-acp-layout"), "ledger");

  env.bridge.readAcpCouncilLayout = async () => ({ error: "layout unavailable" });
  env.ui.dispatchDoc("visibilitychange");
  await flushMicrotasks();
  assert.equal(env.picker.getCouncilLayout(), "ledger");

  // visibilitychange host sync with authoritative "file" source
  env.bridge.readAcpCouncilLayout = async () => ({ layout: "classic", source: "file" });
  env.ui.dispatchDoc("visibilitychange");
  await flushMicrotasks();
  assert.equal(env.picker.getCouncilLayout(), "classic");
});

test("classic <-> ledger round trip preserves selections, fastMode, roles, scope, panelView, and draft cache hygiene", async () => {
  const env = mountEnvironment({ workbenchOpen: true });
  await flushMicrotasks();

  // Open Classic composer
  env.composerNode.querySelector("[data-acp-open-panel]").click();
  env.ui.flushToggles();

  // Enable Codex CLI (which auto-expands settings & triggers role defaults)
  const codexCheck = env.composerNode.querySelector('[data-acp-focus="codex-acp:select-agent"]');
  assert.ok(codexCheck, "codex-acp checkbox should render");
  codexCheck.click();
  await flushMicrotasks();

  const modelSel = env.composerNode.querySelector('[data-acp-focus="codex-acp:model"]');
  modelSel.value = "gpt-5.3-codex";
  modelSel.dispatchEvent({ type: "change", currentTarget: modelSel });
  const effortSel = env.composerNode.querySelector('[data-acp-focus="codex-acp:effort"]');
  effortSel.value = "high";
  effortSel.dispatchEvent({ type: "change", currentTarget: effortSel });
  await flushMicrotasks();

  const fastCheck = env.composerNode.querySelector('[data-acp-focus="codex-acp:fast-mode"]');
  assert.ok(fastCheck && !fastCheck.disabled, "Fast mode should be enabled for gpt-5.3-codex");
  fastCheck.click();

  // Enable Advanced view and turn scope + Critic role + Main owns critic
  env.composerNode.querySelector('[data-acp-view-choice="advanced"]').click();
  env.composerNode.querySelector('[data-acp-focus="selection-scope-turn"]').click();
  const roleCritic = env.composerNode.querySelector('[data-acp-focus="role-critic"]');
  assert.ok(roleCritic, "Critic role checkbox should render after project role settings load");
  roleCritic.click();
  const mainCritic = env.composerNode.querySelector('[data-acp-focus="main-critic"]');
  assert.ok(mainCritic, "Main critic checkbox should render once Critic role is enabled");
  mainCritic.click();

  const beforeDrafts = env.storage.getItem("codex-linux-acp-turn-picker-drafts-v1");
  const beforeSelection = JSON.stringify(env.picker.getSelection("task-1"));

  // Round-trip: classic -> ledger -> classic -> ledger
  env.picker.setCouncilLayout("ledger", { ownerNode: env.composerNode });
  assert.equal(env.composerNode.getAttribute("data-acp-layout"), "ledger");
  assert.equal(env.storage.getItem("codex-linux-acp-turn-picker-drafts-v1"), beforeDrafts);
  assert.equal(JSON.stringify(env.picker.getSelection("task-1")), beforeSelection);
  assert.equal(env.composerNode.querySelector('[data-acp-view-choice="advanced"]').getAttribute("aria-pressed"), "true");
  assert.equal(env.composerNode.querySelector('[data-acp-focus="selection-scope-turn"]').getAttribute("aria-pressed"), "true");
  assert.equal(env.composerNode.querySelector('[data-acp-focus="main-critic"]').checked, true);

  env.picker.setCouncilLayout("classic", { ownerNode: env.composerNode });
  assert.equal(env.composerNode.getAttribute("data-acp-layout"), "classic");
  assert.equal(JSON.stringify(env.picker.getSelection("task-1")), beforeSelection);

  env.picker.setCouncilLayout("ledger", { ownerNode: env.composerNode });
  assert.equal(env.composerNode.getAttribute("data-acp-layout"), "ledger");
  assert.equal(JSON.stringify(env.picker.getSelection("task-1")), beforeSelection);
  const fastInLedger = env.composerNode.querySelector('[data-acp-focus="codex-acp:fast-mode"]');
  assert.equal(fastInLedger.checked, true);
  assert.equal(env.composerNode.querySelector('[data-acp-focus="main-critic"]').checked, true);
  assert.equal(env.storage.getItem("codex-linux-acp-council-presets-v1"), null);
});

test("ACP-off preview omits New and Back to classic in both Classic and New layouts", async () => {
  for (const initialHostLayout of ["classic", "ledger"]) {
    const env = mountEnvironment({ acpEnabled: false, initialHostLayout, initialHostLayoutSource: "file" });
    await flushMicrotasks();

    assert.equal(env.composerNode.querySelector('[data-acp-layout-switch="to-ledger"]'), null, `${initialHostLayout} ACP-off must omit to-ledger`);
    assert.equal(env.composerNode.querySelector('[data-acp-layout-switch="to-classic"]'), null, `${initialHostLayout} ACP-off must omit to-classic`);
    assert.ok(env.composerNode.querySelector("[data-acp-startup-switch]"), "the per-chat startup toggle remains reachable");
    // The app-wide choice moved to the application settings.
    assert.equal(env.composerNode.querySelector("[data-acp-global-switch]"), null,
      "the picker exposes no app-wide toggle");
  }
});

test("Classic Next Send keeps role controls with the status while reloading the council", async () => {
  const env = mountEnvironment();
  await flushMicrotasks();
  env.composerNode.querySelector("[data-acp-open-panel]").click();
  const load = () => env.composerNode.querySelector('[data-acp-preset-action="project-council"]');
  load().click();
  await flushMicrotasks();
  load().click();
  assert.equal(load().disabled, true);
  const summary = env.composerNode.querySelector("[data-acp-classic-next-summary]");
  const status = summary.querySelector("[data-acp-turn-status]");
  const roles = summary.querySelector("[data-acp-next-role-list]");
  assert.ok(roles, "the role preview belongs beside its status inside the summary");
  assert.equal(summary.children.indexOf(roles) + 1, summary.children.indexOf(status));
  await flushMicrotasks();
  assert.equal(load().disabled, false);
});

test("a first Send draft shows an enabled Check eligibility without waiting for project council discovery", async () => {
  for (const initialHostLayout of ["classic", "ledger"]) {
    let resolvePresence;
    const pendingPresence = new Promise(resolve => { resolvePresence = resolve; });
    const presenceRequests = [];
    const agent = {
      ...buildRichAgents()[0],
      eligible: false,
      status: "project-check-required",
      reason: "Choose Check eligibility to verify this agent.",
    };
    const env = mountEnvironment({
      taskId: null, acpEnabled: false, acpAppWideEnabled: false,
      initialHostLayout, initialHostLayoutSource: "file", agents: [agent],
      projectCouncilPresence: request => { presenceRequests.push(request); return pendingPresence; },
    });
    await flushMicrotasks();
    env.composerNode.querySelector("[data-acp-startup-switch]").click();
    await flushMicrotasks();
    const open = env.composerNode.querySelector("[data-acp-open-panel]") ||
      env.composerNode.querySelector('[data-acp-ledger-toggle="expand"]');
    open.click();

    const check = () => env.composerNode.querySelector('[data-acp-agent-action="check-eligibility"]');
    assert.ok(check(), "the existing action is visible before the project lookup settles");
    // A known project runs the check on demand; it needs no council discovery.
    assert.equal(check().disabled, false, "the project check does not wait for council discovery");
    assert.match(check().textContent, /Check eligibility/);
    assert.doesNotMatch(env.composerNode.textContent, /Preparing eligibility check/);
    // Enabling the draft asks about the project once for council discovery and
    // once for its branch; both go to the same project and neither reads files.
    assert.equal(presenceRequests.length, 2, "enabling the draft starts one council lookup and one branch lookup");
    assert.equal(new Set(presenceRequests.map(request => request.projectRoot)).size, 1);
    assert.ok(presenceRequests.every(request => !request.checkFiles));
    check().click();
    await flushMicrotasks();
    assert.deepEqual(env.calls.retryAgent.map(request => request.kind), [agent.kind],
      "the check runs while council discovery is still pending");

    resolvePresence({ present: true });
    await flushMicrotasks();
    assert.equal(check().disabled, false);
    check().click();
    await flushMicrotasks();
    assert.deepEqual(env.calls.retryAgent.map(request => request.kind), [agent.kind, agent.kind]);
  }
});

test("a first Send draft keeps Check eligibility disabled while the check cannot run yet", async () => {
  for (const initialHostLayout of ["classic", "ledger"]) {
    const agent = {
      ...buildRichAgents()[0],
      eligible: false,
      status: "project-check-required",
      reason: "Choose Check eligibility to verify this agent.",
    };
    const env = mountEnvironment({
      taskId: null, acpEnabled: false, acpAppWideEnabled: false,
      initialHostLayout, initialHostLayoutSource: "file", agents: [agent],
    });
    // Without a host check the action can only wait for eligibility to be prepared.
    delete env.bridge.retryAgent;
    await flushMicrotasks();
    env.composerNode.querySelector("[data-acp-startup-switch]").click();
    await flushMicrotasks();
    const open = env.composerNode.querySelector("[data-acp-open-panel]") ||
      env.composerNode.querySelector('[data-acp-ledger-toggle="expand"]');
    open.click();
    await flushMicrotasks();
    const check = () => env.composerNode.querySelector('[data-acp-agent-action="check-eligibility"]');
    assert.ok(check(), "the action is visible while eligibility is prepared");
    assert.equal(check().disabled, true);
    assert.match(check().textContent, /Check eligibility/);
    assert.match(env.composerNode.textContent, /Preparing eligibility check/);
    check().click();
    await flushMicrotasks();
    assert.deepEqual(env.calls.retryAgent, []);
  }
});

test("a prepared first Send draft can turn ACP off without writing a host setting", async () => {
  for (const initialHostLayout of ["classic", "ledger"]) {
    const env = mountEnvironment({
      taskId: null, acpEnabled: false, acpAppWideEnabled: false, initialHostLayout, initialHostLayoutSource: "file",
    });
    await flushMicrotasks();
    const startup = () => env.composerNode.querySelector("[data-acp-startup-switch]");
    assert.equal(startup().textContent, "Set up ACP for first Send");
    startup().click();
    await flushMicrotasks();
    const open = env.composerNode.querySelector("[data-acp-open-panel]") ||
      env.composerNode.querySelector('[data-acp-ledger-toggle="expand"]');
    open.click();
    assert.equal(startup().getAttribute("aria-label"), "Turn off ACP for this draft");
    const availability = env.composerNode.querySelector('[data-acp-access-group="availability"]');
    const actions = availability.querySelector("[data-acp-startup-actions]");
    assert.ok(actions && startup().parentNode === actions);
    // The app-wide choice moved to the application settings.
    assert.equal(actions.querySelector("[data-acp-global-switch]"), null,
      "the availability row exposes no app-wide switch");
    startup().click();
    assert.equal(startup().textContent, "Set up ACP for first Send");
    assert.equal(env.calls.startup.length, 1);
    assert.equal(env.calls.startup[0].draftOnly, true);
    assert.equal(env.bridge.acpEnabled, true);
    assert.equal(env.bridge.acpAppWideEnabled, false);
    const send = env.picker.wrap(async () => "plain send", null);
    assert.equal(await send(), "plain send");
    startup().click();
    await flushMicrotasks();
    assert.equal(env.calls.startup.length, 2);
    assert.equal(env.calls.startup[1].draftOnly, true);
  }
});

test("New layout parity: collapsed choice summaries, Manage council 4 clusters, danger confirmations, roles ledger, unique IDs, and CSS", async () => {
  const agents = buildRichAgents();
  agents.push({
    kind: "pi",
    label: "Pi",
    eligible: false,
    status: "unavailable",
    reason: "Needs sign-in",
    catalogRevision: "a".repeat(64),
    runtimeRevision: "a".repeat(64),
    modelOptions: [],
    capabilities: null,
  });
  const env = mountEnvironment({
    agents,
    initialHostLayout: "ledger",
    initialHostLayoutSource: "file",
    workbenchOpen: true,
    grantStatus: {
      state: "active",
      threadId: "task-1",
      turnId: "turn-99",
      retainedForkCount: 1,
      retainedForks: [
        { kind: "codex-acp", modelId: "gpt-5.3-codex", effortId: "high", targetMode: "isolated-worktree", accessMode: "sandboxed" },
      ],
      agents: [
        { kind: "codex-acp", modelId: "gpt-5.3-codex", effortId: "high", targetMode: "isolated-worktree", accessMode: "sandboxed" },
      ],
    },
  });
  await flushMicrotasks();

  // Open Composer in New layout
  env.composerNode.querySelector('[data-acp-ledger-toggle="expand"]').click();
  await flushMicrotasks();

  // Enable Codex CLI + pick model/effort + Fast mode
  env.composerNode.querySelector('[data-acp-focus="codex-acp:select-agent"]').click();
  await flushMicrotasks();
  const modelSel = env.composerNode.querySelector('[data-acp-focus="codex-acp:model"]');
  modelSel.value = "gpt-5.3-codex";
  modelSel.dispatchEvent({ type: "change", currentTarget: modelSel });
  const effortSel = env.composerNode.querySelector('[data-acp-focus="codex-acp:effort"]');
  effortSel.value = "high";
  effortSel.dispatchEvent({ type: "change", currentTarget: effortSel });
  await flushMicrotasks();
  env.composerNode.querySelector('[data-acp-focus="codex-acp:fast-mode"]').click();

  // Collapse choice card 1 and verify choice settings summary shows in BOTH Composer and Workbench
  const codexCard = env.composerNode.querySelector('[data-acp-agent-card="codex-acp"]');
  const choiceToggle = codexCard.querySelector("[data-acp-model-choice-toggle]");
  assert.ok(choiceToggle, "choice toggle button should render");
  choiceToggle.click();
  await flushMicrotasks();

  const workbenchCodexCard = env.workbenchNode.querySelector('[data-acp-agent-card="codex-acp"]');
  assert.equal(workbenchCodexCard.querySelector("[data-acp-choice-card]").getAttribute("data-acp-expanded"), "false");
  const summaryNode = workbenchCodexCard.querySelector("[data-acp-choice-settings-summary]");
  assert.ok(summaryNode, "Workbench collapsed choice card should display choice settings summary");
  assert.match(summaryNode.textContent, /Fast mode On/);
  assert.match(summaryNode.textContent, /Slow model On/);
  assert.match(summaryNode.textContent, /Auto-compact On/);

  // Re-expand choice card 1 to confirm expanded state toggles back on both surfaces
  env.composerNode.querySelector('[data-acp-agent-card="codex-acp"]').querySelector("[data-acp-model-choice-toggle]").click();
  await flushMicrotasks();
  assert.equal(
    env.workbenchNode.querySelector('[data-acp-agent-card="codex-acp"]').querySelector("[data-acp-choice-card]").getAttribute("data-acp-expanded"),
    "true"
  );

  const composerCodexCard = () => env.composerNode.querySelector('[data-acp-agent-card="codex-acp"]');
  composerCodexCard().querySelector("[data-acp-add-choice]").click();
  composerCodexCard().querySelector("[data-acp-agent-toggle]").click();
  composerCodexCard().querySelector("[data-acp-agent-toggle]").click();
  const draftChoice = composerCodexCard().querySelector('[data-acp-extra-choice="2"]');
  assert.equal(draftChoice.getAttribute("data-acp-expanded"), "true");
  assert.equal(draftChoice.querySelector("[data-acp-model-choice-toggle]"), null);
  draftChoice.querySelector("[data-acp-remove-choice]").click();
  await flushMicrotasks();

  // Verify panel view Default vs Advanced jump links and sections
  assert.equal(env.composerNode.querySelector('[data-acp-ledger-jump="automation"]').hasAttribute("data-acp-advanced-view"), true);
  assert.equal(env.composerNode.querySelector('[data-acp-ledger-section="automation"]').hasAttribute("data-acp-advanced-view"), true);

  const jumpRoles = env.composerNode.querySelector('[data-acp-ledger-jump="roles"]');
  jumpRoles.click();
  assert.equal(jumpRoles.getAttribute("aria-current"), "true");

  // Roles ledger: enable Workhorse & Code reviewer, then verify Main self-review notice + Restore project defaults
  env.composerNode.querySelector('[data-acp-focus="role-workhorse"]').click();
  env.composerNode.querySelector('[data-acp-focus="role-code-reviewer"]').click();
  const mainWorkhorse = env.composerNode.querySelector('[data-acp-focus="main-workhorse"]');
  const mainReviewer = env.composerNode.querySelector('[data-acp-focus="main-code-reviewer"]');
  assert.ok(mainWorkhorse && mainReviewer);
  mainWorkhorse.click();
  mainReviewer.click();
  assert.ok(env.composerNode.querySelector("[data-acp-self-review]"), "Self-review warning must show in Roles ledger");
  env.composerNode.querySelector('[data-acp-focus="restore-role-members"]').click();
  assert.equal(env.composerNode.querySelector("[data-acp-self-review]"), null);

  // Manage council 4 clusters + discoverable disabled shortcuts
  for (const kind of ["project", "saved", "selection", "danger"]) {
    assert.ok(env.composerNode.querySelector(`[data-acp-cluster-kind="${kind}"]`), `Missing cluster ${kind}`);
  }
  assert.equal(env.composerNode.querySelector('[data-acp-preset-action="previous"]').disabled, true);
  assert.equal(env.composerNode.querySelector('[data-acp-preset-action="favourite"]').disabled, true);
  const retryBtn = env.composerNode.querySelector('[data-acp-preset-action="retry-unhealthy"]');
  assert.equal(retryBtn.disabled, false);

  // Inline Danger Confirmation for Revoke saved task council
  const revokeTaskBtn = env.composerNode.querySelector('[data-acp-preset-action="revoke-task"]');
  assert.ok(revokeTaskBtn);
  revokeTaskBtn.click();
  assert.ok(env.composerNode.querySelector('[data-acp-danger-confirm="revoke-task"]'));
  env.composerNode.querySelector('[data-acp-danger-cancel="revoke-task"]').click();
  assert.equal(env.calls.revokeTaskCouncil.length, 0);
  env.composerNode.querySelector('[data-acp-preset-action="revoke-task"]').click();
  env.composerNode.querySelector('[data-acp-danger-confirm-action="revoke-task"]').click();
  await flushMicrotasks();
  assert.equal(env.calls.revokeTaskCouncil.length, 1);

  // Inline Danger Confirmation for Revoke this turn's ACP access
  const revokeTurnBtn = env.composerNode.querySelector('[data-acp-preset-action="revoke"]');
  assert.ok(revokeTurnBtn);
  revokeTurnBtn.click();
  assert.ok(env.composerNode.querySelector('[data-acp-danger-confirm="revoke-turn"]'));
  env.composerNode.querySelector('[data-acp-danger-cancel="revoke-turn"]').click();
  assert.equal(env.calls.revokeGrant.length, 0);
  env.composerNode.querySelector('[data-acp-preset-action="revoke"]').click();
  env.composerNode.querySelector('[data-acp-danger-confirm-action="revoke-turn"]').click();
  await flushMicrotasks();
  assert.equal(env.calls.revokeGrant.length, 1);

  // Unique HTML IDs across Composer + Workbench simultaneously
  const ids = [...env.composerNode.querySelectorAll("[id]"), ...env.workbenchNode.querySelectorAll("[id]")]
    .map((el) => el.getAttribute("id"))
    .filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, "All DOM IDs must stay unique across Composer and Workbench");

  // CSS contract checks
  const styleText = env.composerNode.querySelector("style").textContent;
  assert.match(styleText, /@media \(prefers-reduced-motion:reduce\)/);
  assert.match(styleText, /light-dark\(/);
  assert.match(styleText, /\[data-codex-acp-turn-picker\]\[data-codex-acp-workbench\]\[data-acp-layout=ledger\] \[data-acp-ledger-surface\]\[data-acp-expanded="true"\]\{flex:1 1 0%\}/);
});

test("ACP off shows one How it works trigger with both help texts and two reachable setup controls", async () => {
  const env = mountEnvironment({ acpEnabled: false, initialHostLayout: "ledger", initialHostLayoutSource: "file" });
  await flushMicrotasks();
  for (const node of [env.composerNode, env.workbenchNode].filter(Boolean)) {
    const off = node.querySelector('[data-acp-ledger-off="true"]');
    assert.ok(off, "the ACP-off ledger surface renders");
    const triggers = off.querySelectorAll("[data-acp-council-hint]");
    assert.equal(triggers.length, 1, "exactly one How it works trigger in the ACP-off surface");
    const tooltip = triggers[0].querySelector('[role="tooltip"]');
    assert.ok(tooltip, "the trigger carries its tooltip");
    assert.match(tooltip.textContent, /(Enable ACP here to choose agents for this chat|Set up ACP to choose a council for your first Send)/);
    assert.match(tooltip.textContent, /Turning this on makes ACP available by default/,
      "the app-wide text is folded into the same outer tooltip");
    const setup = off.querySelector("[data-acp-startup-switch]");
    assert.ok(setup, "the per-chat setup control renders");
    assert.equal(setup.disabled, false, "the setup control stays reachable");
    // The app-wide choice moved to the application settings.
    assert.equal(off.querySelector("[data-acp-global-switch]"), null,
      "the ACP-off surface exposes no app-wide switch");
  }
});

test("New layout keeps New and Back out of the collapsed preview and exposes them after Open council", async () => {
  const env = mountEnvironment({ initialHostLayout: "ledger", initialHostLayoutSource: "file" });
  await flushMicrotasks();
  for (const node of [env.composerNode, env.workbenchNode].filter(Boolean)) {
    const bar = node.querySelector("[data-acp-ledger-collapsed-bar]");
    assert.ok(bar, "the collapsed preview renders by default");
    assert.equal(bar.querySelector("[data-acp-layout-switch]"), null, "collapsed preview has no layout control");
    const expand = bar.querySelector('[data-acp-ledger-toggle="expand"]');
    assert.ok(expand, "Open council remains in the collapsed preview");
    if (node === env.composerNode) {
      const workbench = bar.querySelector("[data-acp-workbench-action]");
      assert.ok(workbench, "the collapsed composer has a Workbench action");
      const actions = Array.from(bar.querySelector("[data-acp-ledger-head-actions]").children);
      assert.ok(actions.indexOf(expand) < actions.indexOf(workbench), "Open council precedes Open in Workbench");
    }
    expand.click();
    await flushMicrotasks();
    assert.equal(node.querySelector("[data-acp-ledger-collapsed-bar]"), null, "expansion replaces the preview");
    const head = node.querySelector("[data-acp-ledger-head]");
    assert.ok(head, "the expanded head renders");
    // The layout choice moved to the application settings.
    assert.equal(head.querySelector("[data-acp-layout-switch]"), null,
      "the expanded head offers no path back to classic");
  }
});

test("How it works stays a compact link inside ledger sections and keeps a visible focus ring", async () => {
  const env = mountEnvironment({ initialHostLayout: "ledger", initialHostLayoutSource: "file" });
  await flushMicrotasks();
  const css = env.composerNode.querySelector("style").textContent;
  assert.match(css, /\[data-acp-ledger-section\] :where\(button\):not\(\[data-acp-council-hint\]\)\{/,
    "the ledger section button reset does not wrap help links");
  assert.match(css, /\[data-acp-council-hint\]:focus-visible\{outline:2px solid Highlight/,
    "help links show a keyboard focus outline");
  assert.match(css, /\[data-acp-council-hint\]\{text-decoration:underline/, "help links read as links");
});

test("New section order, Agent cards default expansion with preserved collapse, card borders, and Activity overview styling", async () => {
  const env = mountEnvironment({
    agents: buildRichAgents(),
    workbenchOpen: true,
    storageSeed: { "codex-linux-acp-sections-grouped-v1": "true" },
    initialHostLayout: "ledger",
    initialHostLayoutSource: "file",
    grantStatus: {
      state: "active",
      threadId: "task-1",
      turnId: "turn-7",
      agents: [{ kind: "claude-code", modelId: "claude-opus", effortId: "high", targetMode: "read-only", accessMode: "sandboxed" }],
    },
  });
  await flushMicrotasks();

  env.composerNode.querySelector('[data-acp-ledger-toggle="expand"]').click();
  await flushMicrotasks();

  // Enable Codex CLI so Grant changes preview (conditional) is rendered, then switch to Advanced.
  env.composerNode.querySelector('[data-acp-focus="codex-acp:select-agent"]').click();
  await flushMicrotasks();
  env.composerNode.querySelector('[data-acp-view-choice="advanced"]').click();
  await flushMicrotasks();

  const sectionOrder = ["availability", "status", "view", "roles", "overview", "grant-diff", "automation", "shortcuts", "help", "errors", "access", "agents"];
  const jumpGroups = [
    ["availability", "status"],
    ["agents"],
    ["overview", "roles", "access", "grant-diff", "shortcuts"],
    ["automation", "errors", "help", "view"],
  ];
  for (const picker of [env.composerNode, env.workbenchNode]) {
    const order = Array.from(picker.querySelectorAll("[data-acp-ledger-section]"), node => node.getAttribute("data-acp-ledger-section"));
    assert.deepEqual(order, sectionOrder);
    const linkIds = scope => Array.from(scope.querySelectorAll("[data-acp-ledger-jump]"), node => node.getAttribute("data-acp-ledger-jump"));
    const rail = picker.querySelector("[data-acp-ledger-jump-rail]");
    const groups = Array.from(picker.querySelectorAll("[data-acp-ledger-jump-group]"), linkIds);
    const groupLabels = Array.from(picker.querySelectorAll("[data-acp-ledger-jump-group-label]"), label => label.textContent);
    if (picker === env.workbenchNode) {
      assert.equal(rail.getAttribute("data-acp-ledger-jump-layout"), "grouped");
      assert.deepEqual(groups, jumpGroups);
      assert.deepEqual(groupLabels, ["ACP readiness", "Agents", "Council", "Settings & help"]);
    } else {
      assert.equal(rail.getAttribute("data-acp-ledger-jump-layout"), "flat");
      assert.deepEqual(groups, []);
      assert.deepEqual(groupLabels, []);
      assert.deepEqual(linkIds(rail), sectionOrder, "inline links follow panel order");
    }
    assert.equal(rail.querySelector("[data-acp-ledger-jump-label]").textContent, "Sections");
    assert.equal(rail.children[0].textContent.startsWith("Sections"), true, "heading comes before the links");
    assert.ok(rail.children[1].hasAttribute("data-acp-ledger-jump-list"));
  }

  // Agent cards starts expanded, preserves explicit collapse across rerender, and keeps per-agent Show settings.
  const agentsSec = () => env.composerNode.querySelector('[data-acp-ledger-section="agents"]');
  assert.equal(agentsSec().getAttribute("data-acp-expanded"), "true", "Agent cards must start expanded");
  const settingsCard = env.composerNode.querySelector('[data-acp-agent-card="muse"]');
  const settingsBtn = settingsCard.querySelector("[data-acp-agent-toggle]");
  assert.ok(settingsBtn, "per-agent settings toggle remains reachable");
  settingsBtn.click();
  await flushMicrotasks();
  assert.equal(env.composerNode.querySelector('[data-acp-agent-card="muse"]').getAttribute("data-acp-expanded"), "true");

  const collapseCardsBtn = agentsSec().querySelector('[data-acp-focus="agents-roster-toggle"]');
  assert.equal(collapseCardsBtn.textContent, "Collapse");
  assert.equal(collapseCardsBtn.getAttribute("aria-label"), "Collapse agent cards");
  collapseCardsBtn.click();
  await flushMicrotasks();
  assert.equal(agentsSec().getAttribute("data-acp-expanded"), "false", "explicit user collapse must collapse Agent cards");
  const collapsedCardsBtn = agentsSec().querySelector('[data-acp-focus="agents-roster-toggle"]');
  assert.equal(collapsedCardsBtn.textContent, "Expand");
  assert.equal(collapsedCardsBtn.getAttribute("aria-label"), "Expand agent cards");

  // Trigger another UI render and confirm collapse persists.
  env.composerNode.querySelector('[data-acp-view-choice="default"]').click();
  await flushMicrotasks();
  assert.equal(agentsSec().getAttribute("data-acp-expanded"), "false", "collapsed Agent cards must persist across rerenders");

  const workbenchAgents = () => env.workbenchNode.querySelector('[data-acp-ledger-section="agents"]');
  assert.equal(workbenchAgents().getAttribute("data-acp-expanded"), "true", "collapsing inline must keep Workbench cards open");
  workbenchAgents().querySelector("[data-acp-agents-roster-toggle]").click();
  for (const view of [env.composerNode, env.workbenchNode]) {
    assert.equal(view.querySelector('[data-acp-ledger-section="agents"]').getAttribute("data-acp-expanded"), "false");
    view.querySelector('[data-acp-ledger-toggle="collapse"]').click();
    view.querySelector('[data-acp-ledger-toggle="expand"]').click();
    await flushMicrotasks();
    assert.equal(view.querySelector('[data-acp-ledger-section="agents"]').getAttribute("data-acp-expanded"), "true");
  }

  const css = env.composerNode.querySelector("style").textContent;
  assert.match(css, /\[data-acp-agent-card\]\{[^}]*border:1px solid var\(--acp-agent-card-border\)/);
  assert.match(css, /\[data-acp-layout=ledger\] \[data-acp-agent-card\]\{[^}]*border:1px solid var\(--acp-v2-agent-card-border\)/);
  assert.match(css, /\[data-acp-layout=ledger\] \[data-acp-ledger-jump-rail\]\{[^}]*background:light-dark\(#eaf2fa,#1d2836\)/);
  assert.match(css, /\[data-acp-ledger-jump-rail\]\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
  assert.match(css, /\[data-acp-ledger-jump-list\]\{display:flex;flex-wrap:wrap/);
  assert.match(css, /@container \(max-width:839px\)\{[^}]*\[data-acp-ledger-jump-layout=grouped\]/);
  assert.match(css, /\[data-acp-ledger-section-pair\]\{[^}]*align-items:start/);
  assert.match(css, /\[data-acp-layout=ledger\] \[data-acp-ledger-cluster\]\{[^}]*border:1\.2px solid var\(--acp-v2-overview-subborder\)/);
  assert.doesNotMatch(css, /linear-gradient|codexAcpNewPillShimmer|box-shadow:inset 3px 0/);
});

test("Six UI polish fixes: choice/roster dotted dividers, badge states, Current access badges, compact member-info, and Add choice states", async () => {
  const env = mountEnvironment({
    agents: buildRichAgents(),
    initialHostLayout: "ledger",
    initialHostLayoutSource: "file",
    planAutoApproval: { available: true, enabled: true, revision: "00000000-0000-4000-8000-000000000001" },
    autoApprovePlans: true,
    autopilotMode: {
      enabled: true,
      revision: "a".repeat(36),
      includeUnstarted: false,
      allowAll: false,
      choices: [{ kind: "codex-acp", modelId: "gpt-5.3-codex", effortId: "high", targetMode: "read-only", accessMode: "sandboxed", toolNetworkDisabled: false, liveSessionCount: 1, selected: true }],
    },
    grantStatus: {
      state: "active",
      threadId: "task-1",
      turnId: "turn-42",
      diagnostics: ["host-resource-summary"],
      agents: [{ kind: "codex-acp", modelId: "gpt-5.3-codex", effortId: "high", targetMode: "isolated-worktree", accessMode: "sandboxed" }],
    },
  });
  await flushMicrotasks();

  env.composerNode.querySelector('[data-acp-ledger-toggle="expand"]').click();
  await flushMicrotasks();
  env.composerNode.querySelector('[data-acp-focus="codex-acp:select-agent"]').click();
  await flushMicrotasks();
  env.composerNode.querySelector('[data-acp-view-choice="advanced"]').click();
  await flushMicrotasks();

  const css = env.composerNode.querySelector("style").textContent;
  assert.match(css, /\[data-acp-choice-access-workspace\]\) > :is\(span,\[data-acp-choice-heading\]\) \+ span:where\(:not\(\[data-acp-choice-twin\]\)\)\{[^}]*border-top:1px dotted/);
  assert.match(css, /\[data-acp-choice-card\]\[data-acp-expanded=true\] \[data-acp-model-choice-body\]\{[^}]*border-top:1px dotted/);
  assert.match(css, /\[data-acp-member-role\] ol > \[data-acp-model-chip\] \+ \[data-acp-model-chip\]\{[^}]*border-top:1px dotted/);
  assert.match(css, /\[data-acp-ledger-section\] button\[data-acp-member-info\]\{[^}]*width:20px;min-width:20px;height:20px;min-height:20px/);
  assert.match(css, /\[data-acp-ledger-section\] button\[data-acp-add-choice\]:not\(:disabled\)\{[^}]*border-color:/);
  assert.match(css, /\[data-acp-ledger-section\] button\[data-acp-add-choice\]:not\(:disabled\):hover\{/);
  assert.match(css, /\[data-acp-ledger-section\] button\[data-acp-add-choice\]:not\(:disabled\):focus-visible\{/);
  assert.match(css, /\[data-acp-ledger-section\] button\[data-acp-add-choice\]:disabled\{[^}]*border-style:dashed/);
  assert.match(css, /\[data-acp-add-choice\]:not\(:disabled\):focus-visible\{/);
  assert.match(css, /\[data-codex-acp-turn-picker\] \[data-acp-current-access\]\{display:flex;align-items:baseline;align-content:flex-start;flex-wrap:wrap;gap:6px 8px/);
  assert.match(css, /\[data-acp-current-access-badges\]\{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 8px/);
  assert.match(css, /\[data-acp-ledger-chip=advanced\]\{/);
  assert.match(css, /\[data-acp-ledger-chip=autopilot\]\{/);
  assert.match(css, /\[data-acp-disclosure-count\]\[data-acp-count-state=selected\]\{/);

  const grantDiff = env.composerNode.querySelector('[data-acp-ledger-section="grant-diff"]');
  assert.ok(grantDiff?.querySelector('[data-acp-ledger-chip="advanced"]'));
  const autoSec = env.composerNode.querySelector('[data-acp-ledger-section="automation"]');
  assert.ok(autoSec.querySelector('[data-acp-ledger-chip="advanced"]'));
  assert.equal(autoSec.querySelector('[data-acp-ledger-chip="auto-approve"]')?.getAttribute("data-acp-chip-state"), "active");
  assert.equal(autoSec.querySelector('[data-acp-ledger-chip="autopilot"]')?.getAttribute("data-acp-chip-state"), "active");
  const rosterCount = autoSec.querySelector("[data-acp-autopilot-roster]")
    ?.querySelector("[data-acp-disclosure-count]");
  assert.equal(rosterCount?.getAttribute("data-acp-count-state"), "selected");

  const accessBadges = env.composerNode.querySelector('[data-acp-ledger-boundary-cell="current-access"]')
    ?.querySelector("[data-acp-current-access-badges]");
  assert.ok(accessBadges?.querySelector('[data-acp-ledger-chip="access"]'));
  assert.ok(accessBadges?.querySelector('[data-acp-ledger-chip="turn"]'));
  assert.equal(env.composerNode.querySelector('[data-acp-preview-part="host-diagnostics-current"]')?.getAttribute("data-acp-diagnostics-selected"), "true");

  const nextSend = env.composerNode.querySelector('[data-acp-ledger-boundary-cell="next-send"]');
  const nextWrites = nextSend?.querySelector('[data-acp-preview-part="writes"]');
  const nextDraft = nextSend?.querySelector('[data-acp-preview-part="draft"]');
  assert.ok(nextWrites && !nextWrites.textContent.startsWith(" · "), "Ledger Next Send write chip omits dot prefix");
  assert.ok(nextDraft && !nextDraft.textContent.startsWith(" · "), "Ledger Next Send draft chip omits dot prefix");

  const agentsChip = env.composerNode.querySelector('[data-acp-ledger-section="agents"]')
    ?.querySelector('[data-acp-ledger-chip="count"]');
  assert.equal(agentsChip?.getAttribute("data-acp-chip-state"), "selected");

  // Deselect active agent -> Next Send & Agent cards report inactive badge state cleanly.
  env.composerNode.querySelector('[data-acp-focus="codex-acp:select-agent"]').click();
  await flushMicrotasks();
  assert.equal(env.composerNode.querySelector('[data-acp-ledger-section="agents"]')
    ?.querySelector('[data-acp-ledger-chip="count"]')?.getAttribute("data-acp-chip-state"), "inactive");
  assert.equal(env.composerNode.querySelector('[data-acp-ledger-boundary-cell="next-send"]')
    ?.querySelector('[data-acp-preview-part="selection"]')?.getAttribute("data-acp-selection-state"), "inactive");
  const rolesChip = env.composerNode.querySelector('[data-acp-ledger-section="roles"]')
    ?.querySelector('[data-acp-ledger-chip="roles"]');
  assert.equal(rolesChip?.textContent, "0 enabled");
  assert.equal(rolesChip?.getAttribute("data-acp-chip-state"), "inactive");

  // The layout choice moved to the application settings, so the picker offers
  // no layout switch. The surface still follows the stored choice.
  assert.equal(env.composerNode.querySelector("[data-acp-layout-switch]"), null,
    "the picker exposes no layout switch");
  env.picker.setCouncilLayout("classic", { ownerNode: env.composerNode });
  await flushMicrotasks();
  assert.equal(env.composerNode.querySelector("[data-acp-agents-roster-count]")?.getAttribute("data-acp-count-state"), "inactive");
});

test("Sections jump rail stays above the scroll body and ACP status holds the moved chips", async () => {
  const env = mountEnvironment({
    agents: buildRichAgents(),
    initialHostLayout: "ledger",
    initialHostLayoutSource: "file",
  });
  await flushMicrotasks();
  for (const node of [env.composerNode, env.workbenchNode].filter(Boolean)) {
    node.querySelector('[data-acp-ledger-toggle="expand"]').click();
  }
  await flushMicrotasks();
  for (const node of [env.composerNode, env.workbenchNode].filter(Boolean)) {
    const head = node.querySelector("[data-acp-ledger-head]");
    assert.ok(head, "expanded head renders");
    assert.equal(head.children.length, 2, "head holds title/actions plus Sections rail");
    assert.ok(head.children[0].hasAttribute("data-acp-ledger-action-row"), "first child is title/actions");
    assert.ok(head.children[1].hasAttribute("data-acp-ledger-jump-rail"), "Sections rail sits immediately below title/actions");
    assert.equal(head.querySelector("[data-acp-ledger-indicators]"), null, "status chips leave the sticky header");
    assert.ok(head.querySelector('[data-acp-ledger-jump="status"]'), "status shortcut lives in the header rail");
    const scroll = node.querySelector("[data-acp-ledger-scroll]");
    assert.ok(scroll, "scroll body renders");
    assert.equal(scroll.querySelector("[data-acp-ledger-jump-rail]"), null, "Sections rail is outside the scroll body");
    const sections = [...node.querySelectorAll("[data-acp-ledger-section]")].map((s) => s.getAttribute("data-acp-ledger-section"));
    assert.equal(sections[0], "availability", "availability stays first");
    assert.equal(sections[1], "status", "status follows availability");
    const statusSection = node.querySelector('[data-acp-ledger-section="status"]');
    assert.ok(statusSection, "dedicated ACP status section renders");
    assert.ok(statusSection.querySelector("[data-acp-ledger-indicators]"), "status section reuses the indicators container");
    assert.ok(statusSection.querySelector("[data-acp-ledger-pill-grid]"), "status section keeps the pill grid");
    assert.ok(statusSection.querySelector('[data-acp-ledger-chip="status"]'), "status chip moved intact");
    const statusPair = scroll.querySelector('[data-acp-ledger-section-pair="status"]');
    assert.equal(statusPair.querySelector('[data-acp-ledger-section="status"]'), statusSection);
    assert.ok(statusPair.querySelector('[data-acp-ledger-section="availability"]'), "availability shares the status row");
    assert.equal(scroll.querySelector('[data-acp-ledger-section="status"]'), statusSection, "status section lives in the scroll body");
    // Header actions are preserved alongside the rail.
    assert.ok(head.querySelector('[data-acp-ledger-head-actions]'), "header actions render");
    assert.ok(head.querySelector('[data-acp-ledger-toggle="collapse"]'), "Collapse stays in the header");
    const jumpStatus = head.querySelector('[data-acp-ledger-jump="status"]');
    scroll.scrollTop = 40;
    scroll.currentCSSZoom = node === env.workbenchNode ? 1.25 : 1;
    scroll.getBoundingClientRect = () => ({ top: 180 });
    statusSection.getBoundingClientRect = () => ({ top: 180 + (160 - scroll.scrollTop) * scroll.currentCSSZoom });
    const workbenchScroller = node === env.workbenchNode
      ? { scrollTop: 71, getBoundingClientRect: () => ({ top: 100 }) }
      : null;
    if (workbenchScroller) {
      node.closest = selector => selector === "[data-acp-workbench-scroll]" ? workbenchScroller : null;
    }
    jumpStatus.click();
    assert.equal(jumpStatus.getAttribute("aria-current"), "true", "status shortcut marks current");
    assert.equal(scroll.scrollTop, 148, "status heading lands 12 px below the scroll viewport in either surface");
    assert.equal(statusSection.getAttribute("data-acp-ledger-selected"), "true");
    assert.equal(statusPair.querySelector('[data-acp-ledger-section="availability"]').getAttribute("data-acp-ledger-selected"), "false");
    jumpStatus.click();
    assert.equal(scroll.scrollTop, 148, "repeated jumps keep the same scroll position");
    if (workbenchScroller) assert.equal(workbenchScroller.scrollTop, 71, "the surrounding Workbench stays in place");
  }
});

test("Workbench Sections Grouped and Floating options are independent, remembered, and leave inline alone", async () => {
  const GROUPED = "codex-linux-acp-sections-grouped-v1";
  const FLOATING = "codex-linux-acp-sections-floating-v1";
  const mount = async (storageSeed) => {
    const env = mountEnvironment({
      agents: buildRichAgents(), workbenchOpen: true, storageSeed,
      initialHostLayout: "ledger", initialHostLayoutSource: "file",
    });
    await flushMicrotasks();
    for (const node of [env.composerNode, env.workbenchNode]) node.querySelector('[data-acp-ledger-toggle="expand"]')?.click();
    await flushMicrotasks();
    return env;
  };
  const links = (node) => Array.from(node.querySelectorAll("[data-acp-ledger-jump]"),
    (link) => [link.getAttribute("data-acp-ledger-jump"), link.hasAttribute("data-acp-advanced-view")].join(":"));
  const check = (env, grouped, floating) => {
    const node = env.workbenchNode;
    const rail = node.querySelector("[data-acp-ledger-jump-rail]");
    const scroll = node.querySelector("[data-acp-ledger-scroll]");
    assert.equal(rail.getAttribute("data-acp-ledger-jump-layout"), grouped ? "grouped" : "flat");
    assert.equal(node.querySelectorAll("[data-acp-ledger-jump-group]").length > 0, grouped);
    assert.equal(node.querySelectorAll("[data-acp-ledger-jump-rail]").length, 1);
    assert.equal(rail.parentNode === node.querySelector("[data-acp-ledger-head]"), floating);
    assert.equal(scroll.children[0] === rail, !floating);
    assert.equal(node.querySelector('[data-acp-ledger-jump-option="grouped"]').checked, grouped);
    assert.equal(node.querySelector('[data-acp-ledger-jump-option="floating"]').checked, floating);
    const inline = env.composerNode.querySelector("[data-acp-ledger-jump-rail]");
    assert.equal(inline.getAttribute("data-acp-ledger-jump-layout"), "flat");
    assert.equal(inline.parentNode, env.composerNode.querySelector("[data-acp-ledger-head]"));
    assert.equal(env.composerNode.querySelector("[data-acp-ledger-jump-option]"), null);
  };
  const toggle = async (env, name) => {
    const input = env.workbenchNode.querySelector(`[data-acp-ledger-jump-option="${name}"]`);
    input.focus();
    input.click();
    await flushMicrotasks();
    assert.equal(env.ui.document.activeElement,
      env.workbenchNode.querySelector(`[data-acp-ledger-jump-option="${name}"]`), "focus stays on the option");
  };

  const env = await mount({});
  check(env, false, true);
  assert.deepEqual(links(env.workbenchNode), links(env.composerNode), "ungrouped reuses the inline order and filtering");
  const allLinks = links(env.workbenchNode).sort();
  await toggle(env, "grouped");
  check(env, true, true);
  assert.deepEqual(links(env.workbenchNode).sort(), allLinks, "grouping keeps every link and its view filter");
  await toggle(env, "floating");
  check(env, true, false);
  assert.equal(env.workbenchNode.querySelector("[data-acp-ledger-scroll]").scrollTop, 0);
  env.workbenchNode.querySelector('[data-acp-ledger-jump="status"]').click();
  assert.equal(env.workbenchNode.querySelector('[data-acp-ledger-jump="status"]').getAttribute("aria-current"), "true");
  await toggle(env, "grouped");
  check(env, false, false);
  assert.equal(env.storage.getItem(GROUPED), "false");
  assert.equal(env.storage.getItem(FLOATING), "false");

  check(await mount({ [GROUPED]: "true" }), true, true);
  check(await mount({ [FLOATING]: "false" }), false, false);
  const synced = await mount({});
  synced.ui.dispatchWindow({ type: "storage", key: GROUPED, newValue: "true" });
  await flushMicrotasks();
  check(synced, true, true);
});

test("ACP status is first when ACP availability is absent", async () => {
  const env = mountEnvironment({
    agents: buildRichAgents(),
    initialHostLayout: "ledger",
    initialHostLayoutSource: "file",
    omitStartup: true,
  });
  await flushMicrotasks();
  for (const node of [env.composerNode, env.workbenchNode].filter(Boolean)) {
    node.querySelector('[data-acp-ledger-toggle="expand"]').click();
  }
  await flushMicrotasks();
  for (const node of [env.composerNode, env.workbenchNode].filter(Boolean)) {
    const sections = [...node.querySelectorAll("[data-acp-ledger-section]")].map((s) => s.getAttribute("data-acp-ledger-section"));
    assert.equal(sections.includes("availability"), false, "no availability section when the startup group is absent");
    assert.equal(sections[0], "status", "status is first when availability is absent");
    assert.equal(sections[1], "view", "view follows status when availability is absent");
    const statusPair = node.querySelector('[data-acp-ledger-section-pair="status"]');
    assert.ok(statusPair.querySelector('[data-acp-ledger-section="view"]'), "view shares the status row");
    assert.ok(node.querySelector('[data-acp-ledger-jump="status"]'), "status shortcut still renders");
    assert.ok(node.querySelector('[data-acp-ledger-section="status"]').querySelector('[data-acp-ledger-chip="status"]'), "status chips still moved intact");
  }
});

async function mountExpandedSurfaces(options = {}) {
  const env = mountEnvironment({
    agents: buildRichAgents(),
    initialHostLayout: "ledger",
    initialHostLayoutSource: "file",
    workbenchOpen: true,
    composerStats: true,
    ...options,
  });
  await flushMicrotasks();
  for (const node of [env.composerNode, env.workbenchNode]) {
    node.querySelector('[data-acp-ledger-toggle="expand"]')?.click();
  }
  await flushMicrotasks();
  env.composerNode.querySelector('[data-acp-focus="codex-acp:select-agent"]').click();
  await flushMicrotasks();
  return env;
}

function sectionState(node, id) {
  const section = node.querySelector(`[data-acp-ledger-section="${id}"]`);
  const toggle = section.querySelector(`[data-acp-ledger-section-toggle="${id}"]`);
  const body = section.querySelector(`[data-acp-ledger-section-body="${id}"]`);
  const open = section.getAttribute("data-acp-expanded") === "true";
  assert.equal(body.hidden, !open, `${id} body follows its disclosure`);
  assert.equal(toggle.textContent, open ? "Collapse" : "Expand");
  assert.equal(toggle.getAttribute("aria-expanded"), String(open));
  assert.match(toggle.getAttribute("aria-label"), open ? /^Collapse / : /^Expand /);
  return open;
}

test("Side-by-side sections open and close together from either header or the Sections links", async () => {
  const env = await mountExpandedSurfaces();
  env.composerNode.querySelector('[data-acp-view-choice="advanced"]').click();
  await flushMicrotasks();
  const pairs = [["availability", "status"], ["grant-diff", "composer-stats"]];
  for (const surface of ["composerNode", "workbenchNode"]) {
    const node = env[surface];
    for (const pair of pairs) {
      const assertPair = (open, why) => {
        for (const id of pair) assert.equal(sectionState(node, id), open, `${surface} ${id}: ${why}`);
      };
      assertPair(true, "pair starts open together");
      for (const id of pair) {
        const toggle = () => node.querySelector(`[data-acp-ledger-section-toggle="${id}"]`).click();
        toggle();
        await flushMicrotasks();
        assertPair(false, `collapsing ${id} leaves no stretched partner`);
        toggle();
        await flushMicrotasks();
        assertPair(true, `expanding ${id} opens its partner`);
        toggle();
        await flushMicrotasks();
        node.querySelector(`[data-acp-ledger-jump="${id}"]`).click();
        assertPair(true, `the ${id} link opens both in place`);
      }
    }
  }
});

test("A hidden advanced-only partner stays hidden and matches Composer stats when Advanced returns", async () => {
  const env = await mountExpandedSurfaces();
  const node = env.composerNode;
  const choose = async view => {
    env.composerNode.querySelector(`[data-acp-view-choice="${view}"]`).click();
    await flushMicrotasks();
  };
  const assertDefaultViewHidesDiff = () => {
    const diff = node.querySelector('[data-acp-ledger-section="grant-diff"]');
    assert.ok(diff.hasAttribute("data-acp-advanced-view"));
    assert.ok(node.querySelector('[data-acp-ledger-jump="grant-diff"]').hasAttribute("data-acp-advanced-view"));
    assert.equal(node.querySelector('[data-acp-ledger-section="composer-stats"]').hasAttribute("data-acp-advanced-view"), false);
  };
  await choose("default");
  assertDefaultViewHidesDiff();
  node.querySelector('[data-acp-ledger-section-toggle="composer-stats"]').click();
  await flushMicrotasks();
  assertDefaultViewHidesDiff();
  await choose("advanced");
  assert.equal(sectionState(node, "grant-diff"), false);
  assert.equal(sectionState(node, "composer-stats"), false);
  await choose("default");
  node.querySelector('[data-acp-ledger-jump="composer-stats"]').click();
  assertDefaultViewHidesDiff();
  await choose("advanced");
  assert.equal(sectionState(node, "grant-diff"), true);
  assert.equal(sectionState(node, "composer-stats"), true);
});

test("Every Sections link lands its section below the bar in both layouts, including repeated clicks", async () => {
  const env = await mountExpandedSurfaces();
  env.composerNode.querySelector('[data-acp-view-choice="advanced"]').click();
  await flushMicrotasks();
  const expected = ["availability", "status", "view", "roles", "overview", "grant-diff", "composer-stats", "automation", "shortcuts", "help", "errors", "access", "agents"];
  for (const node of [env.composerNode, env.workbenchNode]) {
    const links = Array.from(node.querySelectorAll("[data-acp-ledger-jump]"), link => link.getAttribute("data-acp-ledger-jump"));
    assert.deepEqual([...links].sort(), [...expected].sort(), "each section has one link");
    const scroll = node.querySelector("[data-acp-ledger-scroll]");
    scroll.getBoundingClientRect = () => ({ top: 180 });
    expected.forEach((id, index) => {
      const target = node.querySelector(`[data-acp-ledger-section="${id}"]`);
      target.getBoundingClientRect = () => ({ top: 180 + 100 * (index + 1) - scroll.scrollTop });
    });
    for (const id of [...expected, "help", "help", "help"]) {
      const want = 100 * (expected.indexOf(id) + 1) - 12;
      const link = node.querySelector(`[data-acp-ledger-jump="${id}"]`);
      scroll.scrollTop = 0;
      for (let click = 0; click < 3; click += 1) {
        link.click();
        assert.equal(scroll.scrollTop, want, `${id} click ${click + 1}`);
      }
      assert.equal(link.getAttribute("aria-current"), "true");
      assert.equal(node.querySelector(`[data-acp-ledger-section="${id}"]`).getAttribute("data-acp-ledger-selected"), "true");
    }
  }
});

// Scroll bodies that clamp scrollTop to their content like a browser does. The
// geometry sits on the element prototype so a redraw's new nodes have it too.
// Agent cards ends the content, and inline bottom padding extends it.
function fakeScrollGeometry(env, { viewport, tops, heights }) {
  const prototype = Object.getPrototypeOf(env.workbenchNode);
  const positions = new WeakMap();
  const basePadding = 12;
  const isScrollBody = element => element.hasAttribute("data-acp-ledger-scroll");
  const sectionId = element => element.getAttribute("data-acp-ledger-section");
  const within = (element, test) => {
    for (let at = element; at; at = at.parentNode) if (test(at)) return at;
    return null;
  };
  const heightOf = element => sectionId(element) === "agents" && element.getAttribute("data-acp-expanded") === "false"
    ? 60 : heights[sectionId(element)];
  const maximum = scroll => {
    const agents = scroll.querySelector('[data-acp-ledger-section="agents"]');
    const padding = parseFloat(scroll.style.paddingBottom) || basePadding;
    return agents ? Math.max(0, tops.agents + heightOf(agents) + padding - viewport) : 0;
  };
  const position = scroll => Math.min(positions.get(scroll) || 0, maximum(scroll));
  Object.defineProperty(prototype, "scrollTop", { configurable: true,
    get() { return isScrollBody(this) ? position(this) : 0; },
    set(value) { if (isScrollBody(this)) positions.set(this, Math.max(0, Math.min(value, maximum(this)))); } });
  Object.defineProperty(prototype, "clientHeight", { configurable: true,
    get() { return isScrollBody(this) ? viewport : 0; } });
  Object.defineProperty(prototype, "lastElementChild", { configurable: true,
    get() { return this.children.at(-1) || null; } });
  prototype.getBoundingClientRect = function () {
    const scroll = within(this.parentNode, element => element.hasAttribute?.("data-acp-ledger-scroll"));
    if (!scroll || !(sectionId(this) in tops)) return { top: 180, bottom: 180 + viewport };
    const top = 180 + tops[sectionId(this)] - position(scroll);
    return { top, bottom: top + heightOf(this) };
  };
  for (const node of [env.composerNode, env.workbenchNode]) {
    for (const element of [node.querySelector("[data-acp-ledger-scroll]")]) delete element.scrollTop;
  }
  return node => {
    const scroll = () => node.querySelector("[data-acp-ledger-scroll]");
    return { scroll, room: () => scroll().style.paddingBottom || "", gap: id => tops[id] - scroll().scrollTop };
  };
}

test("Late Sections targets get only the scroll room they need to land below the bar", async () => {
  const env = await mountExpandedSurfaces();
  // Content ends at 1300, so a 600 px viewport cannot scroll past 712 unaided.
  const surface = fakeScrollGeometry(env, { viewport: 600,
    tops: { help: 500, access: 900, agents: 1100 }, heights: { help: 200, access: 190, agents: 200 } });
  const node = env.workbenchNode;
  const geometry = surface(node);
  const link = id => node.querySelector(`[data-acp-ledger-jump="${id}"]`);
  assert.equal(geometry.room(), "", "no room before any jump");
  for (const [id, room] of [["agents", "388px"], ["access", "188px"], ["help", ""], ["agents", "388px"]]) {
    for (let click = 0; click < 3; click += 1) {
      link(id).click();
      assert.equal(geometry.gap(id), 12, `${id} click ${click + 1}`);
      assert.equal(geometry.room(), room, `${id} reserves only its shortfall`);
    }
  }
  assert.equal(surface(env.composerNode).room(), "", "a Workbench jump leaves Inline alone");

  const cards = async (label, room) => {
    const before = geometry.scroll();
    node.querySelector("[data-acp-agents-roster-toggle]").click();
    await flushMicrotasks();
    assert.notEqual(geometry.scroll(), before, "the toggle redraws the panel");
    assert.equal(geometry.room(), room, `${label} refits the room`);
    assert.equal(geometry.gap("agents"), 12, `${label} keeps Agent cards below the bar`);
  };
  await cards("Collapse", "528px");
  await cards("Expand", "388px");

  node.querySelector('[data-acp-ledger-toggle="collapse"]').click();
  await flushMicrotasks();
  node.querySelector('[data-acp-ledger-toggle="expand"]').click();
  await flushMicrotasks();
  assert.equal(geometry.room(), "", "reopening the panel starts without extra room");
});

test("Claude offers every ACP-verified model, including exact older IDs, and disables listed-only rows", async () => {
  // IDs a prompt-free Claude ACP probe returned. The host catalogue decides
  // what is offered; the renderer must not withhold a verified model by name.
  const verified = [
    "default", "opus", "fable", "sonnet", "haiku",
    "claude-fable-5-1", "claude-haiku-4-5-20251001", "claude-sonnet-5", "claude-opus-5",
    "claude-fable-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6",
  ];
  // Listed by the CLI but never made callable: one unchecked, one refused.
  const unchecked = { id: "listed-unchecked", label: "Listed unchecked" };
  const refused = { id: "listed-refused", label: "Listed refused",
    selectionFailure: { code: "REMOTE_ERROR", remoteCode: null } };
  const rows = verified.map((id) => ({ id, label: id }));
  const [codex] = buildRichAgents();
  const claude = {
    ...codex,
    kind: "claude-code",
    label: "Claude Code",
    modelOptions: rows.map((row) => ({ ...row, effortOptions: [{ id: "high", label: "High" }] })),
    availableModelCatalog: [unchecked, ...rows, refused],
    nativeWriteTuples: [],
  };
  const env = await mountExpandedSurfaces({ agents: [codex, claude] });
  const card = () => env.composerNode.querySelector('[data-acp-agent-card="claude-code"]');
  const modelSelect = (focus) => card().querySelector(`[data-acp-focus="${focus}"]`);
  // The first choice and added choices build their model lists separately.
  const checkModels = (focus) => {
    const select = modelSelect(focus);
    assert.ok(select, `${focus} is rendered`);
    assert.notEqual(select.value, "claude-fable-5", `${focus} has no saved choice keeping that row visible`);
    const offered = select.options.filter((option) => option.value);
    const ids = (disabled) => offered.filter((option) => option.disabled === disabled).map((option) => option.value);
    assert.deepEqual(ids(false), verified, `${focus} offers every verified model`);
    assert.deepEqual(ids(true), [unchecked.id, refused.id], `${focus} keeps listed-only models disabled`);
  };

  card().querySelector('[data-acp-focus="claude-code:select-agent"]').click();
  await flushMicrotasks();
  checkModels("claude-code:model");

  // Add choice appears only once the first choice has a model. Its access is
  // left alone: the model lists do not depend on it.
  const first = modelSelect("claude-code:model");
  first.value = "default";
  first.dispatchEvent({ type: "change", currentTarget: first });
  await flushMicrotasks();
  checkModels("claude-code:model");
  const add = card().querySelector("[data-acp-add-choice]");
  assert.ok(add && !add.disabled, "the chosen model makes Add choice available");
  add.click();
  await flushMicrotasks();
  checkModels("claude-code:choice:0:model");
});

test("reviewed checkout advanced section and Settings & help jump in Ledger", async () => {
  const env = mountEnvironment({ initialHostLayout: "ledger", workbenchOpen: true, projectScope: "project",
    storageSeed: { "codex-linux-acp-sections-grouped-v1": "true" } });
  await flushMicrotasks();
  env.composerNode.querySelector('[data-acp-ledger-toggle="expand"]').click();
  await flushMicrotasks();
  env.composerNode.querySelector('[data-acp-view-choice="advanced"]').click();
  await flushMicrotasks();
  for (const picker of [env.composerNode, env.workbenchNode]) {
    const checkout = picker.querySelector('[data-acp-ledger-section="checkout"]');
    assert.ok(checkout?.hasAttribute("data-acp-advanced-view"));
    assert.ok(checkout.querySelector("[data-acp-rebind]"));
    const jump = picker.querySelector('[data-acp-ledger-jump="checkout"]');
    assert.ok(jump?.hasAttribute("data-acp-advanced-view"));
    assert.equal(jump.textContent, "Checkout folder");
  }
  const help = Array.from(env.workbenchNode.querySelectorAll("[data-acp-ledger-jump-group]"))
    .find(group => group.querySelector("[data-acp-ledger-jump-group-label]")?.textContent === "Settings & help");
  assert.ok(help?.querySelector('[data-acp-ledger-jump="checkout"]'));

  const control = name => env.composerNode.querySelector(`[data-acp-focus="rebind:${name}"]`);
  control("open").click();
  const field = control("checkout-path");
  field.value = "/repo/new-checkout";
  field.dispatchEvent({ type: "input" });
  field.dispatchEvent({ type: "keydown", key: "Enter" });
  await flushMicrotasks();
  assert.ok(control("confirm"));
  assert.equal(env.ui.document.activeElement === control("confirm"), true);
  control("back").click();
  control("checkout-path").dispatchEvent({ type: "keydown", key: "Escape" });
  await flushMicrotasks();
  assert.equal(env.ui.document.activeElement === control("open"), true);
});

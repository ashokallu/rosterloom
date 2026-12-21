"use strict";

// Focused tests for compact Fast and Slow badges on collapsed ACP Activity
// session cards and corresponding Cost breakdown session cards.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTaskInlineFactory, acpTurnPickerFactory } = require("../patch.js");

const TASK_ID = "tier-badges-task";
const TURN_ID = "turn-tier-1";
const REVISION = "a".repeat(64);

function findAll(root, predicate, out = []) {
  for (const child of root.children || []) {
    if (child.tagName && predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}

const find = (root, predicate) => findAll(root, predicate)[0] ?? null;

class StubElement {
  set open(value) { this._open = !!value; }
  get open() { return this._open; }
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.isConnected = false;
    this.value = "";
    this._text = "";
    this.id = "";
    this._open = this.tagName === "DETAILS" ? false : true;
    this.disabled = false;
    this.hidden = false;
    this.checked = false;
    this.style = {};
    this.dataset = {};
  }
  set textContent(value) {
    this._text = String(value ?? "");
    this.children.forEach(child => { child.parentNode = null; child.isConnected = false; });
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map(child => child.textContent).join("");
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; }
  get childElementCount() { return this.children.length; }
  appendChild(child) {
    child.remove?.();
    child.parentNode = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }
  insertBefore(child, before) {
    child.remove?.();
    child.parentNode = this;
    child.isConnected = true;
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    return child;
  }
  append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    child.isConnected = false;
    return child;
  }
  replaceChildren(...nodes) {
    this._text = "";
    this.children.forEach(child => { child.parentNode = null; child.isConnected = false; });
    this.children = [];
    this.append(...nodes);
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some(child => child.contains?.(node));
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) {
    if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter(item => item !== fn);
  }
  fire(type, event = {}) {
    if (this.tagName === "DETAILS" && type === "toggle") this.open = !this.open;
    (this.listeners[type] || []).forEach(fn => fn({ currentTarget: this, target: this, preventDefault() {}, ...event }));
  }
  querySelectorAll(selector) {
    if (typeof selector !== "string") return [];
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, attr, val] = attrMatch;
      return findAll(this, node => val === undefined ? node.hasAttribute(attr) : node.getAttribute(attr) === val);
    }
    if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(selector)) {
      const upper = selector.toUpperCase();
      return findAll(this, node => node.tagName === upper);
    }
    return [];
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  scrollIntoView() {}
}

function createHarness({ children, slowModels = [], includeReadModelWait = true, failReadModelWait = false } = {}) {
  const listeners = {};
  const storage = new Map();
  const body = new StubElement("body");
  body.isConnected = true;
  const doc = {
    visibilityState: "visible",
    hidden: false,
    activeElement: null,
    body,
    createElement: tag => new StubElement(tag),
    createTextNode: text => ({ textContent: String(text ?? "") }),
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      if (listeners[type]) listeners[type] = listeners[type].filter(item => item !== fn);
    },
    dispatchEvent(event) {
      (listeners[event.type] || []).slice().forEach(fn => fn(event));
      return true;
    },
  };
  let waitReads = 0;
  let deferredReads = null;
  let currentSlowModels = slowModels.map(item => ({ ...item }));
  const bridge = {
    acpEnabled: true,
    acpEnabledForChat: () => true,
    acpAppWideEnabled: true,
    hasSend: true,
    hasList: true,
    hasRead: true,
    hasCancel: true,
    agents: [
      {
        kind: "codex-acp", label: "Codex CLI", eligible: true, status: "ready",
        catalogRevision: REVISION, runtimeRevision: REVISION,
        modelOptions: [{
          id: "gpt-6.1-sol", label: "GPT 6.1 Sol",
          supportsFastMode: true,
          fastModeOptions: [{ id: "off", label: "Off" }, { id: "on", label: "On" }],
          effortOptions: [{ id: "low", label: "Low" }, { id: "xhigh", label: "Extra High" }],
        }],
        capabilities: { readOnly: true },
      },
      {
        kind: "claude-code", label: "Claude Code", eligible: true, status: "ready",
        catalogRevision: REVISION, runtimeRevision: REVISION,
        modelOptions: [{ id: "sonnet-5.5", label: "Sonnet 5.5", effortOptions: [{ id: "high", label: "High" }] }],
        capabilities: { readOnly: true },
      },
    ],
    eligibleAgents: [{ kind: "codex-acp", label: "Codex CLI" }, { kind: "claude-code", label: "Claude Code" }],
    list: async () => ({
      children: children.map(item => ({ ...item })),
      costSummary: null,
      dispatchCapabilities: null,
      storedOnly: false,
    }),
    read: async ({ childId }) => ({
      child: children.find(item => item.childId === childId) || null,
      storedOnly: false,
    }),
    ...(includeReadModelWait ? {
      readModelWaitPreferences: async () => {
        waitReads += 1;
        if (deferredReads) return new Promise((resolve, reject) => deferredReads.push({ resolve, reject }));
        if (failReadModelWait) throw new Error("wait preferences unavailable");
        return { models: currentSlowModels.map(item => ({ ...item })) };
      },
      setModelWaitPreference: async ({ kind, modelId, slow }) => {
        currentSlowModels = currentSlowModels.filter(item => !(item.kind === kind && item.modelId === modelId));
        if (slow) currentSlowModels.push({ kind, modelId });
        return { models: currentSlowModels.map(item => ({ ...item })) };
      },
    } : {}),
  };

  const sandbox = {
    document: doc,
    window: null,
    globalThis: null,
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, val) => storage.set(key, String(val)),
      removeItem: key => storage.delete(key),
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Date,
    RegExp,
    Error,
    __codexLinuxAcpTaskUiBridge: bridge,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const inlineFactory = vm.runInContext(`(${acpTaskInlineFactory.toString()})`, sandbox);
  const pickerFactory = vm.runInContext(`(${acpTurnPickerFactory.toString()})`, sandbox);
  const inline = inlineFactory();
  const picker = pickerFactory();

  let mount = new StubElement("div");
  doc.body.appendChild(mount);
  const entryProps = inline.Entry({
    jsx: (_, props) => props,
    conversationId: TASK_ID,
    entries: [{ turn: { turnId: TURN_ID, status: "completed" } }],
  });
  entryProps.ref(mount);
  // Open Activity & Cost breakdown so both collapsed session cards and cost session cards render.
  const activityDetails = find(mount, n => n.tagName === "DETAILS");
  if (activityDetails && !activityDetails.open) activityDetails.fire("toggle");
  const sessionsDetails = find(mount, n => n.getAttribute("data-acp-sessions-section") !== null);
  if (sessionsDetails && !sessionsDetails.open) sessionsDetails.fire("toggle");
  const costDetails = find(mount, n => n.getAttribute("data-acp-cost-details") !== null);
  if (costDetails && !costDetails.open) costDetails.fire("toggle");
  const showClosed = find(mount, n => n.getAttribute("data-acp-closed-toggle") !== null || n.getAttribute("data-acp-closed-only-filter") !== null);
  if (showClosed && !showClosed.checked && showClosed.tagName === "INPUT") {
    showClosed.checked = true;
    showClosed.fire("change");
  }
  const closedBtn = find(mount, n => n.textContent === "Include closed");
  if (closedBtn && closedBtn.getAttribute("aria-pressed") !== "true") closedBtn.fire("click");

  async function flush() {
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    const activityDetails = find(mount, n => n.tagName === "DETAILS");
    if (activityDetails && !activityDetails.open) activityDetails.fire("toggle");
    const showClosedBtn = find(mount, n => n.tagName === "BUTTON" && n.textContent.startsWith("Show closed / unavailable"));
    if (showClosedBtn && showClosedBtn.getAttribute("aria-pressed") !== "true" && !showClosedBtn.disabled) {
      showClosedBtn.fire("click");
      for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
    }
    const costDetailsNow = find(mount, n => n.getAttribute("data-acp-cost-details") !== null);
    if (costDetailsNow && !costDetailsNow.open) {
      costDetailsNow.fire("toggle");
      for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
    }
    const costAll = find(mount, n => n.getAttribute("data-acp-cost-kind") === "all");
    if (costAll && !costAll.open) {
      costAll.fire("toggle");
      for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
    }
  }

  return {
    get mount() { return mount; },
    doc,
    picker,
    waitReads: () => waitReads,
    deferWaitReads() { return deferredReads = []; },
    failWaitReads() { failReadModelWait = true; },
    setStoredSlowModels(next) { currentSlowModels = next.map(item => ({ ...item })); },
    flush,
    release() { entryProps.ref(null); },
    // As React does: the node leaves the document, then a new one is mounted.
    async unmount() {
      mount.isConnected = false;
      entryProps.ref(null);
      await new Promise(resolve => setImmediate(resolve));
    },
    remount() {
      mount = new StubElement("div");
      doc.body.appendChild(mount);
      entryProps.ref(mount);
    },
    listenerCount: type => (listeners[type] || []).length,
  };
}

function makeChildren() {
  return [
    {
      childId: "ct_both",
      agentKind: "codex-acp",
      label: "[workhorse] Both Fast and Slow",
      parentTaskId: TASK_ID,
      originTurnId: TURN_ID,
      turnIds: [TURN_ID],
      status: "running",
      targetMode: "read-only",
      modelId: "gpt-6.1-sol",
      effortId: "low",
      fastMode: true,
      usageUsd: 0.12,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 1000, outputTokens: 250, source: "acp-usage-update" },
      usageSpeed: { meanTokensPerSecond: 145.2, method: "codex-request-window-v1", requestCount: 1 },
    },
    {
      childId: "ct_fast_only",
      agentKind: "codex-acp",
      label: "[workhorse] Fast only",
      parentTaskId: TASK_ID,
      originTurnId: TURN_ID,
      turnIds: [TURN_ID],
      status: "succeeded",
      targetMode: "read-only",
      modelId: "gpt-6.1-other",
      effortId: "low",
      fastMode: true,
      usageUsd: 0.08,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 900, outputTokens: 200, source: "acp-usage-update" },
      usageSpeed: { meanTokensPerSecond: 120.0, method: "codex-request-window-v1", requestCount: 1 },
    },
    {
      childId: "ct_slow_only",
      agentKind: "claude-code",
      label: "[reviewer] Slow only",
      parentTaskId: TASK_ID,
      originTurnId: TURN_ID,
      turnIds: [TURN_ID],
      status: "running",
      targetMode: "read-only",
      modelId: "sonnet-5.5",
      effortId: "high",
      usageUsd: 0.15,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 1500, outputTokens: 400, source: "acp-usage-update" },
      usageSpeed: { meanTokensPerSecond: 38.4, method: "claude-request-ref-v1", requestCount: 1 },
    },
    {
      childId: "ct_neither_high_tps",
      agentKind: "codex-acp",
      label: "[investigator] High effort and throughput without Fast or Slow",
      parentTaskId: TASK_ID,
      originTurnId: TURN_ID,
      turnIds: [TURN_ID],
      status: "running",
      targetMode: "read-only",
      modelId: "gpt-6.1-other",
      effortId: "xhigh",
      usageUsd: 0.2,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 2000, outputTokens: 500, source: "acp-usage-update" },
      usageSpeed: { meanTokensPerSecond: 210.5, method: "codex-request-window-v1", requestCount: 1 },
    },
    {
      childId: "ct_older_missing_fields",
      agentKind: "codex-acp",
      label: "[planner] Older session missing model and fastMode",
      parentTaskId: TASK_ID,
      originTurnId: TURN_ID,
      turnIds: [TURN_ID],
      status: "succeeded",
      targetMode: "read-only",
      usageUsd: 0.05,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 400, outputTokens: 100, source: "acp-usage-update" },
    },
  ];
}

test("collapsed session cards and Cost breakdown session cards render independent Fast Mode and Extended wait badges without inference", async () => {
  const h = makeChildren();
  const f = createHarness({
    children: h,
    slowModels: [
      { kind: "codex-acp", modelId: "gpt-6.1-sol" },
      { kind: "claude-code", modelId: "sonnet-5.5" },
    ],
  });
  try {
    await f.flush();

    const sessionBadges = id => {
      const card = find(f.mount, n => n.getAttribute("data-acp-session-card") === id);
      assert.ok(card, `missing session card ${id}`);
      assert.equal(card.open, false);
      const harness = find(card, n => n.getAttribute("data-acp-card-row") === "harness");
      const fast = find(harness, n => n.hasAttribute("data-acp-session-fast"));
      const slow = find(harness, n => n.hasAttribute("data-acp-session-slow"));
      return { fast, slow };
    };

    // A model-wait change re-renders the page, so cost cards are looked up
    // again for every read instead of reusing nodes that were replaced.
    const currentCostCards = () => findAll(f.mount, n => n.getAttribute("data-acp-cost-card") !== null && n.getAttribute("data-acp-cost-kind") === "session");
    assert.equal(currentCostCards().length, 5);
    const costBadges = titleText => {
      const card = currentCostCards().find(c => find(c, n => n.hasAttribute("data-acp-cost-card-title"))?.textContent.includes(titleText));
      assert.ok(card, `missing cost session card for ${titleText}`);
      const harness = find(card, n => n.getAttribute("data-acp-cost-card-row") === "harness");
      const fast = find(harness, n => n.hasAttribute("data-acp-cost-card-fast"));
      const slow = find(harness, n => n.hasAttribute("data-acp-cost-card-slow"));
      return { fast, slow };
    };

    // Both selected
    for (const view of [sessionBadges("ct_both"), costBadges("Both Fast and Slow")]) {
      assert.equal(view.fast?.textContent, "Fast Mode");
      assert.equal(view.slow?.textContent, "Extended wait");
      assert.match(view.slow?.title || "", /extended wait preference/i);
      assert.match(view.slow?.title || "", /live sessions/i);
    }

    // Fast only
    for (const view of [sessionBadges("ct_fast_only"), costBadges("Fast only")]) {
      assert.equal(view.fast?.textContent, "Fast Mode");
      assert.equal(view.slow, null);
    }

    // Slow only
    for (const view of [sessionBadges("ct_slow_only"), costBadges("Slow only")]) {
      assert.equal(view.fast, null);
      assert.equal(view.slow?.textContent, "Extended wait");
    }

    // Neither (high effort + high tok/s, and older session missing fields)
    for (const [id, title] of [
      ["ct_neither_high_tps", "High effort and throughput"],
      ["ct_older_missing_fields", "Older session missing model"],
    ]) {
      for (const view of [sessionBadges(id), costBadges(title)]) {
        assert.equal(view.fast, null);
        assert.equal(view.slow, null);
      }
    }

    // Dynamic Slow change propagates to live session and cost breakdown cards
    f.doc.dispatchEvent({
      type: "codex-acp-model-wait-change",
      detail: { models: [{ kind: "codex-acp", modelId: "gpt-6.1-other" }], available: true },
    });
    await f.flush();

    assert.equal(sessionBadges("ct_both").slow, null);
    assert.equal(sessionBadges("ct_both").fast?.textContent, "Fast Mode");
    // A finished session keeps its recorded Fast but never gains a later Slow.
    assert.equal(sessionBadges("ct_fast_only").fast?.textContent, "Fast Mode");
    assert.equal(sessionBadges("ct_fast_only").slow, null);
    assert.equal(sessionBadges("ct_neither_high_tps").slow?.textContent, "Extended wait");
    assert.equal(sessionBadges("ct_neither_high_tps").fast, null);
    assert.equal(sessionBadges("ct_older_missing_fields").slow, null);
    assert.equal(costBadges("Both Fast and Slow").slow, null);
    assert.equal(costBadges("Fast only").slow, null);
    assert.equal(costBadges("High effort and throughput").slow?.textContent, "Extended wait");
  } finally {
    f.release();
  }
});

test("Extended wait badge stays hidden when modelWaitPreferences readback is missing or errors, while Fast Mode remains visible", async () => {
  for (const opts of [
    { includeReadModelWait: false },
    { includeReadModelWait: true, failReadModelWait: true },
  ]) {
    const f = createHarness({
      children: makeChildren(),
      slowModels: [{ kind: "codex-acp", modelId: "gpt-6.1-sol" }],
      ...opts,
    });
    try {
      await f.flush();
      const card = find(f.mount, n => n.getAttribute("data-acp-session-card") === "ct_both");
      const harness = find(card, n => n.getAttribute("data-acp-card-row") === "harness");
      assert.equal(find(harness, n => n.hasAttribute("data-acp-session-fast"))?.textContent, "Fast Mode");
      assert.equal(find(harness, n => n.hasAttribute("data-acp-session-slow")), null);
    } finally {
      f.release();
    }
  }
});

test("a picker preference failure rereads stored preferences instead of clearing Extended wait badges", async () => {
  const f = createHarness({
    children: makeChildren(),
    slowModels: [{ kind: "codex-acp", modelId: "gpt-6.1-sol" }],
  });
  try {
    await f.flush();
    const slow = id => {
      const card = find(f.mount, n => n.getAttribute("data-acp-session-card") === id);
      return find(card, n => n.hasAttribute("data-acp-session-slow"));
    };
    assert.equal(slow("ct_both")?.textContent, "Extended wait");
    const reads = f.waitReads();
    f.setStoredSlowModels([
      { kind: "codex-acp", modelId: "gpt-6.1-sol" },
      { kind: "claude-code", modelId: "sonnet-5.5" },
    ]);
    f.doc.dispatchEvent({
      type: "codex-acp-model-wait-change",
      detail: { models: [], available: false },
    });
    assert.equal(slow("ct_both")?.textContent, "Extended wait");
    await f.flush();
    assert.ok(f.waitReads() > reads);
    assert.equal(slow("ct_both")?.textContent, "Extended wait");
    assert.equal(slow("ct_slow_only")?.textContent, "Extended wait");

    // The reread itself failing still hides the badge.
    f.failWaitReads();
    f.doc.dispatchEvent({
      type: "codex-acp-model-wait-change",
      detail: { models: [], available: false },
    });
    await f.flush();
    assert.equal(slow("ct_both"), null);
  } finally {
    f.release();
  }
});

test("an older preference read cannot replace a newer confirmed save", async () => {
  const saved = [{ kind: "codex-acp", modelId: "gpt-6.1-sol" }];
  const settlements = [
    ["older success", read => read.resolve({ models: [] })],
    ["older failure", read => read.reject(new Error("wait preferences unavailable"))],
  ];
  for (const [label, settle] of settlements) {
    const f = createHarness({ children: makeChildren(), slowModels: [] });
    try {
      await f.flush();
      const slow = () => find(find(f.mount, n => n.getAttribute("data-acp-session-card") === "ct_both"),
        n => n.hasAttribute("data-acp-session-slow"));
      const reads = f.deferWaitReads();
      f.doc.dispatchEvent({ type: "codex-acp-model-wait-change", detail: { models: [], available: false } });
      await f.flush();
      assert.equal(reads.length, 1, label);
      f.doc.dispatchEvent({ type: "codex-acp-model-wait-change", detail: { models: saved, available: true } });
      assert.equal(slow()?.textContent, "Extended wait", label);
      settle(reads[0]);
      await f.flush();
      assert.equal(slow()?.textContent, "Extended wait", label);
      // A read that starts after the save is current, so its result applies.
      f.doc.dispatchEvent({ type: "codex-acp-model-wait-change", detail: { models: [], available: false } });
      await f.flush();
      reads.at(-1).resolve({ models: [] });
      await f.flush();
      assert.equal(slow(), null, label);
    } finally {
      f.release();
    }
  }
});

test("a panel mounted after a missed preference change reads the current preferences", async () => {
  const f = createHarness({ children: makeChildren(), slowModels: [{ kind: "codex-acp", modelId: "gpt-6.1-sol" }] });
  try {
    const slow = () => find(find(f.mount, n => n.getAttribute("data-acp-session-card") === "ct_both"),
      n => n.hasAttribute("data-acp-session-slow"));
    await f.flush();
    assert.equal(slow()?.textContent, "Extended wait");
    await f.unmount();
    assert.equal(f.listenerCount("codex-acp-model-wait-change"), 0);
    f.setStoredSlowModels([]);
    f.doc.dispatchEvent({ type: "codex-acp-model-wait-change", detail: { models: [], available: true } });
    f.remount();
    await f.flush();
    await f.flush();
    assert.equal(slow(), null);
  } finally {
    f.release();
  }
});

test("Slow follows the host's exact agent kind, not a legacy alias", async () => {
  const f = createHarness({ children: makeChildren(), slowModels: [{ kind: "codex", modelId: "gpt-6.1-sol" }] });
  try {
    await f.flush();
    const card = find(f.mount, n => n.getAttribute("data-acp-session-card") === "ct_both");
    assert.equal(find(card, n => n.hasAttribute("data-acp-session-slow")), null);
  } finally {
    f.release();
  }
});

test("turn-picker setModelWaitPreference notifies live activity panels via codex-acp-model-wait-change", async () => {
  const f = createHarness({
    children: makeChildren(),
    slowModels: [],
  });
  const pickerMount = new StubElement("div");
  f.doc.body.appendChild(pickerMount);
  let handle = null;
  try {
    handle = f.picker.Entry({ jsx: (_t, props) => props, taskId: TASK_ID, projectRoot: "/tmp/proj", submitKey: () => {} });
    handle.ref(pickerMount);
    await f.flush();

    // Expand picker + codex agent card + slow-model toggle
    const openBtn = find(pickerMount, n => n.getAttribute("data-acp-open-panel") !== null);
    openBtn?.fire("click");
    const agentToggle = find(pickerMount, n => n.getAttribute("data-acp-agent-card") === "codex-acp")?.querySelector("[data-acp-agent-toggle]");
    agentToggle?.fire("click");
    const agentCheckbox = find(pickerMount, n => n.tagName === "INPUT" && n.value === "codex-acp");
    if (agentCheckbox && !agentCheckbox.checked) {
      agentCheckbox.checked = true;
      agentCheckbox.fire("change");
    }
    await f.flush();

    const modelSelect = find(pickerMount, n => n.getAttribute("data-acp-focus") === "codex-acp:model");
    if (modelSelect) {
      modelSelect.value = "gpt-6.1-sol";
      modelSelect.fire("change");
      await f.flush();
    }
    const effortSelect = find(pickerMount, n => n.getAttribute("data-acp-focus") === "codex-acp:effort");
    if (effortSelect) {
      effortSelect.value = "low";
      effortSelect.fire("change");
      await f.flush();
    }
    const choiceToggle = find(pickerMount, n => n.getAttribute("data-acp-model-choice-toggle") !== null);
    if (choiceToggle && choiceToggle.getAttribute("aria-expanded") !== "true") {
      choiceToggle.fire("click");
      await f.flush();
    }

    const slowCheckbox = find(pickerMount, n => n.getAttribute("data-acp-slow-model") !== null)?.querySelector("input");
    assert.ok(slowCheckbox, "slow model checkbox should be mounted in picker");
    slowCheckbox.checked = true;
    slowCheckbox.fire("change");
    await f.flush();

    const card = find(f.mount, n => n.getAttribute("data-acp-session-card") === "ct_both");
    const harness = find(card, n => n.getAttribute("data-acp-card-row") === "harness");
    assert.equal(find(harness, n => n.hasAttribute("data-acp-session-slow"))?.textContent, "Extended wait");
  } finally {
    handle?.ref(null);
    f.release();
  }
});

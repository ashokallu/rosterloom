"use strict";

// Focused regression tests for hidden ACP/Council surface gating and prompt
// refresh on return (Hide tabs / Show tabs, inactive Workbench tabs, retained
// background chats).
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTaskInlineFactory } = require("../patch.js");
const { acpCouncilActivityViewFactory } = require("./council-activity-view.js");

class StubElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "DIV").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.isConnected = false;
    this.attributes = Object.create(null);
    this.listeners = new Map();
    this.style = {
      setProperty(name, value) { this[name] = String(value); },
      removeProperty(name) { delete this[name]; },
    };
    this.dataset = {};
    this.className = "";
    this.hidden = false;
    this.inert = false;
    this.open = true;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.id = "";
    this._text = "";
    this.classList = {
      contains: (token) => this.className.split(/\s+/).includes(token),
      add: (token) => {
        if (!this.classList.contains(token)) this.className = `${this.className} ${token}`.trim();
      },
      remove: (token) => {
        this.className = this.className.split(/\s+/).filter(Boolean).filter(item => item !== token).join(" ");
      },
    };
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map(child => child.textContent || "").join("");
  }
  set textContent(value) {
    this._text = String(value ?? "");
    for (const child of this.children) {
      child.parentNode = null;
      markConnected(child, false);
    }
    this.children = [];
  }
  appendChild(child) {
    if (typeof child === "string") child = this.ownerDocument.createTextNode(child);
    if (child && child.isFragment) {
      for (const item of [...child.children]) this.appendChild(item);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    if (child instanceof StubElement) markConnected(child, this.isConnected);
    return child;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node != null) this.appendChild(node);
    }
  }
  prepend(...nodes) {
    const first = this.children[0] || null;
    for (const node of nodes) {
      if (node != null) this.insertBefore(typeof node === "string" ? this.ownerDocument.createTextNode(node) : node, first);
    }
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.children.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    markConnected(child, this.isConnected);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    child.parentNode = null;
    markConnected(child, false);
    return child;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentNode = null;
      markConnected(child, false);
    }
    this.children = [];
    for (const node of nodes) {
      if (node && typeof node === "object" && node.isFragment) {
        for (const item of [...node.children]) this.appendChild(item);
      } else if (node) {
        this.appendChild(node);
      }
    }
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "id") this.id = String(value);
    if (name === "hidden") this.hidden = true;
    if (name === "inert") this.inert = true;
    if (name === "class") this.className = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === "hidden") this.hidden = false;
    if (name === "inert") this.inert = false;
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
  contains(node) {
    for (let cursor = node; cursor; cursor = cursor.parentNode) if (cursor === this) return true;
    return false;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const out = [];
    const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector);
    const visit = (node) => {
      for (const child of node.children || []) {
        if (child instanceof StubElement) {
          if (attrMatch) {
            const [, attr, expected] = attrMatch;
            if (child.hasAttribute(attr) && (expected === undefined || child.getAttribute(attr) === expected)) {
              out.push(child);
            }
          } else if (child.tagName === selector.toUpperCase()) {
            out.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  closest() { return null; }
  focus() {}
  scrollIntoView() {}
}

function markConnected(node, connected) {
  node.isConnected = connected;
  for (const child of node.children || []) {
    if (child instanceof StubElement) markConnected(child, connected);
  }
}

function createDomEnvironment() {
  const docListeners = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  const mutationObservers = [];
  const resizeObservers = [];
  let nextTimerId = 1;

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      this.options = [];
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe(target, options) {
      this.targets.add(target);
      this.options.push(options || {});
    }
    disconnect() {
      this.disconnected = true;
      this.targets.clear();
    }
  }

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(target) {
      this.targets.add(target);
    }
    disconnect() {
      this.disconnected = true;
      this.targets.clear();
    }
  }

  const document = {
    visibilityState: "visible",
    body: null,
    documentElement: null,
    defaultView: null,
    createElement(tag) { return new StubElement(tag, document); },
    createTextNode(text) { return { textContent: String(text ?? ""), parentNode: null }; },
    createDocumentFragment() {
      const frag = {
        isFragment: true,
        children: [],
        appendChild(child) { this.children.push(child); return child; },
        querySelector(selector) { return StubElement.prototype.querySelector.call(this, selector); },
        querySelectorAll(selector) { return StubElement.prototype.querySelectorAll.call(this, selector); },
      };
      return frag;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(docListeners.get(event.type) || [])]) fn(event);
      return true;
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  document.documentElement = new StubElement("HTML", document);
  document.body = new StubElement("BODY", document);
  document.documentElement.isConnected = true;
  document.documentElement.appendChild(document.body);

  const window = {
    document,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, delay) {
      const id = nextTimerId++;
      intervals.set(id, { fn, delay });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    getComputedStyle(el) {
      const display = el.style.display || (el.classList.contains("hidden") ? "none" : "block");
      return {
        display,
        visibility: el.style.visibility || "visible",
        contentVisibility: el.style.contentVisibility || "visible",
      };
    },
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
      setItem(k, v) { this._map.set(k, String(v)); },
      removeItem(k) { this._map.delete(k); },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  document.defaultView = window;

  function notifyAttributeMutation(target) {
    for (const observer of [...mutationObservers]) {
      if (!observer.disconnected && observer.targets.has(target)) {
        observer.callback([{ type: "attributes", target }]);
      }
    }
  }

  function runIntervals() {
    for (const entry of [...intervals.values()]) entry.fn();
  }

  function runTimeouts() {
    for (const [id, entry] of [...timeouts.entries()]) {
      timeouts.delete(id);
      entry.fn();
    }
  }

  return {
    window,
    document,
    intervals,
    timeouts,
    mutationObservers,
    resizeObservers,
    notifyAttributeMutation,
    runIntervals,
    runTimeouts,
  };
}

function loadInlinePanel(env, host, clock = Date) {
  const sandbox = {
    globalThis: null,
    window: env.window,
    document: env.document,
    MutationObserver: env.window.MutationObserver,
    ResizeObserver: env.window.ResizeObserver,
    setTimeout: env.window.setTimeout,
    clearTimeout: env.window.clearTimeout,
    setInterval: env.window.setInterval,
    clearInterval: env.window.clearInterval,
    localStorage: env.window.localStorage,
    __codexLinuxAcpTaskUiBridge: host,
    Date: clock,
    Map,
    Set,
    WeakMap,
    Promise,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    console,
  };
  sandbox.globalThis = sandbox;

  const inlineApi = vm.runInNewContext(`(${acpTaskInlineFactory.toString()})()`, sandbox);
  return { sandbox, inlineApi };
}

test("task-inline suppresses polling and hidden event refreshes while panel is hidden and refreshes promptly on return", async () => {
  const env = createDomEnvironment();
  let listCalls = 0;
  let readCalls = 0;
  const host = {
    async list() {
      listCalls += 1;
      return {
        children: [
          {
            childId: "child-1",
            taskId: "task-1",
            turnId: "turn-1",
            agentId: "agent-a",
            role: "Workhorse",
            status: "running",
            updatedAt: "2026-12-27T00:00:00Z",
            messageCount: 1,
            revision: "a".repeat(64),
          },
        ],
      };
    },
    async read() {
      readCalls += 1;
      return { messages: [], revision: "a".repeat(64) };
    },
  };

  const { sandbox, inlineApi } = loadInlinePanel(env, host);

  const secondaryPanel = env.document.createElement("DIV");
  const tabPanel = env.document.createElement("DIV");
  const root = env.document.createElement("DIV");
  env.document.body.appendChild(secondaryPanel);
  secondaryPanel.appendChild(tabPanel);
  tabPanel.appendChild(root);

  const release = inlineApi.mount(root, "task-1", [{ turnId: "turn-1" }], null, "workbench");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listCalls, 1, "initial visible mount loads snapshot once");

  // Ancestor observer must observe specific ancestors only (never subtree: true).
  assert.equal(env.mutationObservers.length, 1);
  assert.ok(env.mutationObservers[0].options.every(opt => opt.subtree !== true));

  // Hide tabs via display: none (React <Activity mode="hidden"> / Secondary gl).
  secondaryPanel.style.display = "none";
  env.notifyAttributeMutation(secondaryPanel);

  // Poll ticks while hidden must not call host.list().
  env.runIntervals();
  env.runIntervals();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listCalls, 1, "hidden panel skips periodic list polls");

  // Child-change events while hidden defer refreshes instead of polling/reading hidden DOM.
  env.document.dispatchEvent(new sandbox.CustomEvent("codex-acp-child-change", {
    detail: { taskId: "task-1", childId: "child-1" },
  }));
  env.runTimeouts();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listCalls, 1, "hidden panel defers child-change refreshes");
  assert.equal(readCalls, 0, "hidden panel does not read child transcripts while hidden");

  // Show tabs: clearing display: none must trigger an immediate prompt refresh.
  secondaryPanel.style.display = "";
  env.notifyAttributeMutation(secondaryPanel);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listCalls, 2, "returning to visibility refreshes promptly");

  // Switching to another Workbench tab (AppShellTabPanel .hidden + inert + aria-hidden).
  tabPanel.classList.add("hidden");
  tabPanel.setAttribute("inert", "");
  tabPanel.setAttribute("aria-hidden", "true");
  env.notifyAttributeMutation(tabPanel);
  env.runIntervals();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listCalls, 2, "inactive Workbench tab skips periodic list polls");

  // Returning to the ACP Workbench tab refreshes promptly.
  tabPanel.classList.remove("hidden");
  tabPanel.removeAttribute("inert");
  tabPanel.removeAttribute("aria-hidden");
  env.notifyAttributeMutation(tabPanel);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listCalls, 3, "returning to ACP Workbench tab refreshes promptly");

  release();
  assert.equal(env.mutationObservers[0].disconnected, true);
  assert.equal(env.resizeObservers[0].disconnected, true);
});

test("task-inline reads an open card on return when its hidden change left the list summary unchanged", async () => {
  const env = createDomEnvironment();
  const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  let reads = 0;
  let lastReadChildId;
  let listFails = false;
  let skew = 0;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])); }
    static now() { return Date.now() + skew; }
  }
  const child = { childId: "child-1", parentTaskId: "task-1", turnId: "turn-1", agentKind: "agent-a",
    targetMode: "read-only", status: "running", updatedAt: "2026-12-27T00:00:00Z" };
  const childWithActivity = { ...child, createdAt: new Clock(Clock.now() - 1000).toISOString() };
  const childWithoutActivity = { ...child, childId: child.childId + "-untimed" };
  const { sandbox, inlineApi } = loadInlinePanel(env, {
    async list() {
      if (listFails) throw new Error("synthetic list failure");
      return { children: [{ ...childWithActivity }, { ...childWithoutActivity }] };
    },
    async read({ childId: requestedChildId, historyView }) {
      // Each card read is followed by a separate timing read.
      if (historyView !== "timing") {
        reads += 1;
        lastReadChildId = requestedChildId;
      }
      return { child: { ...child, messages: [] } };
    },
  }, Clock);
  const panel = env.document.createElement("DIV");
  const root = env.document.createElement("DIV");
  env.document.body.appendChild(panel);
  panel.appendChild(root);
  const release = inlineApi.mount(root, "task-1", [{ turnId: "turn-1" }], null, "workbench");
  await settle();
  const show = visible => { panel.style.display = visible ? "" : "none"; env.notifyAttributeMutation(panel); };
  const change = () => env.document.dispatchEvent(new sandbox.CustomEvent("codex-acp-child-change", {
    detail: { taskId: "task-1", childId: "child-1" },
  }));

  const find = (node, match) => match(node) ? node :
    (node.children ?? []).reduce((found, item) => found ?? find(item, match), null);
  const activityFilters = find(root, (entry) => entry.getAttribute?.("data-acp-last-activity-filters") != null);
  assert.ok(activityFilters);
  const activeWindow = find(activityFilters, (entry) => entry.type === "radio" && entry.checked);
  assert.equal(activeWindow?.value, "24h");

  const findSessionCard = (id) => find(root, (entry) => entry.getAttribute?.("data-acp-session-card") === id);
  const card = findSessionCard(child.childId);
  assert.ok(card);
  assert.ok(!findSessionCard(childWithoutActivity.childId), "Last 24 hours excludes a session with unknown activity");
  card.open = true;

  // Without a hidden change, returning does not read an unchanged card again.
  show(false);
  env.runIntervals();
  show(true);
  await settle();
  const baseline = reads;
  assert.ok(baseline > 0, "the open card is read once shown");
  show(false);
  env.runIntervals();
  show(true);
  await settle();
  assert.equal(reads, baseline);

  show(false);
  change();
  await settle();
  assert.equal(reads, baseline, "a hidden panel does not read");
  show(true);
  await settle();
  assert.equal(reads, baseline + 1, "the deferred change is read once on return");
  assert.equal(lastReadChildId, child.childId, "return refreshes the previously open session");

  // A list failure on return keeps the deferred read for the next good list.
  show(false);
  change();
  listFails = true;
  show(true);
  await settle();
  assert.equal(reads, baseline + 1);
  listFails = false;
  show(false);
  show(true);
  skew += 60_000;
  env.runTimeouts();
  env.runIntervals();
  await settle();
  assert.equal(reads, baseline + 2, "the next good list delivers the deferred read");

  const anyWindow = find(activityFilters, (entry) => entry.type === "radio" && entry.value === "any");
  assert.ok(anyWindow);
  anyWindow.checked = true;
  for (const listener of anyWindow.listeners.get("change") || []) listener();
  await settle();
  assert.ok(findSessionCard(childWithoutActivity.childId), "Any time includes a session with unknown activity");
  release();
});

test("council-activity-view stops polling when hidden via display:none or tab .hidden and refreshes promptly on return", async () => {
  const env = createDomEnvironment();
  let snapshotCalls = 0;
  const host = {
    async readCouncilActivityView() {
      snapshotCalls += 1;
      return {
        schema: "CouncilActivityView.v1",
        binding: {
          taskId: "task-council",
          snapshotRevision: snapshotCalls,
          authzGeneration: 1,
        },
        status: "running",
        assignments: {
          roles: [
            {
              role: "Workhorse",
              recorded: true,
              status: "running",
              displayState: "running",
              live: true,
            },
          ],
        },
        history: [],
      };
    },
  };

  const sandbox = {
    globalThis: null,
    window: env.window,
    document: env.document,
    MutationObserver: env.window.MutationObserver,
    ResizeObserver: env.window.ResizeObserver,
    setTimeout: env.window.setTimeout,
    clearTimeout: env.window.clearTimeout,
    localStorage: env.window.localStorage,
    __codexLinuxAcpTaskUiBridge: host,
    Date,
    Map,
    Set,
    Promise,
    console,
  };
  sandbox.globalThis = sandbox;

  const councilApi = vm.runInNewContext(`(${acpCouncilActivityViewFactory.toString()})()`, sandbox);

  const secondaryPanel = env.document.createElement("DIV");
  const container = env.document.createElement("DIV");
  env.document.body.appendChild(secondaryPanel);
  secondaryPanel.appendChild(container);

  const handle = councilApi.mountPanelAvailability(container, {
    conversationId: "task-council",
    host,
    doc: env.document,
    liveRows: () => [],
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshotCalls, 1, "initial visible mount reads council snapshot");
  const historyDisclosure = container.querySelector("[data-council-history]");
  if (historyDisclosure && !historyDisclosure.open) {
    historyDisclosure.open = true;
    env.document.dispatchEvent({ type: "toggle", target: historyDisclosure });
    await new Promise(resolve => setImmediate(resolve));
  }
  const callsBeforeHide = snapshotCalls;
  assert.equal(env.timeouts.size, 1, "live visible council view schedules status poll");

  // Hide tabs via display: none -> poll timer must be cancelled immediately.
  secondaryPanel.style.display = "none";
  env.notifyAttributeMutation(secondaryPanel);
  assert.equal(env.timeouts.size, 0, "hidden council panel cancels scheduled poll timer");

  // Show tabs -> immediate prompt refresh on return.
  secondaryPanel.style.display = "";
  env.notifyAttributeMutation(secondaryPanel);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshotCalls, callsBeforeHide + 1, "returning to visibility refreshes council panel promptly");
  assert.equal(env.timeouts.size, 1, "visible council panel resumes live polling");

  // Inactive Workbench tab via .hidden + inert + aria-hidden cancels poll timer.
  secondaryPanel.classList.add("hidden");
  secondaryPanel.setAttribute("inert", "");
  secondaryPanel.setAttribute("aria-hidden", "true");
  env.notifyAttributeMutation(secondaryPanel);
  assert.equal(env.timeouts.size, 0, "inactive tab hides council panel and cancels poll");

  handle.release();
  assert.equal(env.mutationObservers[0].disconnected, true);
  assert.equal(env.resizeObservers[0].disconnected, true);
});
